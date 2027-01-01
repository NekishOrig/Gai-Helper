# Публикация «Памятки ГАИ» в Google Play и App Store

Пошаговая инструкция: сборка Android (APK/AAB), подготовка iOS-проекта и прохождение
проверок магазинов. Все команды выполняются из корня репозитория, если не указано иное.

> **Важно:** приложение — неофициальный справочный помощник. Это нигде не должно
> теряться: в описании магазина, в первом экране и в ответах на вопросы Play Console /
> App Store Connect указывайте, что приложение не является официальным приложением
> МВД России, ГИБДД/Госавтоинспекции и не издаётся от их имени.

---

## 1. Текущая конфигурация

| Параметр | Значение | Где задано |
|---|---|---|
| Название | `Памятка ГАИ` | `capacitor.config.json`, `android/.../strings.xml`, `ios/App/App/Info.plist` |
| App ID / Bundle ID | `com.nekishorig.gaihelper` | `capacitor.config.json`, `android/app/build.gradle`, `ios/App/App.xcodeproj/project.pbxproj` |
| Версия Android | `versionCode=1`, `versionName=1.0` | `android/gradle.properties` (`APP_VERSION_CODE`, `APP_VERSION_NAME`) |
| Версия iOS | `CURRENT_PROJECT_VERSION=1`, `MARKETING_VERSION=1.0` | `ios/App/App.xcodeproj/project.pbxproj` |
| Android SDK | minSdk 24, compile/target SDK 36 | `android/variables.gradle` |
| iOS | iOS 15.0+, iPhone (`TARGETED_DEVICE_FAMILY = 1`), Swift Package Manager | `ios/App/CapApp-SPM/Package.swift`, `project.pbxproj` |
| Разрешения Android | `INTERNET`, `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION` | `AndroidManifest.xml` |
| Разрешения iOS | `NSLocationWhenInUseUsageDescription` | `Info.plist` |
| Web-бандл | `www/` копируется в `android/app/src/main/assets/public` и `ios/App/App/public` | `capacitor.config.json` |
| Плагины Capacitor | только `@capacitor/core`, `@capacitor/android`, `@capacitor/ios` | `package.json` |

Проверка согласованности всех значений и ассетов:

```powershell
npm run validate:store
```

### App ID `com.nekishorig.gaihelper`

Выбран уникальный идентификатор на базе ника владельца проекта: `com.nekishorig.gaihelper`.
Общий `com.gai.app` не используется. Идентификатор приложения **нельзя изменить после
первой публикации** (придётся создавать новое приложение), поэтому перед публикацией
убедитесь, что он свободен в Google Play и App Store Connect.

Если в будущем меняете ID, обновите **все** места и выполните `npm run android:sync` и
`npm run ios:sync`, затем `npm run validate:store`:

1. `capacitor.config.json` → `appId`.
2. `android/app/build.gradle` → `namespace` и `applicationId`.
3. `android/app/src/main/res/values/strings.xml` → `package_name`, `custom_url_scheme`.
4. `android/app/src/main/java/com/nekishorig/gaihelper/*.java` — каталог и `package` у всех классов (`MainActivity.java`, `NativeMapPlugin.java`, `NativeMapView.java` и др.): перенести каталог `com/nekishorig/gaihelper` в новый путь и заменить `package com.nekishorig.gaihelper;`.
5. `ios/App/App.xcodeproj/project.pbxproj` → `PRODUCT_BUNDLE_IDENTIFIER` (2 вхождения: Debug/Release).
6. `android/app/src/androidTest` и `android/app/src/test` — тестовые пакеты (не обязательны для релиза, но лучше поправить/удалить).

После смены `namespace` старые файлы `android/app/src/main/java/com/nekishorig/gaihelper/...`
нужно перенести в новый каталог. `validate_store.js` проверяет совпадение всех ID.

---

## 2. Иконки, splash и версии

Мастер-иконка — `resources/icon.png` (1024×1024, full-bleed, без альфа-канала).
Все Android/iOS-ассеты генерируются из неё и `www/icons/icon-512.png`:

```powershell
python scripts/generate_app_icons.py   # или npm run assets:generate
```

Скрипт обновляет:
- Android: `mipmap-*/ic_launcher.png`, `ic_launcher_round.png`, `ic_launcher_foreground.png`
  (adaptive foreground + фон `#0E1A57`) и 11 splash-файлов `drawable*/splash.png`;
- iOS: `AppIcon.appiconset/AppIcon-512@2x.png` (1024×1024, RGB без альфы — требование App Store)
  и `Splash.imageset/splash-2732x2732*.png`.

Перед каждым релизом поднимайте версию **везде одинаково**:

- `android/gradle.properties`: `APP_VERSION_CODE` (целое, строго +1) и `APP_VERSION_NAME` (например `1.0.1`);
- `ios/App/App.xcodeproj/project.pbxproj`: `CURRENT_PROJECT_VERSION` (целое, +1) и `MARKETING_VERSION` (например `1.0.1`) — в обоих конфигурациях (Debug/Release);
- `www/sw.js`: `CACHE_NAME` (`gai-coap-v20` → `v21` и т. д.), чтобы обновился офлайн-кэш.

Замечание: `MARKETING_VERSION`/`CURRENT_PROJECT_VERSION` удобнее править в Xcode
(Target → General → Identity), но на Windows можно и текстовым редактором в `project.pbxproj`.

---

## 3. Android: сборка APK и AAB

### 3.1. Проверка окружения

Нужны JDK 21 (проект компилируется под Java 21) и Android SDK с платформами
`android-36` и build-tools 36. SDK ищется в `ANDROID_HOME` / `ANDROID_SDK_ROOT` или в
`android/local.properties` (`sdk.dir=...`, файл в `.gitignore`).

```powershell
npm install
npm run android:info
```

`android:info` покажет appId, версию, наличие переменных подписи и путь к SDK.

### 3.2. Debug APK (для проверки на устройстве)

```powershell
npm run android:debug
# APK: android/app/build/outputs/apk/debug/Памятка ГАИ.apk
```

Установка на подключённый телефон (USB-отладка):

```powershell
adb install -r "android\app\build\outputs\apk\debug\Памятка ГАИ.apk"
```

### 3.3. Upload-keystore (один раз, хранить в тайне)

Google Play принимает AAB, подписанный **upload-ключом** (при первом релизе
включается Play App Signing — Google хранит ключ подписи приложения, вы подписываете
загрузки upload-ключом). Keystore и пароли **нельзя** коммитить: `my-release-key/`,
`*.jks`, `*.keystore` уже в `.gitignore`. Папка `my-release-key/` в репозитории пустая
и в git не попадает.

```powershell
# создать ключ (RSA 4096, срок 10000 дней ~ 27 лет)
# если keytool не в PATH, укажите полный путь, например:
#   & "C:\Program Files\Java\jdk-21.0.12.1\bin\keytool.exe" ...
keytool -genkeypair -v -keystore "$env:USERPROFILE\keys\gai-helper-upload.jks" `
  -alias gai-helper -keyalg RSA -keysize 4096 -validity 10000
```

`keytool` входит в JDK (`<JDK>\bin\keytool.exe`), но на Windows может не быть в PATH —
тогда вызовите его по полному пути (установленный JDK можно найти командой
`java -XshowSettings:properties -version`, свойство `java.home`). На вопрос о пароле
задайте длинный пароль и сохраните его в менеджере паролей. Сделайте резервную копию
`.jks` в двух надёжных местах: потеря upload-ключа потребует перевыпуска через
поддержку Google Play.

### 3.4. Переменные подписи

`android/app/build.gradle` читает `RELEASE_KEYSTORE_PATH`, `RELEASE_KEYSTORE_PASSWORD`,
`RELEASE_KEY_ALIAS`, `RELEASE_KEY_PASSWORD` из переменных окружения **или** Gradle-свойств
(`-PRELEASE_...=...` либо `%USERPROFILE%\.gradle\gradle.properties`).

PowerShell (на текущую сессию):

```powershell
$env:RELEASE_KEYSTORE_PATH = "$env:USERPROFILE\keys\gai-helper-upload.jks"
$env:RELEASE_KEYSTORE_PASSWORD = "ПАРОЛЬ_ОТ_KEYSTORE"
$env:RELEASE_KEY_ALIAS = "gai-helper"
$env:RELEASE_KEY_PASSWORD = "ПАРОЛЬ_ОТ_КЛЮЧА"
```

Не записывайте реальные значения в `.env.example`, `gradle.properties` или скрипты.
В CI используйте GitHub Actions Secrets.

`scripts/android_build.js` (`npm run android:release` / `android:bundle`) дополнительно
ищет файл `%USERPROFILE%\keys\gai-helper-release.properties` (или
`~/.gai-helper/release-signing.properties`) с теми же четырьмя ключами
`RELEASE_KEYSTORE_PATH`, `RELEASE_KEYSTORE_PASSWORD`, `RELEASE_KEY_ALIAS`,
`RELEASE_KEY_PASSWORD` и сам передаёт их Gradle через `-P...`. Файл и `.jks` лежат
вне репозитория и в git не попадают. Для GitHub-Releases обновлений **все** публикуемые
APK должны быть подписаны одним и тем же ключом (иначе Android не установит обновление
поверх старой версии).

### 3.5. Сборка AAB для Google Play

```powershell
npm run android:sync    # обязательно после любых правок www/
npm run android:bundle  # sync + gradlew bundleRelease
# AAB: android/app/build/outputs/bundle/release/app-release.aab
```

APK для ручной установки/раздачи (не для Play):

```powershell
npm run android:release
# APK: android/app/build/outputs/apk/release/Памятка ГАИ.apk
```

Если переменные `RELEASE_*` не заданы, скрипт выведет предупреждение и соберёт
**неподписанный** AAB/APK (файл может называться иначе, например `app-release-unsigned.apk`);
такой файл для Google Play не годится.

Проверить подпись AAB (опционально, через `jarsigner` из JDK):

```powershell
jarsigner -verify -verbose -certs android\app\build\outputs\bundle\release\app-release.aab | Select-Object -Last 5
```

Проверить содержимое и установить локально можно через `bundletool`
(`bundletool build-apks --bundle=... --output=...apks --mode=universal`), но для Play
это не обязательно — Play Console сам проверит AAB при загрузке.

**Перед сборкой:** `npm test` (данные + store-валидация), `npx cap sync android`
(входит в `npm run android:bundle`), подняты версии, заменены иконки/splash.

---

## 4. iOS: подготовка сделана, сборка — только на macOS

Проект `ios/App/App.xcodeproj` уже сгенерирован (`npx cap add ios`, Capacitor 8,
Swift Package Manager — **Podfile/CocoaPods не используется**, зависимости тянутся из
`https://github.com/ionic-team/capacitor-swift-pm.git`). `npx cap sync ios` работает и
на Windows (копирует `www/` в `ios/App/App/public` и обновляет `Package.swift`), но
скомпилировать и подписать IPA можно только на Mac с Xcode.

Уже настроено:
- Bundle ID `com.nekishorig.gaihelper`, Display Name `Памятка ГАИ`, версии `1.0` (build `1`);
- `NSLocationWhenInUseUsageDescription` (без него WKWebView падает при запросе геолокации);
- `ITSAppUsesNonExemptEncryption = false` (используется только стандартный HTTPS, экспортная декларация не требуется);
- только портретная ориентация на iPhone, `TARGETED_DEVICE_FAMILY = 1` (iPhone);
- иконка 1024×1024 без альфы и splash 2732×2732 в `Assets.xcassets`;
- нативная офлайн-карта iOS: `ios/App/App/NativeMapView.swift` (Core Graphics, локальные тайлы из `public/assets/map`, pan/pinch/инерция/двойной тап, кнопки +/− и «к местоположению», маркер GPS, масштабная линейка, тёмная тема) и `ios/App/App/NativeMapPlugin.swift` (Capacitor-плагин `NativeMap`, тот же JS API, что на Android: `mount`, `setBounds`, `setState`, `setView`, `unmount`; события `state`, `locate`, `error`). Плагин зарегистрирован вручную в `ios/App/App/MainViewController.swift` (`capacitorDidLoad` → `bridge?.registerPluginInstance(NativeMapPlugin())`), который используется в `SceneDelegate.swift` и `Main.storyboard`. Все три Swift-файла добавлены в target **App** (`project.pbxproj`), поэтому `npm run ios:sync` их не удаляет; `www/index.html` использует нативную карту на `android` и `ios`.

> **Важно:** на Windows iOS-код не компилировался (нет Xcode/Swift-компилятора для iOS) — первая сборка и проверка на Mac обязательны; возможны мелкие правки Swift-компиляции.

### 4.1. Шаги на macOS

1. Установить Xcode (актуальную версию из App Store; минимум Xcode 15, рекомендуется Xcode 16+), принять лицензию: `sudo xcodebuild -license accept`.
2. Склонировать репозиторий, выполнить:
   ```bash
   npm install
   npm run ios:sync
   npx cap open ios        # откроет ios/App/App.xcodeproj в Xcode
   ```
3. В Apple Developer Program (платный аккаунт, 99 $/год) создать **App ID** (Bundle ID) `com.nekishorig.gaihelper` в Certificates, Identifiers & Profiles → Identifiers.
4. В Xcode: выбрать target **App** → Signing & Capabilities → включить **Automatically manage signing**, выбрать свою **Team**. Если Bundle ID занят/не совпадает — сменить в `PRODUCT_BUNDLE_IDENTIFIER` и в App ID.
5. Проверить версию: Target → General → Version `1.0`, Build `1` (должны совпадать с `project.pbxproj` и `npm run validate:store`).
6. Подключить iPhone (или выбрать симулятор) и нажать Run — проверить офлайн-работу, геолокацию, карту, вкладки.
7. Для релиза: выбрать устройство **Any iOS Device (arm64)** → Product → **Archive** → в Organizer нажать **Distribute App** → **App Store Connect** → Upload. Дождаться обработки сборки в App Store Connect.

### 4.2. iOS без Mac: офлайн-страница/PWA на iPhone

Если Mac/Xcode под рукой нет, можно пользоваться приложением как офлайн-страницей:

1. На компьютере выполнить `npm run build:offline` (`node scripts/build_offline.js`). Появятся `dist/pwa/`, `dist/GaiHelper-PWA.zip`, `dist/GaiHelper-offline.html`, `dist/OFFLINE_README.txt` (папка `dist/` в `.gitignore`). Рядом в `dist/` можно заранее подготовить `dist/GaiHelper-iOS-project.zip` — архив исходников для переноса на Mac (без `node_modules`, `.git` и секретов); сам `build_offline.js` его не пересоздаёт.
2. **Полноценный PWA-вариант:** выложить содержимое `dist/pwa/` на любой HTTPS-хостинг (GitHub Pages, Netlify, свой сервер). На iPhone открыть URL в Safari → «Поделиться» → «На экран „Домой“». Первый запуск — с интернетом (service worker `sw.js` кэширует данные, `index.html`, шрифты и все 2245 офлайн-тайлов карты); дальше приложение открывается из кэша без сети, в том числе в авиарежиме. Карта в PWA — web-вариант (нативная карта только в Capacitor-приложении).
3. **Один файл без сервера:** `dist/GaiHelper-offline.html` можно перекинуть на iPhone (AirDrop/«Файлы»/iCloud Drive) и открыть в Safari/«Файлах» без интернета. Это компактный резерв (данные и обзорная карта встроены в HTML), без service worker; геолокация/часть функций web-карты при `file://` на iOS могут не работать — ограничения описаны в `dist/OFFLINE_README.txt`.
4. Для сборки в Xcode на Mac можно перенести `dist/GaiHelper-iOS-project.zip` (без `node_modules` и секретов): распаковать, выполнить `npm install`, `npm run ios:sync`, `npx cap open ios`. Первая сборка SPM может требовать интернет для загрузки `capacitor-swift-pm`.

### 4.3. Ограничения

- На Windows нельзя запустить `xcodebuild`, архив и загрузку в App Store Connect — только подготовка файлов и `cap sync ios`. Готовый IPA на Windows не собирается.
- Для симулятора на Apple Silicon нужен Rosetta только для старых зависимостей; SPM-сборка Capacitor 8 работает нативно.
- Cordova-плагинов нет, поэтому `ios/capacitor-cordova-ios-plugins` пуст и не требуется.
- Нативная карта iOS написана по документации Capacitor 8 и повторяет логику Android, но на Windows не компилировалась; на Mac проверьте `NativeMapPlugin.swift`/`NativeMapView.swift` в Xcode (ошибки компиляции, при необходимости — правки) и работу карты на устройстве/симуляторе.

---

## 5. Google Play Console: пошагово

Аккаунт разработчика Google Play — разовая оплата 25 $ (проверьте актуальные условия
и требования верификации личности/организации в Play Console).

1. **Создать приложение**: Play Console → All apps → Create app. App name `Памятка ГАИ`, язык по умолчанию `ru-RU`, тип `App`, бесплатное (`Free`).
2. **App access**: все функции доступны без входа → «All functionality is available without special access».
3. **Ads**: «No, my app does not contain ads».
4. **Content rating**: пройти анкету. Категория — Reference/Books & Reference; вопросы о насилии/контенте для взрослых/азартных играх — «No». Ожидаемый рейтинг — 3+/12+ (уточняется анкетой; юридические тексты и штрафы не являются «контентом для взрослых»).
5. **Target audience and content**: возраст 12+ или 18+ (приложение — справочник для сотрудников/водителей; выберите 18+ или 12+, но не «дети», чтобы не попасть под Families Policy). Если выбираете 12+, проверьте требования Play к приложениям для детей — проще 18+/12+ без детей.
6. **Ads/News/COVID/Government apps**: News — No; Government app — **No** (неофициальное приложение, не издаётся госорганом; это важно указать).
7. **Data safety** (анкета «Безопасность данных»): рекомендуемые ответы:
   - Does your app collect or share any of the required user data types? → **Yes** (из-за геолокации).
   - **Location → Approximate location / Precise location**: collected? Приложение передаёт координаты в Overpass API при онлайн-уточнении; в анкете безопаснее указать **Collected** и **Shared** с третьей стороной (Overpass/OpenStreetMap) для **App functionality**; цель — App functionality, не реклама, не аналитика. Тип — Approximate location (в запрос уходят координаты, округлённые до 6 знаков; точная геолокация устройства используется локально). Если не хотите отмечать «Shared», проверьте формулировку исключения для эфемерной обработки (данные не сохраняются разработчиком) и сверьтесь с актуальными правилами Google.
   - **Personal info / Financial info / Health / Messages / Photos / Files / Contacts / Calendar / Audio / Device or other IDs**: **No** (аккаунтов, аналитики, рекламных ID нет).
   - Data is encrypted in transit → **Yes** (Overpass/NSIS по HTTPS).
   - Users can request data deletion → **No account/data stored on developer servers**; данные хранятся только локально и удаляются при удалении приложения/очистке данных. В анкете выберите вариант «No account creation» / «Data is not stored on our servers» (формулировки могут отличаться).
   - Independent security review — No.
   - Реклама/аналитика/сторонние SDK: нет (только Capacitor).
8. **Privacy policy**: указать публичный HTTPS-URL на `PRIVACY.md` (обязательно публично доступный; см. раздел 7).
9. **Permissions justification**: в Play Console для `ACCESS_FINE_LOCATION`/`ACCESS_COARSE_LOCATION` может потребоваться обоснование (Location permissions declaration) — указать: «Offline map and road-kilometer determination for traffic police officers; location is processed on-device, optional online refinement via Overpass API». Приложение запрашивает геолокацию при запуске (см. TODO в README) — при ревью это может вызвать вопрос; лучше перенести запрос на кнопку «К моему местоположению».
10. **Store listing**: заполнить название, краткое/полное описание, категорию (Books & Reference или Tools → Reference), теги, контактный e-mail и сайт (если есть), графику:
    - иконка 512×512 PNG — `www/icons/icon-512.png` (для Play рекомендуется непрозрачный фон; при необходимости конвертируйте в 512×512 без альфы в `docs/store/`);
    - feature graphic 1024×500 — `docs/store/feature-graphic-1024x500.png`;
    - скриншоты телефона 2–8 шт., JPEG/PNG 16:9 или 9:16, стороны 320–3840 px (рекомендуется 1080×1920 или 1080×2400) — см. `docs/store/screenshots/README.md`;
    - планшетные скриншоты не обязательны, если приложение не позиционируется для планшетов (можно не загружать или загрузить 7"/10").
11. **App bundles**: Release → Production (или Internal testing для первого прогона) → Create new release → загрузить `android/app/build/outputs/bundle/release/app-release.aab`. Play сам подпишет приложение ключом подписи (Play App Signing).
12. **Countries/regions**: выбрать страны распространения (например, Россия и/или СНГ; учитывайте требования локального законодательства).
13. **Отправка на проверку**: сначала рекомендуется **Internal testing** (быстрая проверка на 1–2 устройствах через ссылку), затем **Closed/Open testing** и **Production**. Первый ревью обычно занимает от нескольких часов до нескольких дней.
14. После публикации: следить за Pre-launch report (краши, доступность, безопасность), отвечать на отзывы.

---

## 6. App Store Connect: пошагово

Нужен Apple Developer Program (99 $/год) и Mac с Xcode.

1. **Apple Developer → Identifiers**: создать App ID (Bundle ID) `com.nekishorig.gaihelper`, Capabilities: ничего дополнительного не требуется (геолокация не требует capability, только Info.plist).
2. **App Store Connect → Apps → + → New App**: платформа iOS, Name `Памятка ГАИ`, язык `Russian (Russia)`, Bundle ID — созданный App ID, SKU (например `gai-helper-001`), User Access — Full Access.
3. **App Information**:
   - Subtitle (≤30 символов): `ПДД, КоАП, приказ 264, карта`;
   - Category: Reference (вторичная — Books или Navigation);
   - Content Rights: приложение содержит сторонние материалы? Тексты законов — общественное достояние, карта — OpenStreetMap (ODbL), OpenFreeMap (см. `PRIVACY.md`); выберите «Yes, it contains content from third parties» и опишите источники в Review Notes/описании, либо «No» если считаете тексты нормативных актов не охраняемыми — безопаснее указать третьи стороны (OSM/OpenFreeMap) в описании и лицензиях;
   - Age Rating: пройти анкету (ожидается 4+ или 12+; насилия/контента для взрослых нет).
4. **Pricing and Availability**: Free, выбрать страны.
5. **App Privacy** (анкета приватности):
   - **Location → Coarse Location**: Collected? — рекомендуется **Yes**, цели: **App Functionality**; Linked to user — **No**; Used for tracking — **No**. (Координаты уходят в Overpass API при онлайн-уточнении; локальная обработка на устройстве.) Если решите не указывать сбор (только эфемерная обработка без сохранения), сверьтесь с определениями Apple «collect» и будьте готовы обосновать в Review Notes;
   - **Identifiers / Usage Data / Diagnostics / Purchases / Contacts / User Content / Browsing History / Search History / Sensitive Info / Financial Info / Health & Fitness**: **No**;
   - Tracking: **No** (ATT-запрос не нужен); рекламных/аналитических SDK нет.
6. **App Review Information**: демо-аккаунт не нужен (аккаунтов нет); в Notes для ревьюера написать:
   - приложение — неофициальный офлайн-справочник по ПДД/КоАП/ФЗ «О полиции»/приказу МВД № 264 с офлайн-картой и помощником проверки полиса ОСАГО;
   - геолокация запрашивается для карты/определения км; без разрешения остальные вкладки работают;
   - проверка полиса открывает официальный сайт НСИС (`https://nsis.ru/products/osago/check/`), данные формы никуда не отправляются;
   - нет аккаунтов, рекламы, покупок.
7. **Version Information**: описание, ключевые слова (≤100 символов), What's New, поддержка (URL с e-mail/Issues), маркетинговый URL (опционально), **Privacy Policy URL** (обязательно, публичный).
8. **Screenshots**:
   - iPhone 6.9" (обязательно): 1320×2868 или 1290×2796 (портрет), 3–10 шт.;
   - iPhone 6.5" (если требуется формой — загрузить 1284×2778 или 1242×2688; App Store Connect сам покажет, какие размеры обязательны для вашей версии Xcode);
   - iPad не нужен, так как `TARGETED_DEVICE_FAMILY = 1` (только iPhone). Если включите iPad — понадобятся скриншоты 13" iPad (2064×2752).
9. **Build**: выбрать загруженную из Xcode сборку (после обработки). Ответить на вопрос об экспортной декларации: шифрование не используется сверх стандартного HTTPS → `ITSAppUsesNonExemptEncryption = false` уже стоит в Info.plist.
10. **Submit to App Review**. После одобрения — релиз вручную или автоматически; для тестирования использовать **TestFlight** (внутренние/внешние тестировщики).

---

## 7. Публичный URL политики конфиденциальности

Оба магазина требуют **публично доступный HTTPS-URL** политики конфиденциальности.
Сейчас `PRIVACY.md` лежит в репозитории, но:

- локальная ветка `main` опережает `origin/main` — сначала нужно `git push`;
- если репозиторий приватный, ссылка не откроется без авторизации. Сделайте репозиторий публичным или опубликуйте `PRIVACY.md` отдельно (например, GitHub Pages / отдельная страница на сайте).

Вариант с GitHub Pages (если включить Pages для репозитория):
`https://<username>.github.io/Gai-Helper/` — но проще всего сделать репозиторий
публичным и использовать ссылку на `PRIVACY.md`:

- `https://github.com/NekishOrig/Gai-Helper/blob/main/PRIVACY.md`
- raw: `https://raw.githubusercontent.com/NekishOrig/Gai-Helper/main/PRIVACY.md`

Также стоит добавить ссылку на политику/дисклеймер внутрь приложения (вкладка «О приложении»/настройки), чтобы ревьюер мог её найти. Сейчас ссылки на GitHub в `www/index.html` нет — при желании добавьте блок «О приложении» с `PRIVACY.md` и `DISCLAIMER.md`.

---

## 8. Тексты для магазинов (ru-RU)

**Название (Play ≤30, App Store ≤30):** `Памятка ГАИ`

**Краткое описание (Play ≤80):**
`ПДД, КоАП, ФЗ о полиции, приказ 264, офлайн-карта и помощник по полису ОСАГО`

**Подзаголовок (App Store ≤30):**
`ПДД, КоАП, приказ 264, карта`

**Ключевые слова (App Store ≤100, через запятую):**
`ГАИ,ГИБДД,ПДД,КоАП,УК,штрафы,полиция,приказ,264,ОСАГО,карта,памятка,водитель`

**Полное описание:**

> «Памятка ГАИ» — неофициальный справочный помощник для сотрудников ДПС/ГАИ и водителей. Работает офлайн: интерфейс, база статей и карта сохранены в приложении.
>
> Что внутри:
> • Нарушения ПДД: статьи КоАП РФ и УК РФ, пункты ПДД, санкции, образцы фабул по частям (поиск, фильтры по лишению прав, аресту, крупным штрафам, конфискации, техосмотру, наркотикам).
> • ФЗ «О полиции»: избранные статьи № 3-ФЗ и ст. 51 Конституции РФ (не полный текст закона).
> • Приказ МВД России от 02.05.2023 № 264: полный текст с поиском, подсветкой, главами I–IX, сносками и приложениями № 1–16.
> • Офлайн-карта Сургутского района: высокодетальный зум до z17, GPS-позиция, определение километра и автодороги по локальной базе OSM (расчётные км-привязки помечаются), зум кнопками/жестом/колесом, масштабная линейка. Карта работает без интернета.
> • Проверка полиса ОСАГО: помощник для подготовки данных ТС/физлица и перехода на официальный сервис НСИС (nsis.ru). Приложение не является сервисом проверки и не заменяет его.
> • Светлая и тёмная тема.
>
> Приложение не является официальным изданием МВД России, ГИБДД/Госавтоинспекции или иных государственных органов. Нормативные тексты носят справочный характер — перед применением сверяйтесь с официальными источниками. Геолокация используется для карты и определения километра; при онлайн-уточнении округлённые координаты отправляются в публичный Overpass API (OpenStreetMap). Собственного сервера, рекламы, аналитики и аккаунтов нет.
>
> Картографические данные: © OpenStreetMap contributors (ODbL 1.0), стиль и локальные тайлы — OpenFreeMap Bright; удалённые детальные тайлы OpenStreetMap.de (OSM Carto) перекрашиваются на устройстве в ту же Google-подобную палитру. Тайлы Google Maps не используются.
>
> Политика конфиденциальности: <публичный URL на PRIVACY.md>

**What's New (1.0):**
`Первый релиз: справочник ПДД/КоАП/УК, ФЗ «О полиции», приказ МВД № 264, офлайн-карта и помощник проверки полиса ОСАГО.`

**Категория:** Books & Reference / Reference; **Контент:** справочный, 12+ (или 18+ — на ваше усмотрение, без детей).

---

## 9. Скриншоты

См. `docs/store/screenshots/README.md`: там указаны размеры, что снять и как снять
реальные скриншоты с Android-эмулятора/устройства или из Xcode Simulator. В папке
`docs/store/screenshots/` уже лежат 6 предпросмотров интерфейса `preview-*.png`
(1290×2796, сняты в Chromium в мобильной эмуляции из `www/`): они подходят для
App Store 6.9" и как превью для Play (при требовании строго 9:16 — кадрировать в
1080×1920/1080×2400). Для ревью всё же рекомендуется переснять на устройстве/симуляторе.

---

## 10. Чек-лист релиза

- [ ] Выбран финальный уникальный App ID / Bundle ID; `npm run validate:store` без ошибок.
- [ ] `npm test` проходит (данные + store-валидация).
- [ ] `www/` актуален, поднят `CACHE_NAME` в `www/sw.js`, версии Android/iOS синхронизированы.
- [ ] Иконки/splash перегенерированы (`npm run assets:generate`), проверены на устройстве.
- [ ] `PRIVACY.md` и `DISCLAIMER.md` актуальны, публичный URL политики открывается в инкогнито.
- [ ] Android: создан upload-keystore (не в git!), переменные `RELEASE_*` заданы, `npm run android:bundle` собрал подписанный AAB, AAB проверен на устройстве/эмуляторе.
- [ ] Android: Play Console — Data safety, content rating, target audience, permissions, листинг, скриншоты, feature graphic; загрузка в Internal testing → Production.
- [ ] iOS: на Mac выполнен `npm run ios:sync`, проект компилируется (включая `NativeMapPlugin.swift`/`NativeMapView.swift`), проверена нативная офлайн-карта на устройстве/симуляторе, выполнен Xcode Archive и Upload в App Store Connect; App Privacy, возрастной рейтинг, скриншоты 6.9"/6.5", Review Notes; TestFlight → App Review.
- [ ] Проверены офлайн-страница/PWA для iPhone: `npm run build:offline`, `dist/pwa/` открывается по HTTPS и после первой загрузки работает в авиарежиме, `dist/GaiHelper-offline.html` открывается из «Файлов» без сети.
- [ ] В git нет `.jks`/`.keystore`/`.env`/`local.properties`/`google-services.json` (`npm run validate:store` проверяет индекс).
- [ ] Проверена офлайн-работа на устройстве в авиарежиме (вкладки, данные, карта, splash/иконка).

---

## 11. Риски и что стоит улучшить до публикации

1. **Уникальность ID** — выбран `com.nekishorig.gaihelper`, но перед первой публикацией проверьте его доступность в Google Play и App Store Connect (см. раздел 1).
2. **Запрос геолокации при старте.** `updateGeo()` вызывается из `boot()` в `www/index.html`, поэтому системный запрос геолокации появляется сразу при запуске. Магазины и пользователи предпочитают запрос по действию пользователя (кнопка на вкладке «Карта»). Сейчас это честно описано в `PRIVACY.md`; перенос запроса на кнопку снизит риск вопросов на ревью и улучшит конверсию.
3. **WebView-обёртка и App Review (guideline 4.2).** Приложение — Capacitor WebView, но содержит офлайн-данные, офлайн-карту, GPS-логику и нативные разрешения, а не просто сайт. В Review Notes подчеркните офлайн-функциональность и нативную геолокацию; при отказе по 4.2 добавьте нативные возможности (например, локальные уведомления/шаринг) или запись экрана в Review Notes.
4. **Контент правоохранительной тематики.** Названия «ГАИ», «полиция», символика щита могут привлечь внимание ревьюеров. Везде (иконка, название, описание, первый экран) указано «неофициальное приложение»; не используйте официальную символику МВД/ГИБДД и не заявляйте о сотрудничестве с госорганами. Иконка со щитом нейтральна, но при требовании магазина её легко заменить (`resources/icon.png` + `npm run assets:generate`).
5. **Юридические тексты и источники.** Тексты КоАП/УК/приказа № 264 — общественное достояние, но база может устаревать; дисклеймер уже есть в описании и `DISCLAIMER.md`. База ФЗ «О полиции» — избранные статьи, не полный текст закона.
6. **iOS-сборка недоступна на Windows.** Проект и ассеты готовы; архив/подпись/загрузка — только на macOS с Xcode и аккаунтом Apple Developer.
7. **Секреты.** `my-release-key/` в корне пуст и игнорируется; не создавайте там keystore, если не хотите случайно закоммитить (папка в `.gitignore`, но лучше хранить ключи вне репозитория, например `%USERPROFILE%\keys\`).
8. **Даты/требования магазинов меняются.** Проверяйте актуальные требования Play Console и App Store Connect в момент отправки (минимальные target API, размеры скриншотов, формулировки анкет).

---

## 12. Обновления приложения из GitHub Releases

Пока приложение распространяется только через GitHub, обновление устроено так:

1. При старте (и при возврате в приложение) `www/index.html` тихо запрашивает
   `https://api.github.com/repos/NekishOrig/Gai-Helper/releases/latest`, сравнивает
   `tag_name` (например `v1.0.1`) с текущей версией.
2. Если на GitHub версия новее, внизу появляется баннер «Доступно обновление vX.Y.Z»
   с кнопками «Обновить» и «Позже». «Позже» запоминает версию и больше не показывает
   этот баннер (до следующей версии или ручной проверки).
3. **Android:** кнопка «Обновить» скачивает ассет `Pamyatka-GAI.apk` из релиза во
   внутренний кэш и открывает системный установщик (native-плагин `AppUpdate`,
   `REQUEST_INSTALL_PACKAGES`, FileProvider `*.fileprovider`). Android один раз
   спросит разрешение «Установка неизвестных приложений» для «Памятки ГАИ» — после
   выдачи разрешения нужно нажать «Обновить» ещё раз. Установка поверх старой версии
   проходит только если APK подписан тем же ключом.
4. **iOS:** Apple не разрешает приложению устанавливать IPA самостоятельно, поэтому
   кнопка открывает страницу релиза на GitHub (а при публикации в App Store —
   ссылку на магазин/TestFlight).
5. **Web/PWA:** кнопка открывает страницу релиза на GitHub.
6. Вручную: «О приложении» (иконка в шапке или ссылка в футере) — текущая версия,
   сборка, платформа, кнопка «Проверить обновление» и ссылка на релизы.

Чтобы выпустить обновление:

- поднять версию везде одинаково: `package.json`, `www/app-version.json` (и
  `versionCode`), `android/gradle.properties`, `ios/App/App.xcodeproj/project.pbxproj`,
  `www/sw.js` (`CACHE_NAME`);
- `npm run data:versions` (если менялись данные), `npm test`;
- `npm run android:release` — подписанный release-APK;
- создать GitHub Release с тегом `vX.Y.Z` и прикрепить `Pamyatka-GAI.apk`
  (имя ассета обязательно `Pamyatka-GAI.apk`; для iOS — `Pamyatka-GAI-ios-unsigned.ipa`);
- обновить снапшот-репозиторий и GitHub Pages при необходимости.

Проверка: `curl -s https://api.github.com/repos/NekishOrig/Gai-Helper/releases/latest`
должен вернуть `tag_name` нового релиза и ассет `Pamyatka-GAI.apk`.
