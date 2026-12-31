# Gai Helper — памятка сотрудника ГАИ

Мобильное веб-приложение (PWA + Capacitor Android/iOS) со справочником по нарушениям ПДД (КоАП РФ / УК РФ), ФЗ «О полиции», полным текстом Приказа МВД России от 02.05.2023 № 264, офлайн-картой с высокодетальным зумом и помощником проверки полиса ОСАГО.

## Структура

```
www/
  index.html            — SPA: разметка и логика всех вкладок
  styles.css            — кастомные стили (вынесены из index.html)
  sw.js                 — service worker (офлайн-кэш; актуальная версия — CACHE_NAME в начале файла)
  manifest.json         — единственный PWA-манифест (подключается из index.html и кэшируется sw.js)
  data/
    pdd.json            — статьи КоАП/УК: пункты ПДД, санкции, фабулы по частям
    fz.json             — избранные статьи ФЗ «О полиции» № 3-ФЗ и ст. 51 Конституции (не полный текст закона)
    orders.json         — полный текст приказа МВД России от 02.05.2023 № 264 (ред. 09.10.2026): приказ, главы I–IX, сноски, список приложений № 1–16
    road_offline.json   — офлайн-база OSM: км-столбы, расчётные км-привязки (derived_milestones) и автодороги (ref/name/геометрия) для карты «Сургут +250 км»
    versions.json       — версия базы знаний и SHA-256/размеры файлов данных (генерируется scripts/update_data_versions.js)
  assets/map/
    surgut-250km-googlelike.png — обзорная карта z8 (Google-подобный стиль OpenFreeMap Bright), Сургут +250 км
    tiles/region/...    — офлайн-тайлы z10 на весь регион (1024 шт.)
    tiles/surgut/...    — офлайн-тайлы z13–z17 вокруг Сургута (539 шт.)
    map-meta.json       — метаданные карты, Web Mercator, источник, офлайн-наборы
    README.txt          — описание карты, лицензии и атрибуция
  icons/                — иконки PWA
scripts/
  validate_data.js      — валидатор JSON-данных (npm run validate:data)
  update_data_versions.js — пересчёт версии и SHA-256 базы знаний (npm run data:versions; проверяется в validate_data)
  serve.js              — локальный статический сервер для www/ (npm run serve)
  update_coap.py        — служебная заглушка мониторинга (см. «Автообновление КоАП»)
  build_map_tiles.py    — рендер всех офлайн-тайлов и обзорной карты z8 в Google-подобном стиле (OpenFreeMap Bright + MapLibre GL JS в headless Edge/Chrome; данные OSM)
  build_road_data.js    — сборка офлайн-базы км-столбов и автодорог (Overpass/OSM)
  build_km_anchors.py   — уточнение км-столбов и расчётные км-привязки по длинам дорог (Overpass/OSM; derived_milestones)
  build_order264.js     — сборка orders.json с КонсультантПлюс
  generate_app_icons.py — генерация иконок/splash Android и iOS из resources/icon.png
  android_build.js      — кроссплатформенная сборка Android (npm run android:*)
  build_offline.js      — офлайн-сборка для iPhone: dist/pwa, zip, одиночный HTML (npm run build:offline)
  validate_store.js     — проверка готовности к Google Play / App Store (npm run validate:store)
resources/
  icon.png              — мастер-иконка 1024×1024 (full-bleed) для iOS/Android
android/                — проект Capacitor Android
ios/                    — проект Capacitor iOS (Xcode, Swift Package Manager; сборка на macOS)
docs/
  STORE_RELEASE.md      — пошаговая инструкция сборки и публикации в Google Play / App Store
  store/                — feature graphic 1024×500 и инструкции по скриншотам
```

## Вкладки и функции

1. **Нарушения ПДД** — поиск, фильтры (лишение прав, арест/срок, штраф от 5000 ₽, конфискация, техосмотр, наркотики), карточки и модалка с пунктом ПДД/закона, санкциями и раскрывающимися фабулами по частям с копированием. Статьи упорядочены: 11.23 → 12.1 … 12.37 → 19.3 → 20.25 → УК 264 → УК 228 (сортировка и в данных, и в рендере). Все фабулы (и по частям) начинаются с шаблона места: `На [км] км ХМАО-Югра Сургутский район а/д [наименование автодороги], …`.
2. **ФЗ «О полиции»** — поиск и фильтры по разделам, текст избранных статей в модалке. База не является полным текстом закона: в `fz.json` 12 записей (избранные статьи № 3-ФЗ и ст. 51 Конституции РФ), это явно указано в `meta.title`/`meta.subtitle` и в подзаголовке вкладки; полный текст доступен по ссылке на КонсультантПлюс.
3. **Карта (офлайн, Google-подобный стиль)** — GPS-координаты (watchPosition, цель ±50 м), определение километра и автодороги офлайн-first: сначала локальная база OSM (`www/data/road_offline.json`: км-столбы, расчётные км-привязки `derived_milestones` + дороги, Хаверсин + интерполяция по проекции между привязками одной дороги, ref/название/тип, вывод «а/д …»), при отсутствии совпадения и наличии сети — Overpass API; без сети — понятный fallback/сохранённый результат. Интерактивная карта: перетаскивание мышью/пальцем, зум до z17 (~0,57 м/пиксель, масштабная линейка 50–100 м), кнопки +/−, колесо, двойной щелчок/тап, щипок, клавиатура, кнопка «К моему местоположению». Все слои карты в едином Google-подобном стиле (OpenFreeMap Bright, палитра в духе Google Maps; это не тайлы Google Maps): обзор z8, регион z10, Сургут z13–z17; сетевые запросы за тайлами не выполняются. В нативных приложениях Android и iOS карту рисует нативный слой (Capacitor-плагин `NativeMap`: `NativeMapView.java` на Android, `NativeMapPlugin.swift` + `NativeMapView.swift` на iOS) из тех же локальных офлайн-тайлов; в браузере/PWA работает web-карта.
   - **Почему не тайлы Google Maps:** одиночный тайл Google Maps технически открывается, но условия Google Maps запрещают массовое скачивание, кэширование и офлайн-использование тайлов. Поэтому карта отрендерена из открытых данных OpenStreetMap (OpenFreeMap + MapLibre GL JS) в похожей палитре.
   - **Офлайн-база км:** в OSM в регионе всего 4 реальных км-столба (`highway=milestone`), поэтому `scripts/build_km_anchors.py` уточняет их ref/название по ближайшей дороге и добавляет 74 расчётные км-привязки (шаг 5–10 км) по официальной протяжённости дорог (тег `distance` отношений OSM, docs.cntd.ru) и геометрии маршрутов: 71-100К-10 «Сургут — Нижневартовск» (калибровка по реальному км 209), 71-100К-18 «Сургут — Когалым», 71-100Н-2603 «Сургут — Лянтор», 71-100К-04 «Ханты-Мансийск — Талинка», 71-100К-11 «Северный обход Сургута». Это оценки ±0,5–2 км, в интерфейсе они помечаются как расчётные. Вне этих маршрутов км по локальной базе может не определяться; при наличии сети используется fallback Overpass API.
4. **Проверка полиса** — форма по ТС (госномер/VIN/кузов/шасси) и по физлицу, дата проверки автоматически ставится на сегодняшнюю (локальная дата), нормализация ввода, копирование данных и переход на официальный сервис НСИС `https://nsis.ru/products/osago/check/` в новой вкладке (плюс fallback «в этом окне»). Встраивание невозможно: X-Frame-Options: SAMEORIGIN и капча; публичного открытого API у НСИС нет — приложение работает как статический помощник и не отправляет данные на свои серверы.
5. **Приказы МВД** — полный текст Приказа МВД России от 02.05.2023 № 264 (ред. 09.10.2026) на всю страницу: текст приказа, главы I–IX, сноски, список приложений № 1–16 со ссылками на КонсультантПлюс; поиск по тексту с подсветкой и навигация по разделам.

Тема: светлая/тёмная (переключатель, `localStorage.theme`).

## PWA-манифест

Единственный манифест — `www/manifest.json`: на него ссылается `www/index.html`, его кэширует `www/sw.js`, и именно папка `www/` попадает в сборку Capacitor (`webDir`). Корневой дубль `manifest.json` удалён, чтобы не расходились имя/иконки/start_url; новые поля PWA добавляйте только в `www/manifest.json`.

## Локальный запуск

Из корня репозитория (Node.js, без зависимостей):

```powershell
npm run serve
# открыть http://127.0.0.1:8080/index.html
```

Или из папки `www/` через Python:

```powershell
cd www
python -m http.server 8080 --bind 127.0.0.1
# открыть http://127.0.0.1:8080/index.html
```

Tailwind CSS и Font Awesome лежат локально (`www/assets/vendor/`), поэтому интернет для интерфейса, данных и офлайн-карты не нужен. Сеть требуется только для Overpass API (fallback, если в локальной базе дорог нет совпадения) и для перехода на внешние сайты (НСИС, КонсультантПлюс). Лицензии и атрибуция вендоров — `www/assets/vendor/README.txt`, `tailwind/LICENSE.txt` (MIT) и `fontawesome/LICENSE.txt` (иконки CC BY 4.0, шрифты SIL OFL 1.1, код MIT).

## Данные и обслуживание

- `pdd.json` — статьи КоАП/УК; поле `pdd` содержит уточнённый нарушенный пункт ПДД РФ / норму (Основные положения по допуску ТС, ФЗ, ГОСТ и т.п.). Фабулы хранятся только в массиве `fabulas` (по частям); устаревшее дублирующее поле `fabula` удалено и запрещено валидатором. Поле `meta.count` должно совпадать с числом записей.
- `fz.json` — избранные статьи ФЗ «О полиции» № 3-ФЗ и ст. 51 Конституции РФ (не полный текст закона); `meta.subtitle`/`meta.note` явно помечают это, `meta.count` сверяется валидатором.
- `orders.json` собирается скриптом `node scripts/build_order264.js` (источник — КонсультантПлюс, `https://www.consultant.ru/document/cons_doc_LAW_451297/`).
- Офлайн-тайлы карты и обзорная карта z8: `python scripts/build_map_tiles.py` (`--only overview|region|surgut` — пересобрать часть; нужны Pillow, requests, websockets, установленный Edge/Chrome и интернет только на время сборки). Источник — OpenFreeMap Bright (векторные тайлы OSM) + Google-подобная палитра, рендер MapLibre GL JS в headless-браузере; атрибуция в `www/assets/map/README.txt` и `map-meta.json`. Тайлы Google Maps не используются.
- Офлайн-база км-столбов и автодорог: `node scripts/build_road_data.js` (Overpass API/OSM, bbox из `map-meta.json`; `--fresh` — заново запросить Overpass), затем `python scripts/build_km_anchors.py` (уточнение реальных столбов и расчётные км-привязки `derived_milestones` по отношениям OSM; `--fresh` — заново запросить отношения).
- Проверка данных перед коммитом/релизом: `npm run validate:data` (`node scripts/validate_data.js`). Проверяет JSON-синтаксис и базовую схему `pdd.json`, `fz.json`, `orders.json`, `road_offline.json`, уникальность id, обязательные поля, пустые фабулы/санкции, отсутствие устаревшего поля `fabula`, дубли частей в `fabulas`, метаданные `fz.json`, `maxFine >= max(fineMax)` санкций, формат ссылок `pdd`, индексы и координаты дорожной базы, секцию `updates` в `content.json`, а также свежесть `www/data/versions.json` (SHA-256 и размеры всех файлов данных). После правки любого `www/data/*.json` выполните `npm run data:versions` (`node scripts/update_data_versions.js`) — скрипт детерминированно поднимет версию вида `ГГГГ.ММ.ДД.N` и обновит хеши; `--check` только проверяет без записи. Ненулевой код возврата — есть ошибки.
- При изменении кэшируемых файлов поднимайте `CACHE_NAME` в `www/sw.js` (текущее значение смотрите в начале файла; в документации версия не дублируется).

## Автоматическая проверка обновлений базы знаний

- Локальная версия — `www/data/versions.json` (генерируется `npm run data:versions`). Удалённый манифест — файл того же формата (`schema`, `version`, `updated`, `baseUrl`, `files[имя] = { sha256, size }`), URL задаётся в `www/data/content.json` → `updates.manifestUrl` (по умолчанию — `raw.githubusercontent.com/NekishOrig/Gai-Helper/main/www/data/versions.json`; пустая строка полностью отключает сетевую проверку). Интервал фоновой проверки — `updates.checkIntervalHours`; запросы идут только на этот URL (и на файлы данных относительно него/`baseUrl`), без тайлов и иных внешних сервисов.
- Приложение проверяет манифест при запуске, при возврате в приложение/на вкладку (с троттлингом) и раз в 6 часов; офлайн или недоступный манифест тихо игнорируются. Если `version` в манифесте новее локальной/уже установленной — показывается баннер «База знаний обновилась» с кнопкой «Обновить»/«Позже» (тексты — `content.json` → `updates.banner`, тёмная тема и мобильная вёрстка поддерживаются). Скрытая версия запоминается в `localStorage` (`gai_kb_update_dismissed_version`) и повторно не показывается; новая версия покажется снова.
- Кнопка «Обновить» скачивает файлы `content.json`, `pdd.json`, `fz.json`, `orders.json`, `road_offline.json` по манифесту, проверяет SHA-256 и базовую структуру, сохраняет их в IndexedDB (`gai-knowledge-base`) и перезагружает приложение. При следующем запуске сохранённое обновление используется вместо встроенных JSON, пока встроенная версия не станет новее (тогда устаревший оверлей удаляется). Если скачать/проверить не удалось — баннер показывает текст ошибки из `content.json`, офлайн-работа и карта не ломаются. В PWA дополнительно отслеживается обновление service worker (`registration.update()` при запуске/возврате, `updatefound`/`controllerchange`): вместо прежней мгновенной перезагрузки показывается баннер с кнопкой «Перезагрузить». В Capacitor (Android/iOS) механизм тот же — проверка манифеста работает при наличии сети, обновлённые JSON сохраняются в IndexedDB; нативная офлайн-карта продолжает использовать встроенные тайлы.
- Публикация обновления: измените `www/data/*.json`, выполните `npm run data:versions` (и `npm test`), выложите `www/data/*` вместе с `versions.json` по URL из `manifestUrl` (или укажите свой `manifestUrl`/`baseUrl`). Для PWA также поднимите `CACHE_NAME` в `www/sw.js` и пересоберите/выложите `www/`.

## Автообновление КоАП (черновик)

`.github/workflows/coap_checker.yml` запускается по расписанию, но сейчас **не выполняет реальное автообновление**: он вызывает `python scripts/checker.py`, а этого файла в репозитории нет. `scripts/update_coap.py` — демонстрационная заглушка: она лишь отправляет в Telegram сообщение о «плановой проверке» и не парсит источники и не меняет `www/data/*.json`. Секреты (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`) передаются только через GitHub Actions Secrets / переменные окружения. TODO: реализовать `scripts/checker.py` (или переключить workflow на реальный скрипт) с проверкой изменений и валидацией данных перед коммитом.

## Сборка Android (Capacitor)

```powershell
npm install
npm run android:info      # проверить appId, версию, SDK и наличие переменных подписи
npm run android:sync      # npx cap sync android
npm run android:debug     # sync + assembleDebug (APK в android/app/build/outputs/apk/debug/)
npm run android:open      # sync + открыть в Android Studio
```

`webDir` = `www` (см. `capacitor.config.json`). После любых изменений в `www/` (включая `www/data/*.json`, `index.html`, `styles.css`, `sw.js`) обязательно выполните `npm run android:sync` (входит в `android:debug`/`android:release`/`android:bundle`), иначе в APK попадёт старый веб-бандл.

Версия задаётся в `android/gradle.properties` (`APP_VERSION_CODE`, `APP_VERSION_NAME`) и читается в `android/app/build.gradle`; iOS-версия — `MARKETING_VERSION` / `CURRENT_PROJECT_VERSION` в `ios/App/App.xcodeproj/project.pbxproj`. Синхронность версий, appId, иконок, splash и разрешений проверяет `npm run validate:store` (входит в `npm test`).

### Релизный APK/AAB и публикация

- **Подпись.** `android/app/build.gradle` берёт `RELEASE_KEYSTORE_PATH`, `RELEASE_KEYSTORE_PASSWORD`, `RELEASE_KEY_ALIAS`, `RELEASE_KEY_PASSWORD` из Gradle-свойств или переменных окружения. Без них release-сборка остаётся неподписанной (unsigned APK/AAB, не годится для установки/публикации); для отладки используйте `npm run android:debug`. Keystore и пароли не коммитить (см. `.gitignore`), хранить вне репозитория (например, `%USERPROFILE%\keys\`).
- **Сборка AAB для Google Play.** `npm run android:bundle` (sync + `bundleRelease`, AAB в `android/app/build/outputs/bundle/release/app-release.aab`). APK для ручной установки: `npm run android:release` (`android/app/build/outputs/apk/release/`). Перед каждым релизом поднимать `APP_VERSION_CODE`/`APP_VERSION_NAME`, версии iOS и `CACHE_NAME` в `www/sw.js`, затем sync.
- **Иконки и splash.** Мастер — `resources/icon.png` (1024×1024, full-bleed, без альфы); перегенерация: `npm run assets:generate` (`python scripts/generate_app_icons.py`, нужен Pillow). Скрипт обновляет adaptive/legacy иконки и splash Android, иконку 1024×1024 и launch-экран iOS.
- **Data Safety (Google Play) и App Privacy (App Store).** Геолокация используется для функции карты/определения км; собственного сервера и аккаунтов нет; при онлайн-уточнении координаты (округляются до 6 знаков) отправляются в запрос к стороннему публичному Overpass API/OpenStreetMap; данные формы ОСАГО обрабатываются локально и вводятся пользователем на сайте НСИС; рекламы, аналитики и трекинга нет. Рекомендуемые ответы на анкеты и полный чек-лист — в `docs/STORE_RELEASE.md`; формулировки сверять с актуальной Политикой конфиденциальности и текущим кодом.
- **Приватность/бэкапы.** В `AndroidManifest.xml` стоит `android:allowBackup="false"`, чтобы локальный кэш и настройки не попадали в облачный бэкап Android. Разрешения: только `INTERNET`, `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`.
- **TODO (требует правки `www/index.html`).** Сейчас `updateGeo()` вызывается автоматически при старте приложения (`boot()`), а не только по нажатию кнопки: запрос геолокации выполняется сразу при запуске. В `PRIVACY.md` это описано аккуратно, без утверждения «только по действию пользователя»; в будущем запрос стоит перенести на явное действие пользователя (кнопка на вкладке «Карта»).

## Сборка iOS (Capacitor)

Проект `ios/` сгенерирован (`npx cap add ios`): Capacitor 8, Swift Package Manager (`ios/App/CapApp-SPM/Package.swift`, без CocoaPods/Podfile), Xcode-проект `ios/App/App.xcodeproj`. Настроены Bundle ID `com.gai.app`, имя `Памятка ГАИ`, версии `1.0 (1)`, `NSLocationWhenInUseUsageDescription`, `ITSAppUsesNonExemptEncryption=false`, портретная ориентация iPhone, иконка 1024×1024 без альфы и splash 2732×2732.

Нативная офлайн-карта для iOS реализована на Swift в `ios/App/App/NativeMapView.swift` (отрисовка тайлов из `public/assets/map` через Core Graphics, жесты, инерция, кнопки, маркер, масштабная линейка, тёмная тема) и `ios/App/App/NativeMapPlugin.swift` (Capacitor-плагин `NativeMap` с методами `mount`/`setBounds`/`setState`/`setView`/`unmount` и событиями `state`/`locate`/`error`). Плагин регистрируется вручную в `MainViewController.capacitorDidLoad()` через `bridge?.registerPluginInstance(NativeMapPlugin())`, поэтому `cap sync ios` его не теряет; `SceneDelegate` и `Main.storyboard` используют `MainViewController`. `www/index.html` включает нативную карту на платформах `android` и `ios` (в браузере/PWA остаётся web-карта).

```powershell
npm install
npm run ios:sync          # копирует www/ в ios/App/App/public (работает и на Windows)
npm run validate:store
```

Полная сборка, подпись и загрузка в App Store Connect выполняются **только на macOS с Xcode** (на Windows нельзя запустить xcodebuild; на Windows можно только подготовить проект и `ios:sync`):

```bash
npm install
npm run ios:sync
npm run ios:open          # открыть ios/App/App.xcodeproj в Xcode
# Xcode: Signing & Capabilities → выбрать Team; Product → Archive → Distribute App → App Store Connect
```

### iOS без Mac: офлайн-страница/PWA на iPhone

Если Mac/Xcode нет, приложение можно открыть на iPhone как офлайн-страницу:

```powershell
npm run build:offline
```

Скрипт `scripts/build_offline.js` собирает (папка `dist/` в `.gitignore`, в git не коммитится):
- `dist/pwa/` и `dist/GaiHelper-PWA.zip` — полный статический билд из `www/` со всеми данными, `sw.js` и офлайн-тайлами карты. Его можно выложить на любой HTTPS-хостинг (GitHub Pages, Netlify, свой сервер), открыть на iPhone в Safari, нажать «Поделиться» → «На экран „Домой“». **Первый запуск должен быть с интернетом**, чтобы service worker скачал и закэшировал все файлы и 2245 тайлов; после этого приложение открывается без сети (в авиарежиме).
- `dist/GaiHelper-offline.html` — один самодостаточный HTML-файл (данные и обзорная карта встроены внутрь), открывается в Safari/«Файлах» без сервера и интернета. Это компактный резервный вариант: без service worker, геолокация и часть возможностей web-карты/внешних сервисов могут быть ограничены iOS при открытии `file://`; подробности — в `dist/OFFLINE_README.txt`.

Дополнительно в `dist/` подготовлен `dist/GaiHelper-iOS-project.zip` — архив исходников (`ios/`, `www/`, `scripts/`, `docs/`, конфиги; без `node_modules`, `.git` и секретов) для переноса на Mac и сборки в Xcode. Он создаётся вручную/отдельно и скриптом `build_offline.js` не пересоздаётся.

Пошаговая инструкция для Google Play Console и App Store Connect (анкеты, тексты листинга, скриншоты, чек-лист) — в [`docs/STORE_RELEASE.md`](docs/STORE_RELEASE.md). Скриншоты: `docs/store/screenshots/README.md`; feature graphic 1024×500 для Google Play: `docs/store/feature-graphic-1024x500.png`.

**Важно перед первой публикацией:** `com.gai.app` — общий ID, который может быть занят; выберите уникальный reverse-DNS ID и обновите его во всех местах (список — в `docs/STORE_RELEASE.md`), затем `npm run validate:store`. Политика конфиденциальности для магазинов должна быть по публичному HTTPS-URL (репозиторий должен быть опубликован/публичен).

## Атрибуция карты

© OpenStreetMap contributors (ODbL 1.0); стиль и векторные тайлы — OpenFreeMap Bright (https://openfreemap.org), палитра приближена к Google Maps в `scripts/build_map_tiles.py`. Тайлы Google Maps не используются. Подробности — `www/assets/map/README.txt` и `www/assets/map/map-meta.json`.

**Если нужно залить карту другого региона/области — пишите в личку на GitHub.**

## Примечание

Приложение не является официальным изданием; источники — КонсультантПлюс, КоАП РФ, УК РФ, ФЗ № 3-ФЗ (в справочнике — избранные статьи, не полный текст закона), приказ МВД России № 264. Проверка полиса выполняется на сайте НСИС; приложение не заменяет официальный сервис.
