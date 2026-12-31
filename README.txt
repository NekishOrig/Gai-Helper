Gai Helper — памятка сотрудника ГАИ (PWA + Capacitor Android/iOS)
==============================================================

ЧТО ЭТО
Мобильное приложение-справочник: нарушения ПДД (КоАП РФ / УК РФ), ФЗ «О полиции»,
полный текст Приказа МВД России от 02.05.2023 № 264, офлайн-карта с детальным
зумом до z17 и помощник проверки полиса ОСАГО.

СТРУКТУРА
  www/index.html         — SPA (разметка + JS всех вкладок)
  www/styles.css         — кастомные CSS-стили (подключён из index.html)
  www/sw.js              — service worker (офлайн-кэш; версия — CACHE_NAME в файле)
  www/manifest.json      — единственный PWA-манифест (корневой дубль удалён)
  www/data/pdd.json      — статьи КоАП/УК: пункты ПДД, санкции, фабулы
  www/data/fz.json       — избранные статьи ФЗ «О полиции» № 3-ФЗ и ст. 51
                           Конституции (не полный текст закона)
  www/data/orders.json   — приказ № 264 (ред. 09.10.2026): приказ, главы I–IX,
                           сноски, список приложений № 1–16
  www/data/road_offline.json — офлайн-база OSM: км-столбы, расчётные
                           км-привязки (derived_milestones) и автодороги
  www/assets/map/        — обзорная карта z8 (Google-подобный стиль на основе
                           OpenFreeMap Bright), офлайн-тайлы region z10 и
                           surgut z13–z17, map-meta.json, README.txt
  www/icons/             — иконки
  scripts/               — build_map_tiles.py, build_road_data.js,
                           build_km_anchors.py, build_order264.js,
                           validate_data.js, serve.js, update_coap.py
  android/               — Capacitor Android проект
  ios/                   — Capacitor iOS проект (Xcode, Swift Package Manager;
                           сборка/подпись только на macOS)
  resources/icon.png     — мастер-иконка 1024x1024 (full-bleed) для iOS/Android
  scripts/generate_app_icons.py — генерация иконок/splash Android и iOS
  scripts/android_build.js — сборка Android (npm run android:*)
  scripts/validate_store.js — проверка готовности к Google Play/App Store
  docs/STORE_RELEASE.md  — пошаговая инструкция сборки и публикации
  docs/store/            — feature graphic 1024x500 и инструкции по скриншотам

ВКЛАДКИ
  1) Нарушения ПДД — поиск, фильтры, модалки с пунктом ПДД/закона, санкциями и
     фабулами по частям (раскрытие + копирование). Порядок статей:
     11.23 → 12.1 … 12.37 → 19.3 → 20.25 → УК 264 → УК 228.
     Поле pdd уточнено для всех записей. Каждая фабула (и по частям)
     начинается с шаблона места: «На [км] км ХМАО-Югра Сургутский район
     а/д [наименование автодороги], …».
  2) ФЗ «О полиции» — поиск/фильтры, текст избранных статей (12 записей:
     избранные статьи № 3-ФЗ и ст. 51 Конституции; не полный текст закона,
     что явно указано в fz.json meta.title/subtitle и подзаголовке вкладки).
  3) Карта (офлайн) — GPS (watchPosition, цель ±50 м), километр и автодорога
     определяются офлайн-first: сначала локальная база OSM
     (www/data/road_offline.json: км-столбы + дороги, Хаверсин + интерполяция;
     учитываются ref, название и тип автодороги, вывод как «а/д …»), при
     отсутствии совпадения и наличии сети — Overpass API; без сети — понятный
     fallback. Перетаскивание мышью/пальцем, зум z8–z17 (кнопки, колесо,
     двойной щелчок/тап, щипок, клавиатура), масштабная линейка, кнопка
     «К моему местоположению». Все слои карты в едином Google-подобном стиле
     (OpenFreeMap Bright, палитра в духе Google Maps; это не тайлы Google Maps):
     обзор z8, регион z10, Сургут z13–z17; сетевые запросы за тайлами не
     выполняются. Маркер и координаты считаются по Web Mercator (EPSG:3857).
     Тайлы Google Maps не скачивались: их условия запрещают массовое
     скачивание, кэширование и офлайн-использование.
     Км/а/д: в OSM в регионе 4 реальных км-столба; скрипт build_km_anchors.py
     уточняет их ref/название и добавляет 74 расчётные км-привязки (шаг 5–10 км)
     по официальной длине дорог (отношения OSM, docs.cntd.ru) и геометрии для
     71-100К-10, 71-100К-18, 71-100Н-2603, 71-100К-04 и 71-100К-11. Это оценки
     ±0,5–2 км (помечаются в интерфейсе как расчётные).
  4) Проверка полиса — форма по ТС/физлицу, дата проверки по умолчанию
     сегодняшняя (локальная), нормализация ввода, копирование данных и
     открытие официального сервиса НСИС https://nsis.ru/products/osago/check/
     в новой вкладке (и fallback в текущем окне). Встраивание невозможно:
     X-Frame-Options: SAMEORIGIN + капча; открытого публичного API у НСИС нет,
     поэтому приложение не отправляет данные никуда, кроме самого nsis.ru.
  5) Приказы МВД — полный текст Приказа МВД России от 02.05.2023 № 264
     (ред. 09.10.2026) на всю страницу: приказ, главы I–IX, сноски,
     приложения № 1–16 (ссылки на КонсультантПлюс), поиск по тексту с
     подсветкой и переходы по разделам.

ТЕМА
  Светлая/тёмная, переключатель в шапках вкладок (localStorage.theme).

ЛОКАЛЬНЫЙ ЗАПУСК
  Из корня: npm run serve  (http://127.0.0.1:8080/index.html)
  Или из www/:
  cd www
  python -m http.server 8080 --bind 127.0.0.1
  Открыть http://127.0.0.1:8080/index.html
  Tailwind и Font Awesome лежат локально (www/assets/vendor/), интернет для
  интерфейса, данных и офлайн-карты не нужен. Сеть нужна только для Overpass
  (fallback при отсутствии совпадения в локальной базе; передаются координаты,
  округлённые до 6 знаков) и внешних сайтов. Лицензии вендоров:
  www/assets/vendor/README.txt, tailwind/LICENSE.txt (MIT),
  fontawesome/LICENSE.txt (иконки CC BY 4.0, шрифты SIL OFL 1.1, код MIT).

ДАННЫЕ И СБОРКА
  npm run validate:data           — проверка JSON/схемы/уникальности id/санкций,
                                    отсутствия legacy-поля fabula и дублей частей
                                    fabulas (scripts/validate_data.js)
  python scripts/build_map_tiles.py — рендер офлайн-тайлов и обзорной карты z8
                                    (OpenFreeMap Bright + MapLibre GL JS в
                                    headless Edge/Chrome; Google-подобная палитра)
  node scripts/build_road_data.js — сборка road_offline.json (Overpass/OSM)
  python scripts/build_km_anchors.py — уточнение км-столбов и derived_milestones
  node scripts/build_order264.js  — сборка orders.json с КонсультантПлюс
  При изменении кэшируемых файлов поднять CACHE_NAME в www/sw.js
  (текущее значение смотрите в начале файла).

АВТООБНОВЛЕНИЕ КоАП (ЧЕРНОВИК)
  .github/workflows/coap_checker.yml сейчас вызывает отсутствующий
  scripts/checker.py, то есть автообновление не работает. scripts/update_coap.py —
  заглушка (только отправляет отчёт в Telegram и не парсит источники).
  TODO: реализовать checker.py/реальный скрипт и валидацию данных.

ANDROID (CAPACITOR)
  npm install
  npm run android:info      — appId, версия, SDK, наличие переменных подписи
  npm run android:sync      — npx cap sync android
  npm run android:debug     — sync + assembleDebug (APK в app/build/outputs/apk/debug)
  npm run android:open      — sync + открыть в Android Studio
  webDir = www (capacitor.config.json). После любых правок в www/ (данные,
  index.html, styles.css, sw.js) обязательно sync (входит в debug/release/bundle),
  иначе в APK попадёт старый веб-бандл.

  Релиз:
  - Подпись release задаётся RELEASE_KEYSTORE_PATH, RELEASE_KEYSTORE_PASSWORD,
    RELEASE_KEY_ALIAS, RELEASE_KEY_PASSWORD (Gradle properties или env/CI
    secrets); без них release остаётся неподписанным (unsigned APK/AAB);
    keystore и пароли не коммитить, хранить вне репозитория.
  - npm run android:bundle — sync + bundleRelease (AAB для Google Play:
    android/app/build/outputs/bundle/release/app-release.aab).
    npm run android:release — sync + assembleRelease (APK: app/build/outputs/apk/release).
  - Версия: android/gradle.properties (APP_VERSION_CODE, APP_VERSION_NAME) и
    ios/App/App.xcodeproj/project.pbxproj (CURRENT_PROJECT_VERSION,
    MARKETING_VERSION) + CACHE_NAME в www/sw.js; затем sync.
  - Иконки/splash: мастер resources/icon.png (1024x1024 full-bleed, без альфы),
    перегенерация — npm run assets:generate (python scripts/generate_app_icons.py).
  - Проверка готовности: npm run validate:store (входит в npm test).
  - Data Safety (Google Play): геолокация — функция карты, собственного сервера
    и аккаунтов нет; при онлайн-уточнении округлённые до 6 знаков координаты
    уходят в публичный Overpass API/OSM; данные ОСАГО обрабатываются локально и
    вводятся пользователем на nsis.ru; рекламы, аналитики и трекинга нет.
    Сверить с PRIVACY.md перед публикацией. Полный чек-лист — docs/STORE_RELEASE.md.
  - allowBackup="false" в AndroidManifest.xml: локальный кэш/настройки не идут
    в облачный бэкап Android.
  - TODO (нужна правка index.html): updateGeo() сейчас вызывается автоматически
    при старте (boot()), а не только по действию пользователя. В PRIVACY.md
    это описано без фразы «только по действию пользователя»; желательно
    перенести запрос геолокации на явное действие пользователя.

IOS (CAPACITOR)
  Проект ios/ сгенерирован (Capacitor 8, Swift Package Manager, без Podfile).
  Bundle ID com.gai.app, имя «Памятка ГАИ», версии 1.0 (1), Info.plist:
  NSLocationWhenInUseUsageDescription, ITSAppUsesNonExemptEncryption=false,
  только портрет iPhone. Иконка 1024x1024 без альфы и splash 2732x2732.
  npm install && npm run ios:sync  (работает и на Windows)
  Сборка/подпись/загрузка в App Store Connect — ТОЛЬКО на macOS с Xcode:
  npm run ios:open → Xcode → Signing & Capabilities (Team) → Archive →
  Distribute App → App Store Connect. Подробно — docs/STORE_RELEASE.md.

ЛИЦЕНЗИИ КАРТЫ
  © OpenStreetMap contributors (ODbL 1.0); стиль и векторные тайлы —
  OpenFreeMap Bright (https://openfreemap.org), палитра приближена к Google
  Maps в scripts/build_map_tiles.py. Тайлы Google Maps не используются.
  Подробности и атрибуция: www/assets/map/README.txt.

ПРИМЕЧАНИЕ
  Не официальное издание. Источники: КонсультантПлюс, КоАП РФ, УК РФ,
  ФЗ № 3-ФЗ, приказ МВД России № 264.
  Публикация в Google Play / App Store: docs/STORE_RELEASE.md.
  App ID com.gai.app — общий; до первой публикации желательно выбрать
  уникальный reverse-DNS ID (список мест — в docs/STORE_RELEASE.md).
