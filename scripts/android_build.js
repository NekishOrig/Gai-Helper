#!/usr/bin/env node
/*
 * Сборка Android-приложения (Capacitor) одной командой.
 * Кроссплатформенно: работает в Windows (gradlew.bat) и macOS/Linux (./gradlew).
 *
 * Использование:
 *   node scripts/android_build.js sync            — npx cap sync android
 *   node scripts/android_build.js debug           — sync + assembleDebug (APK)
 *   node scripts/android_build.js release         — sync + assembleRelease (APK)
 *   node scripts/android_build.js bundle          — sync + bundleRelease (AAB для Google Play)
 *   node scripts/android_build.js open            — открыть проект в Android Studio
 *   node scripts/android_build.js tasks           — список Gradle-задач (проверка окружения)
 *   node scripts/android_build.js info            — показать версию/ID/подпись (без запуска сборки)
 *
 * Подпись release берётся из android/app/build.gradle:
 *   RELEASE_KEYSTORE_PATH, RELEASE_KEYSTORE_PASSWORD, RELEASE_KEY_ALIAS, RELEASE_KEY_PASSWORD
 *   (переменные окружения или Gradle properties). Секреты не коммитить!
 * Без этих переменных release/AAB собираются неподписанными — для Google Play не годятся.
 */

'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ANDROID_DIR = path.join(ROOT, 'android');
const CAP_CLI = path.join(ROOT, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor');
const IS_WIN = process.platform === 'win32';

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    cwd: opts.cwd || ROOT,
    env: process.env,
    shell: Boolean(opts.shell),
  });
  if (res.error) {
    console.error(`Не удалось запустить ${cmd}: ${res.error.message}`);
    return 1;
  }
  return res.status == null ? 1 : res.status;
}

function capSync() {
  if (!fs.existsSync(CAP_CLI)) {
    console.error('Не найден @capacitor/cli. Выполните: npm install');
    return 1;
  }
  return run(process.execPath, [CAP_CLI, 'sync', 'android']);
}

function gradle(args) {
  if (IS_WIN) {
    return run('cmd.exe', ['/d', '/s', '/c', 'gradlew.bat', ...args], { cwd: ANDROID_DIR });
  }
  return run('./gradlew', args, { cwd: ANDROID_DIR });
}

function readPropertiesFile(file) {
  const props = {};
  if (!fs.existsSync(file)) return props;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    props[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return props;
}

function getSigningConfig() {
  const env = {
    path: process.env.RELEASE_KEYSTORE_PATH || '',
    storePassword: process.env.RELEASE_KEYSTORE_PASSWORD || '',
    alias: process.env.RELEASE_KEY_ALIAS || '',
    keyPassword: process.env.RELEASE_KEY_PASSWORD || '',
  };
  if (env.path && env.storePassword && env.alias && env.keyPassword) return env;
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const candidates = [
    path.join(home, 'keys', 'gai-helper-release.properties'),
    path.join(home, '.gai-helper', 'release-signing.properties'),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const p = readPropertiesFile(file);
    const cfg = {
      path: env.path || p.RELEASE_KEYSTORE_PATH || '',
      storePassword: env.storePassword || p.RELEASE_KEYSTORE_PASSWORD || '',
      alias: env.alias || p.RELEASE_KEY_ALIAS || '',
      keyPassword: env.keyPassword || p.RELEASE_KEY_PASSWORD || '',
    };
    if (cfg.path && cfg.storePassword && cfg.alias && cfg.keyPassword) return cfg;
  }
  return null;
}

function hasReleaseSigning() {
  return Boolean(getSigningConfig());
}

function signingGradleArgs(cfg) {
  if (!cfg) return [];
  return [
    `-PRELEASE_KEYSTORE_PATH=${cfg.path}`,
    `-PRELEASE_KEYSTORE_PASSWORD=${cfg.storePassword}`,
    `-PRELEASE_KEY_ALIAS=${cfg.alias}`,
    `-PRELEASE_KEY_PASSWORD=${cfg.keyPassword}`,
  ];
}

function readGradleProps() {
  const props = {};
  const file = path.join(ANDROID_DIR, 'gradle.properties');
  if (!fs.existsSync(file)) return props;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_.]+)\s*=\s*(.*)\s*$/);
    if (m && !line.trim().startsWith('#')) props[m[1]] = m[2];
  }
  return props;
}

function warnUnsigned() {
  if (hasReleaseSigning()) {
    console.log('[signing] Переменные RELEASE_* заданы — release будет подписан.');
    return;
  }
  console.warn('');
  console.warn('='.repeat(72));
  console.warn('ВНИМАНИЕ: RELEASE_KEYSTORE_PATH / RELEASE_KEYSTORE_PASSWORD /');
  console.warn('RELEASE_KEY_ALIAS / RELEASE_KEY_PASSWORD не заданы.');
  console.warn('Release-сборка получится НЕПОДПИСАННОЙ и не подойдёт для Google Play.');
  console.warn('Создайте upload-keystore и задайте переменные (см. docs/STORE_RELEASE.md).');
  console.warn('='.repeat(72));
  console.warn('');
}

const APK_BASENAME = 'Памятка ГАИ';

function renameApk(kind) {
  if (kind === 'bundle') return;
  const base = path.join(ANDROID_DIR, 'app', 'build', 'outputs');
  const dir = path.join(base, 'apk', kind === 'release' ? 'release' : 'debug');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!/\.apk$/i.test(name)) continue;
    const src = path.join(dir, name);
    const dst = path.join(dir, `${APK_BASENAME}.apk`);
    if (src === dst) continue;
    fs.copyFileSync(src, dst);
    console.log(`[копия] ${path.relative(ROOT, dst)} (имя для установки: ${APK_BASENAME}.apk)`);
    const rootCopy = path.join(ROOT, `${APK_BASENAME}.apk`);
    fs.copyFileSync(src, rootCopy);
    console.log(`[копия] ${APK_BASENAME}.apk (в корне проекта)`);
    break;
  }
}

function printOutputs(kind) {
  const base = path.join(ANDROID_DIR, 'app', 'build', 'outputs');
  const dirs =
    kind === 'bundle'
      ? [path.join(base, 'bundle', 'release')]
      : kind === 'release'
        ? [path.join(base, 'apk', 'release')]
        : [path.join(base, 'apk', 'debug')];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isFile() && /\.(apk|aab)$/i.test(name)) {
        console.log(`[готово] ${path.relative(ROOT, full)} (${(st.size / 1024 / 1024).toFixed(2)} МБ, ${st.mtime.toISOString()})`);
      }
    }
  }
}

function info() {
  const props = readGradleProps();
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'capacitor.config.json'), 'utf8'));
  console.log('appId:            ', cfg.appId);
  console.log('appName:          ', cfg.appName);
  console.log('webDir:           ', cfg.webDir);
  console.log('versionName:      ', process.env.APP_VERSION_NAME || props.APP_VERSION_NAME || '1.0');
  console.log('versionCode:      ', process.env.APP_VERSION_CODE || props.APP_VERSION_CODE || '1');
  console.log('release signing:  ', hasReleaseSigning() ? 'переменные RELEASE_* заданы' : 'НЕ задана (unsigned)');
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '';
  console.log('ANDROID_HOME/SDK: ', sdk || '(не задан в env; используется android/local.properties)');
  console.log('JAVA_HOME:        ', process.env.JAVA_HOME || '(не задан; берётся java из PATH)');
  const localProps = path.join(ANDROID_DIR, 'local.properties');
  if (fs.existsSync(localProps)) {
    const sdkLine = fs.readFileSync(localProps, 'utf8').split(/\r?\n/).find((l) => l.startsWith('sdk.dir='));
    if (sdkLine) {
      const sdkDir = sdkLine.slice('sdk.dir='.length).replace(/\\\\/g, '\\').replace(/\\:/g, ':');
      console.log('local.properties: ', sdkDir, fs.existsSync(sdkDir) ? '(найден)' : '(НЕ найден!)');
    }
  } else {
    console.log('local.properties:  отсутствует (создайте android/local.properties с sdk.dir=... или задайте ANDROID_HOME)');
  }
}

function main() {
  const cmd = (process.argv[2] || 'info').toLowerCase();
  if (cmd === 'info') {
    info();
    return 0;
  }
  if (cmd === 'sync') return capSync();
  if (cmd === 'open') {
    const code = capSync();
    return code || run(process.execPath, [CAP_CLI, 'open', 'android']);
  }
  if (cmd === 'tasks') return gradle(['tasks', '--all']);
  if (cmd === 'debug') {
    const code = capSync();
    if (code) return code;
    const g = gradle(['assembleDebug']);
    if (!g) renameApk('debug');
    if (!g) printOutputs('debug');
    return g;
  }
  if (cmd === 'release' || cmd === 'bundle') {
    warnUnsigned();
    const code = capSync();
    if (code) return code;
    const signingArgs = signingGradleArgs(getSigningConfig());
    const g = gradle([cmd === 'bundle' ? 'bundleRelease' : 'assembleRelease', ...signingArgs]);
    if (!g) renameApk(cmd);
    if (!g) printOutputs(cmd);
    return g;
  }
  console.error(`Неизвестная команда: ${cmd}`);
  console.error('Допустимо: info | sync | debug | release | bundle | open | tasks');
  return 2;
}

process.exitCode = main();
