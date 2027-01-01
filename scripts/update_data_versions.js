#!/usr/bin/env node
'use strict';

/**
 * Версионирование базы знаний Gai Helper.
 *
 * Считает SHA-256 и размер каждого файла www/data/*.json и записывает
 * www/data/versions.json. Этот же файл используется приложением как
 * локальная версия базы и как формат удалённого манифеста обновлений
 * (его можно выложить рядом с JSON, например на GitHub Pages/raw).
 *
 * Запуск:
 *   node scripts/update_data_versions.js            # обновить версии/хеши
 *   node scripts/update_data_versions.js --check    # только проверить
 *   npm run data:versions
 *
 * Версия имеет вид YYYY.MM.DD.N: дата берётся из meta.updated/generated
 * данных (детерминированно), N увеличивается при изменении содержимого
 * в пределах той же даты. Если файлы не менялись, повторный запуск
 * ничего не меняет.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'www', 'data');
const VERSIONS_FILE = 'versions.json';
const SCHEMA = 1;
const DATA_FILES = [
  'content.json',
  'pdd.json',
  'rights.json',
  'fz.json',
  'orders.json',
  'road_offline.json',
  'settlements.json'
];

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function readJsonFile(fileName) {
  const raw = fs.readFileSync(path.join(DATA_DIR, fileName), 'utf8');
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}

function computeFiles() {
  const files = {};
  for (const name of DATA_FILES) {
    const filePath = path.join(DATA_DIR, name);
    const buf = fs.readFileSync(filePath);
    files[name] = {
      sha256: sha256(buf),
      size: buf.length
    };
  }
  return files;
}

function sameFiles(a, b) {
  if (!a || !b) return false;
  for (const name of DATA_FILES) {
    const left = a[name];
    const right = b[name];
    if (!left || !right) return false;
    if (left.sha256 !== right.sha256 || left.size !== right.size) return false;
  }
  return true;
}

function readExistingVersions() {
  const filePath = path.join(DATA_DIR, VERSIONS_FILE);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

// Дата содержимого: максимальная дата updated/generated из метаданных.
function dataDate() {
  const dates = [];
  const push = value => {
    if (typeof value !== 'string') return;
    const match = value.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (match) dates.push(`${match[1]}.${match[2]}.${match[3]}`);
  };
  for (const name of DATA_FILES) {
    try {
      const data = readJsonFile(name);
      const meta = data && data.meta && typeof data.meta === 'object' ? data.meta : {};
      push(meta.updated);
      push(meta.generated);
      push(meta.lastModified);
    } catch {
      // Ошибки синтаксиса данных отдельно проверяет validate_data.js
    }
  }
  if (!dates.length) return new Date().toISOString().slice(0, 10).replace(/-/g, '.');
  return dates.sort().pop();
}

function splitVersion(version) {
  const dateMatch = String(version || '').match(/^(\d{4}\.\d{2}\.\d{2})\.(\d+)$/);
  if (dateMatch) return { date: dateMatch[1], revision: Number(dateMatch[2]) };
  return null;
}

function nextVersion(existing, files) {
  const existingFiles = existing && existing.files;
  const existingVersion = existing && typeof existing.version === 'string' ? existing.version : '';
  if (existing && existingVersion && sameFiles(existingFiles, files)) {
    return {
      changed: false,
      version: existingVersion,
      updated: existing.updated || new Date().toISOString()
    };
  }

  const date = dataDate();
  const prev = splitVersion(existingVersion);
  let version;
  if (!prev) {
    version = `${date}.1`;
  } else if (prev.date === date) {
    version = `${date}.${prev.revision + 1}`;
  } else if (prev.date > date) {
    version = `${prev.date}.${prev.revision + 1}`;
  } else {
    version = `${date}.1`;
  }
  return { changed: true, version, updated: new Date().toISOString() };
}

function buildVersions(existing, files, next) {
  const out = {
    schema: SCHEMA,
    version: next.version,
    updated: next.updated,
    baseUrl: existing && typeof existing.baseUrl === 'string' ? existing.baseUrl : '',
    files
  };
  if (existing && existing.notes && typeof existing.notes === 'string') {
    out.notes = existing.notes;
  }
  return out;
}

function writeVersions(versions) {
  const filePath = path.join(DATA_DIR, VERSIONS_FILE);
  fs.writeFileSync(filePath, JSON.stringify(versions, null, 2) + '\n', 'utf8');
}

/**
 * Обновляет versions.json, если данные изменились.
 * @returns {{changed: boolean, version: string, versions: object}}
 */
function updateVersions(options = {}) {
  const files = computeFiles();
  const existing = readExistingVersions();
  const next = nextVersion(existing, files);
  const versions = buildVersions(existing, files, next);

  const filePath = path.join(DATA_DIR, VERSIONS_FILE);
  const serialized = JSON.stringify(versions, null, 2) + '\n';
  const current = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const changed = next.changed || current !== serialized;
  if (changed && !options.dryRun) writeVersions(versions);

  return { changed, version: versions.version, versions };
}

/**
 * Проверяет, что versions.json существует и хеши/размеры совпадают с файлами.
 * @returns {{ok: boolean, errors: string[], warnings: string[], version: string|null}}
 */
function checkVersions() {
  const errors = [];
  const warnings = [];
  const filePath = path.join(DATA_DIR, VERSIONS_FILE);
  if (!fs.existsSync(filePath)) {
    errors.push(`отсутствует ${VERSIONS_FILE} — выполните "npm run data:versions"`);
    return { ok: false, errors, warnings, version: null };
  }

  let versions;
  try {
    versions = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    errors.push(`невалидный JSON: ${err.message}`);
    return { ok: false, errors, warnings, version: null };
  }

  if (!versions || typeof versions !== 'object' || Array.isArray(versions)) {
    errors.push('корень должен быть объектом');
    return { ok: false, errors, warnings, version: null };
  }
  if (versions.schema !== SCHEMA) {
    errors.push(`schema должен быть ${SCHEMA}`);
  }
  if (typeof versions.version !== 'string' || !/^\d{4}\.\d{2}\.\d{2}\.\d+$/.test(versions.version)) {
    errors.push('version должен иметь вид YYYY.MM.DD.N');
  }
  if (versions.baseUrl !== undefined && typeof versions.baseUrl !== 'string') {
    errors.push('baseUrl должен быть строкой');
  }
  if (!versions.files || typeof versions.files !== 'object' || Array.isArray(versions.files)) {
    errors.push('отсутствует объект files');
    return { ok: false, errors, warnings, version: versions.version || null };
  }

  let files;
  try {
    files = computeFiles();
  } catch (err) {
    errors.push(`не удалось прочитать файлы данных: ${err.message}`);
    return { ok: false, errors, warnings, version: versions.version || null };
  }

  for (const name of DATA_FILES) {
    const declared = versions.files[name];
    if (!declared || typeof declared !== 'object') {
      errors.push(`files.${name}: отсутствует запись`);
      continue;
    }
    if (typeof declared.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(declared.sha256)) {
      errors.push(`files.${name}: sha256 должен быть 64 hex-символа`);
      continue;
    }
    if (!Number.isInteger(declared.size) || declared.size < 0) {
      errors.push(`files.${name}: size должен быть неотрицательным целым`);
    }
    if (declared.sha256.toLowerCase() !== files[name].sha256) {
      errors.push(`files.${name}: sha256 устарел (данные изменились — выполните "npm run data:versions")`);
    }
    if (declared.size !== files[name].size) {
      errors.push(`files.${name}: size=${declared.size} не совпадает с фактическим ${files[name].size} (выполните "npm run data:versions")`);
    }
  }

  for (const name of Object.keys(versions.files)) {
    if (!DATA_FILES.includes(name)) {
      warnings.push(`files.${name}: лишняя запись (не входит в список версионируемых файлов)`);
    }
  }

  return { ok: errors.length === 0, errors, warnings, version: typeof versions.version === 'string' ? versions.version : null };
}

function printCheck(result) {
  if (result.ok) {
    console.log(`  [OK] ${VERSIONS_FILE} (version: ${result.version || '?'})`);
    for (const message of result.warnings) console.log(`  [WARN] ${VERSIONS_FILE}: ${message}`);
    return true;
  }
  console.log(`  [FAIL] ${VERSIONS_FILE}`);
  for (const message of result.errors) console.error(`  - ${VERSIONS_FILE}: ${message}`);
  return false;
}

function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check') || args.includes('--verify');

  if (checkOnly) {
    const result = checkVersions();
    if (!printCheck(result)) {
      process.exitCode = 1;
      return;
    }
    console.log(`Версии данных актуальны: ${result.version}`);
    return;
  }

  const result = updateVersions();
  const rel = path.join('www', 'data', VERSIONS_FILE).replace(/\\/g, '/');
  if (result.changed) {
    console.log(`Обновлён ${rel}: версия ${result.version}`);
  } else {
    console.log(`${rel} актуален: версия ${result.version} (изменений нет)`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`Ошибка update_data_versions: ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  }
}

module.exports = {
  DATA_FILES,
  VERSIONS_FILE,
  SCHEMA,
  computeFiles,
  updateVersions,
  checkVersions,
  printCheck
};
