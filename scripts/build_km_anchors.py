#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Дополнение офлайн-базы км-столбов (www/data/road_offline.json):
  1. Уточнение реальных OSM-столбов, у которых не указаны ref/название
     дороги (по ближайшей автодороге из той же базы).
  2. Расчётные километровые привязки (derived_milestones) вдоль основных
     дорог региона. Берутся официальные протяжённости дорог из отношений
     OSM route=road (тег distance, источник — docs.cntd.ru) и геометрия этих
     же отношений; расстояние вдоль маршрута раскладывается в км-якоря
     (обычно через 10 км), по которым приложение интерполирует километр там,
     где реальных км-столбов в OSM нет.

Важно: derived_milestones — НЕ реальные столбы, а приближённые привязки
(погрешность порядка ±0.5–2 км, зависит от точности геометрии OSM и
официальной длины). В приложении они помечаются как расчётные.

Для маршрута 71-100К-10 (Сургут — Нижневартовск) привязка калибруется по
реальному OSM-столбу км 209: смещение подбирается так, чтобы расчётный
километр в точке столба совпадал с 209.

Запуск (после node scripts/build_road_data.js):
  python scripts/build_km_anchors.py
  python scripts/build_km_anchors.py --fresh   # заново скачать отношения

Требования: requests; интернет нужен только при сборке.
"""

import argparse
import heapq
import json
import math
import os
import sys
import tempfile
import time
from collections import defaultdict

try:
    import requests
except ImportError:  # pragma: no cover
    requests = None

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(ROOT, 'www', 'data', 'road_offline.json')
CACHE_DIR = os.path.join(tempfile.gettempdir(), 'gai-helper-km-anchors-cache')
CACHE_TTL_SEC = 24 * 60 * 60
USER_AGENT = 'GaiHelper/1.0 (offline km anchor builder; Python)'
OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
]
COORD_DECIMALS = 5

# Маршруты для расчётных км-привязок.
# start/end — ориентиры (широта, долгота), от которых ищется ближайший узел
# графа маршрута; для большинства маршрутов км 0 — в первом городе названия.
ROUTES = [
    {
        'relation': 3008473,
        'ref': '71-100К-10',
        'name': 'г. Сургут — г. Нижневартовск',
        'start': (61.25, 73.43),      # Сургут
        'end': (60.93, 76.60),        # Нижневартовск
        'step_km': 10,
        'max_gap_m': 1500,
        'calibration': {'lat': 61.01461, 'lon': 76.39453, 'km': 209},  # реальный столб OSM
    },
    {
        'relation': 3008472,
        'ref': '71-100К-18',
        'name': 'г. Сургут — г. Когалым — граница ХМАО-Югры',
        'start': (61.25, 73.43),      # Сургут
        'end': (63.05, 74.49),        # Когалым / граница округа
        'step_km': 10,
        'max_gap_m': 1500,
    },
    {
        'relation': 3009172,
        'ref': '71-100Н-2603',
        'name': 'г. Сургут — г. Лянтор',
        'start': (61.25, 73.43),      # Сургут
        'end': (61.63, 72.22),        # Лянтор
        'step_km': 10,
        'max_gap_m': 1500,
    },
    {
        'relation': 3008477,
        'ref': '71-100К-04',
        'name': 'г. Ханты-Мансийск — пгт. Талинка',
        'start': (61.00, 69.00),      # Ханты-Мансийск
        'end': (61.523, 66.353),      # Талинка
        'step_km': 10,
        'max_gap_m': 1500,
    },
    {
        'relation': 3008465,
        'ref': '71-100К-11',
        'name': 'Северный обход г. Сургута',
        'start': (61.30755, 73.14084),  # запад, от Р-404
        'end': (61.34568, 73.51532),    # восток, к 71-100К-10
        'step_km': 5,
        'max_gap_m': 1500,
    },
]


def log(msg):
    print(msg, flush=True)


def haversine(a, b):
    r = 6371008.8
    la1, lo1 = a
    la2, lo2 = b
    dlat = math.radians(la2 - la1)
    dlon = math.radians(lo2 - lo1)
    x = math.sin(dlat / 2) ** 2 + math.cos(math.radians(la1)) * math.cos(math.radians(la2)) * math.sin(dlon / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(x)))


def fetch_relations(ids, fresh=False):
    """Скачивает route-отношения с геометрией (кэш 24 ч)."""
    ids = sorted(set(ids))
    key = '_'.join(str(i) for i in ids)
    cache_file = os.path.join(CACHE_DIR, f'relations_{key}.json')
    if not fresh and os.path.exists(cache_file):
        if time.time() - os.path.getmtime(cache_file) <= CACHE_TTL_SEC:
            with open(cache_file, encoding='utf-8') as f:
                data = json.load(f)
            log(f'Геометрия отношений взята из кэша: {cache_file}')
            return data
    if requests is None:
        raise SystemExit('Не установлен пакет requests: pip install requests')
    os.makedirs(CACHE_DIR, exist_ok=True)
    query = '[out:json][timeout:180];(' + ''.join(f'relation({i});' for i in ids) + ');out geom;'
    last_err = None
    for endpoint in OVERPASS_ENDPOINTS:
        for attempt in range(3):
            try:
                log(f'Запрос Overpass: {endpoint} (попытка {attempt + 1})...')
                r = requests.post(endpoint, data={'data': query}, headers={'User-Agent': USER_AGENT}, timeout=(15, 200))
                if r.status_code != 200:
                    raise RuntimeError(f'HTTP {r.status_code}: {r.text[:160]}')
                data = r.json()
                with open(cache_file, 'w', encoding='utf-8') as f:
                    json.dump(data, f, ensure_ascii=False)
                return data
            except Exception as err:  # noqa: BLE001
                last_err = err
                time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f'Overpass недоступен: {last_err}')


# ---------------------------------------------------------------------------
# Граф маршрута из членов отношения
# ---------------------------------------------------------------------------
def build_graph(rel):
    seen = set()
    edges = []
    for m in rel.get('members', []):
        if m.get('type') != 'way' or not m.get('geometry'):
            continue
        if m['ref'] in seen:
            continue
        seen.add(m['ref'])
        pts = [(p['lat'], p['lon']) for p in m['geometry'] if p and 'lat' in p and 'lon' in p]
        if len(pts) < 2:
            continue
        length = sum(haversine(a, b) for a, b in zip(pts, pts[1:]))
        key = lambda p: (round(p[0], COORD_DECIMALS), round(p[1], COORD_DECIMALS))
        edges.append((key(pts[0]), key(pts[-1]), length, pts))
    adj = defaultdict(list)
    for i, (u, v, w, _) in enumerate(edges):
        adj[u].append((v, w, i, False))
        adj[v].append((u, w, i, True))
    return edges, adj


def bridge_components(adj, max_gap_m):
    """Соединяет близкие (<= max_gap_m) компоненты графа короткими рёбрами."""
    comp = {}
    members = defaultdict(list)
    cid = 0
    for n in list(adj.keys()):
        if n in comp:
            continue
        stack = [n]
        comp[n] = cid
        while stack:
            u = stack.pop()
            members[cid].append(u)
            for v, *_ in adj[u]:
                if v not in comp:
                    comp[v] = cid
                    stack.append(v)
        cid += 1
    for a in list(members):
        for b in list(members):
            if a >= b:
                continue
            best = min(((haversine(p, q), p, q) for p in members[a] for q in members[b]), key=lambda x: x[0])
            if best[0] <= max_gap_m:
                d, p, q = best
                adj[p].append((q, d, -1, False))
                adj[q].append((p, d, -1, True))


def nearest_node(nodes, target):
    return min(nodes, key=lambda p: haversine(p, target))


def dijkstra(adj, src, dst):
    dist = {src: 0.0}
    prev = {}
    pq = [(0.0, src)]
    while pq:
        d, u = heapq.heappop(pq)
        if d > dist.get(u, 1e30):
            continue
        if u == dst:
            break
        for v, w, ei, rev in adj.get(u, []):
            nd = d + w
            if nd < dist.get(v, 1e30):
                dist[v] = nd
                prev[v] = (u, ei, rev)
                heapq.heappush(pq, (nd, v))
    if dst not in dist:
        return None, None
    path = []
    cur = dst
    while cur != src:
        u, ei, rev = prev[cur]
        path.append((u, cur, ei, rev))
        cur = u
    path.reverse()
    return dist[dst], path


def build_route_polyline(rel, route):
    edges, adj = build_graph(rel)
    if not adj:
        raise RuntimeError('в отношении нет пригодной геометрии')
    bridge_components(adj, route['max_gap_m'])
    nodes = list(adj.keys())
    src = nearest_node(nodes, route['start'])
    dst = nearest_node(nodes, route['end'])
    dist, path = dijkstra(adj, src, dst)
    if not path:
        raise RuntimeError('начало и конец маршрута не соединяются')
    pts = [src]
    cum = [0.0]
    total = 0.0
    for u, v, ei, rev in path:
        if ei == -1:
            g = [u, v]
        else:
            _, _, _, g0 = edges[ei]
            g = list(reversed(g0)) if rev else list(g0)
        for p in g[1:]:
            total += haversine(pts[-1], p)
            pts.append(p)
            cum.append(total)
    return pts, cum


def nearest_on_polyline(pts, cum, lat, lon):
    """Возвращает (расстояние до линии в метрах, путь вдоль линии в км)."""
    best_d = 1e30
    best_s = 0.0
    for i in range(len(pts) - 1):
        a = pts[i]
        b = pts[i + 1]
        lat0 = (a[0] + b[0]) / 2
        kx = 111320 * math.cos(math.radians(lat0))
        ky = 110540
        ax = (a[1] - lon) * kx
        ay = (a[0] - lat) * ky
        bx = (b[1] - lon) * kx
        by = (b[0] - lat) * ky
        dx = bx - ax
        dy = by - ay
        l2 = dx * dx + dy * dy
        t = 0.0 if l2 < 1e-9 else max(0.0, min(1.0, -(ax * dx + ay * dy) / l2))
        d = math.hypot(ax + t * dx, ay + t * dy)
        if d < best_d:
            best_d = d
            best_s = (cum[i] + t * (cum[i + 1] - cum[i])) / 1000.0
    return best_d, best_s


def point_at(pts, cum, s_km):
    target = max(0.0, min(cum[-1], s_km * 1000.0))
    lo, hi = 0, len(cum) - 1
    while lo + 1 < hi:
        mid = (lo + hi) // 2
        if cum[mid] <= target:
            lo = mid
        else:
            hi = mid
    i = lo
    seg = cum[i + 1] - cum[i]
    t = 0.0 if seg <= 0 else (target - cum[i]) / seg
    a, b = pts[i], pts[i + 1]
    return (round(a[0] + t * (b[0] - a[0]), COORD_DECIMALS),
            round(a[1] + t * (b[1] - a[1]), COORD_DECIMALS))


def parse_official_km(text):
    if not text:
        return None
    m = __import__('re').search(r'(\d+(?:[.,]\d+)?)', str(text))
    if not m:
        return None
    return float(m.group(1).replace(',', '.'))


# ---------------------------------------------------------------------------
# Работа со словарями road_offline.json
# ---------------------------------------------------------------------------
def add_to_dict(values, value):
    s = str(value).strip()
    if not s:
        return -1
    if s in values:
        return values.index(s)
    values.append(s)
    return len(values) - 1


def point_to_polyline_m(lat, lon, flat):
    kx = 111320 * math.cos(math.radians(lat))
    ky = 110540
    best = 1e30
    for i in range(0, len(flat) - 2, 2):
        ax = (flat[i + 1] - lon) * kx
        ay = (flat[i] - lat) * ky
        bx = (flat[i + 3] - lon) * kx
        by = (flat[i + 2] - lat) * ky
        dx = bx - ax
        dy = by - ay
        l2 = dx * dx + dy * dy
        t = 0.0 if l2 < 1e-9 else max(0.0, min(1.0, -(ax * dx + ay * dy) / l2))
        best = min(best, math.hypot(ax + t * dx, ay + t * dy))
    return best


def nearest_db_road(data, lat, lon, max_m=150.0):
    best = None
    for r in data['roads']:
        ref_id, name_id, _hw_id, flat = r
        if len(flat) < 4:
            continue
        # быстрый bbox-фильтр
        if not (min(flat[0::2]) - 0.002 <= lat <= max(flat[0::2]) + 0.002
                and min(flat[1::2]) - 0.004 <= lon <= max(flat[1::2]) + 0.004):
            continue
        d = point_to_polyline_m(lat, lon, flat)
        if d <= max_m and (best is None or d < best[0]):
            best = (d, ref_id, name_id)
    return best


def main():
    parser = argparse.ArgumentParser(description='Расчётные км-привязки и уточнение км-столбов для road_offline.json')
    parser.add_argument('--fresh', action='store_true', help='заново запросить отношения в Overpass')
    args = parser.parse_args()

    with open(DB_PATH, encoding='utf-8') as f:
        data = json.load(f)

    refs = data.setdefault('refs', [])
    names = data.setdefault('names', [])
    metadata = data.setdefault('meta', {})
    counts = metadata.setdefault('counts', {})

    display_name_by_ref = {r['ref']: r['name'] for r in ROUTES}

    # 1. Уточняем реальные OSM-столбы: если ref/название не указаны — берём
    #    ближайшую дорогу из локальной базы (в пределах 150 м).
    enriched = 0
    for ms in data.get('milestones', []):
        lat, lon, km, ref_id, name_id = ms[:5]
        if ref_id >= 0 and name_id >= 0:
            continue
        road = nearest_db_road(data, lat, lon)
        if not road:
            continue
        _d, road_ref_id, road_name_id = road
        road_ref = refs[road_ref_id] if 0 <= road_ref_id < len(refs) else ''
        if ref_id < 0 and road_ref_id >= 0:
            ref_id = road_ref_id
            enriched += 1
        if name_id < 0:
            if road_ref in display_name_by_ref:
                name_id = add_to_dict(names, display_name_by_ref[road_ref])
                enriched += 1
            elif road_name_id >= 0:
                # Название из OSM ("Югра" и т.п.) без кавычек-мусора не навязываем:
                # для Р-404 и других дорог работает штатный alias в приложении.
                pass
        ms[3] = ref_id
        ms[4] = name_id

    # 2. Расчётные км-привязки по отношениям OSM.
    rel_data = fetch_relations([r['relation'] for r in ROUTES], fresh=args.fresh)
    rel_by_id = {int(e['id']): e for e in rel_data.get('elements', [])}

    derived = []
    routes_meta = []
    for route in ROUTES:
        rel = rel_by_id.get(route['relation'])
        if not rel:
            log(f"Пропуск {route['ref']}: отношение {route['relation']} не найдено")
            continue
        tags = rel.get('tags', {})
        official = parse_official_km(tags.get('distance'))
        if not official:
            log(f"Пропуск {route['ref']}: в отношении нет тега distance")
            continue
        try:
            pts, cum = build_route_polyline(rel, route)
        except Exception as err:  # noqa: BLE001
            log(f"Пропуск {route['ref']}: {err}")
            continue
        calc_km = cum[-1] / 1000.0
        if not calc_km:
            continue
        # Если геометрия сильно расходится с официальной длиной — не рискуем.
        if abs(calc_km - official) / official > 0.05:
            log(f"Пропуск {route['ref']}: длина по геометрии {calc_km:.1f} км расходится с официальной {official:.1f} км (>5%)")
            continue

        calibration = route.get('calibration')
        if calibration:
            off_m, s_ref = nearest_on_polyline(pts, cum, calibration['lat'], calibration['lon'])
            if off_m > 100:
                log(f"Пропуск {route['ref']}: контрольный столб не на линии маршрута ({off_m:.0f} м)")
                continue
            offset = calibration['km'] - s_ref
            km_at_start = offset             # км в начале линии (s=0)
            km_at_end = offset + calc_km     # км в конце линии
            limit_km = min(official, km_at_end)
            def s_of_km(km):
                return km - offset
            calibrated = True
            cal_info = {
                'milestone_km': calibration['km'],
                'milestone_path_km': round(s_ref, 2),
                'offset_km': round(offset, 2),
            }
        else:
            scale = official / calc_km
            km_at_start = 0.0
            km_at_end = official
            limit_km = official
            def s_of_km(km):
                return km / scale
            calibrated = False
            cal_info = None

        step = route['step_km']
        ref_id = add_to_dict(refs, route['ref'])
        name_id = add_to_dict(names, route['name'])
        first_km = int(math.ceil((km_at_start - 1e-9) / step) * step)
        last_km = int(math.floor((limit_km + 1e-9) / step) * step)
        route_anchors = []
        for km in range(first_km, last_km + 1, step):
            s_km = s_of_km(km)
            if s_km < -1e-6 or s_km > calc_km + 1e-6:
                continue
            lat, lon = point_at(pts, cum, max(0.0, s_km))
            derived.append([lat, lon, km, ref_id, name_id])
            route_anchors.append(km)

        if not route_anchors:
            continue
        route_info = {
            'relation': route['relation'],
            'ref': route['ref'],
            'name': route['name'],
            'official_distance_km': official,
            'geometry_length_km': round(calc_km, 2),
            'anchors': len(route_anchors),
            'km_from': route_anchors[0],
            'km_to': route_anchors[-1],
            'step_km': step,
            'calibrated_by_milestone': calibrated,
        }
        if cal_info:
            route_info['calibration'] = cal_info
        routes_meta.append(route_info)
        log(f"{route['ref']} ({route['name']}): официально {official:.1f} км, по геометрии {calc_km:.1f} км, якорей {len(route_anchors)} (км {route_anchors[0]}..{route_anchors[-1]})" + (f", калибровка {cal_info}" if cal_info else ''))

    data['derived_milestones'] = derived
    metadata['counts']['derived_milestones'] = len(derived)
    metadata['derived_routes'] = routes_meta
    metadata['format'] = ('milestones: [lat, lon, km|null, refId, roadNameId]; '
                          'derived_milestones: то же для расчётных км-привязок; '
                          'roads: [refId, nameId, highwayId, [lat,lon,...]]; -1 = пусто')
    base_note = metadata.get('note', '')
    extra = (' Реальные км-столбы OSM дополнены номером/названием дороги по ближайшей автодороге. '
             'derived_milestones — расчётные км-привязки по официальной протяжённости дорог (тег distance отношений OSM) '
             'и геометрии маршрутов, шаг 5–10 км; это не настоящие столбы, погрешность порядка ±0.5–2 км.')
    if 'derived_milestones' not in base_note:
        metadata['note'] = (base_note + extra).strip()

    with open(DB_PATH, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, separators=(',', ':'))

    size_kb = os.path.getsize(DB_PATH) / 1024
    log(f'Уточнено реальных столбов: {enriched}')
    log(f'Добавлено расчётных км-привязок: {len(derived)} на {len(routes_meta)} маршрутах')
    log(f'Записано: {DB_PATH} ({size_kb:.1f} КБ)')


if __name__ == '__main__':
    main()
