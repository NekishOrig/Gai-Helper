#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Построение км-трасс (километража) для ВСЕХ автодорог офлайн-базы
www/data/road_offline.json и расчёт положения «на каком км я нахожусь».

Что делает скрипт:
  1. Забирает из OpenStreetMap (Overpass API) все отношения route=road в
     пределах карты (bbox из www/assets/map/map-meta.json) с геометрией.
  2. Для каждого отношения определяет НАЧАЛО км-трассы (км 0) и направление:
       - из названия отношения «A — B» (первый населённый пункт = начало);
       - для подъездов «подъезд к …» километр 0 — примыкание к основной
         дороге (конец, наиболее удалённый от целевого населённого пункта);
       - для обходов/мостов/развязок — по порядку членов отношения или
         явной конфигурации;
       - для Р-404 «Тюмень — Тобольск — Ханты-Мансийск» и других дорог,
         выходящих за рамку карты, геометрия отношения полная, поэтому
         км 0 — в первом городе названия (Тюмень), а в базе хранится
         обрезанный по рамке карты участок с правильными номерами км
         (например, км 941–945 у Ханты-Мансийска).
  3. Калибрует км-шкалу:
       - по реальным км-столбам OSM (highway=milestone|kilometer) с тем же ref:
         смещение подбирается так, чтобы расчётный км совпал со столбом;
       - иначе по официальной протяжённости (тег distance отношения);
       - иначе по длине геометрии OSM.
     Направление и начало трассы определяются по названию/населённым пунктам
     (scripts/data/settlements.json, © OpenStreetMap contributors, ODbL).
  4. Для дорог, не попавших в отношения route=road (например, часть
     региональных/межмуниципальных дорог), строит км-трассу из линейных
     сегментов roads по ref/названию: склеивает сегменты в цепочку,
     определяет начало по названию «A — B» или по ближайшему городу/пгт и
     считает км от начала. Это эвристика (confidence=geometry_heuristic).
  5. Пишет в www/data/road_offline.json:
       routes: [{id, ref, name, origin, destination, origin_reason, source,
                 confidence, length_km, km_from, km_to, parts:[{km_start,
                 km_end, pts:[lat,lon,...]}]}]
       derived_milestones: км-якоря (шаг 2–10 км) по всем трассам для
                 совместимости со старым интерполятором.
     Геометрия трасс обрезается по bbox карты и упрощается (~25 м), чтобы
     не раздувать офлайн-базу.

Важно:
  - routes — расчётная км-трасса, а НЕ реальные км-столбы. Погрешность
    зависит от точности геометрии OSM и официальной длины (±0.5–2 км, у
    эвристических дорог без отношения может быть больше).
  - Для движения в обратном направлении километр остаётся официальным
    километром дороги (от начала трассы), направление указано в
    origin/destination. Приложение показывает «от {origin}».

Запуск:
  python scripts/build_km_routes.py
  python scripts/build_km_routes.py --fresh     # заново скачать Overpass
  python scripts/build_km_routes.py --include-streets  # включить улицы

Требования: requests; интернет нужен только при сборке (кэш 24 ч в temp).
"""

import argparse
import heapq
import json
import math
import os
import re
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
MAP_META_PATH = os.path.join(ROOT, 'www', 'assets', 'map', 'map-meta.json')
SETTLEMENTS_PATH = os.path.join(ROOT, 'scripts', 'data', 'settlements.json')
CACHE_DIR = os.path.join(tempfile.gettempdir(), 'gai-helper-km-routes-cache')
CACHE_TTL_SEC = 24 * 60 * 60
USER_AGENT = 'GaiHelper/1.0 (offline km routes builder; Python)'
OVERPASS_ENDPOINTS = [
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass-api.de/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
]
COORD_DECIMALS = 5
SIMPLIFY_TOLERANCE_M = 25.0
BRIDGE_MAX_GAP_M = 1500.0
BRIDGE_RETRY_GAP_M = 6000.0
CALIBRATION_MAX_OFFSET_M = 200.0
CALIBRATION_MAX_RESIDUAL_KM = 3.0

# Населённые пункты за пределами bbox карты, встречающиеся в названиях дорог.
EXTERNAL_PLACES = [
    [57.1522, 65.5272, 'Тюмень', 'city'],
    [58.1981, 68.2543, 'Тобольск', 'city'],
    [61.5230, 66.3530, 'Талинка', 'town'],
    [65.5330, 72.5167, 'Надым', 'city'],
    [66.5299, 66.6136, 'Салехард', 'city'],
    [64.3078, 70.2196, 'Уренгой', 'town'],
    [60.7328, 77.6008, 'Стрежевой', 'town'],
    [62.0350, 74.0000, 'Нижнесортымский', 'village'],
    [65.2833, 73.3833, 'Губкинский', 'city'],
    [63.7333, 75.5500, 'Муравленко', 'city'],
    [56.8587, 60.6143, 'Екатеринбург', 'city'],
]

# Явно заданные начала/концы для отношений, где направление км-трассы
# известно из официальных данных (перенесено из build_km_anchors.py).
KNOWN_RELATIONS = {
    3008473: {
        'ref': '71-100К-10', 'name': 'г. Сургут — г. Нижневартовск',
        'origin': 'Сургут', 'destination': 'Нижневартовск',
        'start': (61.25, 73.43), 'end': (60.93, 76.60),
        'step_km': 10,
        'calibration': {'lat': 61.01461, 'lon': 76.39453, 'km': 209},
    },
    3008472: {
        'ref': '71-100К-18', 'name': 'г. Сургут — г. Когалым — граница ХМАО-Югры',
        'origin': 'Сургут', 'destination': 'граница ХМАО-Югры',
        'start': (61.25, 73.43), 'end': (63.05, 74.49),
        'step_km': 10,
    },
    3009172: {
        'ref': '71-100Н-2603', 'name': 'г. Сургут — г. Лянтор',
        'origin': 'Сургут', 'destination': 'Лянтор',
        'start': (61.25, 73.43), 'end': (61.63, 72.22),
        'step_km': 10,
    },
    3008477: {
        'ref': '71-100К-04', 'name': 'г. Ханты-Мансийск — пгт. Талинка',
        'origin': 'Ханты-Мансийск', 'destination': 'Талинка',
        'start': (61.00, 69.00), 'end': (61.523, 66.353),
        'step_km': 10,
    },
    3008465: {
        'ref': '71-100К-11', 'name': 'Северный обход г. Сургута',
        'origin': 'Сургут (запад, Р-404)', 'destination': 'Сургут (восток, 71-100К-10)',
        'start': (61.30755, 73.14084), 'end': (61.34568, 73.51532),
        'step_km': 5,
    },
}

STREET_NAME_RE = re.compile(
    r'^(улица|ул\.|проспект|пр-т|пр-кт|переулок|пер\.|бульвар|б-р|площадь|пл\.|'
    r'проезд|проход|набережная|наб\.|микрорайон|мкр\.?|квартал|аллея|тупик)(\s|$)',
    re.I,
)
INTERCITY_NAME_RE = re.compile(
    r'(тракт|шоссе|дорога|подъезд|обход|объезд|развязка|мост|автозимник|—|–|\s-\s)',
    re.I,
)
LOCAL_STREET_WORD_RE = re.compile(
    r'(улица|ул\.|проспект|пр-т|пр-кт|переулок|пер\.|бульвар|б-р|площадь|пл\.|'
    r'проезд|проход|набережная|наб\.|микрорайон|мкр\.?|квартал|аллея|тупик|'
    r'линия|заезд|дачи|снт|промзона|днс)\b',
    re.I,
)
ACCESS_RE = re.compile(r'^\s*подъезд\b|подъезд к\b', re.I)
BYPASS_RE = re.compile(r'(обход|объезд|развязк|мост|мостов|эстакад|путепровод)', re.I)
ROAD_CLASSES_WITH_KM = {'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'road'}


def log(msg):
    print(msg, flush=True)


def haversine(a, b):
    r = 6371008.8
    la1, lo1 = a
    la2, lo2 = b
    dlat = math.radians(la2 - la1)
    dlon = math.radians(lo2 - lo1)
    x = (math.sin(dlat / 2) ** 2
         + math.cos(math.radians(la1)) * math.cos(math.radians(la2)) * math.sin(dlon / 2) ** 2)
    return 2 * r * math.asin(min(1.0, math.sqrt(x)))


def norm_text(s):
    return str(s or '').lower().replace('ё', 'е').strip()


def canonicalize_ref(ref):
    s = str(ref or '').strip()
    if not s:
        return ''
    table = {'A': 'А', 'B': 'В', 'C': 'С', 'E': 'Е', 'H': 'Н', 'K': 'К', 'M': 'М',
             'O': 'О', 'P': 'Р', 'R': 'Р', 'T': 'Т', 'X': 'Х', 'Y': 'У'}
    return ''.join(table.get(ch, ch) for ch in s)


def norm_ref(ref):
    return re.sub(r'[\s\-–—]', '', canonicalize_ref(ref).upper())


def parse_official_km(text):
    if not text:
        return None
    m = re.search(r'(\d+(?:[.,]\d+)?)', str(text))
    if not m:
        return None
    try:
        v = float(m.group(1).replace(',', '.'))
        return v if v > 0 else None
    except ValueError:
        return None


def parse_km_range_from_name(name):
    """«км 949+800 — км 952+979» -> (949.8, 952.979) если найдено два значения."""
    vals = []
    for m in re.finditer(r'км\s*(\d+)(?:\s*[+.,]\s*(\d{1,3}))?', name or '', re.I):
        whole = int(m.group(1))
        frac_raw = m.group(2) or ''
        frac = 0.0
        if frac_raw:
            frac = int(frac_raw) / (10 ** len(frac_raw))
        vals.append(whole + frac)
    if len(vals) >= 2 and vals[-1] > vals[0]:
        return vals[0], vals[-1]
    return None


def load_bbox():
    with open(MAP_META_PATH, encoding='utf-8') as f:
        meta = json.load(f)
    c = meta.get('coverage') or {}
    return {
        'south': float(c['south_lat']), 'north': float(c['north_lat']),
        'west': float(c['west_lon']), 'east': float(c['east_lon']),
    }


def load_settlements():
    places = []
    if os.path.exists(SETTLEMENTS_PATH):
        with open(SETTLEMENTS_PATH, encoding='utf-8') as f:
            for row in json.load(f):
                if len(row) >= 4:
                    places.append((float(row[0]), float(row[1]), str(row[2]), str(row[3])))
    seen = {(round(p[0], 4), round(p[1], 4), norm_text(p[2])) for p in places}
    for lat, lon, nm, kind in EXTERNAL_PLACES:
        key = (round(lat, 4), round(lon, 4), norm_text(nm))
        if key not in seen:
            places.append((lat, lon, nm, kind))
            seen.add(key)
    return places


def fetch_json_cache(name, query, fresh=False):
    os.makedirs(CACHE_DIR, exist_ok=True)
    cache_file = os.path.join(CACHE_DIR, f'{name}.json')
    if not fresh and os.path.exists(cache_file):
        if time.time() - os.path.getmtime(cache_file) <= CACHE_TTL_SEC:
            with open(cache_file, encoding='utf-8') as f:
                log(f'{name}: из кэша {cache_file}')
                return json.load(f)
    if requests is None:
        raise SystemExit('Не установлен пакет requests: pip install requests')
    last_err = None
    for endpoint in OVERPASS_ENDPOINTS:
        for attempt in range(3):
            try:
                log(f'{name}: запрос Overpass {endpoint} (попытка {attempt + 1})…')
                r = requests.post(endpoint, data={'data': query}, headers={'User-Agent': USER_AGENT}, timeout=(15, 240))
                if r.status_code != 200:
                    raise RuntimeError(f'HTTP {r.status_code}: {r.text[:160]}')
                data = r.json()
                with open(cache_file, 'w', encoding='utf-8') as f:
                    json.dump(data, f, ensure_ascii=False)
                return data
            except Exception as err:  # noqa: BLE001
                last_err = err
                log(f'{name}: ошибка — {err}')
                time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f'Overpass недоступен для {name}: {last_err}')


def fetch_relations(bbox, fresh=False):
    bbox_str = f"{bbox['south']},{bbox['west']},{bbox['north']},{bbox['east']}"
    query = f'[out:json][timeout:180];relation["route"="road"]({bbox_str});out geom;'
    return fetch_json_cache('relations_all', query, fresh=fresh)


# ---------------------------------------------------------------------------
# Геометрия и графы
# ---------------------------------------------------------------------------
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


def nearest_on_polyline(pts, cum, lat, lon):
    best_d = 1e30
    best_s = 0.0
    lat_ref = lat
    kx = 111320 * math.cos(math.radians(lat_ref))
    ky = 110540
    for i in range(len(pts) - 1):
        a = pts[i]
        b = pts[i + 1]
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


def point_to_segment_m(lat, lon, a, b):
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
    return math.hypot(ax + t * dx, ay + t * dy)


def simplify_indices(pts, tolerance_m=SIMPLIFY_TOLERANCE_M):
    """RDP по индексам (сохраняет исходные точки и их км)."""
    n = len(pts)
    if n <= 2:
        return list(range(n))
    keep = [False] * n
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        first, last = stack.pop()
        if last <= first + 1:
            continue
        max_d = -1.0
        max_i = -1
        a, b = pts[first], pts[last]
        for i in range(first + 1, last):
            d = point_to_segment_m(pts[i][0], pts[i][1], a, b)
            if d > max_d:
                max_d = d
                max_i = i
        if max_d > tolerance_m:
            keep[max_i] = True
            stack.append((first, max_i))
            stack.append((max_i, last))
    return [i for i, k in enumerate(keep) if k]


def build_relation_graph(rel):
    """Граф маршрута из way-членов отношения (дубли way отбрасываются)."""
    seen = set()
    edges = []
    for m in rel.get('members', []):
        if m.get('type') != 'way' or not m.get('geometry'):
            continue
        ref = m.get('ref')
        if ref in seen:
            continue
        seen.add(ref)
        pts = [(float(p['lat']), float(p['lon'])) for p in m['geometry']
               if p and 'lat' in p and 'lon' in p]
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


def components_of(adj):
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
    return comp, members


def bridge_components(adj, max_gap_m):
    """Соединяет близкие (<= max_gap_m) компоненты графа короткими рёбрами."""
    comp, members = components_of(adj)
    if len(members) <= 1:
        return
    # пространственный перебор пар узлов из разных компонент
    nodes = list(adj.keys())
    nodes.sort(key=lambda p: p[0])
    lat_win = max_gap_m / 110540.0
    best_pairs = {}
    j_start = 0
    for i, p in enumerate(nodes):
        while j_start < i and p[0] - nodes[j_start][0] > lat_win:
            j_start += 1
        cp = comp[p]
        for j in range(j_start, i + 1):
            if j == i:
                continue
            q = nodes[j]
            cq = comp[q]
            if cp == cq:
                continue
            d = haversine(p, q)
            if d > max_gap_m:
                continue
            key = (cp, cq) if cp < cq else (cq, cp)
            prev = best_pairs.get(key)
            if prev is None or d < prev[0]:
                if cp < cq:
                    best_pairs[key] = (d, p, q)
                else:
                    best_pairs[key] = (d, q, p)
    for (cp, cq), (d, p, q) in best_pairs.items():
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


def dijkstra_all(adj, src):
    dist = {src: 0.0}
    pq = [(0.0, src)]
    while pq:
        d, u = heapq.heappop(pq)
        if d > dist.get(u, 1e30):
            continue
        for v, w, ei, rev in adj.get(u, []):
            nd = d + w
            if nd < dist.get(v, 1e30):
                dist[v] = nd
                heapq.heappush(pq, (nd, v))
    return dist


def path_to_polyline(edges, path, src):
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


def relation_polyline(rel, route_cfg, places):
    """Возвращает (pts, cum, origin, destination, origin_reason) или None."""
    edges, adj = build_relation_graph(rel)
    if not adj:
        return None
    bridge_components(adj, BRIDGE_MAX_GAP_M)
    tags = rel.get('tags') or {}
    name = str(tags.get('name') or '').strip()
    explicit = route_cfg is not None
    origin_label = ''
    dest_label = ''
    origin_reason = ''

    def try_path(src, dst):
        if src is None or dst is None or src == dst:
            return None
        for gap in (BRIDGE_MAX_GAP_M, BRIDGE_RETRY_GAP_M):
            # пересобираем граф заново при повторной попытке
            e2, a2 = build_relation_graph(rel)
            bridge_components(a2, gap)
            dist, path = dijkstra(a2, src, dst)
            if path:
                pts, cum = path_to_polyline(e2, path, src)
                if cum[-1] > 20:
                    return pts, cum
        return None

    nodes = list(adj.keys())
    # 1. Явно заданные начало/конец (для известных трасс)
    if route_cfg and route_cfg.get('start') and route_cfg.get('end'):
        src = nearest_node(nodes, route_cfg['start'])
        dst = nearest_node(nodes, route_cfg['end'])
        res = try_path(src, dst)
        if res:
            return res[0], res[1], route_cfg.get('origin') or name, route_cfg.get('destination') or '', 'known_route'

    # 2. Разбор названия отношения «A — B» / «подъезд к …»
    parts = split_route_name(name)
    po = pd = None
    if len(parts) >= 2:
        po = find_place(parts[0], places)
        pd = find_place(parts[-1], places)
        if po:
            origin_label = po[2]
        if pd:
            dest_label = pd[2]
    else:
        pd = find_place(name, places)
        if pd:
            dest_label = pd[2]

    if po and pd:
        src = nearest_node(nodes, (po[0], po[1]))
        dst = nearest_node(nodes, (pd[0], pd[1]))
        res = try_path(src, dst)
        if res:
            return res[0], res[1], origin_label, dest_label, 'relation_name'

    if ACCESS_RE.search(name):
        target = pd or po
        if target:
            dst = nearest_node(nodes, (target[0], target[1]))
            dists = dijkstra_all(adj, dst)
            if dists:
                src = max(dists.keys(), key=lambda n: dists[n])
                res = try_path(src, dst)
                if res:
                    return res[0], res[1], 'примыкание', target[2], 'access_road_junction'
        # иначе — концы диаметра графа, начало дальше от цели
        diam = graph_diameter_path(rel, adj)
        if diam:
            pts, cum, a, b = diam
            if target:
                da = haversine(a, (target[0], target[1]))
                db = haversine(b, (target[0], target[1]))
                if db > da:
                    pts = list(reversed(pts)); cum = [cum[-1] - c for c in reversed(cum)]
                    a, b = b, a
            return pts, cum, 'примыкание', (target[2] if target else ''), 'access_road_diameter'

    # 3. Один населённый пункт в названии (обход, объездная, мост, подъезд)
    only = po or pd
    if only:
        diam = graph_diameter_path(rel, adj)
        if diam:
            pts, cum, a, b = diam
            if only is po:
                # начало — ближе к названному пункту
                if haversine(b, (only[0], only[1])) < haversine(a, (only[0], only[1])):
                    pts = list(reversed(pts)); cum = [cum[-1] - c for c in reversed(cum)]
                    a, b = b, a
            elif only is pd:
                # конец — ближе к названному пункту
                if haversine(a, (only[0], only[1])) < haversine(b, (only[0], only[1])):
                    pts = list(reversed(pts)); cum = [cum[-1] - c for c in reversed(cum)]
                    a, b = b, a
            origin_reason = 'relation_name_city' if not BYPASS_RE.search(name) else 'relation_bypass_order'
            return pts, cum, (origin_label or only[2]), (dest_label or ''), origin_reason

    # 4. Население не найдено — диаметр графа; ориентация по началу геометрии
    diam = graph_diameter_path(rel, adj)
    if diam:
        pts, cum, a, b = diam
        hint = relation_first_point(rel)
        if hint is not None and haversine(hint, b) < haversine(hint, a) - 50:
            pts = list(reversed(pts)); cum = [cum[-1] - c for c in reversed(cum)]
            a, b = b, a
        return pts, cum, origin_label or origin_text_guess(name), dest_label, 'relation_order_fallback'
    return None


def graph_diameter_path(rel, adj):
    """Приближённый диаметр графа (два прохода Дейкстры); возвращает (pts,cum,a,b)."""
    if not adj:
        return None
    nodes = list(adj.keys())
    start = nodes[0]
    d0 = dijkstra_all(adj, start)
    a = max(d0.keys(), key=lambda n: d0[n])
    d1 = dijkstra_all(adj, a)
    b = max(d1.keys(), key=lambda n: d1[n])
    if a == b:
        return None
    edges, a2 = build_relation_graph(rel)
    bridge_components(a2, BRIDGE_MAX_GAP_M)
    dist, path = dijkstra(a2, a, b)
    if not path:
        a2 = build_relation_graph(rel)[1]
        bridge_components(a2, BRIDGE_RETRY_GAP_M)
        dist, path = dijkstra(a2, a, b)
    if not path:
        return None
    pts, cum = path_to_polyline(edges, path, a)
    return pts, cum, a, b


def relation_first_point(rel):
    for m in rel.get('members', []):
        if m.get('type') == 'way' and m.get('geometry'):
            g = m['geometry']
            for p in g:
                if p and 'lat' in p and 'lon' in p:
                    return (float(p['lat']), float(p['lon']))
    return None


def split_route_name(name):
    s = str(name or '').strip().strip('"«» ')
    if not s:
        return []
    # «... на участке A — B» — берём часть после «на участке»
    s = re.sub(r'^.*?на участке\s+', '', s, flags=re.I)
    parts = [p.strip(' "«»') for p in re.split(r'\s+[—–]\s+', s) if p.strip(' "«»')]
    if len(parts) < 2:
        parts = [p.strip(' "«»') for p in re.split(r'\s+-\s+', s) if p.strip(' "«»')]
    return parts


def origin_text_guess(name):
    parts = split_route_name(name)
    if parts:
        return re.sub(r'^(г\.|пгт\.|п\.|пос\.|д\.|с\.|ст\.|автомобильная дорога|автодорога|автодорожный|мостовой переход|подъезд к)\s*', '', parts[0], flags=re.I).strip()
    return re.sub(r'^(г\.|пгт\.|п\.|пос\.|д\.|с\.|ст\.)\s*', '', name or '', flags=re.I).strip()


def find_place(text, places):
    t = norm_text(text)
    if not t:
        return None
    best = None
    for lat, lon, nm, kind in places:
        n = norm_text(nm)
        if len(n) < 3:
            continue
        idx = t.find(n)
        if idx < 0:
            continue
        # проверяем границы слова (кириллица/цифры)
        before = t[idx - 1] if idx > 0 else ' '
        after = t[idx + len(n)] if idx + len(n) < len(t) else ' '
        if (before.isalnum() or after.isalnum()):
            continue
        rank = {'city': 0, 'town': 1, 'village': 2, 'hamlet': 3}.get(kind, 4)
        cand = (rank, idx, -len(n), nm, lat, lon, kind)
        if best is None or cand < best:
            best = cand
    if not best:
        return None
    # возвращаем (lat, lon, name, kind)
    return (best[4], best[5], best[3], best[6])


# ---------------------------------------------------------------------------
# Обрезка полилинии по bbox и упрощение
# ---------------------------------------------------------------------------
def clip_segment_to_bbox(a, b, bbox):
    """Liang–Barsky: возвращает (t0, t1) или None для отрезка a->b."""
    lat0, lon0 = a
    lat1, lon1 = b
    dx = lon1 - lon0
    dy = lat1 - lat0
    t0, t1 = 0.0, 1.0
    for p, q in (
        (-dx, lon0 - bbox['west']),
        (dx, bbox['east'] - lon0),
        (-dy, lat0 - bbox['south']),
        (dy, bbox['north'] - lat0),
    ):
        if abs(p) < 1e-15:
            if q < 0:
                return None
            continue
        r = q / p
        if p < 0:
            if r > t1:
                return None
            if r > t0:
                t0 = r
        else:
            if r < t0:
                return None
            if r < t1:
                t1 = r
    if t0 > t1:
        return None
    return t0, t1


def clip_polyline(pts, kms, bbox, tolerance_m=SIMPLIFY_TOLERANCE_M):
    """Возвращает список частей [{km_start, km_end, pts:[(lat,lon),...]}] внутри bbox."""
    parts = []
    cur = []
    for i in range(len(pts) - 1):
        a, b = pts[i], pts[i + 1]
        ka, kb = kms[i], kms[i + 1]
        span = clip_segment_to_bbox(a, b, bbox)
        if not span:
            continue
        t0, t1 = span
        if t1 - t0 < 1e-9:
            continue
        pa = (a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0)
        pb = (a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1)
        k0 = ka + (kb - ka) * t0
        k1 = ka + (kb - ka) * t1
        seg = [(pa, k0)]
        if haversine(pa, pb) > 0.01:
            seg.append((pb, k1))
        if not seg:
            continue
        if cur and haversine(cur[-1][0], seg[0][0]) < 1.0:
            cur.extend(seg[1:])
        else:
            if cur:
                parts.append(cur)
            cur = seg
    if cur:
        parts.append(cur)

    out = []
    for part in parts:
        if len(part) < 2:
            continue
        pp = [p for p, _ in part]
        kk = [k for _, k in part]
        idx = simplify_indices(pp, tolerance_m)
        if len(idx) < 2:
            idx = [0, len(pp) - 1]
        spts = [pp[i] for i in idx]
        # округляем координаты
        flat = []
        prev = None
        sk = []
        for i, (la, lo) in zip(idx, spts):
            q = (round(la, COORD_DECIMALS), round(lo, COORD_DECIMALS))
            if prev == q:
                continue
            prev = q
            flat.extend([q[0], q[1]])
            sk.append(kk[i])
        if len(flat) < 4:
            continue
        out.append({
            'km_start': round(sk[0], 3),
            'km_end': round(sk[-1], 3),
            'pts': flat,
        })
    return out


# ---------------------------------------------------------------------------
# Трассы по отношениям
# ---------------------------------------------------------------------------
def compute_route_from_relation(rel, data, refs, names, places, bbox, ms_by_ref):
    tags = rel.get('tags') or {}
    rid = int(rel['id'])
    cfg = KNOWN_RELATIONS.get(rid)
    if cfg:
        ref = canonicalize_ref(cfg.get('ref') or tags.get('ref') or '')
        display_name = cfg.get('name') or str(tags.get('name') or '').strip()
    else:
        ref = canonicalize_ref(str(tags.get('ref') or '').split(';')[0].strip())
        display_name = str(tags.get('name') or '').strip()
    if not ref and not display_name:
        return None
    # Без ref берём только именованные дороги с протяжённостью/осмысленным названием
    if not ref and not tags.get('distance'):
        return None

    res = relation_polyline(rel, cfg, places)
    if not res:
        return None
    pts, cum, origin, destination, origin_reason = res
    calc_km = cum[-1] / 1000.0
    if calc_km < 0.05:
        return None
    official = parse_official_km(tags.get('distance'))

    # км-шкала: offset + s, либо s * scale
    offset = 0.0
    scale = 1.0
    confidence = 'geometry'
    calibrated = False

    calibration_points = []
    if cfg and cfg.get('calibration'):
        c = cfg['calibration']
        calibration_points.append((c['lat'], c['lon'], float(c['km'])))
    if ref:
        for ms in ms_by_ref.get(norm_ref(ref), []):
            if ms.get('km') is not None:
                calibration_points.append((ms['lat'], ms['lon'], float(ms['km'])))

    if calibration_points:
        deltas = []
        for lat, lon, km in calibration_points:
            off_m, s_ref = nearest_on_polyline(pts, cum, lat, lon)
            if off_m <= CALIBRATION_MAX_OFFSET_M:
                deltas.append(km - s_ref)
        if deltas:
            deltas.sort()
            med = deltas[len(deltas) // 2]
            if all(abs(d - med) <= CALIBRATION_MAX_RESIDUAL_KM for d in deltas):
                offset = med
                calibrated = True
                confidence = 'calibrated'
    if not calibrated:
        km_range = parse_km_range_from_name(display_name)
        if km_range and abs((km_range[1] - km_range[0]) - calc_km) / max(calc_km, 0.1) <= 0.2:
            offset = km_range[0]
            calibrated = True
            confidence = 'name_km_range'
        elif official:
            ratio = official / calc_km
            if 0.7 <= ratio <= 1.4:
                scale = ratio
                confidence = 'official_length'
            else:
                confidence = 'geometry'
    km_at_end = offset + calc_km * scale
    if not calibrated and official and confidence == 'official_length':
        km_at_end = official
    # нормализуем диапазон: от offset (обычно 0) до offset+...
    length_km = km_at_end - offset
    if length_km <= 0:
        return None

    def km_of_s(s_km):
        return offset + s_km * scale

    kms = [km_of_s(c / 1000.0) for c in cum]
    parts = clip_polyline(pts, kms, bbox)
    if not parts:
        return None

    ref_id = add_to_dict(refs, ref)
    name_id = add_to_dict(names, display_name)
    route = {
        'id': f'rel:{rid}',
        'ref': ref,
        'name': display_name,
        'origin': origin or '',
        'destination': destination or '',
        'origin_reason': origin_reason,
        'source': 'osm_relation',
        'confidence': confidence,
        'relation_id': rid,
        'length_km': round(length_km, 3),
        'km_from': round(offset, 3),
        'km_to': round(km_at_end, 3),
        'parts': parts,
    }
    if calibrated:
        route['calibrated'] = True
    # якоря derived_milestones (для совместимости) — только внутри bbox
    step = route.get('step_km') or (10 if length_km >= 40 else 5 if length_km >= 15 else 2 if length_km >= 5 else 1)
    if cfg and cfg.get('step_km'):
        step = cfg['step_km']
    anchors = []
    if length_km >= 1.5:
        first = math.ceil((offset - 1e-9) / step) * step
        last = math.floor((km_at_end + 1e-9) / step) * step
        km = first
        while km <= last + 1e-9:
            s_km = (km - offset) / scale if scale else km
            if -1e-6 <= s_km <= calc_km + 1e-6:
                lat, lon = point_at(pts, cum, max(0.0, s_km))
                if (bbox['south'] <= lat <= bbox['north'] and bbox['west'] <= lon <= bbox['east']):
                    anchors.append([lat, lon, round(km, 3), ref_id, name_id])
            km += step
    return route, anchors


# ---------------------------------------------------------------------------
# Трассы по линейным сегментам (fallback для дорог без route=road)
# ---------------------------------------------------------------------------
def build_road_groups(data, include_streets=False):
    refs = data.get('refs', [])
    names = data.get('names', [])
    highways = data.get('highways', [])
    groups = defaultdict(list)
    for idx, r in enumerate(data.get('roads', [])):
        ref_id, name_id, hw_id, flat = r
        if not isinstance(flat, list) or len(flat) < 4:
            continue
        ref = refs[ref_id] if 0 <= ref_id < len(refs) else ''
        name = names[name_id] if 0 <= name_id < len(names) else ''
        hw = highways[hw_id] if 0 <= hw_id < len(highways) else ''
        if ref:
            key = ('ref', norm_ref(ref))
        elif name:
            if not include_streets:
                if STREET_NAME_RE.search(name) or LOCAL_STREET_WORD_RE.search(name):
                    continue
                if not (hw in ('trunk', 'primary', 'secondary', 'tertiary')
                        or (hw in ROAD_CLASSES_WITH_KM and INTERCITY_NAME_RE.search(name))):
                    continue
            key = ('name', norm_text(name))
        else:
            continue
        groups[key].append((idx, ref, name, hw, flat))
    return groups


def build_segment_graph(segments):
    edges = []
    for (_idx, _ref, _name, _hw, flat) in segments:
        pts = [(flat[i], flat[i + 1]) for i in range(0, len(flat) - 1, 2)]
        if len(pts) < 2:
            continue
        # отбрасываем сегменты нулевой длины
        if haversine(pts[0], pts[-1]) < 0.01 and len(pts) == 2:
            continue
        length = sum(haversine(a, b) for a, b in zip(pts, pts[1:]))
        if length < 0.5:
            continue
        key = lambda p: (round(p[0], COORD_DECIMALS), round(p[1], COORD_DECIMALS))
        edges.append((key(pts[0]), key(pts[-1]), length, pts))
    return edges


def segment_path_to_polyline(edges, path, src):
    pts = [src]
    cum = [0.0]
    total = 0.0
    for u, v, ei, rev in path:
        _, _, _, g0 = edges[ei]
        g = list(reversed(g0)) if rev else list(g0)
        for p in g[1:]:
            total += haversine(pts[-1], p)
            pts.append(p)
            cum.append(total)
    return pts, cum


def component_chains(edges):
    """Возвращает список цепочек-кандидатов (pts, cum, a, b, edges_adj) по компонентам."""
    adj = defaultdict(list)
    for i, (u, v, w, _) in enumerate(edges):
        adj[u].append((v, w, i, False))
        adj[v].append((u, w, i, True))
    comp, members = components_of(adj)
    chains = []
    for cid, nodes in members.items():
        if len(nodes) < 2:
            continue
        # диаметр компоненты
        start = nodes[0]
        d0 = dijkstra_all(adj, start)
        a = max(d0.keys(), key=lambda n: d0[n])
        d1 = dijkstra_all(adj, a)
        b = max(d1.keys(), key=lambda n: d1[n])
        if a == b:
            continue
        dist, path = dijkstra(adj, a, b)
        if not path:
            continue
        pts, cum = segment_path_to_polyline(edges, path, a)
        if cum[-1] < 50:
            continue
        chains.append((pts, cum, a, b))
    return chains


def orient_chain(pts, cum, a, b, ref, name, places):
    origin = ''
    destination = ''
    reason = 'nearest_city_center'
    reversed_flag = False
    parts = split_route_name(name)
    if len(parts) >= 2:
        po = find_place(parts[0], places)
        pd = find_place(parts[-1], places)
        if po:
            origin = po[2]
        if pd:
            destination = pd[2]
        if po and pd:
            da = haversine(a, (po[0], po[1]))
            db = haversine(b, (po[0], po[1]))
            # ближе к началу должен быть A
            if db < da:
                reversed_flag = True
            reason = 'name_first_place'
        elif po:
            da = haversine(a, (po[0], po[1]))
            db = haversine(b, (po[0], po[1]))
            if db < da:
                reversed_flag = True
            reason = 'name_first_place'
        elif pd:
            da = haversine(a, (pd[0], pd[1]))
            db = haversine(b, (pd[0], pd[1]))
            if da < db:
                reversed_flag = True
            reason = 'name_last_place'
    else:
        # ближайший город/пгт к любому концу цепочки — начало там, где конец ближе к центру
        best_city = None
        best_d = 1e30
        for lat, lon, nm, kind in places:
            if kind not in ('city', 'town'):
                continue
            d = min(haversine(a, (lat, lon)), haversine(b, (lat, lon)))
            if d < best_d:
                best_d = d
                best_city = (lat, lon, nm)
        if best_city and best_d <= 60000:
            da = haversine(a, (best_city[0], best_city[1]))
            db = haversine(b, (best_city[0], best_city[1]))
            if db < da:
                reversed_flag = True
            origin = best_city[2]
            reason = 'nearest_city_center'
        else:
            # детерминированно: начало — юго-западнее
            if (b[0], b[1]) < (a[0], a[1]):
                reversed_flag = True
            reason = 'deterministic_endpoint'
    if reversed_flag:
        pts = list(reversed(pts))
        cum = [cum[-1] - c for c in reversed(cum)]
        a, b = b, a
    return pts, cum, a, b, origin, destination, reason


def compute_routes_from_roads(data, refs, names, places, bbox, covered_refs, include_streets=False):
    groups = build_road_groups(data, include_streets=include_streets)
    routes = []
    anchors = []
    for key, segments in groups.items():
        kind, key_value = key
        if kind == 'ref' and key_value in covered_refs:
            continue
        # представительное имя/ref
        ref = ''
        name_counts = defaultdict(int)
        for (_idx, r_ref, r_name, _hw, _flat) in segments:
            if r_ref and not ref:
                ref = r_ref
            if r_name:
                name_counts[r_name] += 1
        name = max(name_counts.keys(), key=lambda n: name_counts[n]) if name_counts else ''
        if kind == 'name' and not name:
            continue
        # не делаем трассу из мелких обрывков
        edges = build_segment_graph(segments)
        if not edges:
            continue
        chains = component_chains(edges)
        if not chains:
            continue
        # сортируем по длине, берём только основные компоненты (>= 1 км или ref)
        chains.sort(key=lambda c: c[1][-1], reverse=True)
        kept = 0
        for pts, cum, a, b in chains:
            length_m = cum[-1]
            if length_m < 1000 and not (kind == 'ref' and kept == 0):
                continue
            pts, cum, a, b, origin, destination, reason = orient_chain(pts, cum, a, b, ref, name, places)
            length_km = length_m / 1000.0
            kms = [c / 1000.0 for c in cum]
            parts = clip_polyline(pts, kms, bbox)
            if not parts:
                continue
            ref_id = add_to_dict(refs, ref)
            name_id = add_to_dict(names, name)
            # origin: если ref-дорога и нет имени — подпись ref
            route = {
                'id': f"road:{key_value}:{kept}",
                'ref': ref,
                'name': name,
                'origin': origin,
                'destination': destination,
                'origin_reason': reason,
                'source': 'osm_roads',
                'confidence': 'geometry_heuristic',
                'length_km': round(length_km, 3),
                'km_from': 0.0,
                'km_to': round(length_km, 3),
                'parts': parts,
            }
            routes.append(route)
            kept += 1
            # якоря только для заметных трасс
            if length_km >= 5.0:
                step = 10 if length_km >= 40 else 5 if length_km >= 15 else 2
                km = 0
                while km <= length_km + 1e-9:
                    lat, lon = point_at(pts, cum, km)
                    if (bbox['south'] <= lat <= bbox['north'] and bbox['west'] <= lon <= bbox['east']):
                        anchors.append([lat, lon, round(km, 3), ref_id, name_id])
                    km += step
            if kept >= 12:
                break
    return routes, anchors


# ---------------------------------------------------------------------------
# Словари и main
# ---------------------------------------------------------------------------
def add_to_dict(values, value):
    s = str(value or '').strip()
    if not s:
        return -1
    if s in values:
        return values.index(s)
    values.append(s)
    return len(values) - 1


def load_real_milestones_by_ref(data):
    refs = data.get('refs', [])
    names = data.get('names', [])
    out = defaultdict(list)
    for ms in data.get('milestones', []):
        if not isinstance(ms, list) or len(ms) < 5:
            continue
        lat, lon, km, ref_id, name_id = ms[:5]
        if ref_id is None or ref_id < 0 or ref_id >= len(refs):
            continue
        key = norm_ref(refs[ref_id])
        if not key:
            continue
        out[key].append({
            'lat': float(lat), 'lon': float(lon), 'km': km,
            'ref': refs[ref_id],
            'name': names[name_id] if 0 <= name_id < len(names) else '',
        })
    return out


def main():
    parser = argparse.ArgumentParser(description='Км-трассы для всех автодорог road_offline.json')
    parser.add_argument('--fresh', action='store_true', help='заново запросить отношения в Overpass')
    parser.add_argument('--include-streets', action='store_true',
                        help='включать в fallback улицы (resident/living_street) без ref')
    parser.add_argument('--no-relations', action='store_true',
                        help='не запрашивать Overpass, строить только по roads из базы')
    args = parser.parse_args()

    with open(DB_PATH, encoding='utf-8') as f:
        data = json.load(f)
    bbox = load_bbox()
    places = load_settlements()
    refs = data.setdefault('refs', [])
    names = data.setdefault('names', [])
    metadata = data.setdefault('meta', {})
    counts = metadata.setdefault('counts', {})
    ms_by_ref = load_real_milestones_by_ref(data)

    routes = []
    anchors = []
    failed_relations = []
    if not args.no_relations:
        try:
            rel_data = fetch_relations(bbox, fresh=args.fresh)
            rels = rel_data.get('elements', [])
            log(f'Отношений route=road в bbox: {len(rels)}')
        except Exception as err:  # noqa: BLE001
            log(f'ВНИМАНИЕ: не удалось получить отношения Overpass ({err}); '
                f'будет использован fallback по roads')
            rels = []
        for rel in rels:
            try:
                res = compute_route_from_relation(rel, data, refs, names, places, bbox, ms_by_ref)
            except Exception as err:  # noqa: BLE001
                log(f"  ошибка отношения {rel.get('id')}: {err}")
                res = None
            if res:
                route, route_anchors = res
                routes.append(route)
                anchors.extend(route_anchors)
            else:
                tags = rel.get('tags') or {}
                failed_relations.append((rel.get('id'), tags.get('ref'), tags.get('name')))
        if failed_relations:
            log(f'Пропущено отношений: {len(failed_relations)}')
            for rid, ref, name in failed_relations[:15]:
                log(f'  rel {rid} {ref or ""} {name or ""}')

    covered_refs = {norm_ref(r.get('ref')) for r in routes if r.get('ref')}
    road_routes, road_anchors = compute_routes_from_roads(
        data, refs, names, places, bbox, covered_refs, include_streets=args.include_streets
    )
    routes.extend(road_routes)
    anchors.extend(road_anchors)

    # дедупликация derived_milestones по (lat, lon, km, ref) и сортировка
    dedup = {}
    for a in anchors:
        key = (round(a[0], 4), round(a[1], 4), round(a[2], 2), a[3])
        if key not in dedup:
            dedup[key] = a
    anchors = sorted(dedup.values(), key=lambda a: (a[3], a[2]))
    routes.sort(key=lambda r: (r.get('ref') or '', r.get('name') or '', r.get('id') or ''))

    data['routes'] = routes
    data['derived_milestones'] = anchors
    counts['routes'] = len(routes)
    counts['route_parts'] = sum(len(r['parts']) for r in routes)
    counts['route_points'] = sum(len(p['pts']) // 2 for r in routes for p in r['parts'])
    counts['derived_milestones'] = len(anchors)

    route_meta = []
    for r in routes:
        entry = {
            'id': r['id'], 'ref': r.get('ref', ''), 'name': r.get('name', ''),
            'origin': r.get('origin', ''), 'destination': r.get('destination', ''),
            'source': r.get('source'), 'confidence': r.get('confidence'),
            'length_km': r.get('length_km'), 'parts': len(r['parts']),
        }
        route_meta.append(entry)
    metadata['km_routes'] = {
        'total': len(routes),
        'from_relations': sum(1 for r in routes if r.get('source') == 'osm_relation'),
        'from_roads_fallback': sum(1 for r in routes if r.get('source') == 'osm_roads'),
        'calibrated': sum(1 for r in routes if r.get('confidence') == 'calibrated'),
        'official_length': sum(1 for r in routes if r.get('confidence') == 'official_length'),
        'geometry_heuristic': sum(1 for r in routes if r.get('confidence') == 'geometry_heuristic'),
        'note': (
            'routes — расчётные км-трассы: origin — начало км 0, направление '
            'km_from→km_to; source=osm_relation (отношение route=road OSM) или '
            'osm_roads (склейка сегментов roads по ref/названию); confidence: '
            'calibrated (по реальным км-столбам), official_length (по тегу distance), '
            'geometry_heuristic (эвристика по геометрии).'
        ),
        'routes': route_meta,
    }
    metadata['format'] = (
        'milestones: [lat, lon, km|null, refId, roadNameId]; '
        'derived_milestones: то же для расчётных км-якорей (шаг 1–10 км); '
        'roads: [refId, nameId, highwayId, [lat,lon,...]]; '
        'routes: [{id, ref, name, origin, destination, origin_reason, source, '
        'confidence, length_km, km_from, km_to, parts:[{km_start, km_end, pts:[lat,lon,...]}]}]; '
        '-1 = пусто'
    )
    base_note = metadata.get('note', '')
    if 'routes —' not in base_note:
        metadata['note'] = (base_note + ' Добавлены км-трассы (routes) для всех дорог: '
                            'начало км 0 и направление определены по отношениям route=road OSM '
                            '(название/населённые пункты/реальные столбы/тег distance) и fallback '
                            'по сегментам roads; derived_milestones — расчётные км-якоря, не столбы.'
                            ).strip()

    with open(DB_PATH, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, separators=(',', ':'))

    size_kb = os.path.getsize(DB_PATH) / 1024
    log(f'Трасс: {len(routes)} (отношения: {metadata["km_routes"]["from_relations"]}, '
        f'fallback: {metadata["km_routes"]["from_roads_fallback"]})')
    log(f'  калибровано столбами: {metadata["km_routes"]["calibrated"]}, '
        f'по официальной длине: {metadata["km_routes"]["official_length"]}, '
        f'эвристика: {metadata["km_routes"]["geometry_heuristic"]}')
    log(f'Точек трасс: {counts["route_points"]}, частей: {counts["route_parts"]}, '
        f'якорей derived_milestones: {len(anchors)}')
    log(f'Записано: {DB_PATH} ({size_kb:.1f} КБ)')
    for r in routes[:15]:
        log(f"  {r.get('ref') or '—':12s} {r.get('origin') or '?':16s} → "
            f"{r.get('destination') or '?':16s} {r.get('length_km')} км "
            f"[{r.get('confidence')}] {r.get('name') or ''}")


if __name__ == '__main__':
    main()
