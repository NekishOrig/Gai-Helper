#!/usr/bin/env node
'use strict';

/**
 * Офлайн-сборка Gai Helper для iPhone (Safari / PWA) и одиночной HTML-страницы.
 *
 * Запуск:
 *   node scripts/build_offline.js
 *
 * Что создаётся:
 *   dist/pwa/                  — статическая копия www/ целиком (для HTTPS-хостинга / GitHub Pages)
 *   dist/GaiHelper-PWA.zip     — zip содержимого dist/pwa/ (index.html в корне архива)
 *   dist/GaiHelper-offline.html — один самодостаточный HTML-файл (без сервера и сети)
 *   dist/OFFLINE_README.txt    — пояснения и ограничения
 *
 * Зависимостей нет: только встроенные модули Node.js (fs, path, zlib, vm).
 * Сборка воспроизводима: фиксированные даты в zip, сортировка файлов.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const WWW = path.join(ROOT, 'www');
const DIST = path.join(ROOT, 'dist');
const PWA_DIR = path.join(DIST, 'pwa');
const ZIP_PATH = path.join(DIST, 'GaiHelper-PWA.zip');
const SINGLE_PATH = path.join(DIST, 'GaiHelper-offline.html');
const README_PATH = path.join(DIST, 'OFFLINE_README.txt');

const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

function log(...args) {
  console.log(...args);
}

function formatBytes(n) {
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  return `${(n / 1024 / 1024).toFixed(2)} МБ`;
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, base));
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// 1. Проверка precache-списка www/sw.js (сам sw.js не изменяется)
// ---------------------------------------------------------------------------
function verifyServiceWorkerPrecache() {
  const swPath = path.join(WWW, 'sw.js');
  const code = fs.readFileSync(swPath, 'utf8');
  const sandbox = {
    self: {
      addEventListener() {},
      location: { href: 'https://offline-check.invalid/sw.js' },
      skipWaiting() { return Promise.resolve(); },
      clients: { claim() { return Promise.resolve(); } }
    },
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    URL,
    Request: function Request() {},
    Response: function Response() {},
    caches: {},
    fetch: () => Promise.reject(new Error('offline'))
  };
  vm.createContext(sandbox);
  vm.runInContext(
    code +
      '\nthis.__assetsToCache = assetsToCache;' +
      '\nthis.__offlineTileSets = offlineTileSets;' +
      '\nthis.__buildOfflineTileUrls = buildOfflineTileUrls;',
    sandbox,
    { filename: 'www/sw.js' }
  );

  const assets = Array.from(sandbox.__assetsToCache || []);
  const tileUrls = Array.from(
    typeof sandbox.__buildOfflineTileUrls === 'function' ? sandbox.__buildOfflineTileUrls() : []
  );
  const allUrls = [...assets, ...tileUrls];
  const missing = [];
  const present = new Set();

  for (const url of allUrls) {
    if (/^https?:/i.test(url)) continue; // внешние URL не проверяем
    const rel = url.replace(/^\.\//, '').replace(/[?#].*$/, '');
    const full = path.resolve(WWW, rel);
    present.add('./' + path.relative(WWW, full).split(path.sep).join('/'));
    if (!fs.existsSync(full)) missing.push(url);
  }

  // Все файлы карты (кроме README) и данных должны быть в precache
  const mapFiles = walkFiles(path.join(WWW, 'assets', 'map'))
    .filter(rel => rel !== 'README.txt')
    .map(rel => './assets/map/' + rel.replace(/^assets\/map\//, ''));
  const dataFiles = walkFiles(path.join(WWW, 'data')).map(rel => './data/' + rel.replace(/^data\//, ''));
  const diskTiles = walkFiles(path.join(WWW, 'assets', 'map', 'tiles')).map(
    rel => './assets/map/tiles/' + rel
  );
  const notPrecached = [...mapFiles, ...dataFiles].filter(u => !present.has(u));
  const tilesNotInSw = diskTiles.filter(u => !present.has(u));

  log('Проверка www/sw.js:');
  log(`  assetsToCache: ${assets.length}, тайлов в offlineTileSets: ${tileUrls.length}, всего: ${allUrls.length}`);
  log(`  отсутствуют в www/: ${missing.length}`);
  log(`  файлы карты/данных вне precache: ${notPrecached.length}`);
  log(`  тайлы на диске вне precache: ${tilesNotInSw.length}`);

  if (missing.length) {
    console.error('ОШИБКА: sw.js ссылается на отсутствующие файлы:');
    for (const u of missing.slice(0, 50)) console.error('  ' + u);
    if (missing.length > 50) console.error(`  ... и ещё ${missing.length - 50}`);
    process.exitCode = 1;
    return false;
  }
  if (notPrecached.length) {
    console.warn('ВНИМАНИЕ: файлы карты/данных не перечислены в precache www/sw.js:');
    for (const u of notPrecached.slice(0, 50)) console.warn('  ' + u);
  }
  return true;
}

// ---------------------------------------------------------------------------
// 2. dist/pwa — точная копия www/
// ---------------------------------------------------------------------------
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function buildPwaDir() {
  fs.rmSync(PWA_DIR, { recursive: true, force: true });
  copyDir(WWW, PWA_DIR);
  const files = walkFiles(PWA_DIR);
  let bytes = 0;
  for (const rel of files) bytes += fs.statSync(path.join(PWA_DIR, rel)).size;
  log(`dist/pwa: ${files.length} файлов, ${formatBytes(bytes)}`);
  return files;
}

// ---------------------------------------------------------------------------
// 3. ZIP без зависимостей (deflate, фиксированные даты для воспроизводимости)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(srcDir, outPath) {
  const files = walkFiles(srcDir);
  const DOS_TIME = 0; // 00:00:00
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 2026-01-01
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const rel of files) {
    const data = fs.readFileSync(path.join(srcDir, rel));
    const name = Buffer.from(rel, 'utf8');
    const crc = crc32(data);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : data;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(outPath, Buffer.concat([...localParts, centralBuf, eocd]));
  const size = fs.statSync(outPath).size;
  log(`dist/GaiHelper-PWA.zip: ${files.length} файлов, ${formatBytes(size)}`);
  return size;
}

// ---------------------------------------------------------------------------
// 4. dist/GaiHelper-offline.html — один файл, работает с file:// без сети
// ---------------------------------------------------------------------------
function dataUri(file, mime) {
  return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
}

function buildSingleFile() {
  let html = fs.readFileSync(path.join(WWW, 'index.html'), 'utf8');
  const styles = fs.readFileSync(path.join(WWW, 'styles.css'), 'utf8');

  // Шрифты Font Awesome → data: URI, сам CSS инлайнится
  let faCss = fs.readFileSync(path.join(WWW, 'assets', 'vendor', 'fontawesome', 'css', 'all.min.css'), 'utf8');
  const fontDir = path.join(WWW, 'assets', 'vendor', 'fontawesome', 'webfonts');
  // TTF-дубли не нужны: Safari на iOS поддерживает WOFF2 (с iOS 10) — экономит ~1.7 МБ base64.
  faCss = faCss.replace(/,url\(\.\.\/webfonts\/[^)]+\.ttf\) format\("truetype"\)/g, '');
  faCss = faCss.replace(/\.\.\/webfonts\/([A-Za-z0-9._-]+)/g, (match, name) => {
    const file = path.join(fontDir, name);
    if (!fs.existsSync(file)) return match;
    const mime = name.endsWith('.woff2') ? 'font/woff2' : name.endsWith('.woff') ? 'font/woff' : name.endsWith('.ttf') ? 'font/ttf' : 'application/octet-stream';
    return dataUri(file, mime);
  });

  const tailwind = fs.readFileSync(path.join(WWW, 'assets', 'vendor', 'tailwind', 'tailwindcss.js'), 'utf8');
  const iconUri = dataUri(path.join(WWW, 'icons', 'icon-192.png'), 'image/png');
  const mapUri = dataUri(path.join(WWW, 'assets', 'map', 'surgut-250km-googlelike@2x.webp'), 'image/webp');

  // Данные приложения
  const content = JSON.parse(fs.readFileSync(path.join(WWW, 'data', 'content.json'), 'utf8'));
  const pdd = JSON.parse(fs.readFileSync(path.join(WWW, 'data', 'pdd.json'), 'utf8'));
  const rights = JSON.parse(fs.readFileSync(path.join(WWW, 'data', 'rights.json'), 'utf8'));
  const fz = JSON.parse(fs.readFileSync(path.join(WWW, 'data', 'fz.json'), 'utf8'));
  const orders = JSON.parse(fs.readFileSync(path.join(WWW, 'data', 'orders.json'), 'utf8'));
  const road = JSON.parse(fs.readFileSync(path.join(WWW, 'data', 'road_offline.json'), 'utf8'));
  const settlements = JSON.parse(fs.readFileSync(path.join(WWW, 'data', 'settlements.json'), 'utf8'));

  // Карта: метаданные сохраняем, но убираем наборы тайлов (в один файл они не встраиваются),
  // поэтому приложение показывает встроенную обзорную карту z8 и не запрашивает тайлы.
  const mapMeta = JSON.parse(fs.readFileSync(path.join(WWW, 'assets', 'map', 'map-meta.json'), 'utf8'));
  if (mapMeta && mapMeta.tiles) {
    mapMeta.tiles.offline_sets = [];
    mapMeta.tiles.offline_only = true;
    mapMeta.tiles.default_zoom = 8;
    delete mapMeta.tiles.offline_tiles_total;
  }

  const embedded = JSON.stringify({
    content,
    pdd,
    rights,
    fz,
    orders,
    road_offline: road,
    settlements,
    map_meta: mapMeta
  }).replace(/</g, '\\u003c');

  // Замены внешних ссылок на встроенные ресурсы
  html = html.replace(/\s*<link rel="manifest" href="\.\/manifest\.json">\r?\n/, '\n');
  html = html.replace(/<script src="\.\/assets\/vendor\/tailwind\/tailwindcss\.js"><\/script>/, () => `<script>\n${tailwind}\n</script>`);
  html = html.replace(/<link rel="stylesheet" href="\.\/assets\/vendor\/fontawesome\/css\/all\.min\.css">/, () => `<style>\n${faCss}\n</style>`);
  html = html.replace(/<link rel="stylesheet" href="\.\/styles\.css">/, () => `<style>\n${styles}\n</style>`);
  html = html.split('./assets/map/surgut-250km-googlelike@2x.webp').join(mapUri);
  html = html.split('./icons/icon-192.png').join(iconUri);

  const shim = `<script id="gai-offline-data" type="application/json">${embedded}</script>
    <script>
        // Офлайн single-file: подменяем fetch локальных JSON на встроенные данные.
        (function () {
            var dataEl = document.getElementById('gai-offline-data');
            var data = JSON.parse(dataEl.textContent);
            var files = {
                'data/content.json': data.content,
                'data/pdd.json': data.pdd,
                'data/rights.json': data.rights,
                'data/fz.json': data.fz,
                'data/orders.json': data.orders,
                'data/road_offline.json': data.road_offline,
                'data/settlements.json': data.settlements,
                'assets/map/map-meta.json': data.map_meta
            };
            var keys = Object.keys(files);
            var nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
            window.__GAI_OFFLINE_SINGLE__ = true;
            window.fetch = function (input, init) {
                var url = '';
                try {
                    url = typeof input === 'string' ? input : ((input && input.url) || String(input));
                } catch (e) { url = ''; }
                var p = url.split('#')[0].split('?')[0].replace(/\\\\/g, '/');
                for (var i = 0; i < keys.length; i++) {
                    var k = keys[i];
                    if (p === k || p.slice(-(k.length + 1)) === '/' + k) {
                        var body = typeof files[k] === 'string' ? files[k] : JSON.stringify(files[k]);
                        return Promise.resolve(new Response(body, {
                            status: 200,
                            headers: { 'Content-Type': 'application/json; charset=utf-8' }
                        }));
                    }
                }
                if (nativeFetch) return nativeFetch(input, init);
                return Promise.reject(new Error('Offline: ' + url));
            };
        })();
    </script>
    `;

  const mainScriptIdx = html.lastIndexOf('<script>');
  if (mainScriptIdx < 0) throw new Error('Не найден основной <script> в www/index.html');
  html = html.slice(0, mainScriptIdx) + shim + html.slice(mainScriptIdx);

  const banner = `<!--
  Gai Helper — офлайн single-file сборка (сгенерировано scripts/build_offline.js).
  Работает без сервера и интернета: данные (ПДД, ФЗ, приказы, дороги) и обзорная карта встроены.
  Ограничения: детальные офлайн-тайлы карты (z10-z17) не встроены — только обзорная карта z8;
  проверка полиса ОСАГО (nsis.ru) и уточнение километра через Overpass требуют интернета;
  геолокация в file:// зависит от Safari. Для полноценной офлайн-карты и PWA используйте dist/pwa/ по HTTPS.
-->
`;
  html = html.replace(/^<!DOCTYPE html>\s*/i, m => m + banner);

  fs.writeFileSync(SINGLE_PATH, html, 'utf8');
  const size = fs.statSync(SINGLE_PATH).size;
  log(`dist/GaiHelper-offline.html: ${formatBytes(size)}`);
  return size;
}

// ---------------------------------------------------------------------------
// 5. Пояснения рядом со сборкой
// ---------------------------------------------------------------------------
function writeReadme() {
  const text = `Gai Helper — офлайн-сборка для iPhone (Safari / PWA)
=====================================================

Состав dist/:
  pwa/                    — статическая копия www/ целиком (index.html, styles.css, sw.js,
                            manifest.json, data/*.json, assets/map/** со всеми 2245 тайлами
                            и map-meta.json, icons, assets/vendor). Выложите содержимое pwa/
                            на любой HTTPS-хостинг (GitHub Pages и т.п.) в корень сайта.
  GaiHelper-PWA.zip       — тот же pwa/ одним архивом (index.html в корне архива).
  GaiHelper-offline.html  — один самодостаточный HTML-файл для открытия в Safari/Файлах
                            с iPhone без сервера и интернета.

Как включить офлайн-режим PWA (iPhone):
  1. Один раз откройте сайт по HTTPS в Safari (первая загрузка обязательна: service worker
     и все данные/тайлы скачиваются в кэш при установке SW, ~40 МБ).
  2. Дождитесь установки service worker, затем «Поделиться» → «На экран „Домой“».
  3. После этого приложение открывается без сети. Service worker работает только по HTTPS
     (или localhost); по file:// и в приватном режиме Safari он не регистрируется.

Ограничения GaiHelper-offline.html (single-file):
  • Работает по file:// без сервера и без интернета: встроены content.json, pdd.json,
    rights.json, fz.json, orders.json, road_offline.json, settlements.json, стили, Tailwind, Font Awesome (шрифты),
    иконка и обзорная карта surgut-250km-googlelike@2x.webp (z8).
  • Детальные офлайн-тайлы карты z10–z17 (2245 файлов, ~36 МБ) НЕ встроены: файл был бы
    ~50+ МБ, что ненадёжно для Safari/Файлов на iOS. Карта показывает обзорную карту z8
    с панорамированием/масштабированием (на больших зумах — увеличенное изображение z8).
  • Проверка полиса ОСАГО: форма и копирование данных работают офлайн, но переход на nsis.ru
    и сама проверка требуют интернета.
  • Определение километра: локальная база road_offline.json встроена и работает офлайн;
    уточнение через Overpass API требует интернета.
  • Геолокация на file:// в Safari может быть ограничена (нужен HTTPS для надёжной работы).
  • PWA-установка и service worker для single-file недоступны (нет sw.js и manifest).
  • Для полноценной офлайн-карты со всеми тайлами и установки на «Домой» используйте dist/pwa/.

Сборка: node scripts/build_offline.js (скрипт не меняет www/ и sw.js).
`;
  fs.writeFileSync(README_PATH, text, 'utf8');
  log(`dist/OFFLINE_README.txt записан`);
}

function main() {
  fs.mkdirSync(DIST, { recursive: true });
  const ok = verifyServiceWorkerPrecache();
  buildPwaDir();
  buildZip(PWA_DIR, ZIP_PATH);
  buildSingleFile();
  writeReadme();
  if (!ok) {
    console.error('Сборка завершена с ошибками проверки precache.');
    process.exit(1);
  }
  log('Готово.');
}

main();
