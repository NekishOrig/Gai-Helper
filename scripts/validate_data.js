#!/usr/bin/env node
'use strict';

/**
 * Валидатор данных приложения «Gai Helper».
 *
 * Проверяет JSON-синтаксис, базовую схему, уникальность идентификаторов,
 * обязательные поля, пустые фабулы/санкции, согласованность maxFine и ссылок pdd,
 * отсутствие устаревшего поля fabula (используется fabulas), метаданные fz.json
 * для:
 *   - www/data/pdd.json
 *   - www/data/rights.json
 *   - www/data/fz.json
 *   - www/data/orders.json
 *   - www/data/road_offline.json
 *   - www/data/settlements.json
 * а также секцию updates в www/data/content.json и актуальность
 * www/data/versions.json (хеши/размеры всех файлов данных).
 *
 * Запуск:
 *   node scripts/validate_data.js
 *   npm run validate:data
 *
 * Код возврата: 0 — ошибок нет (предупреждения допустимы), 1 — есть ошибки.
 */

const fs = require('fs');
const path = require('path');
const { checkVersions, VERSIONS_FILE } = require('./update_data_versions');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'www', 'data');

const errors = [];
const warnings = [];

function fail(file, message) {
  errors.push(`${file}: ${message}`);
}

function warn(file, message) {
  warnings.push(`${file}: ${message}`);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isHttpUrl(value) {
  if (!isNonEmptyString(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function readJson(fileName) {
  const filePath = path.join(DATA_DIR, fileName);
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    fail(fileName, `не удалось прочитать файл: ${err.message}`);
    return null;
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    fail(fileName, `невалидный JSON: ${err.message}`);
    return null;
  }
}

function checkRequiredStrings(file, obj, fields, context) {
  for (const field of fields) {
    if (!isNonEmptyString(obj[field])) {
      fail(file, `${context}: поле "${field}" должно быть непустой строкой`);
    }
  }
}

function checkUniqueIds(file, items, key = 'id') {
  const seen = new Map();
  for (let i = 0; i < items.length; i++) {
    const value = items[i] && items[i][key];
    if (value === undefined || value === null || value === '') continue;
    const id = String(value);
    if (seen.has(id)) {
      fail(file, `дублирующийся ${key} "${id}" (позиции ${seen.get(id) + 1} и ${i + 1})`);
    } else {
      seen.set(id, i);
    }
  }
}

function checkMetaCount(file, meta, actual, field = 'count') {
  if (!isObject(meta)) return;
  if (meta[field] !== undefined && meta[field] !== actual) {
    fail(file, `meta.${field}=${JSON.stringify(meta[field])} не совпадает с фактическим количеством ${actual}`);
  }
}

// ---------------------------------------------------------------------------
// pdd.json / rights.json (одинаковая схема статей)
// ---------------------------------------------------------------------------
function validatePddLike(file) {
  const data = readJson(file);
  if (!data) return null;

  if (!isObject(data)) {
    fail(file, 'корень должен быть объектом');
    return null;
  }
  if (!isObject(data.meta)) fail(file, 'отсутствует объект meta');
  if (!Array.isArray(data.items) || data.items.length === 0) {
    fail(file, 'items должен быть непустым массивом');
    return null;
  }

  const required = [
    'id', 'label', 'law', 'group', 'title', 'desc', 'pdd',
    'sourceUrl', 'sanctions', 'tags', 'maxFine', 'fabulas'
  ];

  data.items.forEach((item, index) => {
    const ctx = `items[${index}]${item && item.id ? ` (id=${item.id})` : ''}`;
    if (!isObject(item)) {
      fail(file, `${ctx}: элемент должен быть объектом`);
      return;
    }

    for (const field of required) {
      if (item[field] === undefined || item[field] === null) {
        fail(file, `${ctx}: отсутствует обязательное поле "${field}"`);
      }
    }

    checkRequiredStrings(file, item, [
      'id', 'label', 'law', 'group', 'title', 'desc', 'pdd'
    ], ctx);

    if (Object.prototype.hasOwnProperty.call(item, 'fabula')) {
      fail(file, `${ctx}: устаревшее поле "fabula" запрещено — фабулы хранятся только в "fabulas"`);
    }

    if (isNonEmptyString(item.pdd)) {
      const hasKnownRef = /(ПДД|п\.\s*\d|Основные положения|ФЗ|КоАП|УК\s*РФ|ГОСТ|Приказ|ст\.\s*\d)/i.test(item.pdd);
      if (!hasKnownRef) {
        fail(file, `${ctx}: поле "pdd" не содержит распознаваемой ссылки на норму (ПДД / п. … / ФЗ / КоАП / УК / ГОСТ)`);
      }
      if (/TODO|TBD|заполнить|\?\?\?/i.test(item.pdd)) {
        fail(file, `${ctx}: поле "pdd" содержит заглушку`);
      }
    }

    if (!isHttpUrl(item.sourceUrl)) {
      fail(file, `${ctx}: sourceUrl должен быть корректным http(s)-URL`);
    }

    if (!Array.isArray(item.tags) || item.tags.length === 0
      || item.tags.some(tag => !isNonEmptyString(tag))) {
      fail(file, `${ctx}: tags должен быть непустым массивом непустых строк`);
    }

    // Санкции
    if (!Array.isArray(item.sanctions) || item.sanctions.length === 0) {
      fail(file, `${ctx}: sanctions должен быть непустым массивом`);
    } else {
      let maxSanctionFine = 0;
      item.sanctions.forEach((sanction, sIndex) => {
        const sCtx = `${ctx}.sanctions[${sIndex}]`;
        if (!isObject(sanction)) {
          fail(file, `${sCtx}: санкция должна быть объектом`);
          return;
        }
        if (!isNonEmptyString(sanction.text)) {
          fail(file, `${sCtx}: пустой текст санкции (text)`);
        }
        if (sanction.part !== undefined && !isNonEmptyString(sanction.part)) {
          fail(file, `${sCtx}: поле part должно быть непустой строкой`);
        }
        if (sanction.fineMin !== undefined) {
          if (!isFiniteNumber(sanction.fineMin) || sanction.fineMin < 0) {
            fail(file, `${sCtx}: fineMin должен быть неотрицательным числом`);
          }
        }
        if (sanction.fineMax !== undefined) {
          if (!isFiniteNumber(sanction.fineMax) || sanction.fineMax < 0) {
            fail(file, `${sCtx}: fineMax должен быть неотрицательным числом`);
          } else {
            maxSanctionFine = Math.max(maxSanctionFine, sanction.fineMax);
          }
        }
        if (isFiniteNumber(sanction.fineMin) && isFiniteNumber(sanction.fineMax)
          && sanction.fineMax < sanction.fineMin) {
          fail(file, `${sCtx}: fineMax (${sanction.fineMax}) меньше fineMin (${sanction.fineMin})`);
        }
      });

      if (!isFiniteNumber(item.maxFine) || item.maxFine < 0) {
        fail(file, `${ctx}: maxFine должен быть неотрицательным числом`);
      } else if (item.maxFine < maxSanctionFine) {
        fail(file, `${ctx}: maxFine (${item.maxFine}) меньше максимального fineMax санкций (${maxSanctionFine})`);
      }
    }

    // Фабулы по частям
    if (!Array.isArray(item.fabulas) || item.fabulas.length === 0) {
      fail(file, `${ctx}: fabulas должен быть непустым массивом`);
    } else {
      const seenParts = new Set();
      item.fabulas.forEach((fabula, fIndex) => {
        const fCtx = `${ctx}.fabulas[${fIndex}]`;
        if (typeof fabula === 'string') {
          if (!isNonEmptyString(fabula)) fail(file, `${fCtx}: пустая фабула`);
          return;
        }
        if (!isObject(fabula)) {
          fail(file, `${fCtx}: фабула должна быть объектом или строкой`);
          return;
        }
        if (!isNonEmptyString(fabula.part)) {
          fail(file, `${fCtx}: отсутствует/пустое поле part`);
        } else {
          const partKey = fabula.part.trim().toLowerCase();
          if (seenParts.has(partKey)) {
            fail(file, `${fCtx}: дублируется часть "${fabula.part.trim()}" в fabulas`);
          }
          seenParts.add(partKey);
        }
        if (!isNonEmptyString(fabula.fabula)) {
          fail(file, `${fCtx}: отсутствует/пустая фабула (fabula)`);
        }
      });
    }
  });

  checkUniqueIds(file, data.items, 'id');
  checkMetaCount(file, data.meta, data.items.length);
  return { count: data.items.length };
}

function validatePdd() {
  return validatePddLike('pdd.json');
}

function validateRights() {
  return validatePddLike('rights.json');
}

// ---------------------------------------------------------------------------
// fz.json
// ---------------------------------------------------------------------------
function validateFz() {
  const file = 'fz.json';
  const data = readJson(file);
  if (!data) return null;

  if (!isObject(data)) {
    fail(file, 'корень должен быть объектом');
    return null;
  }
  if (!isObject(data.meta)) {
    fail(file, 'отсутствует объект meta');
  } else {
    checkRequiredStrings(file, data.meta, ['title', 'subtitle', 'source', 'sourceUrl'], 'meta');
    if (data.meta.sourceUrl && !isHttpUrl(data.meta.sourceUrl)) {
      fail(file, 'meta.sourceUrl должен быть корректным http(s)-URL');
    }
  }
  if (!Array.isArray(data.items) || data.items.length === 0) {
    fail(file, 'items должен быть непустым массивом');
    return null;
  }

  const required = [
    'id', 'number', 'title', 'dateInfo', 'sourceUrl', 'desc',
    'fullText', 'category', 'tags', 'sanctions'
  ];

  data.items.forEach((item, index) => {
    const ctx = `items[${index}]${item && item.id ? ` (id=${item.id})` : ''}`;
    if (!isObject(item)) {
      fail(file, `${ctx}: элемент должен быть объектом`);
      return;
    }

    for (const field of required) {
      if (item[field] === undefined || item[field] === null) {
        fail(file, `${ctx}: отсутствует обязательное поле "${field}"`);
      }
    }

    checkRequiredStrings(file, item, [
      'id', 'title', 'dateInfo', 'desc', 'fullText', 'category'
    ], ctx);

    if (!isFiniteNumber(item.number) || item.number <= 0) {
      fail(file, `${ctx}: number должен быть положительным числом`);
    }
    if (!isHttpUrl(item.sourceUrl)) {
      fail(file, `${ctx}: sourceUrl должен быть корректным http(s)-URL`);
    }

    if (!Array.isArray(item.tags) || item.tags.length === 0
      || item.tags.some(tag => !isNonEmptyString(tag))) {
      fail(file, `${ctx}: tags должен быть непустым массивом непустых строк`);
    }

    if (!Array.isArray(item.sanctions) || item.sanctions.length === 0) {
      fail(file, `${ctx}: sanctions должен быть непустым массивом`);
    } else {
      item.sanctions.forEach((sanction, sIndex) => {
        const sCtx = `${ctx}.sanctions[${sIndex}]`;
        if (!isObject(sanction)) {
          fail(file, `${sCtx}: элемент должен быть объектом`);
          return;
        }
        if (!isNonEmptyString(sanction.text)) {
          fail(file, `${sCtx}: пустой текст санкции (text)`);
        }
        if (sanction.label !== undefined && !isNonEmptyString(sanction.label)) {
          fail(file, `${sCtx}: поле label должно быть непустой строкой`);
        }
      });
    }
  });

  checkUniqueIds(file, data.items, 'id');
  checkUniqueIds(file, data.items, 'number');
  checkMetaCount(file, data.meta, data.items.length);
  return { count: data.items.length };
}

// ---------------------------------------------------------------------------
// orders.json
// ---------------------------------------------------------------------------
function validateOrders() {
  const file = 'orders.json';
  const data = readJson(file);
  if (!data) return null;

  if (!isObject(data)) {
    fail(file, 'корень должен быть объектом');
    return null;
  }
  if (!isObject(data.meta)) fail(file, 'отсутствует объект meta');
  if (!isObject(data.order)) fail(file, 'отсутствует объект order');
  if (!Array.isArray(data.chapters) || data.chapters.length === 0) {
    fail(file, 'chapters должен быть непустым массивом');
  }
  if (!Array.isArray(data.appendices)) {
    fail(file, 'appendices должен быть массивом');
  }

  if (isObject(data.meta)) {
    checkRequiredStrings(file, data.meta, ['title', 'sourceUrl'], 'meta');
    if (data.meta.sourceUrl && !isHttpUrl(data.meta.sourceUrl)) {
      fail(file, 'meta.sourceUrl должен быть корректным http(s)-URL');
    }
  }

  if (isObject(data.order)) {
    if (!isNonEmptyString(data.order.title)) {
      fail(file, 'order.title должен быть непустой строкой');
    }
    if (!isHttpUrl(data.order.url)) {
      fail(file, 'order.url должен быть корректным http(s)-URL');
    }
    if (!Array.isArray(data.order.paragraphs) || data.order.paragraphs.length === 0) {
      fail(file, 'order.paragraphs должен быть непустым массивом');
    } else {
      data.order.paragraphs.forEach((p, i) => {
        if (!isNonEmptyString(p)) fail(file, `order.paragraphs[${i}]: пустой абзац`);
      });
    }
    if (data.order.footnotes !== undefined) {
      if (!Array.isArray(data.order.footnotes)) {
        fail(file, 'order.footnotes должен быть массивом');
      } else {
        data.order.footnotes.forEach((t, i) => {
          if (!isNonEmptyString(t)) fail(file, `order.footnotes[${i}]: пустая сноска`);
        });
      }
    }
  }

  if (Array.isArray(data.chapters)) {
    data.chapters.forEach((chapter, index) => {
      const ctx = `chapters[${index}]${chapter && chapter.id ? ` (id=${chapter.id})` : ''}`;
      if (!isObject(chapter)) {
        fail(file, `${ctx}: глава должна быть объектом`);
        return;
      }
      checkRequiredStrings(file, chapter, ['id', 'number', 'title', 'name', 'url'], ctx);
      if (chapter.url && !isHttpUrl(chapter.url)) {
        fail(file, `${ctx}: url должен быть корректным http(s)-URL`);
      }
      if (!Array.isArray(chapter.paragraphs) || chapter.paragraphs.length === 0) {
        fail(file, `${ctx}: paragraphs должен быть непустым массивом`);
      } else {
        chapter.paragraphs.forEach((p, i) => {
          if (!isNonEmptyString(p)) fail(file, `${ctx}.paragraphs[${i}]: пустой абзац`);
        });
      }
      if (chapter.footnotes !== undefined) {
        if (!Array.isArray(chapter.footnotes)) {
          fail(file, `${ctx}: footnotes должен быть массивом`);
        } else {
          chapter.footnotes.forEach((t, i) => {
            if (!isNonEmptyString(t)) fail(file, `${ctx}.footnotes[${i}]: пустая сноска`);
          });
        }
      }
    });
    checkUniqueIds(file, data.chapters, 'id');
    checkUniqueIds(file, data.chapters, 'number');
    if (isObject(data.meta) && data.meta.chaptersCount !== undefined
      && data.meta.chaptersCount !== data.chapters.length) {
      fail(file, `meta.chaptersCount=${data.meta.chaptersCount} не совпадает с количеством глав ${data.chapters.length}`);
    }
  }

  if (Array.isArray(data.appendices)) {
    data.appendices.forEach((appendix, index) => {
      const ctx = `appendices[${index}]`;
      if (!isObject(appendix)) {
        fail(file, `${ctx}: приложение должно быть объектом`);
        return;
      }
      const numberIsValid = (Number.isInteger(appendix.number) && appendix.number > 0)
        || (isNonEmptyString(appendix.number) && /^\d+$/.test(appendix.number.trim()));
      if (!numberIsValid) {
        fail(file, `${ctx}: number должен быть положительным целым числом или его строковым представлением`);
      }
      if (!isNonEmptyString(appendix.title)) {
        fail(file, `${ctx}: title должен быть непустой строкой`);
      }
      if (!isHttpUrl(appendix.url)) {
        fail(file, `${ctx}: url должен быть корректным http(s)-URL`);
      }
    });
    checkUniqueIds(file, data.appendices, 'number');
  }

  if (Array.isArray(data.chapters) && Array.isArray(data.appendices)) {
    return { count: data.chapters.length, appendices: data.appendices.length };
  }
  return null;
}

// ---------------------------------------------------------------------------
// road_offline.json
// ---------------------------------------------------------------------------
function validateRoadOffline() {
  const file = 'road_offline.json';
  const data = readJson(file);
  if (!data) return null;

  if (!isObject(data)) {
    fail(file, 'корень должен быть объектом');
    return null;
  }

  if (!isObject(data.meta)) {
    fail(file, 'отсутствует объект meta');
  } else {
    checkRequiredStrings(file, data.meta, ['id', 'title', 'source', 'source_url', 'license'], 'meta');
    if (data.meta.bbox !== undefined) {
      const b = data.meta.bbox;
      if (!isObject(b)) {
        fail(file, 'meta.bbox должен быть объектом');
      } else {
        for (const key of ['south', 'west', 'north', 'east']) {
          if (!isFiniteNumber(b[key])) fail(file, `meta.bbox.${key} должен быть числом`);
        }
        if (isFiniteNumber(b.south) && isFiniteNumber(b.north) && b.south >= b.north) {
          fail(file, 'meta.bbox.south должен быть меньше meta.bbox.north');
        }
        if (isFiniteNumber(b.west) && isFiniteNumber(b.east) && b.west >= b.east) {
          fail(file, 'meta.bbox.west должен быть меньше meta.bbox.east');
        }
      }
    }
  }

  const dictionaries = ['refs', 'names', 'highways'];
  for (const key of dictionaries) {
    if (!Array.isArray(data[key])) {
      fail(file, `${key} должен быть массивом`);
      continue;
    }
    data[key].forEach((value, i) => {
      if (!isNonEmptyString(value)) fail(file, `${key}[${i}]: ожидается непустая строка`);
    });
    const seen = new Set();
    data[key].forEach((value, i) => {
      if (seen.has(value)) fail(file, `${key}[${i}]: дублирующееся значение "${value}"`);
      seen.add(value);
    });
  }

  const refsLen = Array.isArray(data.refs) ? data.refs.length : 0;
  const namesLen = Array.isArray(data.names) ? data.names.length : 0;
  const highwaysLen = Array.isArray(data.highways) ? data.highways.length : 0;

  if (!Array.isArray(data.milestones)) {
    fail(file, 'milestones должен быть массивом');
  } else {
    data.milestones.forEach((ms, i) => {
      const ctx = `milestones[${i}]`;
      if (!Array.isArray(ms) || ms.length !== 5) {
        fail(file, `${ctx}: ожидается массив [lat, lon, km|null, refId, roadNameId]`);
        return;
      }
      const [lat, lon, km, refId, nameId] = ms;
      if (!isFiniteNumber(lat) || lat < -90 || lat > 90) {
        fail(file, `${ctx}: некорректная широта ${JSON.stringify(lat)}`);
      }
      if (!isFiniteNumber(lon) || lon < -180 || lon > 180) {
        fail(file, `${ctx}: некорректная долгота ${JSON.stringify(lon)}`);
      }
      if (km !== null && !isFiniteNumber(km)) {
        fail(file, `${ctx}: km должен быть числом или null`);
      }
      if (!Number.isInteger(refId) || refId < -1 || refId >= refsLen) {
        fail(file, `${ctx}: refId=${JSON.stringify(refId)} вне диапазона [-1, ${refsLen - 1}]`);
      }
      if (!Number.isInteger(nameId) || nameId < -1 || nameId >= namesLen) {
        fail(file, `${ctx}: roadNameId=${JSON.stringify(nameId)} вне диапазона [-1, ${namesLen - 1}]`);
      }
    });
  }

  let roadPoints = 0;
  let singlePointRoads = 0;
  if (!Array.isArray(data.roads)) {
    fail(file, 'roads должен быть массивом');
  } else {
    data.roads.forEach((road, i) => {
      const ctx = `roads[${i}]`;
      if (!Array.isArray(road) || road.length !== 4) {
        fail(file, `${ctx}: ожидается массив [refId, nameId, highwayId, coords]`);
        return;
      }
      const [refId, nameId, highwayId, coords] = road;
      if (!Number.isInteger(refId) || refId < -1 || refId >= refsLen) {
        fail(file, `${ctx}: refId=${JSON.stringify(refId)} вне диапазона [-1, ${refsLen - 1}]`);
      }
      if (!Number.isInteger(nameId) || nameId < -1 || nameId >= namesLen) {
        fail(file, `${ctx}: nameId=${JSON.stringify(nameId)} вне диапазона [-1, ${namesLen - 1}]`);
      }
      if (!Number.isInteger(highwayId) || highwayId < 0 || highwayId >= highwaysLen) {
        fail(file, `${ctx}: highwayId=${JSON.stringify(highwayId)} вне диапазона [0, ${highwaysLen - 1}]`);
      }
      if (!Array.isArray(coords) || coords.length < 2 || coords.length % 2 !== 0) {
        fail(file, `${ctx}: coords должен быть массивом пар [lat, lon, ...] чётной длины >= 2`);
        return;
      }
      if (coords.length < 4) {
        singlePointRoads++;
        warn(file, `${ctx}: дорога содержит только одну точку (coords.length=2)`);
      }
      roadPoints += coords.length / 2;
      for (let p = 0; p < coords.length; p += 2) {
        const lat = coords[p];
        const lon = coords[p + 1];
        if (!isFiniteNumber(lat) || lat < -90 || lat > 90) {
          fail(file, `${ctx}: coords[${p}] — некорректная широта ${JSON.stringify(lat)}`);
        }
        if (!isFiniteNumber(lon) || lon < -180 || lon > 180) {
          fail(file, `${ctx}: coords[${p + 1}] — некорректная долгота ${JSON.stringify(lon)}`);
        }
      }
    });
  }

  let routeParts = 0;
  let routePoints = 0;
  if (data.routes !== undefined) {
    if (!Array.isArray(data.routes)) {
      fail(file, 'routes должен быть массивом');
    } else {
      const validConfidence = new Set([
        'calibrated', 'official_length', 'name_km_range', 'geometry', 'geometry_heuristic'
      ]);
      data.routes.forEach((route, i) => {
        const ctx = `routes[${i}]`;
        if (!isObject(route)) {
          fail(file, `${ctx}: ожидается объект`);
          return;
        }
        if (!isNonEmptyString(route.id)) fail(file, `${ctx}.id должен быть непустой строкой`);
        if (route.ref !== undefined && typeof route.ref !== 'string') fail(file, `${ctx}.ref должен быть строкой`);
        if (route.name !== undefined && typeof route.name !== 'string') fail(file, `${ctx}.name должен быть строкой`);
        if (route.origin !== undefined && typeof route.origin !== 'string') fail(file, `${ctx}.origin должен быть строкой`);
        if (route.destination !== undefined && typeof route.destination !== 'string') fail(file, `${ctx}.destination должен быть строкой`);
        if (!isFiniteNumber(route.length_km) || route.length_km <= 0) {
          fail(file, `${ctx}.length_km должен быть положительным числом`);
        }
        if (route.confidence !== undefined && !validConfidence.has(route.confidence)) {
          fail(file, `${ctx}.confidence=${JSON.stringify(route.confidence)} неизвестен`);
        }
        if (!Array.isArray(route.parts) || !route.parts.length) {
          fail(file, `${ctx}.parts должен быть непустым массивом`);
          return;
        }
        route.parts.forEach((part, j) => {
          const pctx = `${ctx}.parts[${j}]`;
          if (!isObject(part)) {
            fail(file, `${pctx}: ожидается объект`);
            return;
          }
          if (!isFiniteNumber(part.km_start) || !isFiniteNumber(part.km_end)) {
            fail(file, `${pctx}: km_start/km_end должны быть числами`);
          } else if (part.km_end < part.km_start - 0.001) {
            fail(file, `${pctx}: km_end (${part.km_end}) меньше km_start (${part.km_start})`);
          }
          const pts = part.pts;
          if (!Array.isArray(pts) || pts.length < 4 || pts.length % 2 !== 0) {
            fail(file, `${pctx}.pts должен быть массивом пар [lat, lon, ...] чётной длины >= 4`);
            return;
          }
          routeParts++;
          routePoints += pts.length / 2;
          for (let p = 0; p < pts.length; p += 2) {
            const lat = pts[p];
            const lon = pts[p + 1];
            if (!isFiniteNumber(lat) || lat < -90 || lat > 90) {
              fail(file, `${pctx}.pts[${p}] — некорректная широта ${JSON.stringify(lat)}`);
            }
            if (!isFiniteNumber(lon) || lon < -180 || lon > 180) {
              fail(file, `${pctx}.pts[${p + 1}] — некорректная долгота ${JSON.stringify(lon)}`);
            }
          }
        });
      });
    }
  }

  if (isObject(data.meta) && isObject(data.meta.counts)) {
    const counts = data.meta.counts;
    if (Array.isArray(data.milestones) && counts.milestones !== undefined
      && counts.milestones !== data.milestones.length) {
      fail(file, `meta.counts.milestones=${counts.milestones} не совпадает с фактическим ${data.milestones.length}`);
    }
    if (Array.isArray(data.roads) && counts.roads !== undefined
      && counts.roads !== data.roads.length) {
      fail(file, `meta.counts.roads=${counts.roads} не совпадает с фактическим ${data.roads.length}`);
    }
    if (counts.road_points !== undefined && counts.road_points !== roadPoints) {
      fail(file, `meta.counts.road_points=${counts.road_points} не совпадает с фактическим ${roadPoints}`);
    }
    if (Array.isArray(data.routes) && counts.routes !== undefined
      && counts.routes !== data.routes.length) {
      fail(file, `meta.counts.routes=${counts.routes} не совпадает с фактическим ${data.routes.length}`);
    }
    if (Array.isArray(data.routes) && counts.route_parts !== undefined
      && counts.route_parts !== routeParts) {
      fail(file, `meta.counts.route_parts=${counts.route_parts} не совпадает с фактическим ${routeParts}`);
    }
    if (Array.isArray(data.routes) && counts.route_points !== undefined
      && counts.route_points !== routePoints) {
      fail(file, `meta.counts.route_points=${counts.route_points} не совпадает с фактическим ${routePoints}`);
    }
  }

  if (Array.isArray(data.milestones) || Array.isArray(data.roads)) {
    return {
      milestones: Array.isArray(data.milestones) ? data.milestones.length : 0,
      roads: Array.isArray(data.roads) ? data.roads.length : 0,
      roadPoints,
      singlePointRoads,
      routes: Array.isArray(data.routes) ? data.routes.length : 0,
      routePoints
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// settlements.json (офлайн-список населённых пунктов)
// ---------------------------------------------------------------------------
function validateSettlements() {
  const file = 'settlements.json';
  const data = readJson(file);
  if (!data) return null;

  if (!isObject(data)) {
    fail(file, 'корень должен быть объектом');
    return null;
  }
  if (!isObject(data.meta)) {
    fail(file, 'отсутствует объект meta');
  } else {
    checkRequiredStrings(file, data.meta, ['id', 'title', 'source', 'source_url', 'license'], 'meta');
    if (!isObject(data.meta.radii_m)) {
      fail(file, 'meta.radii_m должен быть объектом');
    }
  }
  if (!Array.isArray(data.places) || data.places.length === 0) {
    fail(file, 'places должен быть непустым массивом');
    return null;
  }
  const radii = isObject(data.meta) && isObject(data.meta.radii_m) ? data.meta.radii_m : {};
  data.places.forEach((item, i) => {
    const ctx = `places[${i}]`;
    if (!Array.isArray(item) || item.length !== 4) {
      fail(file, `${ctx}: ожидается массив [lat, lon, name, type]`);
      return;
    }
    const [lat, lon, name, type] = item;
    if (!isFiniteNumber(lat) || lat < -90 || lat > 90) {
      fail(file, `${ctx}: некорректная широта ${JSON.stringify(lat)}`);
    }
    if (!isFiniteNumber(lon) || lon < -180 || lon > 180) {
      fail(file, `${ctx}: некорректная долгота ${JSON.stringify(lon)}`);
    }
    if (!isNonEmptyString(name)) {
      fail(file, `${ctx}: название должно быть непустой строкой`);
    }
    if (!isNonEmptyString(type)) {
      fail(file, `${ctx}: тип должен быть непустой строкой`);
    } else if (isFiniteNumber(radii[type]) === false || radii[type] <= 0) {
      fail(file, `${ctx}: для типа "${type}" не задан положительный радиус в meta.radii_m`);
    }
  });
  if (isObject(data.meta) && data.meta.count !== undefined && data.meta.count !== data.places.length) {
    fail(file, `meta.count=${data.meta.count} не совпадает с фактическим ${data.places.length}`);
  }
  return {
    places: data.places.length
  };
}

// ---------------------------------------------------------------------------
// content.json (секция fuel — калькулятор топлива)
// ---------------------------------------------------------------------------
function validateFuelSection(file, fuel, data) {
  checkRequiredStrings(file, fuel, [
    'title', 'badge', 'subtitle', 'infoTitle', 'infoHtml', 'modeAria'
  ], 'fuel');

  if (isObject(data.nav)) {
    if (!isObject(data.nav.fuel)) {
      fail(file, 'nav.fuel: отсутствует объект');
    } else {
      checkRequiredStrings(file, data.nav.fuel, ['short', 'long'], 'nav.fuel');
    }
  }

  if (!isObject(fuel.modes)) {
    fail(file, 'fuel.modes: отсутствует объект');
  } else {
    const modes = fuel.modes;
    if (!Array.isArray(modes.order) || modes.order.length === 0) {
      fail(file, 'fuel.modes.order должен быть непустым массивом');
    } else {
      modes.order.forEach((modeId, index) => {
        if (!isNonEmptyString(modeId) || !isObject(modes[modeId])) {
          fail(file, `fuel.modes.order[${index}]: режим "${modeId}" не описан в fuel.modes`);
          return;
        }
        const mode = modes[modeId];
        checkRequiredStrings(file, mode, ['label', 'icon'], `fuel.modes.${modeId}`);
        if (!Array.isArray(mode.fields) || mode.fields.length === 0) {
          fail(file, `fuel.modes.${modeId}.fields должен быть непустым массивом`);
        }
        if (!Array.isArray(mode.results) || mode.results.length === 0) {
          fail(file, `fuel.modes.${modeId}.results должен быть непустым массивом`);
        }
      });
    }
  }

  if (!isObject(fuel.fields)) {
    fail(file, 'fuel.fields: отсутствует объект');
  } else {
    for (const [key, field] of Object.entries(fuel.fields)) {
      const ctx = `fuel.fields.${key}`;
      if (!isObject(field)) {
        fail(file, `${ctx}: должен быть объектом`);
        continue;
      }
      checkRequiredStrings(file, field, ['label'], ctx);
      if (key === 'roundTrip') {
        checkRequiredStrings(file, field, ['hint', 'icon'], ctx);
        if (!isFiniteNumber(field.factor) || field.factor <= 1) {
          fail(file, `${ctx}.factor должен быть числом больше 1`);
        }
        continue;
      }
      checkRequiredStrings(file, field, ['label', 'unit', 'placeholder', 'hint'], ctx);
      if (!isFiniteNumber(field.min) || field.min < 0) {
        fail(file, `${ctx}.min должен быть неотрицательным числом`);
      }
      if (!isFiniteNumber(field.max) || field.max <= 0) {
        fail(file, `${ctx}.max должен быть положительным числом`);
      }
      if (isFiniteNumber(field.min) && isFiniteNumber(field.max) && field.min > field.max) {
        fail(file, `${ctx}: min не может быть больше max`);
      }
      if (typeof field.required !== 'boolean') {
        fail(file, `${ctx}.required должен быть boolean`);
      }
      if (!Number.isInteger(field.decimals) || field.decimals < 0 || field.decimals > 6) {
        fail(file, `${ctx}.decimals должен быть целым числом от 0 до 6`);
      }
    }
    if (isObject(fuel.modes) && Array.isArray(fuel.modes.order)) {
      for (const modeId of fuel.modes.order) {
        const mode = fuel.modes[modeId];
        if (!isObject(mode) || !Array.isArray(mode.fields)) continue;
        for (const key of mode.fields) {
          if (!Object.prototype.hasOwnProperty.call(fuel.fields, key)) {
            fail(file, `fuel.modes.${modeId}.fields: поле "${key}" не описано в fuel.fields`);
          }
        }
      }
    }
  }

  if (!isObject(fuel.results)) {
    fail(file, 'fuel.results: отсутствует объект');
  } else {
    checkRequiredStrings(file, fuel.results, ['title', 'empty'], 'fuel.results');
    if (!isObject(fuel.results.items) || Object.keys(fuel.results.items).length === 0) {
      fail(file, 'fuel.results.items должен быть непустым объектом');
    } else {
      for (const [key, item] of Object.entries(fuel.results.items)) {
        const ctx = `fuel.results.items.${key}`;
        if (!isObject(item)) {
          fail(file, `${ctx}: должен быть объектом`);
          continue;
        }
        checkRequiredStrings(file, item, ['label', 'unit', 'icon'], ctx);
        if (!Number.isInteger(item.decimals) || item.decimals < 0 || item.decimals > 6) {
          fail(file, `${ctx}.decimals должен быть целым числом от 0 до 6`);
        }
      }
      if (isObject(fuel.modes) && Array.isArray(fuel.modes.order)) {
        for (const modeId of fuel.modes.order) {
          const mode = fuel.modes[modeId];
          if (!isObject(mode) || !Array.isArray(mode.results)) continue;
          for (const key of mode.results) {
            if (!Object.prototype.hasOwnProperty.call(fuel.results.items, key)) {
              fail(file, `fuel.modes.${modeId}.results: результат "${key}" не описан в fuel.results.items`);
            }
          }
        }
      }
    }
  }

  if (!isObject(fuel.defaults)) {
    fail(file, 'fuel.defaults: отсутствует объект');
  } else if (isObject(fuel.modes) && Array.isArray(fuel.modes.order) && !fuel.modes.order.includes(fuel.defaults.mode)) {
    fail(file, 'fuel.defaults.mode должен входить в fuel.modes.order');
  }

  if (!isObject(fuel.format)) {
    fail(file, 'fuel.format: отсутствует объект');
  } else {
    checkRequiredStrings(file, fuel.format, ['locale'], 'fuel.format');
  }
  if (!isObject(fuel.settings)) {
    fail(file, 'fuel.settings: отсутствует объект');
  } else {
    checkRequiredStrings(file, fuel.settings, ['storageKey'], 'fuel.settings');
  }
  if (!isObject(fuel.actions)) {
    fail(file, 'fuel.actions: отсутствует объект');
  } else {
    checkRequiredStrings(file, fuel.actions, ['calculate', 'reset'], 'fuel.actions');
  }
  if (!isObject(fuel.errors)) {
    fail(file, 'fuel.errors: отсутствует объект');
  } else {
    checkRequiredStrings(file, fuel.errors, ['required', 'number', 'min', 'max'], 'fuel.errors');
    if (isNonEmptyString(fuel.errors.required) && !fuel.errors.required.includes('{field}')) {
      fail(file, 'fuel.errors.required должен содержать плейсхолдер {field}');
    }
    if (isNonEmptyString(fuel.errors.number) && !fuel.errors.number.includes('{field}')) {
      fail(file, 'fuel.errors.number должен содержать плейсхолдер {field}');
    }
    if (isNonEmptyString(fuel.errors.min) && (!fuel.errors.min.includes('{field}') || !fuel.errors.min.includes('{min}'))) {
      fail(file, 'fuel.errors.min должен содержать плейсхолдеры {field} и {min}');
    }
    if (isNonEmptyString(fuel.errors.max) && (!fuel.errors.max.includes('{field}') || !fuel.errors.max.includes('{max}'))) {
      fail(file, 'fuel.errors.max должен содержать плейсхолдеры {field} и {max}');
    }
  }
  if (!isObject(fuel.notes)) {
    fail(file, 'fuel.notes: отсутствует объект');
  } else {
    checkRequiredStrings(file, fuel.notes, ['saved', 'disclaimer'], 'fuel.notes');
  }
}

// ---------------------------------------------------------------------------
// content.json (секция updates)
// ---------------------------------------------------------------------------
function validateContent() {
  const file = 'content.json';
  const data = readJson(file);
  if (!data) return null;

  if (!isObject(data)) {
    fail(file, 'корень должен быть объектом');
    return null;
  }
  if (!isObject(data.meta)) {
    fail(file, 'отсутствует объект meta');
  } else {
    checkRequiredStrings(file, data.meta, ['lang', 'title', 'description'], 'meta');
  }

  if (!isObject(data.updates)) {
    fail(file, 'отсутствует объект updates');
  } else {
    const updates = data.updates;
    if (typeof updates.manifestUrl !== 'string') {
      fail(file, 'updates.manifestUrl должен быть строкой (пустая строка — проверка выключена)');
    } else if (updates.manifestUrl.trim() && !isHttpUrl(updates.manifestUrl.trim())) {
      fail(file, 'updates.manifestUrl должен быть пустым или корректным http(s)-URL');
    }
    if (!isFiniteNumber(updates.checkIntervalHours) || updates.checkIntervalHours <= 0) {
      fail(file, 'updates.checkIntervalHours должен быть положительным числом');
    }
    if (!isObject(updates.banner)) {
      fail(file, 'отсутствует объект updates.banner');
    } else {
      checkRequiredStrings(file, updates.banner, [
        'kbTitle', 'kbText', 'kbDownloadTitle', 'kbDownloadText', 'kbReadyTitle', 'kbReadyText',
        'updateButton', 'laterButton', 'updating',
        'errorText', 'appTitle', 'appText', 'reloadButton', 'closeAria'
      ], 'updates.banner');
      for (const key of ['kbText', 'kbDownloadText', 'kbReadyText']) {
        if (isNonEmptyString(updates.banner[key]) && !updates.banner[key].includes('{version}')) {
          fail(file, `updates.banner.${key} должен содержать плейсхолдер {version}`);
        }
      }
    }
    if (!isObject(updates.release)) {
      fail(file, 'отсутствует объект updates.release');
    } else {
      checkRequiredStrings(file, updates.release, [
        'availableTitle', 'availableText', 'autoDownloadingText', 'downloadedTitle', 'downloadedText',
        'installButton', 'updateButton', 'openReleaseButton', 'downloadApkButton', 'webAvailableText', 'downloading',
        'permissionRequired', 'downloadError', 'checkButton', 'checking',
        'upToDate', 'availableStatus', 'checkError'
      ], 'updates.release');
      if (isNonEmptyString(updates.release.webAvailableText)
          && !updates.release.webAvailableText.includes('{version}')) {
        fail(file, 'updates.release.webAvailableText должен содержать плейсхолдер {version}');
      }
      if (isNonEmptyString(updates.release.autoDownloadingText)
          && (!updates.release.autoDownloadingText.includes('{version}')
              || !updates.release.autoDownloadingText.includes('{percent}'))) {
        fail(file, 'updates.release.autoDownloadingText должен содержать {version} и {percent}');
      }
      if (isNonEmptyString(updates.release.downloadedTitle)
          && !updates.release.downloadedTitle.includes('{version}')) {
        fail(file, 'updates.release.downloadedTitle должен содержать {version}');
      }
    }
    if (!isObject(updates.sourceUpdates)) {
      fail(file, 'отсутствует объект updates.sourceUpdates');
    } else {
      const src = updates.sourceUpdates;
      if (typeof src.manifestUrl !== 'string') {
        fail(file, 'updates.sourceUpdates.manifestUrl должен быть строкой');
      } else if (src.manifestUrl.trim() && !isHttpUrl(src.manifestUrl.trim())) {
        fail(file, 'updates.sourceUpdates.manifestUrl должен быть пустым или корректным http(s)-URL');
      }
      if (!isFiniteNumber(src.checkIntervalHours) || src.checkIntervalHours <= 0) {
        fail(file, 'updates.sourceUpdates.checkIntervalHours должен быть положительным числом');
      }
      checkRequiredStrings(file, src, [
        'title', 'titleCounter', 'text', 'openButton', 'ackButton', 'closeAria'
      ], 'updates.sourceUpdates');
      if (isNonEmptyString(src.text)) {
        for (const ph of ['{source}', '{summary}', '{date}']) {
          if (!src.text.includes(ph)) fail(file, `updates.sourceUpdates.text должен содержать ${ph}`);
        }
      }
      if (isNonEmptyString(src.titleCounter)
          && (!src.titleCounter.includes('{index}') || !src.titleCounter.includes('{total}'))) {
        fail(file, 'updates.sourceUpdates.titleCounter должен содержать {index} и {total}');
      }
    }
  }

  if (!isObject(data.fuel)) {
    fail(file, 'отсутствует объект fuel (калькулятор топлива)');
  } else {
    validateFuelSection(file, data.fuel, data);
  }

  if (!isObject(data.nav)) {
    fail(file, 'отсутствует объект nav');
  } else {
    checkRequiredStrings(file, data.nav, ['ariaLabel'], 'nav');
    for (const key of ['pdd', 'rights', 'fz', 'map', 'policy', 'orders', 'fuel']) {
      if (!isObject(data.nav[key])) {
        fail(file, `nav.${key}: отсутствует объект`);
      } else {
        checkRequiredStrings(file, data.nav[key], ['short', 'long'], `nav.${key}`);
      }
    }
  }

  return {};
}

// ---------------------------------------------------------------------------
// source_updates.json (автосверка источников)
// ---------------------------------------------------------------------------
function validateSourceUpdatesFile() {
  const file = 'source_updates.json';
  const data = readJson(file);
  if (!data) return null;
  if (!isObject(data)) {
    fail(file, 'корень должен быть объектом');
    return null;
  }
  if (data.schema !== 1) fail(file, 'schema должен быть 1');
  if (typeof data.updatedAt !== 'string') {
    fail(file, 'updatedAt должен быть строкой');
  }
  if (!Array.isArray(data.items)) {
    fail(file, 'items должен быть массивом');
    return null;
  }
  if (data.items.length > 200) warn(file, `items: ${data.items.length} записей (много для уведомлений)`);
  const seenIds = new Set();
  data.items.forEach((item, index) => {
    const ctx = `items[${index}]`;
    if (!isObject(item)) {
      fail(file, `${ctx}: должен быть объектом`);
      return;
    }
    for (const key of ['id', 'detectedAt', 'sourceId', 'source', 'summary', 'url', 'status']) {
      if (!isNonEmptyString(item[key])) fail(file, `${ctx}.${key}: должен быть непустой строкой`);
    }
    if (isNonEmptyString(item.id)) {
      if (seenIds.has(item.id)) fail(file, `${ctx}.id: повторяется ${item.id}`);
      seenIds.add(item.id);
    }
    if (isNonEmptyString(item.detectedAt) && !/^\d{4}-\d{2}-\d{2}T/.test(item.detectedAt)) {
      fail(file, `${ctx}.detectedAt: ожидается ISO-дата`);
    }
    if (isNonEmptyString(item.url) && !isHttpUrl(item.url)) {
      fail(file, `${ctx}.url: должен быть корректным http(s)-URL`);
    }
    if (isNonEmptyString(item.status) && item.status !== 'new') {
      fail(file, `${ctx}.status: ожидается "new"`);
    }
  });
  return { items: data.items.length };
}

// ---------------------------------------------------------------------------
// versions.json (хеши и версия базы знаний)
// ---------------------------------------------------------------------------
function validateVersionsFile() {
  const result = checkVersions();
  for (const message of result.errors) fail(VERSIONS_FILE, message);
  for (const message of result.warnings) warn(VERSIONS_FILE, message);
  return result.ok ? { version: result.version } : null;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
function main() {
  console.log('Валидация данных Gai Helper...\n');

  const results = [
    ['pdd.json', validatePdd()],
    ['rights.json', validateRights()],
    ['fz.json', validateFz()],
    ['orders.json', validateOrders()],
    ['road_offline.json', validateRoadOffline()],
    ['settlements.json', validateSettlements()],
    ['content.json', validateContent()],
    ['source_updates.json', validateSourceUpdatesFile()],
    [VERSIONS_FILE, validateVersionsFile()]
  ];

  for (const [file, result] of results) {
    if (result) {
      const details = Object.entries(result)
        .filter(([, value]) => typeof value === 'number')
        .map(([key, value]) => `${key}: ${value}`)
        .join(', ');
      console.log(`  [OK] ${file}${details ? ` (${details})` : ''}`);
    } else {
      console.log(`  [FAIL] ${file}`);
    }
  }

  if (warnings.length > 0) {
    console.log(`\nПредупреждения (${warnings.length}):`);
    for (const message of warnings) console.log(`  - ${message}`);
  }

  if (errors.length > 0) {
    console.log(`\nОшибки (${errors.length}):`);
    for (const message of errors) console.log(`  - ${message}`);
    console.error('\nВалидация не пройдена.');
    process.exitCode = 1;
    return;
  }

  console.log('\nВалидация пройдена: ошибок нет.');
}

main();
