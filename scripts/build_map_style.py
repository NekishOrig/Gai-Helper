#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Собирает офлайн-стиль OpenFreeMap Bright (Google-подобная палитра, русские
подписи без дублирования) и кладёт MapLibre GL JS в www/assets/vendor/maplibre.

Стиль используется веб- и нативной картой (WebView) для векторного рендера
OpenFreeMap в рантайме: весь мир, все зумы, чёткие подписи на русском.
"""
import json
import os
import shutil

from build_map_tiles import (
    CACHE_DIR,
    MAPLIBRE_CSS_URL,
    MAPLIBRE_JS_URL,
    ROOT,
    download_file,
    fetch_style,
    make_googlelike_style,
)

MAP_DIR = os.path.join(ROOT, 'www', 'assets', 'map')
VENDOR_DIR = os.path.join(ROOT, 'www', 'assets', 'vendor', 'maplibre')
STYLE_OUT = os.path.join(MAP_DIR, 'style-bright-ru.json')


def main():
    os.makedirs(CACHE_DIR, exist_ok=True)
    os.makedirs(MAP_DIR, exist_ok=True)
    os.makedirs(VENDOR_DIR, exist_ok=True)

    style = make_googlelike_style(fetch_style())
    with open(STYLE_OUT, 'w', encoding='utf-8') as f:
        json.dump(style, f, ensure_ascii=False, separators=(',', ':'))
    print(f'style: {STYLE_OUT} ({os.path.getsize(STYLE_OUT)} bytes)')

    js_cache = os.path.join(CACHE_DIR, 'maplibre-gl.js')
    css_cache = os.path.join(CACHE_DIR, 'maplibre-gl.css')
    download_file(MAPLIBRE_JS_URL, js_cache, min_size=200000)
    download_file(MAPLIBRE_CSS_URL, css_cache, min_size=10000)
    shutil.copyfile(js_cache, os.path.join(VENDOR_DIR, 'maplibre-gl.js'))
    shutil.copyfile(css_cache, os.path.join(VENDOR_DIR, 'maplibre-gl.css'))
    print('maplibre: www/assets/vendor/maplibre')


if __name__ == '__main__':
    main()
