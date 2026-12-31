#!/usr/bin/env node
'use strict';

/**
 * Сборка локальной офлайн-базы км-столбов и автодорог для приложения «Gai Helper».
 *
 * Источник: OpenStreetMap (Overpass API), © OpenStreetMap contributors (ODbL 1.0).
 * Покрытие берётся из www/assets/map/map-meta.json (bbox карты «Сургут + 250 км»).
 *
 * Что выгружается:
 *   1. Точки highway=milestone|kilometer с координатами и тегами (km/distance/pk/ref/name/road_name…).
 *   2. Автодороги (way) с highway=motorway|trunk|primary|secondary|tertiary|unclassified|road(+_link)
 *      и residential|living_street — только имеющие ref или name. Геометрия полилинии
 *      упрощается (Дуглас–Пекер, допуск ~25 м) и квантуется до 5 знаков (~1 м).
 *
 * Результат: www/data/road_offline.json (компактный формат, словари строк).
 *
 * Запуск:
 *   node scripts/build_road_data.js            # кэш сырых ответов Overpass ~24 ч в os.tmpdir()
 *   node scripts/build_road_data.js --fresh    # принудительно заново запросить Overpass
 *   node scripts/build_road_data.js --no-cache # не читать/писать кэш сырых ответов
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const MAP_META_PATH = path.join(ROOT, 'www', 'assets', 'map', 'map-meta.json');
const OUT_PATH = path.join(ROOT, 'www', 'data', 'road_offline.json');
const CACHE_DIR = path.join(os.tmpdir(), 'gai-helper-overpass-cache');
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const USER_AGENT = 'GaiHelper/1.0 (offline road data builder; Node.js)';
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter'
];
const TIMEOUT_MS = 120000;
const RETRIES = 3;
const COORD_DECIMALS = 5;
const SIMPLIFY_TOLERANCE_M = 25;
const MILESTONE_RADIUS_M = 50000;

const args = new Set(process.argv.slice(2));
const USE_CACHE = !args.has('--no-cache');
const FRESH = args.has('--fresh');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function readBbox() {
  const meta = JSON.parse(fs.readFileSync(MAP_META_PATH, 'utf8').replace(/^\uFEFF/, ''));
  const c = meta.coverage || {};
  const bbox = {
    south: Number(c.south_lat),
    west: Number(c.west_lon),
    north: Number(c.north_lat),
    east: Number(c.east_lon)
  };
  if (!Object.values(bbox).every(Number.isFinite)) throw new Error('В map-meta.json нет корректного coverage bbox');
  return { bbox, meta };
}

function overpassPost(endpoint, query) {
  return new Promise((resolve, reject) => {
    const body = 'data=' + encodeURIComponent(query);
    const req = https.request(endpoint, {
      method: 'POST',
      headers: {
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'Accept': 'application/json'
      }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch (err) {
          reject(new Error(`Некорректный JSON: ${err.message}`));
        }
      });
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

async function fetchOverpass(query, label) {
  const hash = crypto.createHash('sha1').update(query).digest('hex').slice(0, 16);
  const cacheFile = path.join(CACHE_DIR, `${label}-${hash}.json`);
  if (USE_CACHE && !FRESH && fs.existsSync(cacheFile)) {
    const stat = fs.statSync(cacheFile);
    if (Date.now() - stat.mtimeMs <= CACHE_TTL_MS) {
      console.log(`[${label}] из кэша: ${cacheFile}`);
      return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    }
  }
  let lastErr = null;
  for (const endpoint of ENDPOINTS) {
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      try {
        console.log(`[${label}] запрос Overpass: ${endpoint} (попытка ${attempt + 1})…`);
        const data = await overpassPost(endpoint, query);
        if (data && data.remark && !(data.elements && data.elements.length)) {
          throw new Error(`remark: ${data.remark}`);
        }
        if (USE_CACHE) {
          try {
            fs.mkdirSync(CACHE_DIR, { recursive: true });
            fs.writeFileSync(cacheFile, JSON.stringify(data));
          } catch (err) { /* кэш необязателен */ }
        }
        return data;
      } catch (err) {
        lastErr = err;
        console.warn(`[${label}] ошибка: ${err.message}`);
        await sleep(1000 * (attempt + 1));
      }
    }
  }
  throw new Error(`[${label}] Overpass недоступен: ${lastErr ? lastErr.message : 'unknown'}`);
}

function roundCoord(v, decimals) {
  const f = Math.pow(10, decimals);
  return Math.round(Number(v) * f) / f;
}

function parseNumber(value) {
  if (value == null) return null;
  const m = String(value).replace(',', '.').match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

// Приведение номера дороги к кириллице (в OSM латинские R-404 и кириллические Р-404 — один номер)
function canonicalizeRoadRef(ref) {
  let s = String(ref || '').trim();
  if (!s) return '';
  s = s.replace(/[ABCEHKMOPTXYR]/g, ch => ({
    A: 'А', B: 'В', C: 'С', E: 'Е', H: 'Н', K: 'К', M: 'М',
    O: 'О', P: 'Р', R: 'Р', T: 'Т', X: 'Х', Y: 'У'
  }[ch] || ch));
  return s;
}

// Должно совпадать с parseMilestoneTags() в www/index.html
function parseMilestoneTags(tags) {
  tags = tags || {};
  let km = null;
  for (const key of ['km', 'distance', 'pk']) {
    if (km == null && tags[key] != null) km = parseNumber(tags[key]);
  }
  const name = String(tags.name || tags['name:ru'] || '').trim();
  if (km == null && name) {
    const m1 = name.match(/(\d+(?:[.,]\d+)?)\s*(?:км|km)\b/i);
    const m2 = name.match(/(?:км|km)\s*[:\-]?\s*(\d+(?:[.,]\d+)?)/i);
    const m3 = name.match(/^(\d+(?:[.,]\d+)?)$/);
    const m = m1 || m2 || m3;
    if (m) km = parseNumber(m[1]);
  }
  let ref = String(tags.ref || tags.road_ref || tags['route:ref'] || tags['ref:ru'] || '').split(';')[0].trim();
  if (/^\d+(?:[.,]\d+)?$/.test(ref)) {
    if (km == null) km = parseNumber(ref);
    ref = '';
  }
  if (!ref && name) {
    const rm = name.match(/([А-ЯA-Z]{1,2}[-\s]?\d+[А-ЯA-Z]?)/);
    if (rm) ref = rm[1].replace(/\s+/g, '-');
  }
  ref = canonicalizeRoadRef(ref);
  let roadName = '';
  for (const key of ['road_name', 'road:name', 'road', 'name:road', 'road_name:ru']) {
    if (!roadName && tags[key]) roadName = String(tags[key]).trim();
  }
  if (!roadName && name) {
    const am = name.match(/(?:а\/д|автодорога|автомобильная дорога|трасса|дорога)\s*[:\-]?\s*(.+)$/i);
    if (am) {
      roadName = am[1].trim();
    } else if (!/\d+(?:[.,]\d+)?\s*(?:км|km)\b|(?:км|km)\s*[:\-]?\s*\d+/i.test(name) && !/^\d+(?:[.,]\d+)?$/.test(name)) {
      roadName = name;
    }
  }
  const norm = s => String(s || '').toUpperCase().replace(/[\s\-–—]/g, '');
  if (roadName && ref && norm(roadName) === norm(ref)) roadName = '';
  return { km, ref, roadName };
}

// Расстояние от точки до отрезка в локальных метрах (как в приложении)
function pointToSegmentMeters(lat, lon, aLat, aLon, bLat, bLon) {
  const lat0 = (aLat + bLat) / 2;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110540;
  const ax = (aLon - lon) * kx, ay = (aLat - lat) * ky;
  const bx = (bLon - lon) * kx, by = (bLat - lat) * ky;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) return Math.hypot(ax, ay);
  let t = -(ax * dx + ay * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

// Упрощение полилинии Дугласом–Пекером (в метрах)
function simplifyLine(coords, toleranceM) {
  if (coords.length <= 2) return coords.slice();
  const keep = new Array(coords.length).fill(false);
  keep[0] = true;
  keep[coords.length - 1] = true;
  const stack = [[0, coords.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    if (last <= first + 1) continue;
    let maxDist = -1, maxIdx = -1;
    for (let i = first + 1; i < last; i++) {
      const d = pointToSegmentMeters(
        coords[i][0], coords[i][1],
        coords[first][0], coords[first][1],
        coords[last][0], coords[last][1]
      );
      if (d > maxDist) { maxDist = d; maxIdx = i; }
    }
    if (maxDist > toleranceM) {
      keep[maxIdx] = true;
      stack.push([first, maxIdx], [maxIdx, last]);
    }
  }
  return coords.filter((_, i) => keep[i]);
}

function createDict() {
  const list = [];
  const map = new Map();
  return {
    list,
    id(value) {
      const s = value == null ? '' : String(value).trim();
      if (!s) return -1;
      if (map.has(s)) return map.get(s);
      const idx = list.length;
      list.push(s);
      map.set(s, idx);
      return idx;
    }
  };
}

async function main() {
  const { bbox, meta } = readBbox();
  const bboxStr = `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
  const centerLat = meta.center && Number(meta.center.lat);
  const centerLon = meta.center && Number(meta.center.lon);

  const milestoneQuery =
    `[out:json][timeout:90];node["highway"~"^(milestone|kilometer)$"](${bboxStr});out body;`;

  const majorTypes = 'motorway|trunk|primary|secondary|tertiary|unclassified|road';
  const roadQuery =
    `[out:json][timeout:180];(` +
    `way["highway"~"^(${majorTypes})(_link)?$"]["ref"](${bboxStr});` +
    `way["highway"~"^(${majorTypes})(_link)?$"]["name"](${bboxStr});` +
    `way["highway"~"^(residential|living_street)$"]["name"](${bboxStr});` +
    `);out geom tags;`;

  const msData = await fetchOverpass(milestoneQuery, 'milestones');
  const roadData = await fetchOverpass(roadQuery, 'roads');

  const names = createDict();
  const refs = createDict();
  const highways = createDict();

  // Км-столбы: [lat, lon, km|null, refId, roadNameId]
  const milestones = [];
  for (const el of (msData.elements || [])) {
    if (el.type !== 'node' || typeof el.lat !== 'number' || typeof el.lon !== 'number') continue;
    if (centerLat && centerLon && Number.isFinite(centerLat)) {
      // ограничиваем радиусом действия приложения (50 км) от центра карты? Нет — храним весь bbox,
      // приложение само фильтрует по 50 км от позиции.
    }
    const info = parseMilestoneTags(el.tags);
    milestones.push([
      roundCoord(el.lat, COORD_DECIMALS),
      roundCoord(el.lon, COORD_DECIMALS),
      info.km,
      refs.id(info.ref),
      names.id(info.roadName)
    ]);
  }
  milestones.sort((a, b) => (b[2] || 0) - (a[2] || 0));

  // Дороги: [refId, nameId, highwayId, [lat, lon, lat, lon, ...]]
  const roads = [];
  const seenWayIds = new Set();
  let rawPoints = 0, keptPoints = 0, skippedNoName = 0;
  for (const el of (roadData.elements || [])) {
    if (el.type !== 'way') continue;
    if (el.id != null) {
      if (seenWayIds.has(el.id)) continue;
      seenWayIds.add(el.id);
    }
    const tags = el.tags || {};
    const ref = canonicalizeRoadRef(String(tags.ref || tags.road_ref || tags['route:ref'] || '').split(';')[0].trim());
    const name = String(tags.name || tags['name:ru'] || tags.official_name || '').trim();
    const highway = String(tags.highway || '').trim();
    if (!ref && !name) { skippedNoName++; continue; }
    const geom = el.geometry;
    if (!Array.isArray(geom) || geom.length === 0) continue;
    let coords = geom
      .filter(p => p && typeof p.lat === 'number' && typeof p.lon === 'number')
      .map(p => [p.lat, p.lon]);
    if (!coords.length) continue;
    rawPoints += coords.length;
    if (coords.length > 2) {
      // лёгкая предфильтрация дублей
      coords = coords.filter((p, i) => i === 0 || Math.abs(p[0] - coords[i - 1][0]) > 1e-7 || Math.abs(p[1] - coords[i - 1][1]) > 1e-7);
      coords = simplifyLine(coords, SIMPLIFY_TOLERANCE_M);
    }
    const flat = [];
    let prevLat = null, prevLon = null;
    for (const [pLat, pLon] of coords) {
      const qLat = roundCoord(pLat, COORD_DECIMALS);
      const qLon = roundCoord(pLon, COORD_DECIMALS);
      if (qLat === prevLat && qLon === prevLon) continue;
      flat.push(qLat, qLon);
      prevLat = qLat; prevLon = qLon;
    }
    if (flat.length < 2) continue;
    keptPoints += flat.length / 2;
    roads.push([refs.id(ref), names.id(name), highways.id(highway), flat]);
  }

  const osmBase = (msData.osm3s && msData.osm3s.timestamp_osm_base) ||
    (roadData.osm3s && roadData.osm3s.timestamp_osm_base) || null;

  const out = {
    meta: {
      id: 'surgut-250km-roads',
      title: 'Офлайн-база км-столбов и автодорог: ХМАО-Югра (Сургут + 250 км)',
      source: 'OpenStreetMap (Overpass API)',
      source_url: 'https://www.openstreetmap.org/copyright',
      license: '© OpenStreetMap contributors, ODbL 1.0',
      osm_base: osmBase,
      generated: new Date().toISOString().slice(0, 10),
      bbox,
      map_id: meta.id || null,
      coord_decimals: COORD_DECIMALS,
      simplify_tolerance_m: SIMPLIFY_TOLERANCE_M,
      format: 'milestones: [lat, lon, km|null, refId, roadNameId]; roads: [refId, nameId, highwayId, [lat,lon,...]]; -1 = пусто',
      counts: {
        milestones: milestones.length,
        roads: roads.length,
        road_points: keptPoints,
        raw_way_points: rawPoints
      },
      note: 'Точки highway=milestone|kilometer из OSM (в регионе их мало); дороги — way с ref/name (магистральные и именованные улицы), геометрия упрощена до ~25 м и округлена до 5 знаков.'
    },
    refs: refs.list,
    names: names.list,
    highways: highways.list,
    milestones,
    roads
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  const json = JSON.stringify(out);
  fs.writeFileSync(OUT_PATH, json);

  const sizeKb = (Buffer.byteLength(json) / 1024).toFixed(1);
  console.log(`Км-столбы: ${milestones.length}`);
  console.log(`Дороги: ${roads.length} (точек ${keptPoints} из ${rawPoints}, упрощение ~${SIMPLIFY_TOLERANCE_M} м)`);
  console.log(`Словари: refs=${refs.list.length}, names=${names.list.length}, highways=${highways.list.length}`);
  console.log(`Записано: ${path.relative(ROOT, OUT_PATH)} — ${sizeKb} КБ (${json.length} символов)`);
  if (!milestones.length) console.warn('Внимание: в OSM не найдено ни одного км-столба в bbox.');
}

main().catch(err => { console.error(err); process.exit(1); });
