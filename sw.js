const CACHE_NAME = 'gai-coap-v67';
const CACHE_PREFIX = 'gai-coap-';
const REMOTE_TILE_CACHE = 'gai-map-tiles-v3';
const OLD_REMOTE_TILE_CACHES = ['gai-map-tiles-v1', 'gai-map-tiles-v2', 'gai-map-styled-v1'];
const REMOTE_TILE_CACHE_LIMIT = 6000;
// CARTO Voyager больше не отдаёт тайлы без API-ключа (вода «API KEY REQUIRED»),
// поэтому в паттерне только OpenStreetMap-источники.
const REMOTE_TILE_PATTERN = /^https:\/\/(tile\.openstreetmap\.org|tile\.openstreetmap\.de)\/\d+\/\d+\/\d+\.png$/;
// Пакет детальных тайлов региона из папки map-region/ репозитория GitHub.
const REGION_TILE_CACHE = 'gai-map-region-v1';
const REGION_TILE_CACHE_LIMIT = 12000;
const REGION_TILE_PATTERN = /^https:\/\/(raw\.githubusercontent\.com|cdn\.jsdelivr\.net|cdn\.statically\.io)\/.+\/map-region\/tiles\/\d+\/\d+\/\d+\.(png|webp)$/;
const REGION_MANIFEST_PATTERN = /^https:\/\/(raw\.githubusercontent\.com|cdn\.jsdelivr\.net|cdn\.statically\.io)\/.+\/map-region\/manifest\.json$/;
// РўР°Р№РјР°СѓС‚ СЃРµС‚Рё РґР»СЏ РЅР°РІРёРіР°С†РёРё/РґР°РЅРЅС‹С…: РЅР° РїР»РѕС…РѕР№ СЃРµС‚Рё Р±С‹СЃС‚СЂРѕ РїРµСЂРµС…РѕРґРёРј РЅР° РєСЌС€
const NAV_TIMEOUT_MS = 3500;
const DATA_TIMEOUT_MS = 4000;

function fetchWithTimeout(request, timeoutMs, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const opts = Object.assign({}, init || {}, { signal: controller.signal });
  return fetch(request, opts).then(
    response => { clearTimeout(timer); return response; },
    err => { clearTimeout(timer); throw err; }
  );
}

// Р‘Р°Р·РѕРІС‹Рµ Р»РѕРєР°Р»СЊРЅС‹Рµ Р°СЃСЃРµС‚С‹, РЅРµРѕР±С…РѕРґРёРјС‹Рµ РґР»СЏ Р·Р°РїСѓСЃРєР° РїСЂРёР»РѕР¶РµРЅРёСЏ РѕС„Р»Р°Р№РЅ
const assetsToCache = [
  './index.html',
  './styles.css',
  './manifest.json',
  './app-version.json',
  './data/content.json',
  './data/versions.json',
  './data/pdd.json',
  './data/rights.json',
  './data/fz.json',
  './data/orders.json',
  './data/road_offline.json',
  './data/settlements.json',
  './assets/vendor/tailwind/tailwindcss.js',
  './assets/vendor/fontawesome/css/all.min.css',
  './assets/vendor/fontawesome/webfonts/fa-solid-900.woff2',
  './assets/vendor/fontawesome/webfonts/fa-solid-900.ttf',
  './assets/vendor/fontawesome/webfonts/fa-regular-400.woff2',
  './assets/vendor/fontawesome/webfonts/fa-regular-400.ttf',
  './assets/vendor/fontawesome/webfonts/fa-brands-400.woff2',
  './assets/vendor/fontawesome/webfonts/fa-brands-400.ttf',
  './assets/vendor/fontawesome/webfonts/fa-v4compatibility.woff2',
  './assets/vendor/fontawesome/webfonts/fa-v4compatibility.ttf',
  './assets/vendor/maplibre/maplibre-gl.js',
  './assets/vendor/maplibre/maplibre-gl.css',
  './assets/map/surgut-250km-googlelike@2x.webp',
  './assets/map/style-bright-ru.json',
  './assets/map/map-meta.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon.svg'
];

// Р›РѕРєР°Р»СЊРЅС‹Рµ РѕС„Р»Р°Р№РЅ-РїР°РєРµС‚С‹ С‚Р°Р№Р»РѕРІ (РґРёР°РїР°Р·РѕРЅС‹ СЃРѕРІРїР°РґР°СЋС‚ СЃ assets/map/map-meta.json).
// РЎРѕР±РёСЂР°РµРј URL РїРѕ РґРёР°РїР°Р·РѕРЅР°Рј, С‡С‚РѕР±С‹ precache РїРѕРєСЂС‹РІР°Р» РІСЃСЋ РєР°СЂС‚Сѓ РѕС„Р»Р°Р№РЅ.
// PNG-дубли 256px удалены: везде используются те же 512px WebP (@2x), что и в UI.
const offlineTileSets = [
  {
    path: './assets/map/tiles@2x/region/{z}/{x}/{y}.webp',
    ranges: { '10': { xMin: 704, xMax: 735, yMin: 272, yMax: 303 } }
  },
  {
    path: './assets/map/tiles@2x/surgut/{z}/{x}/{y}.webp',
    ranges: {
      '11': { xMin: 1439, xMax: 1444, yMin: 578, yMax: 582 },
      '12': { xMin: 2879, xMax: 2887, yMin: 1156, yMax: 1164 },
      '13': { xMin: 5762, xMax: 5771, yMin: 2316, yMax: 2325 },
      '14': { xMin: 11524, xMax: 11542, yMin: 4632, yMax: 4651 },
      '15': { xMin: 23065, xMax: 23077, yMin: 9280, yMax: 9288 },
      '16': { xMin: 46133, xMax: 46153, yMin: 18563, yMax: 18571 },
      '17': { xMin: 92270, xMax: 92305, yMin: 37131, yMax: 37139 }
    }
  }
];

function buildOfflineTileUrls() {
  const urls = [];
  for (const set of offlineTileSets) {
    for (const z of Object.keys(set.ranges)) {
      const r = set.ranges[z];
      for (let x = r.xMin; x <= r.xMax; x++) {
        for (let y = r.yMin; y <= r.yMax; y++) {
          const url = set.path.replace('{z}', z).replace('{x}', x).replace('{y}', y);
          urls.push(url);
          if (set.pathHd) {
            urls.push(set.pathHd.replace('{z}', z).replace('{x}', x).replace('{y}', y));
          }
        }
      }
    }
  }
  return urls;
}

// РђРєРєСѓСЂР°С‚РЅРѕ РєСЌС€РёСЂСѓРµРј Р±РѕР»СЊС€РѕР№ РЅР°Р±РѕСЂ С‚Р°Р№Р»РѕРІ СЃ РѕРіСЂР°РЅРёС‡РµРЅРёРµРј РїР°СЂР°Р»Р»РµР»СЊРЅРѕСЃС‚Рё
async function cacheTiles(cache, urls) {
  const CONCURRENCY = 12;
  let index = 0;
  async function worker() {
    while (index < urls.length) {
      const url = urls[index++];
      try {
        if (await cache.match(url)) continue;
        const response = await fetch(url, { cache: 'no-cache' });
        if (response && response.ok) await cache.put(url, response);
      } catch (err) {
        // РћРґРёРЅ РѕС‚СЃСѓС‚СЃС‚РІСѓСЋС‰РёР№ С‚Р°Р№Р» РЅРµ РґРѕР»Р¶РµРЅ Р»РѕРјР°С‚СЊ СѓСЃС‚Р°РЅРѕРІРєСѓ SW
      }
    }
  }
  const workers = [];
  for (let i = 0; i < CONCURRENCY; i++) workers.push(worker());
  await Promise.all(workers);
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(async cache => {
        await cache.addAll(assetsToCache.map(url => new Request(new URL(url, self.location.href), { cache: 'reload' })));
        await cacheTiles(cache, buildOfflineTileUrls());
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(key => (key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME) || OLD_REMOTE_TILE_CACHES.includes(key))
          .map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

async function respondRemoteTile(request) {
  const cache = await caches.open(REMOTE_TILE_CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  // Не доверяем navigator.onLine (в WebView он бывает false при рабочей сети) —
  // просто пробуем fetch и обрабатываем ошибку.
  try {
    const response = await fetch(request);
    const blocked = response && response.headers && response.headers.get('x-blocked');
    const contentType = response && response.headers && (response.headers.get('content-type') || '');
    if (blocked || (response && response.ok && contentType && !contentType.toLowerCase().startsWith('image/'))) {
      return new Response('', { status: 502, statusText: 'Blocked' });
    }
    if (response && response.ok) {
      const copy = response.clone();
      cache.put(request, copy)
        .then(async () => {
          const keys = await cache.keys();
          if (keys.length > REMOTE_TILE_CACHE_LIMIT) {
            await Promise.all(keys.slice(0, keys.length - REMOTE_TILE_CACHE_LIMIT).map(key => cache.delete(key)));
          }
        })
        .catch(() => {});
    }
    return response;
  } catch (err) {
    return new Response('', { status: 504, statusText: 'Offline' });
  }
}

async function respondRegionManifest(request) {
  const cache = await caches.open(REGION_TILE_CACHE);
  try {
    const response = await fetchWithTimeout(request, DATA_TIMEOUT_MS, { cache: 'no-store' });
    if (response && response.ok) {
      const copy = response.clone();
      cache.put(request, copy).catch(() => {});
      return response;
    }
    throw new Error('HTTP ' + (response ? response.status : '?'));
  } catch (err) {
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    return new Response('{"error":"offline"}', {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }
}

async function respondRegionTile(request) {
  const cache = await caches.open(REGION_TILE_CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  try {
    const response = await fetch(request);
    const contentType = response && response.headers && (response.headers.get('content-type') || '');
    if (response && response.ok && (!contentType || contentType.toLowerCase().startsWith('image/'))) {
      const copy = response.clone();
      cache.put(request, copy)
        .then(async () => {
          const keys = await cache.keys();
          if (keys.length > REGION_TILE_CACHE_LIMIT) {
            await Promise.all(keys.slice(0, keys.length - REGION_TILE_CACHE_LIMIT).map(key => cache.delete(key)));
          }
        })
        .catch(() => {});
    }
    return response;
  } catch (err) {
    return new Response('', { status: 504, statusText: 'Offline' });
  }
}

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  const isSameOrigin = url.origin === self.location.origin;

  // Manifest and tiles of the GitHub-hosted region package (map-region/).
  if (!isSameOrigin && REGION_MANIFEST_PATTERN.test(url.href)) {
    event.respondWith(respondRegionManifest(event.request));
    return;
  }
  if (!isSameOrigin && REGION_TILE_PATTERN.test(url.href)) {
    event.respondWith(respondRegionTile(event.request));
    return;
  }

  // Remote detail map tiles (OpenStreetMap Standard): cache-first and persistent
  // across SW updates so areas viewed once stay sharp offline.
  if (!isSameOrigin && REMOTE_TILE_PATTERN.test(url.href)) {
    event.respondWith(respondRemoteTile(event.request));
    return;
  }

  // Р’РЅРµС€РЅРёРµ Р·Р°РїСЂРѕСЃС‹ (РќРЎРРЎ, Overpass Рё С‚.Рї.) РЅРµ РїРµСЂРµС…РІР°С‚С‹РІР°РµРј вЂ” РѕРЅРё РѕРЅР»Р°Р№РЅ РїРѕ РїСЂРёСЂРѕРґРµ
  if (!isSameOrigin) return;

  // РќР°РІРёРіР°С†РёСЏ: СЃРµС‚СЊ СЃ С‚Р°Р№РјР°СѓС‚РѕРј в†’ РєСЌС€ в†’ index.html РёР· РєСЌС€Р° (РѕС„Р»Р°Р№РЅ-Р·Р°РїСѓСЃРє)
  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetchWithTimeout(event.request, NAV_TIMEOUT_MS, { cache: 'no-store' });
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)).catch(() => {});
          return response;
        }
        throw new Error(`HTTP ${response ? response.status : '?'}`);
      } catch (err) {
        const cached = await caches.match(event.request, { ignoreSearch: true });
        if (cached) return cached;
        const shell = await caches.match('./index.html');
        if (shell) return shell;
        return new Response('РћС„Р»Р°Р№РЅ', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    })());
    return;
  }

  // Р”Р°РЅРЅС‹Рµ Рё РјРµС‚Р°РґР°РЅРЅС‹Рµ РєР°СЂС‚С‹ вЂ” СЃРЅР°С‡Р°Р»Р° СЃРµС‚СЊ (РґР»СЏ РѕР±РЅРѕРІР»РµРЅРёР№), РїСЂРё РѕС‚СЃСѓС‚СЃС‚РІРёРё СЃРµС‚Рё вЂ” РєСЌС€
  const isData = (
    url.pathname.endsWith('/data/content.json') ||
    url.pathname.endsWith('/data/versions.json') ||
    url.pathname.endsWith('/data/pdd.json') ||
    url.pathname.endsWith('/data/rights.json') ||
    url.pathname.endsWith('/data/fz.json') ||
    url.pathname.endsWith('/data/orders.json') ||
    url.pathname.endsWith('/data/road_offline.json') ||
    url.pathname.endsWith('/data/settlements.json') ||
    url.pathname.endsWith('/assets/map/map-meta.json')
  );

  if (isData) {
    event.respondWith((async () => {
      try {
        const response = await fetchWithTimeout(event.request, DATA_TIMEOUT_MS, { cache: 'no-store' });
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)).catch(() => {});
          return response;
        }
        throw new Error(`HTTP ${response ? response.status : '?'}`);
      } catch (err) {
        const cached = await caches.match(event.request, { ignoreSearch: true });
        if (cached) return cached;
        return new Response('{"error":"offline"}', {
          status: 503,
          headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
      }
    })());
    return;
  }

  // РћСЃС‚Р°Р»СЊРЅС‹Рµ Р»РѕРєР°Р»СЊРЅС‹Рµ СЂРµСЃСѓСЂСЃС‹ (HTML, CSS, JS, С€СЂРёС„С‚С‹, РёРєРѕРЅРєРё, PNG, С‚Р°Р№Р»С‹):
  // РєСЌС€ в†’ СЃРµС‚СЊ СЃ СЃРѕС…СЂР°РЅРµРЅРёРµРј РІ РєСЌС€. РўР°Р№Р»С‹ РїРѕСЃР»Рµ install СѓР¶Рµ РІ РєСЌС€Рµ.
  // Точное совпадение ключа вместо caches.match({ignoreSearch:true}): при
  // тысячах офлайн-тайлов ignoreSearch заставляет перебирать весь кэш и
  // каждый тайл/картинка грузятся заметно дольше (на карте — «тормоза»).
  event.respondWith(
    caches.open(CACHE_NAME).then(cache =>
      cache.match(event.request).then(response => {
        if (response) return response;
        return caches.match(event.request, { ignoreSearch: true }).then(fallback => {
          if (fallback) return fallback;
          return fetch(event.request).then(networkResponse => {
            if (networkResponse && networkResponse.ok) {
              const copy = networkResponse.clone();
              caches.open(CACHE_NAME)
                .then(c => c.put(event.request, copy))
                .catch(() => {});
            }
            return networkResponse;
          });
        });
      })
    )
  );
});


