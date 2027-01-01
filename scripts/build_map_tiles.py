#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Генератор офлайн-карты «Сургут +250 км» в Google-подобном стиле.

Источник данных: OpenStreetMap (© OpenStreetMap contributors, ODbL 1.0).
Векторные тайлы и стиль: OpenFreeMap, стиль Bright (https://openfreemap.org,
https://tiles.openfreemap.org/styles/bright), свободный публичный сервис без
API-ключа. В скрипте палитра Bright приближена к Google Maps: светлый фон,
голубая вода, мятная зелень, белые городские дороги с серо-голубой обводкой,
жёлтые магистрали, тёмно-серые подписи.

Тайлы Google Maps напрямую НЕ скачиваются: условия Google Maps запрещают
массовое скачивание, кэширование и офлайн-использование тайлов. Поэтому
карта рендерится в PNG из открытых данных OpenStreetMap через MapLibre GL JS
в headless Edge/Chrome. Готовые PNG лежат локально, приложение не делает
сетевых запросов за тайлами.

Что собирается (диапазоны XYZ, Web Mercator, 256x256):
  - обзорная карта z8: x=176..183, y=68..75 -> 2048x2048 PNG
  - region (весь регион «Сургут +250 км»), z10: x=704..735, y=272..303
  - surgut (Сургут и окрестности), z13..z17 (диапазоны см. ниже)

Запуск:
  python scripts/build_map_tiles.py
  python scripts/build_map_tiles.py --only overview
  python scripts/build_map_tiles.py --only region
  python scripts/build_map_tiles.py --only surgut

Требования: Pillow, requests, websockets; установленный Microsoft Edge или
Google Chrome; интернет нужен только во время сборки (не в приложении).
"""

import argparse
import base64
import io
import json
import math
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

from PIL import Image

try:
    import requests
except ImportError:  # pragma: no cover
    requests = None

try:
    from websockets.sync.client import connect as ws_connect
except ImportError:  # pragma: no cover
    ws_connect = None


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MAP_DIR = os.path.join(ROOT, 'www', 'assets', 'map')
TILES_DIR = os.path.join(MAP_DIR, 'tiles')
OVERVIEW_OUT = os.path.join(MAP_DIR, 'surgut-250km-googlelike.png')

CACHE_DIR = os.path.join(tempfile.gettempdir(), 'gai-helper-map-build')
STYLE_URL = 'https://tiles.openfreemap.org/styles/bright'
PLANET_TILEJSON_URL = 'https://tiles.openfreemap.org/planet'
MAPLIBRE_VERSION = '5.13.0'
MAPLIBRE_JS_URL = f'https://unpkg.com/maplibre-gl@{MAPLIBRE_VERSION}/dist/maplibre-gl.js'
MAPLIBRE_CSS_URL = f'https://unpkg.com/maplibre-gl@{MAPLIBRE_VERSION}/dist/maplibre-gl.css'
USER_AGENT = 'GaiHelper/1.0 (offline map tile builder; Python)'

TILE = 256
HD_QUALITY = 82

OVERVIEW = {
    'z': 8, 'xMin': 176, 'xMax': 183, 'yMin': 68, 'yMax': 75,
    'chunk_tiles': 8,
}

SETS = [
    {
        'name': 'region',
        'zooms': {
            10: {'xMin': 704, 'xMax': 735, 'yMin': 272, 'yMax': 303, 'chunk_tiles': 8},
        },
    },
    {
        'name': 'surgut',
        'zooms': {
            11: {'xMin': 1439, 'xMax': 1444, 'yMin': 578, 'yMax': 582, 'chunk_tiles': 8},
            12: {'xMin': 2879, 'xMax': 2887, 'yMin': 1156, 'yMax': 1164, 'chunk_tiles': 8},
            13: {'xMin': 5762, 'xMax': 5771, 'yMin': 2316, 'yMax': 2325, 'chunk_tiles': 10},
            14: {'xMin': 11524, 'xMax': 11542, 'yMin': 4632, 'yMax': 4651, 'chunk_tiles': 10},
            15: {'xMin': 23065, 'xMax': 23077, 'yMin': 9280, 'yMax': 9288, 'chunk_tiles': 8},
            16: {'xMin': 46133, 'xMax': 46153, 'yMin': 18563, 'yMax': 18571, 'chunk_tiles': 8},
            17: {'xMin': 92270, 'xMax': 92305, 'yMin': 37131, 'yMax': 37139, 'chunk_tiles': 8},
        },
    },
]


def log(msg):
    print(msg, flush=True)


def save_png(img, path, attempts=5):
    """Сохраняет PNG; повторяет попытку при кратковременной блокировке файла
    (антивирус/индексатор Windows иногда мешают записи)."""
    last_err = None
    for attempt in range(attempts):
        try:
            img.save(path, 'PNG', optimize=True)
            return
        except OSError as err:
            last_err = err
            time.sleep(0.3 * (attempt + 1))
    raise last_err


def http_get(url, timeout=(15, 90), retries=4):
    """GET с повторами; возвращает bytes. Использует requests, если он есть."""
    headers = {'User-Agent': USER_AGENT}
    last_err = None
    for attempt in range(retries):
        try:
            if requests is not None:
                r = requests.get(url, headers=headers, timeout=timeout)
                r.raise_for_status()
                return r.content
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout[1]) as resp:
                return resp.read()
        except Exception as err:  # noqa: BLE001
            last_err = err
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f'Не удалось получить {url}: {last_err}')


# ---------------------------------------------------------------------------
# Стиль: Bright + палитра в духе Google Maps
# ---------------------------------------------------------------------------
def fetch_style():
    """Скачивает актуальный стиль Bright и TileJSON; при сбое использует кэш сборки."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    cache_file = os.path.join(CACHE_DIR, 'ofm-bright.json')
    try:
        data = json.loads(http_get(STYLE_URL).decode('utf-8'))
        # TileJSON резолвим сами и подставляем готовый tiles-URL в стиль:
        # так браузер не делает лишний запрос к /planet (он бывает нестабилен).
        planet = json.loads(http_get(PLANET_TILEJSON_URL).decode('utf-8'))
        src = data.get('sources', {}).get('openmaptiles')
        if isinstance(src, dict) and src.get('url') and planet.get('tiles'):
            src.pop('url', None)
            src['tiles'] = planet['tiles']
            if planet.get('maxzoom'):
                src['maxzoom'] = planet['maxzoom']
            if planet.get('attribution'):
                src['attribution'] = planet['attribution']
        with open(cache_file, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False)
        return data
    except Exception as err:  # noqa: BLE001
        if os.path.exists(cache_file):
            log(f'Не удалось обновить стиль ({err}); использую кэш {cache_file}')
            with open(cache_file, encoding='utf-8') as f:
                return json.load(f)
        raise RuntimeError(f'Не удалось получить стиль OpenFreeMap Bright: {err}')


def make_googlelike_style(base_style):
    """Приближает палитру Bright к Google Maps, сохраняя структуру слоёв."""
    s = json.dumps(base_style, ensure_ascii=False)
    replacements = {
        '#f8f4f0': '#f6f5f5',          # фон/суша
        '#AECFE2': '#90daee',          # вода
        '#aecfe2': '#90daee',
        '#a0c8f0': '#90daee',          # реки/ручьи
        'hsl(210,67%,85%)': '#b9e7f6',
        '#d8e8c8': '#c9efd7',          # парки/трава
        '#6a4': '#b9e8cc',             # лес
        '#f2eae2': '#e9e7e2',          # здания
        '#dfdbd7': '#dfddd8',
        '#cfcdca': '#d8e0e7',          # обводки местных дорог
        '#e9ac77': '#d4dde5',          # обводки основных дорог
        'rgba(200, 147, 102, 1)': '#d4dde5',
        'hsl(28,76%,67%)': '#d4dde5',
        '#fff4c6': '#ffffff',
        '#fc8': '#fcd68a',
        '#ffdaa6': '#fcd68a',
        '#cba': '#c9c4bb',
        'hsla(49,100%,88%,0.34)': 'hsla(45,40%,90%,0.35)',
        'hsla(0,60%,87%,0.23)': 'hsla(0,45%,91%,0.22)',
        '"#fde"': '"#fbe6e6"',
        '#f0e8f8': '#eee8f5',
        '#e0e4dd': '#dfe9df',
        '#495e91': '#427fae',          # подписи водоёмов
        '"#333"': '"#3c4043"',
        '"#666"': '"#5f6368"',
        '"#000"': '"#202124"',
        'hsl(30,23%,62%)': '#80868b',
    }
    for a, b in replacements.items():
        s = s.replace(a, b)
    style = json.loads(s)

    for layer in style.get('layers', []):
        lid = layer.get('id', '')
        ltype = layer.get('type')
        layout = layer.get('layout')
        if isinstance(layout, dict):
            text_field = layout.get('text-field')
            # Русские подписи без дублирования на другом языке: в Bright для
            # кириллицы склеивались name:latin + name:nonlatin ("Surgut Сургут",
            # "Ob River Обь"), либо брался name_en. Оставляем один язык —
            # name:ru с откатом на name (для объектов без русского перевода).
            if text_field is not None and 'name' in json.dumps(text_field, ensure_ascii=False):
                layout['text-field'] = ['coalesce', ['get', 'name:ru'], ['get', 'name']]
        p = layer.setdefault('paint', {})

        if lid in ('landuse-residential', 'landuse-suburb', 'landuse-railway'):
            p['fill-color'] = [
                'interpolate', ['linear'], ['zoom'],
                8, 'hsla(38,35%,91%,0.45)',
                12, 'hsla(38,35%,91%,0.45)',
                16, 'hsla(38,35%,91%,0.2)'
            ]
        if lid == 'landcover-wood':
            p['fill-opacity'] = ['interpolate', ['linear'], ['zoom'], 8, 0.55, 12, 0.42, 16, 0.28]
        if lid in ('park', 'landcover-grass-park'):
            p['fill-opacity'] = ['interpolate', ['linear'], ['zoom'], 8, 0.75, 12, 0.62, 16, 0.55]

        if ltype == 'line' and any(k in lid for k in ('highway', 'bridge', 'tunnel')):
            if 'casing' in lid:
                if any(k in lid for k in ('motorway', 'trunk', 'link')):
                    p['line-color'] = '#d9c58f'
                else:
                    p['line-color'] = '#d4dde5'
            else:
                if any(k in lid for k in ('motorway-link', 'highway-link', 'tunnel-link', 'bridge-link')):
                    p['line-color'] = '#fde293'
                elif 'motorway' in lid:
                    p['line-color'] = '#fcd68a'
                elif 'trunk' in lid:
                    p['line-color'] = '#fde293'
                elif 'path' in lid:
                    p['line-color'] = '#c9c4bb'
                elif any(k in lid for k in ('secondary', 'tertiary', 'primary')):
                    p['line-color'] = '#ffffff'
    return style


# ---------------------------------------------------------------------------
# Вспомогательные функции: сеть, браузер, CDP
# ---------------------------------------------------------------------------
def download_file(url, dest, min_size=1000):
    if os.path.exists(dest) and os.path.getsize(dest) >= min_size:
        return
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    data = http_get(url)
    tmp = dest + '.part'
    if len(data) < min_size:
        raise RuntimeError(f'Слишком маленький ответ {url}: {len(data)} байт')
    with open(tmp, 'wb') as f:
        f.write(data)
    os.replace(tmp, dest)


def find_browser():
    env_path = os.environ.get('BROWSER_PATH') or os.environ.get('CHROME_PATH')
    candidates = []
    if env_path:
        candidates.append(env_path)
    if os.name == 'nt':
        for base in (os.environ.get('PROGRAMFILES(X86)', r'C:\Program Files (x86)'),
                     os.environ.get('PROGRAMFILES', r'C:\Program Files'),
                     os.environ.get('LOCALAPPDATA', '')):
            if not base:
                continue
            candidates += [
                os.path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
                os.path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            ]
    else:
        for name in ('microsoft-edge', 'microsoft-edge-stable', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'):
            p = shutil.which(name)
            if p:
                candidates.append(p)
        candidates += [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ]
    for path in candidates:
        if path and os.path.exists(path):
            return path
    raise RuntimeError('Не найден Edge/Chrome. Укажите путь через переменную окружения BROWSER_PATH.')


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def file_uri(path):
    return 'file:///' + os.path.abspath(path).replace('\\', '/').lstrip('/')


class CDP:
    def __init__(self, ws):
        self.ws = ws
        self.next_id = 0

    def call(self, method, params=None, timeout=90):
        self.next_id += 1
        msg_id = self.next_id
        self.ws.send(json.dumps({'id': msg_id, 'method': method, 'params': params or {}}))
        deadline = time.time() + timeout
        while True:
            if time.time() > deadline:
                raise TimeoutError(f'CDP {method}: нет ответа за {timeout} с')
            raw = self.ws.recv(timeout=max(0.1, deadline - time.time()))
            msg = json.loads(raw)
            if msg.get('id') != msg_id:
                continue
            if 'error' in msg:
                raise RuntimeError(f'CDP {method}: {msg["error"]}')
            return msg.get('result', {})

    def evaluate(self, expr, timeout=90, await_promise=True):
        res = self.call('Runtime.evaluate', {
            'expression': expr,
            'returnByValue': True,
            'awaitPromise': await_promise,
        }, timeout=timeout)
        if 'exceptionDetails' in res:
            raise RuntimeError(f'JS exception: {str(res["exceptionDetails"])[:500]}')
        return res.get('result', {}).get('value')


def web_mercator_center(z, tile_x0, tile_y0, width, height):
    """Широта/долгота центра чанка из его пикселей на уровне зума z."""
    world = TILE * (2 ** z)
    cx = tile_x0 * TILE + width / 2.0
    cy = tile_y0 * TILE + height / 2.0
    lon = cx / world * 360.0 - 180.0
    lat = 180.0 / math.pi * math.atan(math.sinh(math.pi * (1 - 2 * cy / world)))
    return lat, lon


def build_page(style, maplibre_js, maplibre_css, page_path):
    html = f'''<!doctype html>
<html><head><meta charset="utf-8">
<link rel="stylesheet" href="{file_uri(maplibre_css)}">
<style>html,body,#map{{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#f6f5f5}}</style>
</head><body><div id="map"></div>
<script src="{file_uri(maplibre_js)}"></script>
<script>
window.STYLE = {json.dumps(style, ensure_ascii=False)};
window.__errs = [];
var params = new URLSearchParams(location.search);
var initLat = params.has('lat') ? Number(params.get('lat')) : 61.25;
var initLon = params.has('lon') ? Number(params.get('lon')) : 73.43;
// В MapLibre базовый тайл 512 px, а наши XYZ-тайлы — 256 px, поэтому
// MapLibre-зум на 1 меньше номера XYZ-зума (z=10 -> map zoom 9).
var initZoom = params.has('z') ? Number(params.get('z')) - 1 : 10;
window.map = new maplibregl.Map({{
  container: 'map',
  style: window.STYLE,
  center: [initLon, initLat],
  zoom: initZoom,
  attributionControl: false,
  fadeDuration: 0
}});
window.map.on('error', function (e) {{
  window.__errs.push(String(e && e.error && e.error.message || e));
  if (window.__errs.length > 50) window.__errs.shift();
}});
window.map.on('load', function () {{ window.__loaded = true; }});
</script></body></html>'''
    with open(page_path, 'w', encoding='utf-8') as f:
        f.write(html)


class Renderer:
    def __init__(self, edge_path, page_path, scale=1):
        self.edge_path = edge_path
        self.page_path = page_path
        self.scale = max(1, int(scale))
        self.port = free_port()
        self.profile = tempfile.mkdtemp(prefix='gai-map-profile-', dir=CACHE_DIR)
        self.proc = None
        self.ws = None
        self.cdp = None
        self._cur_size = None

    def start(self):
        args = [
            self.edge_path,
            '--headless=new',
            f'--remote-debugging-port={self.port}',
            f'--user-data-dir={self.profile}',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-gpu',
            '--enable-unsafe-swiftshader',
            '--hide-scrollbars',
            '--window-size=1200,900',
            'about:blank',
        ]
        self.proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        targets = None
        for _ in range(80):
            try:
                with urllib.request.urlopen(f'http://127.0.0.1:{self.port}/json/list', timeout=2) as r:
                    targets = json.loads(r.read().decode('utf-8'))
                if targets:
                    break
            except Exception:  # noqa: BLE001
                time.sleep(0.25)
        if not targets:
            raise RuntimeError('Headless-браузер не запустился (CDP недоступен)')
        page = next(t for t in targets if t.get('type') == 'page')
        self.ws = ws_connect(page['webSocketDebuggerUrl'], max_size=256 * 1024 * 1024, open_timeout=20)
        self.cdp = CDP(self.ws)
        self.cdp.call('Page.enable')
        self.cdp.call('Runtime.enable')

    def load_page(self, width, height, z, lat, lon, timeout=120):
        """Открывает страницу заново под конкретный чанк (свежая карта без
        состояния предыдущих чанков) и ждёт устойчивой загрузки всех тайлов."""
        self.cdp.call('Emulation.setDeviceMetricsOverride', {
            'width': width, 'height': height, 'deviceScaleFactor': self.scale, 'mobile': False,
        })
        self._cur_size = (width, height)
        url = (file_uri(self.page_path)
               + f'?z={z}&lat={lat:.10f}&lon={lon:.10f}&w={width}&h={height}&t={int(time.time() * 1000)}')
        self.cdp.call('Page.navigate', {'url': url})
        js = f'''new Promise(function (resolve) {{
            var t0 = performance.now();
            var stable = 0;
            var lat = {lat:.10f}, lon = {lon:.10f}, z = {z};
            var width = {width}, height = {height};
            function tick() {{
                var el = performance.now() - t0;
                var map = window.map, cv = map && map.getCanvas();
                var ok = false, info = {{}};
                if (map && cv) {{
                    var c = map.getCenter(), zz = map.getZoom();
                    // XYZ-зум z соответствует MapLibre-зуму z-1 (тайл 256 px против 512 px)
                    var okPos = Math.abs(c.lat - lat) < 1e-5 && Math.abs(c.lng - lon) < 1e-5 && Math.abs(zz - (z - 1)) < 1e-6;
                    var okSize = Math.abs(cv.width - width * {self.scale}) < 2 && Math.abs(cv.height - height * {self.scale}) < 2;
                    info = {{ loaded: !!window.__loaded, mapLoaded: map.loaded(), tiles: map.areTilesLoaded(),
                        style: map.isStyleLoaded(), okPos: okPos, okSize: okSize,
                        w: cv.width, h: cv.height, zoom: zz, lat: c.lat, lng: c.lng,
                        errs: (window.__errs || []).slice(-5) }};
                    ok = !!window.__loaded && okPos && okSize && el > 900 && map.loaded() && map.areTilesLoaded() && map.isStyleLoaded();
                }} else {{
                    info = {{ ready: document.readyState, map: !!map }};
                }}
                stable = ok ? stable + 1 : 0;
                if (stable >= 5) {{
                    resolve(JSON.stringify({{ status: 'ok', el: Math.round(el), w: cv.width, h: cv.height }}));
                    return;
                }}
                if (el > {int(timeout * 1000)}) {{
                    info.status = 'timeout'; info.el = Math.round(el);
                    resolve(JSON.stringify(info));
                    return;
                }}
                setTimeout(tick, 150);
            }}
            setTimeout(tick, 150);
        }})'''
        raw = self.cdp.evaluate(js, timeout=timeout + 15)
        try:
            status = json.loads(raw) if isinstance(raw, str) else raw
        except Exception:  # noqa: BLE001
            status = {'status': str(raw)}
        if not isinstance(status, dict) or status.get('status') != 'ok':
            raise TimeoutError(f'Карта не загрузилась для чанка z{z} ({width}x{height}): {status}')
        time.sleep(0.2)

    def render_chunk(self, z, x0, y0, width, height):
        """Возвращает PNG чанка width x height, выровненный по сетке тайлов."""
        lat, lon = web_mercator_center(z, x0, y0, width, height)
        # Для каждого чанка открываем карту заново: переиспользование одной
        # страницы с resize/jumpTo приводило к неполной отрисовке тайлов.
        self.load_page(width, height, z, lat, lon)
        shot = self.cdp.call('Page.captureScreenshot', {
            'format': 'png', 'fromSurface': True, 'captureBeyondViewport': False,
        }, timeout=90)
        data = base64.b64decode(shot['data'])
        img = Image.open(io.BytesIO(data)).convert('RGB')
        expected = (width * self.scale, height * self.scale)
        if img.size != expected:
            raise RuntimeError(f'Неожиданный размер скриншота {img.size}, ожидалось {expected}')
        return img

    def close(self):
        try:
            if self.ws is not None:
                self.ws.close()
        except Exception:  # noqa: BLE001
            pass
        if self.proc is not None:
            try:
                if os.name == 'nt':
                    subprocess.run(['taskkill', '/PID', str(self.proc.pid), '/T', '/F'],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
                else:
                    self.proc.terminate()
                self.proc.wait(timeout=5)
            except Exception:  # noqa: BLE001
                try:
                    self.proc.kill()
                except Exception:  # noqa: BLE001
                    pass
        time.sleep(0.3)
        shutil.rmtree(self.profile, ignore_errors=True)


# ---------------------------------------------------------------------------
# Сборка
# ---------------------------------------------------------------------------
def collect_chunks(zooms, name, max_step=None):
    chunks = []
    for z, r in zooms.items():
        step = r['chunk_tiles']
        if max_step:
            step = min(step, max_step)
        for x0 in range(r['xMin'], r['xMax'] + 1, step):
            x1 = min(r['xMax'], x0 + step - 1)
            for y0 in range(r['yMin'], r['yMax'] + 1, step):
                y1 = min(r['yMax'], y0 + step - 1)
                chunks.append({
                    'set': name, 'z': z,
                    'x0': x0, 'x1': x1, 'y0': y0, 'y1': y1,
                    'width': (x1 - x0 + 1) * TILE,
                    'height': (y1 - y0 + 1) * TILE,
                    'tiles': (x1 - x0 + 1) * (y1 - y0 + 1),
                })
    return chunks


def render_with_retries(renderer, chunk, attempt_limit=3):
    last_err = None
    for attempt in range(1, attempt_limit + 1):
        try:
            return renderer.render_chunk(chunk['z'], chunk['x0'], chunk['y0'], chunk['width'], chunk['height'])
        except Exception as err:  # noqa: BLE001
            last_err = err
            log(f'  попытка {attempt}/{attempt_limit} не удалась: {err}')
            if attempt < attempt_limit:
                time.sleep(2 * attempt)
    raise RuntimeError(f'Не удалось отрисовать чанк z{chunk["z"]} x{chunk["x0"]} y{chunk["y0"]}: {last_err}')


def tiles_root(scale):
    return TILES_DIR if scale <= 1 else os.path.join(MAP_DIR, f'tiles@{scale}x')


def tile_ext(scale):
    return 'png' if scale <= 1 else 'webp'


def save_tile_image(img, path, scale):
    if scale <= 1:
        save_png(img, path)
    else:
        img.save(path, 'WEBP', quality=HD_QUALITY, method=4)


def build_overview(renderer):
    z = OVERVIEW['z']
    chunk = {
        'set': 'overview', 'z': z,
        'x0': OVERVIEW['xMin'], 'x1': OVERVIEW['xMax'],
        'y0': OVERVIEW['yMin'], 'y1': OVERVIEW['yMax'],
    }
    chunk['width'] = (chunk['x1'] - chunk['x0'] + 1) * TILE
    chunk['height'] = (chunk['y1'] - chunk['y0'] + 1) * TILE
    log(f"Обзорная карта z{z}: x={chunk['x0']}..{chunk['x1']}, y={chunk['y0']}..{chunk['y1']} -> {chunk['width'] * renderer.scale}x{chunk['height'] * renderer.scale}")
    img = render_with_retries(renderer, chunk)
    os.makedirs(MAP_DIR, exist_ok=True)
    if renderer.scale <= 1:
        out = OVERVIEW_OUT
        save_png(img, out)
    else:
        out = os.path.join(MAP_DIR, f'surgut-250km-googlelike@{renderer.scale}x.webp')
        img.save(out, 'WEBP', quality=HD_QUALITY, method=4)
    size_mb = os.path.getsize(out) / (1024 * 1024)
    log(f'Сохранено: {out} ({size_mb:.2f} МБ)')


def build_set(renderer, set_cfg, zoom_filter=None):
    name = set_cfg['name']
    zooms = set_cfg['zooms']
    if zoom_filter:
        zooms = {z: r for z, r in zooms.items() if z in zoom_filter}
        if not zooms:
            return
    scale = renderer.scale
    tile_px = TILE * scale
    root = tiles_root(scale)
    ext = tile_ext(scale)
    # При рендере @2x (deviceScaleFactor=2) канвас Edge ограничен 4096 px,
    # поэтому чанк не больше 8x8 тайлов (2048 CSS px -> 4096 px физически).
    max_step = 8 if scale > 1 else None
    chunks = collect_chunks(zooms, name, max_step)
    total_tiles = sum(c['tiles'] for c in chunks)
    log(f"Набор «{name}» [x{scale}, {tile_px}px {ext.upper()}]: {len(chunks)} чанков, {total_tiles} тайлов")
    done_chunks = 0
    done_tiles = 0
    for idx, chunk in enumerate(chunks, 1):
        img = render_with_retries(renderer, chunk)
        for x in range(chunk['x0'], chunk['x1'] + 1):
            for y in range(chunk['y0'], chunk['y1'] + 1):
                tile_img = img.crop(((x - chunk['x0']) * tile_px, (y - chunk['y0']) * tile_px,
                                     (x - chunk['x0'] + 1) * tile_px, (y - chunk['y0'] + 1) * tile_px))
                out_dir = os.path.join(root, name, str(chunk['z']), str(x))
                os.makedirs(out_dir, exist_ok=True)
                save_tile_image(tile_img, os.path.join(out_dir, f'{y}.{ext}'), scale)
                done_tiles += 1
        done_chunks += 1
        log(f"  [{done_chunks}/{len(chunks)}] z{chunk['z']} x={chunk['x0']}..{chunk['x1']} y={chunk['y0']}..{chunk['y1']} — тайлов {done_tiles}/{total_tiles}")
    log(f"Набор «{name}» готов: {done_tiles} тайлов")


def verify_tile(path, scale=1):
    if not os.path.exists(path):
        raise RuntimeError(f'Нет файла {path}')
    if os.path.getsize(path) < 60:
        raise RuntimeError(f'Подозрительно маленький тайл {path}')
    tile_px = TILE * scale
    expected_fmt = 'PNG' if scale <= 1 else 'WEBP'
    with Image.open(path) as im:
        if im.size != (tile_px, tile_px):
            raise RuntimeError(f'{path}: размер {im.size}, ожидалось {tile_px}x{tile_px}')
        if im.format != expected_fmt:
            raise RuntimeError(f'{path}: формат {im.format}, ожидался {expected_fmt}')


def verify_outputs(only, zoom_filter=None, scale=1):
    if only in ('all', 'overview') and not zoom_filter and (scale <= 1 or only == 'overview'):
        verify_png = OVERVIEW_OUT if scale <= 1 else os.path.join(MAP_DIR, f'surgut-250km-googlelike@{scale}x.webp')
        if not os.path.exists(verify_png):
            raise RuntimeError(f'Нет обзорной карты {verify_png}')
        with Image.open(verify_png) as im:
            expected = ((OVERVIEW['xMax'] - OVERVIEW['xMin'] + 1) * TILE * scale,
                        (OVERVIEW['yMax'] - OVERVIEW['yMin'] + 1) * TILE * scale)
            if im.size != expected:
                raise RuntimeError(f'{verify_png}: размер {im.size}, ожидалось {expected}')
    root = tiles_root(scale)
    ext = tile_ext(scale)
    for set_cfg in SETS:
        if only not in ('all', set_cfg['name']):
            continue
        for z, r in set_cfg['zooms'].items():
            if zoom_filter and z not in zoom_filter:
                continue
            for x in range(r['xMin'], r['xMax'] + 1):
                for y in range(r['yMin'], r['yMax'] + 1):
                    verify_tile(os.path.join(root, set_cfg['name'], str(z), str(x), f'{y}.{ext}'), scale)
    log(f'Проверка {"PNG" if scale <= 1 else f"WebP x{scale}"} пройдена.')


def main():
    parser = argparse.ArgumentParser(description='Сборка офлайн-карты «Сургут +250 км» в Google-подобном стиле')
    parser.add_argument('--only', choices=['all', 'overview', 'region', 'surgut'], default='all',
                        help='что пересобрать (по умолчанию всё)')
    parser.add_argument('--zooms', default='',
                        help='список зумов через запятую для частичной пересборки (например 11,12)')
    parser.add_argument('--scale', type=int, choices=[1, 2], default=2,
                        help='2 = чёткие 512px WebP в tiles@2x/ (основной набор), 1 = устаревшие 256px PNG в tiles/')
    args = parser.parse_args()
    zoom_filter = None
    if args.zooms.strip():
        try:
            zoom_filter = {int(z.strip()) for z in args.zooms.split(',') if z.strip()}
        except ValueError:
            raise SystemExit(f'Некорректный список зумов: {args.zooms}')

    if ws_connect is None:
        raise SystemExit('Не установлен пакет websockets: pip install websockets')

    os.makedirs(CACHE_DIR, exist_ok=True)
    os.makedirs(TILES_DIR, exist_ok=True)
    os.makedirs(tiles_root(args.scale), exist_ok=True)

    log('Стиль: OpenFreeMap Bright + Google-подобная палитра (данные © OpenStreetMap contributors, ODbL 1.0)')
    style = make_googlelike_style(fetch_style())
    from vector_tile_proxy import TileProxy

    proxy = TileProxy(style, os.path.join(CACHE_DIR, 'tile-proxy-cache'), concurrency=4, retries=5)
    proxy.start()
    style = proxy.rewrite_style(style)
    log(f'Локальный кэширующий прокси тайлов: 127.0.0.1:{proxy.port}')

    maplibre_js = os.path.join(CACHE_DIR, 'maplibre-gl.js')
    maplibre_css = os.path.join(CACHE_DIR, 'maplibre-gl.css')
    log('Загрузка MapLibre GL JS...')
    download_file(MAPLIBRE_JS_URL, maplibre_js, min_size=200000)
    download_file(MAPLIBRE_CSS_URL, maplibre_css, min_size=10000)

    page_path = os.path.join(CACHE_DIR, 'render-page.html')
    build_page(style, maplibre_js, maplibre_css, page_path)

    edge_path = find_browser()
    log(f'Браузер для рендера: {edge_path}')
    renderer = Renderer(edge_path, page_path, scale=args.scale)
    try:
        renderer.start()
        if args.only in ('all', 'overview') and not zoom_filter and (args.scale <= 1 or args.scale == 2 or args.only == 'overview'):
            build_overview(renderer)
        for set_cfg in SETS:
            if args.only in ('all', set_cfg['name']):
                build_set(renderer, set_cfg, zoom_filter)
        errs = renderer.cdp.evaluate('JSON.stringify(window.__errs.slice(-10))')
        if errs and errs != '[]':
            log(f'Предупреждения рендера (последние ошибки загрузки): {errs}')
    finally:
        renderer.close()
        log(f'Прокси тайлов: попаданий в кэш {proxy.hits}, загружено {proxy.misses}')
        proxy.stop()

    verify_outputs(args.only, zoom_filter, args.scale)
    log('Готово.')


if __name__ == '__main__':
    main()
