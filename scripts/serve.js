#!/usr/bin/env node
'use strict';

/**
 * Простой локальный статический сервер для папки www/ (без зависимостей).
 *
 * Запуск:
 *   node scripts/serve.js
 *   npm run serve
 *   node scripts/serve.js 8080            # свой порт
 *   HOST=0.0.0.0 node scripts/serve.js    # слушать все интерфейсы (по умолчанию 127.0.0.1)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', 'www');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.argv[2] || process.env.PORT || 8080);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json'
};

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`Некорректный порт: ${process.argv[2] || process.env.PORT}`);
  process.exit(1);
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  res.end(body);
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    send(res, 400, 'Bad Request');
    return;
  }

  if (pathname === '/') pathname = '/index.html';

  const filePath = path.resolve(ROOT, '.' + pathname);
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    send(res, 403, 'Forbidden');
    return;
  }

  fs.stat(filePath, (statErr, stat) => {
    if (statErr) {
      send(res, 404, 'Not Found');
      return;
    }
    let target = filePath;
    if (stat.isDirectory()) {
      target = path.join(filePath, 'index.html');
      if (!fs.existsSync(target)) {
        send(res, 404, 'Not Found');
        return;
      }
    }
    fs.stat(target, (targetStatErr, targetStat) => {
      if (targetStatErr || !targetStat.isFile()) {
        send(res, 404, 'Not Found');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      const headers = {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Content-Length': targetStat.size,
        'Cache-Control': 'no-cache'
      };
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(target);
      stream.on('error', () => {
        if (!res.headersSent) send(res, 500, 'Internal Server Error');
        else res.destroy();
      });
      stream.pipe(res);
    });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Gai Helper: http://${HOST}:${PORT}/index.html (папка ${ROOT})`);
  console.log('Остановить сервер: Ctrl+C');
});
