#!/usr/bin/env node
'use strict';

/**
 * Сборка www/data/orders.json — полный текст Приказа МВД России от 02.05.2023 № 264
 * (ред. от 09.10.2026) «Об утверждении Порядка осуществления надзора за соблюдением
 * участниками дорожного движения требований законодательства Российской Федерации
 * о безопасности дорожного движения».
 *
 * Источник: КонсультантПлюс, https://www.consultant.ru/document/cons_doc_LAW_451297/
 * Скрипт скачивает страницы приказа и глав I–IX, извлекает текст и сноски,
 * формирует структурированный JSON. Приложения N 1–16 — рекомендуемые образцы
 * процессуальных документов (в JSON попадает список с названиями и ссылками).
 *
 * Запуск: node scripts/build_order264.js
 */

const fs = require('fs');
const path = require('path');

const BASE = 'https://www.consultant.ru/document/cons_doc_LAW_451297/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';

const ORDER_HASH = '2ff7a8c72de3994f30496a0ccbb1ddafdaddf518';
const CHAPTERS = [
  { id: 'ch1', hash: '436cfccc532b7f7b8ff7f4d9b12d8c0a94404df2' },
  { id: 'ch2', hash: '176f59f66c579820b6c4f61e3471423e999e4393' },
  { id: 'ch3', hash: '9328c24a187adb281384abfff5b641f4a5d117af' },
  { id: 'ch4', hash: 'c5ac080c46012c71eaee2a2ce26f379d7ab6634f' },
  { id: 'ch5', hash: '84153c38761eab236cd1ec5bd9cecf2559a2e1a7' },
  { id: 'ch6', hash: '083b41d2b4d8dd95bcda1b2f5d5191b8015fe34c' },
  { id: 'ch7', hash: 'c6904c5ff4bbb0731e4335f4e5f602cb65322ee1' },
  { id: 'ch8', hash: '83ca690194fb054868a05886fb8cbdfba13d38dd' },
  { id: 'ch9', hash: 'b6a56db5442031653d0abea10eb0b35bf3e01201' }
];
const APPENDICES = [
  ['1', 'Протокол осмотра места совершения административного правонарушения (Рекомендуемый образец)', '29cb2e35084bf6197554e49b1a091f41fc8f69dd'],
  ['2', 'Схема места совершения административного правонарушения (Рекомендуемый образец)', '448b0d3cfcb844dc016ccba2e8940303120170a4'],
  ['3', 'Протокол об административном правонарушении (Рекомендуемый образец)', '94f95ffa192b7c0e983a62053e370218864054c1'],
  ['4', 'Объяснения (Рекомендуемый образец)', '5b172957257ee2da7c2a2bb210ce54d0ca149ba0'],
  ['5', 'Показания (Рекомендуемый образец)', '8d88abd67a13deda91848466cd3b88619ee7feef'],
  ['6', 'Постановление по делу об административном правонарушении (Рекомендуемый образец)', '2e23328cde047e156ca2e227d5c8ef8d9fa879f9'],
  ['7', 'Определение о возбуждении дела об административном правонарушении и проведении административного расследования (Рекомендуемый образец)', '3082f3baf27287ed52c9b45f98e72f366081c65a'],
  ['8', 'Определение об отказе в возбуждении дела об административном правонарушении (Рекомендуемый образец)', '159ce0ccc3dd5df1e4d30d046be4abea49c5503d'],
  ['9', 'Протокол о доставлении (Рекомендуемый образец)', '1378370359fd50994e25cbf66946228356c1c541'],
  ['10', 'Протокол об административном задержании (Рекомендуемый образец)', '6a74cd3c408158e35eeb1cf25eabce797f408460'],
  ['11', 'Протокол о личном досмотре, досмотре вещей, находящихся при физическом лице (Рекомендуемый образец)', '68e5b85c150a19fc65931748ecde291927a48b85'],
  ['12', 'Протокол о досмотре транспортного средства (Рекомендуемый образец)', 'e9b221a9f6a666f519a306230c61dc8e48406bc7'],
  ['13', 'Протокол об изъятии вещей и документов (Рекомендуемый образец)', 'e543c282cca17563644e6a343646b143226ff935'],
  ['14', 'Протокол об отстранении от управления транспортным средством (Рекомендуемый образец)', 'd534c10ddcc0e0393d5eed1f0d212975f4774167'],
  ['15', 'Протокол о задержании транспортного средства (Рекомендуемый образец)', 'be4fc81c3b8989d2fc9500e0ba3817e5534e5244'],
  ['16', 'Протокол об аресте товаров, транспортных средств и иных вещей (Рекомендуемый образец)', '1284fae7260be42fd5bbda755d448b4a79f0003b']
];

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#8470;/g, '№')
    .replace(/&laquo;/g, '«')
    .replace(/&raquo;/g, '»')
    .replace(/&mdash;/g, '—')
    .replace(/&#8212;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&amp;/g, '&');
}

function extractContentHtml(html) {
  const start = html.indexOf('<div class="document-page__content');
  if (start < 0) throw new Error('content div not found');
  let end = html.indexOf('<div class="full-text document-page_left-padding">', start);
  if (end < 0) end = html.indexOf('<div class="pages">', start);
  if (end < 0) end = html.length;
  return html.slice(start, end);
}

function parsePage(html) {
  const content = extractContentHtml(html);
  // Каждый абзац/заголовок — отдельный блок
  const rawBlocks = content.match(/<(h1|h2|p)[^>]*>[\s\S]*?<\/\1>/g) || [];
  const lines = [];
  for (const block of rawBlocks) {
    let text = decodeEntities(block.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    if (text) lines.push(text);
  }
  return lines;
}

function splitMainFootnotes(lines) {
  const main = [];
  const footnotes = [];
  let inFootnotes = false;
  for (const line of lines) {
    if (/^-{10,}$/.test(line)) {
      inFootnotes = true;
      continue;
    }
    if (inFootnotes) {
      if (/^<\d+>/.test(line) || /^\(/.test(line)) {
        footnotes.push(line);
        continue;
      }
      inFootnotes = false;
    }
    main.push(line);
  }
  return { main, footnotes };
}

async function fetchHtml(url) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          'Accept': 'text/html,application/xhtml+xml',
          'Accept-Language': 'ru-RU,ru;q=0.9'
        }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();
      if (!html.includes('document-page__content')) throw new Error('unexpected page structure');
      return html;
    } catch (err) {
      lastErr = err;
      await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function cleanTitle(title) {
  // «I. Общие положения» → number: I, name: Общие положения
  const m = String(title).match(/^([IVXLC]+)\.\s*(.+)$/);
  return m ? { number: m[1], name: m[2] } : { number: '', name: String(title) };
}

async function main() {
  console.log('Загрузка приказа № 264 с КонсультантПлюс…');
  const orderHtml = await fetchHtml(BASE + ORDER_HASH + '/');
  const orderLines = parsePage(orderHtml);
  const orderSplit = splitMainFootnotes(orderLines);

  const chapters = [];
  for (let i = 0; i < CHAPTERS.length; i++) {
    const ch = CHAPTERS[i];
    const url = BASE + ch.hash + '/';
    const html = await fetchHtml(url);
    const lines = parsePage(html);
    const split = splitMainFootnotes(lines);
    if (!split.main.length) throw new Error(`empty chapter ${ch.id}`);
    // Заголовок главы — первая строка вида «I. ...»
    let title = split.main[0];
    let paragraphs = split.main.slice(1);
    if (!/^[IVXLC]+\.\s/.test(title)) {
      title = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX'][i] + '. Глава';
      paragraphs = split.main;
    }
    const t = cleanTitle(title);
    chapters.push({
      id: ch.id,
      number: t.number,
      title: title,
      name: t.name,
      url,
      paragraphs,
      footnotes: split.footnotes
    });
    console.log(`  ${title}: абзацев ${paragraphs.length}, сносок ${split.footnotes.length}`);
  }

  const data = {
    meta: {
      title: 'Приказ МВД России от 02.05.2023 № 264',
      documentTitle: 'Об утверждении Порядка осуществления надзора за соблюдением участниками дорожного движения требований законодательства Российской Федерации о безопасности дорожного движения',
      registered: 'Зарегистрировано в Минюсте России 30.06.2023 № 74087',
      edition: 'ред. от 09.10.2026 (Приказ МВД России от 09.10.2026 № 818)',
      source: 'КонсультантПлюс',
      sourceUrl: BASE,
      updated: '2026-12-31',
      chaptersCount: chapters.length,
      note: 'Полный текст приказа и Порядка (главы I–IX) приведён по официальной публикации в справочной правовой системе КонсультантПлюс. Приложения № 1–16 являются рекомендуемыми образцами процессуальных документов и доступны по ссылкам в конце текста.'
    },
    order: {
      title: 'Приказ МВД России от 2 мая 2023 г. № 264',
      paragraphs: orderSplit.main,
      footnotes: orderSplit.footnotes,
      url: BASE + ORDER_HASH + '/'
    },
    chapters,
    appendices: APPENDICES.map(([number, title, hash]) => ({
      number,
      title: `Приложение № ${number}. ${title}`,
      url: BASE + hash + '/'
    }))
  };

  const outPath = path.join(__dirname, '..', 'www', 'data', 'orders.json');
  fs.writeFileSync(outPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  const totalParas = chapters.reduce((s, c) => s + c.paragraphs.length, 0) + orderSplit.main.length;
  console.log(`Готово: ${chapters.length} глав, ${totalParas} абзацев, ${data.appendices.length} приложений.`);
  console.log(`Файл: ${outPath} (${(fs.statSync(outPath).size / 1024).toFixed(1)} КБ)`);
}

main().catch(err => { console.error(err); process.exit(1); });
