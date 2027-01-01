# map-region — детальные тайлы области для загрузки из GitHub

Эта папка **не попадает в APK/IPA** (собирается только `www/`). Приложение
«Gai Helper» при наличии интернета читает `manifest.json` из GitHub
(`raw.githubusercontent.com/NekishOrig/Gai-Helper/main/map-region/manifest.json`,
запасной CDN — `cdn.jsdelivr.net`) и подтягивает только нужные видимые тайлы,
сохраняя их в постоянный кэш на устройстве (Cache Storage / диск Android/iOS).
Без интернета используются встроенные офлайн-тайлы и уже скачанный кэш.

Формат:
- `manifest.json` — версия, `ranges` по зумам, шаблон `tiles/{z}/{x}/{y}.webp`,
  покрытие, атрибуция;
- `tiles/{z}/{x}/{y}.webp` — тайлы XYZ 512×512 px (@2x, отображаются как 256 CSS px)
  в той же Google-подобной палитре OpenFreeMap Bright, что и встроенные тайлы
  (перекраска на устройстве не требуется).

## Как наполнить/обновить

```powershell
# z11 на весь регион «Сургут +250 км» (по умолчанию, @2x WebP)
python scripts/build_region_pack.py

# несколько зумов или только участок (south,west,north,east)
python scripts/build_region_pack.py --zooms 11,12
python scripts/build_region_pack.py --zooms 12 --bbox 60.8,72.5,61.6,76.8
```

Скрипт обновляет `manifest.json` по фактически лежащим файлам и умеет
докачивать/дорисовывать пропущенные чанки (готовые чанки пропускаются).
Полный регион на z12–z17 — это гигабайты, поэтому в репозиторий кладём
разумный минимум (z11), а остальное приложение берёт из онлайн-векторной карты
OpenFreeMap и/или удалённых детальных тайлов; при желании папку можно
дополнять по участкам.

Данные: © OpenStreetMap contributors, ODbL 1.0. Стиль: OpenFreeMap Bright.
Тайлы Google Maps не используются.
