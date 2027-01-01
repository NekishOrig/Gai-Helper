#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Локальный кэширующий HTTP-прокси для сборки map-тайлов (scripts/build_map_tiles.py
и scripts/build_region_pack.py).

Зачем:
  - MapLibre в headless-браузере при рендере каждого чанка заново запрашивает
    одни и те же векторные тайлы OpenFreeMap; при большом числе чанков сервер
    начинает отвечать ошибками/таймаутами (rate limit), и рендер зависает.
  - Прокси кэширует каждый уникальный тайл/шрифт/спрайт на диск (в temp) и
    переиспользует его между чанками и запусками, а также повторяет запросы
    с паузами при временных сбоях.

Использование:
  proxy = TileProxy(style, cache_dir)
  port = proxy.start()
  style = proxy.rewrite_style(style)   # подменяет https://tiles.openfreemap.org на localhost
  ...
  proxy.stop()
"""

import os
import threading
import time
import urllib.parse
import http.server
import socketserver

try:
    import requests
except ImportError:  # pragma: no cover
    requests = None

UPSTREAM = 'https://tiles.openfreemap.org'
USER_AGENT = 'GaiHelper/1.0 (offline map tile builder proxy; Python)'
CONTENT_TYPES = {
    '.pbf': 'application/x-protobuf',
    '.mvt': 'application/x-protobuf',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.json': 'application/json',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
}


class _ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class TileProxy:
    def __init__(self, style, cache_dir, upstreams=None, concurrency=4, retries=5, min_interval=0.04):
        self.cache_dir = cache_dir
        self.upstreams = list(upstreams or [UPSTREAM])
        self.retries = retries
        self.min_interval = min_interval
        self._sem = threading.Semaphore(max(1, concurrency))
        self._rate_lock = threading.Lock()
        self._last_request = 0.0
        self._server = None
        self._thread = None
        self.port = 0
        os.makedirs(cache_dir, exist_ok=True)
        # какие пути реально запрашивались (для диагностики)
        self.misses = 0
        self.hits = 0

    def rewrite_style(self, style):
        base = f'http://127.0.0.1:{self.port}'

        def walk(obj):
            if isinstance(obj, dict):
                return {k: walk(v) for k, v in obj.items()}
            if isinstance(obj, list):
                return [walk(v) for v in obj]
            if isinstance(obj, str) and obj.startswith(UPSTREAM):
                return base + obj[len(UPSTREAM):]
            return obj

        return walk(style)

    def _cache_path(self, path):
        clean = path.lstrip('/').replace('..', '_')
        return os.path.join(self.cache_dir, *clean.split('/'))

    def _throttle(self):
        with self._rate_lock:
            now = time.time()
            wait = self.min_interval - (now - self._last_request)
            if wait > 0:
                time.sleep(wait)
            self._last_request = time.time()

    def _fetch(self, path):
        if requests is None:
            raise RuntimeError('Не установлен пакет requests: pip install requests')
        last_err = None
        for attempt in range(self.retries):
            self._throttle()
            for host in self.upstreams:
                url = host.rstrip('/') + path
                try:
                    r = requests.get(url, headers={'User-Agent': USER_AGENT}, timeout=(6, 12))
                    if r.status_code in (200, 204):
                        # 200 с пустым телом — валидный «пустой» векторный тайл
                        # (океан/территория без объектов), его нельзя считать ошибкой.
                        return r.content if r.status_code == 200 else b''
                    if r.status_code == 404:
                        raise FileNotFoundError(f'HTTP 404 {url}')
                    last_err = RuntimeError(f'HTTP {r.status_code} {url}')
                except FileNotFoundError:
                    raise
                except Exception as err:  # noqa: BLE001
                    last_err = err
            time.sleep(min(8.0, 1.2 * (attempt + 1) ** 2))
        raise RuntimeError(f'Не удалось получить {path}: {last_err}')

    def _make_handler(self):
        proxy = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, fmt, *args):  # noqa: A003
                return

            def do_GET(self):  # noqa: N802
                parsed = urllib.parse.urlparse(self.path)
                path = urllib.parse.unquote(parsed.path)
                if not path.startswith('/') or '..' in path:
                    self.send_error(400)
                    return
                cache_file = proxy._cache_path(path)
                data = None
                if os.path.exists(cache_file):
                    try:
                        with open(cache_file, 'rb') as f:
                            data = f.read()
                        proxy.hits += 1
                    except OSError:
                        data = None
                if data is None:
                    try:
                        with proxy._sem:
                            data = proxy._fetch(path)
                        os.makedirs(os.path.dirname(cache_file), exist_ok=True)
                        tmp = cache_file + '.part'
                        with open(tmp, 'wb') as f:
                            f.write(data)
                        os.replace(tmp, cache_file)
                        proxy.misses += 1
                    except FileNotFoundError:
                        self.send_error(404)
                        return
                    except Exception as err:  # noqa: BLE001
                        body = str(err).encode('utf-8', 'replace')
                        self.send_response(502)
                        self.send_header('Content-Type', 'text/plain; charset=utf-8')
                        self.send_header('Content-Length', str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                ext = os.path.splitext(path)[1].lower()
                ctype = CONTENT_TYPES.get(ext, 'application/octet-stream')
                try:
                    self.send_response(200)
                    self.send_header('Content-Type', ctype)
                    self.send_header('Content-Length', str(len(data)))
                    self.send_header('Cache-Control', 'public, max-age=31536000, immutable')
                    self.send_header('Access-Control-Allow-Origin', '*')
                    self.end_headers()
                    if data:
                        self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass

            def do_HEAD(self):  # noqa: N802
                # MapLibre может проверять наличие тайла HEAD-запросом
                self.do_GET()

        return Handler

    def start(self):
        self._server = _ThreadingHTTPServer(('127.0.0.1', 0), self._make_handler())
        self.port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, name='TileProxy', daemon=True)
        self._thread.start()
        return self.port

    def stop(self):
        if self._server is not None:
            try:
                self._server.shutdown()
                self._server.server_close()
            except Exception:  # noqa: BLE001
                pass
            self._server = None
