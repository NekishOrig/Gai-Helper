#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Сборка отдельного пакета детальных тайлов региона в папку map-region/
(в корне репозитория, НЕ внутри www/ и НЕ в APK).

Пакет предназначен для загрузки приложением из GitHub (raw.githubusercontent.com
или jsDelivr) при наличии интернета с постоянным кэшированием на устройстве:
  map-region/manifest.json
  map-region/tiles/{z}/{x}/{y}.webp   (или .png при --scale 1)

Рендер выполняется тем же конвейером, что и build_map_tiles.py: OpenFreeMap
Bright + Google-подобная палитра, данные © OpenStreetMap contributors (ODbL 1.0),
headless Edge/Chrome через MapLibre GL JS.

ВАЖНО: полный регион «Сургут +250 км» на высоких зумах — это сотни тысяч
тайлов (гигабайты), их нельзя коммитить целиком. Скрипт позволяет собрать
нужные зумы/участки (по умолчанию z11 — весь регион, ~24 МБ WebP @2x) и
дополнять папку по мере необходимости. Приложение запрашивает только
видимые тайлы из диапазонов manifest.json и кэширует их.

Запуск:
  python scripts/build_region_pack.py                 # z11, @2x WebP, весь регион
  python scripts/build_region_pack.py --zooms 11,12
  python scripts/build_region_pack.py --scale 1       # PNG 256px (меньше по размеру кода, больше файлов)
  python scripts/build_region_pack.py --bbox 61.0,72.0,61.6,76.8   # только участок (south,west,north,east)

Требования: Pillow, requests, websockets; установленный Edge или Chrome;
интернет нужен только при сборке (тайлы затем лежат в map-region/).
"""

import argparse
import json
import math
import os
import sys
import time

from PIL import Image

from build_map_tiles import (
    CACHE_DIR,
    HD_QUALITY,
    MAPLIBRE_CSS_URL,
    MAPLIBRE_JS_URL,
    ROOT,
    TILE,
    Renderer,
    build_page,
    collect_chunks,
    download_file,
    fetch_style,
    find_browser,
    log,
    make_googlelike_style,
    render_with_retries,
    ws_connect,
)
from vector_tile_proxy import TileProxy

MAP_META_PATH = os.path.join(ROOT, 'www', 'assets', 'map', 'map-meta.json')
REGION_DIR = os.path.join(ROOT, 'map-region')
TILES_OUT = os.path.join(REGION_DIR, 'tiles')
MANIFEST_OUT = os.path.join(REGION_DIR, 'manifest.json')


def lon_to_tile_x(lon, z):
    n = 1 << z
    return int(math.floor(((lon + 180.0) / 360.0) * n))


def lat_to_tile_y(lat, z):
    n = 1 << z
    lat = max(-85.05112878, min(85.05112878, lat))
    rad = math.radians(lat)
    return int(math.floor((1.0 - math.log(math.tan(rad) + 1.0 / math.cos(rad)) / math.pi) / 2.0 * n))


def tile_range_for_bbox(bbox, z):
    n = 1 << z
    x_min = max(0, min(n - 1, lon_to_tile_x(bbox['west'], z)))
    x_max = max(0, min(n - 1, lon_to_tile_x(bbox['east'], z) - 1))
    y_min = max(0, min(n - 1, lat_to_tile_y(bbox['north'], z)))
    y_max = max(0, min(n - 1, lat_to_tile_y(bbox['south'], z) - 1))
    if x_max < x_min:
        x_max = x_min
    if y_max < y_min:
        y_max = y_min
    return {'xMin': x_min, 'xMax': x_max, 'yMin': y_min, 'yMax': y_max}


def scan_ranges(ext):
    ranges = {}
    if not os.path.isdir(TILES_OUT):
        return ranges
    for z_name in sorted(os.listdir(TILES_OUT), key=lambda s: (not s.isdigit(), int(s) if s.isdigit() else 0)):
        z_dir = os.path.join(TILES_OUT, z_name)
        if not os.path.isdir(z_dir) or not z_name.isdigit():
            continue
        xs = []
        ys = []
        for x_name in os.listdir(z_dir):
            x_dir = os.path.join(z_dir, x_name)
            if not os.path.isdir(x_dir) or not x_name.isdigit():
                continue
            for f in os.listdir(x_dir):
                stem, dot, fext = f.rpartition('.')
                if dot and fext.lower() == ext and stem.isdigit():
                    xs.append(int(x_name))
                    ys.append(int(stem))
        if xs and ys:
            ranges[z_name] = {
                'xMin': min(xs), 'xMax': max(xs),
                'yMin': min(ys), 'yMax': max(ys),
            }
    return ranges


def chunk_complete(chunk, scale):
    ext = 'webp' if scale > 1 else 'png'
    for x in range(chunk['x0'], chunk['x1'] + 1):
        for y in range(chunk['y0'], chunk['y1'] + 1):
            p = os.path.join(TILES_OUT, str(chunk['z']), str(x), f'{y}.{ext}')
            if not os.path.exists(p) or os.path.getsize(p) < 60:
                return False
    return True


def save_tile(img, path, scale):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if scale <= 1:
        img.save(path, 'PNG', optimize=True)
    else:
        img.save(path, 'WEBP', quality=HD_QUALITY, method=4)


def main():
    parser = argparse.ArgumentParser(description='Сборка пакета map-region/ для загрузки из GitHub')
    parser.add_argument('--zooms', default='11', help='зумы через запятую (по умолчанию 11)')
    parser.add_argument('--scale', type=int, choices=[1, 2], default=2,
                        help='2 = 512px WebP @2x (по умолчанию), 1 = 256px PNG')
    parser.add_argument('--bbox', default='', help='необязательно: south,west,north,east')
    parser.add_argument('--force', action='store_true', help='перерисовать даже готовые чанки')
    args = parser.parse_args()

    try:
        zooms = [int(z.strip()) for z in args.zooms.split(',') if z.strip()]
    except ValueError:
        raise SystemExit(f'Некорректный список зумов: {args.zooms}')
    if not zooms:
        raise SystemExit('Не заданы зумы')

    with open(MAP_META_PATH, encoding='utf-8') as f:
        meta = json.load(f)
    cov = meta['coverage']
    bbox = {
        'south': float(cov['south_lat']), 'north': float(cov['north_lat']),
        'west': float(cov['west_lon']), 'east': float(cov['east_lon']),
    }
    if args.bbox.strip():
        try:
            s, w, n, e = [float(v.strip()) for v in args.bbox.split(',')]
            bbox = {'south': s, 'west': w, 'north': n, 'east': e}
        except Exception:
            raise SystemExit('bbox должен быть в формате south,west,north,east')

    if ws_connect is None:
        raise SystemExit('Не установлен пакет websockets: pip install websockets')

    os.makedirs(CACHE_DIR, exist_ok=True)
    os.makedirs(TILES_OUT, exist_ok=True)

    style_cfg = {}
    for z in zooms:
        r = tile_range_for_bbox(bbox, z)
        style_cfg[z] = {
            **r, 'chunk_tiles': 8 if args.scale > 1 else 10,
        }
    chunks = collect_chunks(style_cfg, 'region', max_step=8 if args.scale > 1 else None)
    total_tiles = sum(c['tiles'] for c in chunks)
    log(f'map-region: зумы {zooms}, bbox {bbox}, {len(chunks)} чанков, {total_tiles} тайлов, @{args.scale}x')

    style = make_googlelike_style(fetch_style())
    proxy = TileProxy(style, os.path.join(CACHE_DIR, 'tile-proxy-cache'), concurrency=4, retries=5)
    proxy.start()
    style = proxy.rewrite_style(style)
    log(f'Локальный кэширующий прокси тайлов: 127.0.0.1:{proxy.port} (кэш {os.path.join(CACHE_DIR, "tile-proxy-cache")})')
    maplibre_js = os.path.join(CACHE_DIR, 'maplibre-gl.js')
    maplibre_css = os.path.join(CACHE_DIR, 'maplibre-gl.css')
    download_file(MAPLIBRE_JS_URL, maplibre_js, min_size=200000)
    download_file(MAPLIBRE_CSS_URL, maplibre_css, min_size=10000)
    page_path = os.path.join(CACHE_DIR, 'render-page.html')
    build_page(style, maplibre_js, maplibre_css, page_path)
    edge_path = find_browser()
    log(f'Браузер для рендера: {edge_path}')
    renderer = Renderer(edge_path, page_path, scale=args.scale)
    ext = 'webp' if args.scale > 1 else 'png'
    tile_px = TILE * args.scale
    done_tiles = 0
    try:
        renderer.start()
        t0 = time.time()
        for idx, chunk in enumerate(chunks, 1):
            if not args.force and chunk_complete(chunk, args.scale):
                done_tiles += chunk['tiles']
                log(f"  [{idx}/{len(chunks)}] z{chunk['z']} x={chunk['x0']}..{chunk['x1']} y={chunk['y0']}..{chunk['y1']} — уже готово")
                continue
            img = render_with_retries(renderer, chunk, attempt_limit=4)
            for x in range(chunk['x0'], chunk['x1'] + 1):
                for y in range(chunk['y0'], chunk['y1'] + 1):
                    tile_img = img.crop((
                        (x - chunk['x0']) * tile_px,
                        (y - chunk['y0']) * tile_px,
                        (x - chunk['x0'] + 1) * tile_px,
                        (y - chunk['y0'] + 1) * tile_px,
                    ))
                    out = os.path.join(TILES_OUT, str(chunk['z']), str(x), f'{y}.{ext}')
                    save_tile(tile_img, out, args.scale)
                    done_tiles += 1
            log(f"  [{idx}/{len(chunks)}] z{chunk['z']} x={chunk['x0']}..{chunk['x1']} y={chunk['y0']}..{chunk['y1']} — тайлов {done_tiles}/{total_tiles} ({time.time() - t0:.0f} c)")
    finally:
        renderer.close()
        log(f'Прокси тайлов: попаданий в кэш {proxy.hits}, загружено {proxy.misses}')
        proxy.stop()

    ranges = scan_ranges(ext)
    # Проверяем полноту диапазонов и считаем размер
    total_bytes = 0
    total_files = 0
    for z, r in ranges.items():
        missing = 0
        for x in range(r['xMin'], r['xMax'] + 1):
            for y in range(r['yMin'], r['yMax'] + 1):
                p = os.path.join(TILES_OUT, z, str(x), f'{y}.{ext}')
                if os.path.exists(p):
                    total_files += 1
                    total_bytes += os.path.getsize(p)
                else:
                    missing += 1
        if missing:
            log(f'ВНИМАНИЕ: z{z} неполный диапазон, отсутствует {missing} тайлов')
    zoom_nums = sorted(int(z) for z in ranges)
    manifest = {
        'version': '1.0.' + time.strftime('%Y%m%d%H%M', time.gmtime()),
        'id': 'surgut-250km-region',
        'title': 'ХМАО-Югра, Сургут + 250 км — детальные тайлы региона',
        'format': ext,
        'tile_size_css': 256,
        'tile_px': tile_px,
        'tiles': [f'tiles/{{z}}/{{x}}/{{y}}.{ext}'],
        'ranges': ranges,
        'min_zoom': zoom_nums[0] if zoom_nums else 11,
        'max_zoom': zoom_nums[-1] if zoom_nums else 11,
        'coverage': {
            'north_lat': bbox['north'], 'south_lat': bbox['south'],
            'west_lon': bbox['west'], 'east_lon': bbox['east'],
        },
        'source': 'OpenFreeMap Bright + Google-подобная палитра (scripts/build_region_pack.py)',
        'attribution': '© OpenStreetMap contributors (ODbL 1.0)',
        'license': 'Open Database License (ODbL) 1.0',
        'generated': time.strftime('%Y-%m-%d', time.gmtime()),
        'tiles_count': total_files,
        'size_mb': round(total_bytes / 1048576.0, 2),
        'note': (
            'Пакет лежит отдельно от APK и подтягивается приложением из GitHub '
            '(raw.githubusercontent.com / jsDelivr) при наличии интернета с кэшированием '
            'на устройстве. Тайлы уже в Google-подобной палитре, перекраска не нужна. '
            'Тайлы Google Maps не используются.'
        ),
    }
    with open(MANIFEST_OUT, 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write('\n')
    log(f'Готово: {MANIFEST_OUT} — {total_files} тайлов, {manifest["size_mb"]} МБ')


if __name__ == '__main__':
    main()
