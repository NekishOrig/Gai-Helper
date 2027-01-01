#!/usr/bin/env node
/*
 * Проверка готовности приложения к публикации в Google Play / App Store.
 * Проверяет согласованность appId/Bundle ID, название, версии, иконки, splash,
 * разрешения, privacy-файлы и отсутствие секретов в индексе git.
 *
 * Запуск: npm run validate:store  (node scripts/validate_store.js)
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const errors = [];
const warnings = [];
const ok = [];

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}
function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}
function check(cond, msg) {
  if (cond) ok.push(msg);
  else errors.push(msg);
}
function warn(cond, msg) {
  if (!cond) warnings.push(msg);
}

// --- PNG header: размеры и наличие альфа-канала ---
function pngInfo(rel) {
  const buf = fs.readFileSync(path.join(ROOT, rel));
  const sig = buf.slice(0, 8).toString('hex');
  if (sig !== '89504e470d0a1a0a') return null;
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25], // 2 = RGB (без альфы), 6 = RGBA
  };
}

// --- 1. Capacitor config ---
const capCfg = JSON.parse(read('capacitor.config.json'));
check(Boolean(capCfg.appId), `capacitor.config.json: appId = ${capCfg.appId}`);
check(Boolean(capCfg.appName), `capacitor.config.json: appName = ${capCfg.appName}`);
check(capCfg.webDir === 'www', 'capacitor.config.json: webDir = www');
warn(
  !/^com\.gai\.app$/.test(capCfg.appId),
  'appId "com.gai.app" очень общий и может быть уже занят в Google Play / App Store. ' +
    'Перед первой публикацией желательно выбрать уникальный reverse-DNS ID (см. docs/STORE_RELEASE.md).'
);

// --- 2. Android ---
const androidAppGradle = read('android/app/build.gradle');
const gradleProps = read('android/gradle.properties');
const stringsXml = read('android/app/src/main/res/values/strings.xml');
const manifestXml = read('android/app/src/main/AndroidManifest.xml');
const plist = read('ios/App/App/Info.plist');
const pbx = read('ios/App/App.xcodeproj/project.pbxproj');

const andAppId = (androidAppGradle.match(/applicationId\s+["']([^"']+)["']/) || [])[1];
const andNamespace = (androidAppGradle.match(/namespace\s*=\s*["']([^"']+)["']/) || [])[1];
const andAppName = (stringsXml.match(/<string name="app_name">([^<]+)<\/string>/) || [])[1];
const andPackageName = (stringsXml.match(/<string name="package_name">([^<]+)<\/string>/) || [])[1];
const andVersionCode = (gradleProps.match(/^APP_VERSION_CODE\s*=\s*(\d+)/m) || [])[1];
const andVersionName = (gradleProps.match(/^APP_VERSION_NAME\s*=\s*([^\s#]+)/m) || [])[1];

check(andAppId === capCfg.appId, `Android applicationId совпадает с appId (${andAppId})`);
check(andNamespace === capCfg.appId, `Android namespace совпадает с appId (${andNamespace})`);
check(andPackageName === capCfg.appId, `strings.xml package_name совпадает с appId (${andPackageName})`);
check(andAppName === capCfg.appName, `Android app_name совпадает с appName (${andAppName})`);
check(Boolean(andVersionCode) && Number(andVersionCode) >= 1, `Android versionCode = ${andVersionCode}`);
check(/^\d+\.\d+(\.\d+)?$/.test(andVersionName || ''), `Android versionName = ${andVersionName}`);
check(/android:allowBackup="false"/.test(manifestXml), 'AndroidManifest: allowBackup="false"');
check(/android:usesCleartextTraffic="true"/.test(manifestXml) === false, 'AndroidManifest: нет usesCleartextTraffic=true');

const perms = [...manifestXml.matchAll(/uses-permission[^>]*android:name="([^"]+)"/g)].map((m) => m[1]);
const allowedPerms = new Set([
  'android.permission.INTERNET',
  'android.permission.ACCESS_FINE_LOCATION',
  'android.permission.ACCESS_COARSE_LOCATION',
  'android.permission.REQUEST_INSTALL_PACKAGES',
]);
check(perms.length > 0, `Android permissions: ${perms.map((p) => p.split('.').pop()).join(', ')}`);
check(perms.every((p) => allowedPerms.has(p)), 'AndroidManifest: минимальные разрешения (INTERNET + геолокация + установка обновлений)');
check(perms.includes('android.permission.REQUEST_INSTALL_PACKAGES'), 'AndroidManifest: есть REQUEST_INSTALL_PACKAGES');
const androidPkgDir = `android/app/src/main/java/${capCfg.appId.replace(/\./g, '/')}`;
check(exists(`${androidPkgDir}/AppUpdatePlugin.java`), 'Android: нативный плагин обновлений AppUpdatePlugin.java');
check(
  read(`${androidPkgDir}/MainActivity.java`).includes('AppUpdatePlugin.class'),
  'Android: AppUpdatePlugin зарегистрирован в MainActivity'
);
check(perms.includes('android.permission.ACCESS_FINE_LOCATION'), 'AndroidManifest: есть ACCESS_FINE_LOCATION');
check(perms.includes('android.permission.ACCESS_COARSE_LOCATION'), 'AndroidManifest: есть ACCESS_COARSE_LOCATION');

// --- 3. iOS ---
const iosBundleId = (pbx.match(/PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);/) || [])[1];
const iosMarketing = [...pbx.matchAll(/MARKETING_VERSION = ([^;]+);/g)].map((m) => m[1]);
const iosBuild = [...pbx.matchAll(/CURRENT_PROJECT_VERSION = ([^;]+);/g)].map((m) => m[1]);
const iosName = (plist.match(/<key>CFBundleDisplayName<\/key>\s*<string>([^<]+)<\/string>/) || [])[1];

check(iosBundleId === capCfg.appId, `iOS PRODUCT_BUNDLE_IDENTIFIER совпадает с appId (${iosBundleId})`);
check(iosName === capCfg.appName, `iOS CFBundleDisplayName совпадает с appName (${iosName})`);
check(new Set(iosMarketing).size === 1 && iosMarketing[0] === andVersionName,
  `iOS MARKETING_VERSION = ${[...new Set(iosMarketing)].join('/')} (Android versionName = ${andVersionName})`);
check(new Set(iosBuild).size === 1 && iosBuild[0] === andVersionCode,
  `iOS CURRENT_PROJECT_VERSION = ${[...new Set(iosBuild)].join('/')} (Android versionCode = ${andVersionCode})`);
check(/<key>NSLocationWhenInUseUsageDescription<\/key>/.test(plist), 'iOS Info.plist: NSLocationWhenInUseUsageDescription');
check(/<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/.test(plist), 'iOS Info.plist: ITSAppUsesNonExemptEncryption=false');
check(/App\/CapApp-SPM\/Package\.swift/.test('App/CapApp-SPM/Package.swift') && exists('ios/App/CapApp-SPM/Package.swift'),
  'iOS: проект Capacitor 8 на Swift Package Manager (Package.swift)');
check(exists('ios/App/App.xcodeproj/project.pbxproj'), 'iOS: Xcode-проект ios/App/App.xcodeproj');
check(exists('ios/App/App/AppDelegate.swift') && exists('ios/App/App/SceneDelegate.swift'), 'iOS: AppDelegate/SceneDelegate');
check(
  exists('ios/App/App/NativeMapPlugin.swift') && exists('ios/App/App/NativeMapView.swift') && exists('ios/App/App/MainViewController.swift'),
  'iOS: нативная офлайн-карта (NativeMapPlugin/NativeMapView/MainViewController)'
);
check(
  ['NativeMapPlugin.swift', 'NativeMapView.swift', 'MainViewController.swift']
    .every((f) => pbx.includes(`${f} in Sources`)),
  'iOS: Swift-файлы нативной карты добавлены в target App (project.pbxproj)'
);
check(/MainViewController/.test(read('ios/App/App/SceneDelegate.swift')), 'iOS: SceneDelegate использует MainViewController');
check(
  exists('ios/App/App/AppUpdatePlugin.swift') &&
    pbx.includes('AppUpdatePlugin.swift in Sources') &&
    read('ios/App/App/MainViewController.swift').includes('AppUpdatePlugin()'),
  'iOS: плагин обновлений AppUpdatePlugin.swift добавлен в target App'
);

// --- 2.1. Версия приложения (package.json / app-version.json / Android / iOS) ---
if (exists('www/app-version.json')) {
  const appVersion = JSON.parse(read('www/app-version.json'));
  check(appVersion.version === andVersionName && String(appVersion.versionCode) === String(andVersionCode),
    `www/app-version.json = ${appVersion.version} (${appVersion.versionCode}) синхронен с Android`);
  const pkg = JSON.parse(read('package.json'));
  check(pkg.version === appVersion.version, `package.json version = ${pkg.version} совпадает с app-version.json`);
} else {
  errors.push('Нет www/app-version.json');
}
check(exists('ios/.gitignore'), 'iOS: .gitignore (public/, DerivedData, xcuserdata игнорируются)');

// --- 4. Иконки и splash ---
const wwwManifest = JSON.parse(read('www/manifest.json'));
check(wwwManifest.icons.some((i) => /192x192/.test(i.sizes)), 'PWA manifest: иконка 192x192');
check(wwwManifest.icons.some((i) => /512x512/.test(i.sizes)), 'PWA manifest: иконка 512x512');
for (const rel of ['www/icons/icon-192.png', 'www/icons/icon-512.png', 'resources/icon.png']) {
  check(exists(rel), `Есть ${rel}`);
}

const iosIcon = 'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png';
if (exists(iosIcon)) {
  const info = pngInfo(iosIcon);
  check(info && info.width === 1024 && info.height === 1024, `iOS AppIcon 1024x1024 (${info && info.width}x${info && info.height})`);
  check(info && info.colorType !== 6 && info.colorType !== 4, `iOS AppIcon без альфа-канала (PNG colorType=${info && info.colorType})`);
} else {
  errors.push(`Нет ${iosIcon}`);
}
for (const name of ['splash-2732x2732.png', 'splash-2732x2732-1.png', 'splash-2732x2732-2.png']) {
  const rel = `ios/App/App/Assets.xcassets/Splash.imageset/${name}`;
  if (exists(rel)) {
    const info = pngInfo(rel);
    check(info && info.width === 2732 && info.height === 2732, `iOS Splash ${name} 2732x2732`);
  } else errors.push(`Нет ${rel}`);
}

const mipDensities = ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'];
for (const d of mipDensities) {
  for (const f of ['ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_foreground.png']) {
    const rel = `android/app/src/main/res/mipmap-${d}/${f}`;
    if (!exists(rel)) errors.push(`Нет ${rel}`);
  }
}
check(exists('android/app/src/main/res/mipmap-anydpi-v26/ic_launcher_round.xml'), 'Android adaptive icon (anydpi-v26)');
const splashFiles = [
  'drawable/splash.png',
  'drawable-land-mdpi/splash.png', 'drawable-land-hdpi/splash.png', 'drawable-land-xhdpi/splash.png',
  'drawable-land-xxhdpi/splash.png', 'drawable-land-xxxhdpi/splash.png',
  'drawable-port-mdpi/splash.png', 'drawable-port-hdpi/splash.png', 'drawable-port-xhdpi/splash.png',
  'drawable-port-xxhdpi/splash.png', 'drawable-port-xxxhdpi/splash.png',
];
const missingSplash = splashFiles.filter((f) => !exists(`android/app/src/main/res/${f}`));
check(missingSplash.length === 0, `Android splash-экраны (${splashFiles.length} шт.)`);
if (missingSplash.length) errors.push(`Нет Android splash: ${missingSplash.join(', ')}`);

// --- 5. Store-документы и приватность ---
for (const rel of ['PRIVACY.md', 'DISCLAIMER.md', 'docs/STORE_RELEASE.md']) {
  check(exists(rel), `Есть ${rel}`);
}
if (exists('docs/store/feature-graphic-1024x500.png')) {
  const fg = pngInfo('docs/store/feature-graphic-1024x500.png');
  check(fg && fg.width === 1024 && fg.height === 500, 'Feature graphic Google Play 1024x500');
}

// --- 6. Секреты не должны быть в git-индексе ---
const gitRes = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' });
if (gitRes.status === 0) {
  const tracked = gitRes.stdout.split(/\r?\n/).filter(Boolean);
  const sensitive = tracked.filter((f) =>
    /(^|\/)(\.env($|\.)|my-release-key|.*\.(jks|keystore|p12|pfx|pem|key)|google-services\.json|local\.properties)$/.test(f) &&
    !/(^|\/)\.env\.example$/.test(f)
  );
  check(sensitive.length === 0, 'В git-индексе нет секретов/keystore/.env/local.properties');
  if (sensitive.length) errors.push(`В git отслеживаются секретные файлы: ${sensitive.join(', ')}`);
  const ignoredNeed = ['my-release-key', '*.keystore', '*.jks', '.env', 'android/local.properties'];
  const gi = read('.gitignore');
  check(ignoredNeed.every((x) => gi.includes(x)), '.gitignore исключает keystore/.env/local.properties');
} else {
  warnings.push('git недоступен — проверка индекса на секреты пропущена');
}

// --- Вывод ---
console.log('Проверка готовности к Google Play / App Store\n');
for (const line of ok) console.log(`  [OK] ${line}`);
if (warnings.length) {
  console.log('\nПредупреждения:');
  for (const line of warnings) console.log(`  [WARN] ${line}`);
}
if (errors.length) {
  console.log('\nОшибки:');
  for (const line of errors) console.log(`  [FAIL] ${line}`);
  console.log(`\nПроверка не пройдена: ошибок ${errors.length}.`);
  process.exit(1);
}
console.log(`\nПроверка пройдена: ${ok.length} проверок, ошибок нет.`);
