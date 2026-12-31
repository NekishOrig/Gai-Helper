const CACHE_NAME = 'gai-coap-v28';
const CACHE_PREFIX = 'gai-coap-';
// Таймаут сети для навигации/данных: на плохой сети быстро переходим на кэш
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

// Базовые локальные ассеты, необходимые для запуска приложения офлайн
const assetsToCache = [
  './index.html',
  './styles.css',
  './manifest.json',
  './app-version.json',
  './data/content.json',
  './data/versions.json',
  './data/pdd.json',
  './data/fz.json',
  './data/orders.json',
  './data/road_offline.json',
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
  './assets/map/surgut-250km-googlelike.png',
  './assets/map/map-meta.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon.svg'
];

// Локальные офлайн-пакеты тайлов (диапазоны совпадают с assets/map/map-meta.json).
// Собираем URL по диапазонам, чтобы precache покрывал всю карту офлайн.
const offlineTileSets = [
  {
    path: './assets/map/tiles/region/{z}/{x}/{y}.png',
    ranges: { '10': { xMin: 704, xMax: 735, yMin: 272, yMax: 303 } }
  },
  {
    path: './assets/map/tiles/surgut/{z}/{x}/{y}.png',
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
          urls.push(set.path.replace('{z}', z).replace('{x}', x).replace('{y}', y));
        }
      }
    }
  }
  return urls;
}

// Аккуратно кэшируем большой набор тайлов с ограничением параллельности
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
        // Один отсутствующий тайл не должен ломать установку SW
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
          .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  const isSameOrigin = url.origin === self.location.origin;

  // Внешние запросы (НСИС, Overpass и т.п.) не перехватываем — они онлайн по природе
  if (!isSameOrigin) return;

  // Навигация: сеть с таймаутом → кэш → index.html из кэша (офлайн-запуск)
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
        return new Response('Офлайн', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    })());
    return;
  }

  // Данные и метаданные карты — сначала сеть (для обновлений), при отсутствии сети — кэш
  const isData = (
    url.pathname.endsWith('/data/content.json') ||
    url.pathname.endsWith('/data/versions.json') ||
    url.pathname.endsWith('/data/pdd.json') ||
    url.pathname.endsWith('/data/fz.json') ||
    url.pathname.endsWith('/data/orders.json') ||
    url.pathname.endsWith('/data/road_offline.json') ||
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

  // Остальные локальные ресурсы (HTML, CSS, JS, шрифты, иконки, PNG, тайлы):
  // кэш → сеть с сохранением в кэш. Тайлы после install уже в кэше.
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then(response => {
      if (response) return response;
      return fetch(event.request).then(networkResponse => {
        if (networkResponse && networkResponse.ok) {
          const copy = networkResponse.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
        }
        return networkResponse;
      });
    })
  );
});
