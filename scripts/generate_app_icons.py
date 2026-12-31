#!/usr/bin/env python3
"""Генерация иконок и splash-экранов для Android (Capacitor) и iOS из бренд-ассетов.

Источники:
  resources/icon.png        — 1024x1024, full-bleed (без прозрачности и скруглений),
                              мастер-иконка для iOS App Store и adaptive-icon Android
  www/icons/icon-512.png    — PWA-иконка со скруглёнными углами (RGBA)
  www/icons/icon.svg        — векторный исходник

Запуск из корня репозитория (нужен Pillow):
  python scripts/generate_app_icons.py

Скрипт перезаписывает:
  android/app/src/main/res/mipmap-*/ic_launcher*.png
  android/app/src/main/res/drawable*/splash.png
  ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png
  ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732*.png
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
MASTER = ROOT / "resources" / "icon.png"
ROUNDED = ROOT / "www" / "icons" / "icon-512.png"
ANDROID_RES = ROOT / "android" / "app" / "src" / "main" / "res"
IOS_ASSETS = ROOT / "ios" / "App" / "App" / "Assets.xcassets"

SPLASH_BG = (15, 23, 42)  # #0f172a — background_color из www/manifest.json
ADAPTIVE_BG = (14, 26, 87)  # #0e1a57 — тёмный край градиента иконки


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def circle_mask(size: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size - 1, size - 1), fill=255)
    return mask


def fit_square(img: Image.Image, size: int) -> Image.Image:
    return img.convert("RGB").resize((size, size), Image.LANCZOS)


def bleed_inset(img: Image.Image, size: int, factor: float) -> Image.Image:
    """Уменьшает изображение и достраивает края растяжением крайних пикселей."""
    inner = round(size * factor)
    small = img.convert("RGB").resize((inner, inner), Image.LANCZOS)
    canvas = Image.new("RGB", (size, size))
    off = (size - inner) // 2
    # фон: растянутые крайние ряды/столбцы (градиент продолжается естественно)
    bg = img.convert("RGB").resize((size, size), Image.LANCZOS)
    edge = max(1, off + 8)
    canvas.paste(bg.crop((0, edge, size, size - edge)).resize((size, size)), (0, 0))
    canvas.paste(bg.crop((0, 0, 1, size)).resize((size, size)), (0, 0))
    canvas.paste(small, (off, off))
    return canvas


def make_splash(width: int, height: int, icon_source: Image.Image) -> Image.Image:
    canvas = Image.new("RGB", (width, height), SPLASH_BG)
    icon_size = int(min(width, height) * 0.34)
    icon = icon_source.convert("RGBA").resize((icon_size, icon_size), Image.LANCZOS)
    x = (width - icon_size) // 2
    y = (height - icon_size) // 2
    canvas.paste(icon, (x, y), icon)
    return canvas


def write_png(img: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, "PNG", optimize=True)


def main() -> None:
    if not MASTER.exists():
        raise SystemExit(f"Не найден мастер-файл иконки: {MASTER}")
    master = Image.open(MASTER).convert("RGB")
    if master.size != (1024, 1024):
        raise SystemExit(f"resources/icon.png должен быть 1024x1024, сейчас {master.size}")
    rounded_src = Image.open(ROUNDED).convert("RGBA")

    # --- Android: adaptive icon foreground (108dp, xxxhdpi = 432px) ---
    adaptive_sizes = {"mdpi": 108, "hdpi": 162, "xhdpi": 216, "xxhdpi": 324, "xxxhdpi": 432}
    for density, px in adaptive_sizes.items():
        fg = bleed_inset(master, px, 0.9)
        write_png(fg, ANDROID_RES / f"mipmap-{density}" / "ic_launcher_foreground.png")

    # --- Android: legacy launcher icons (48dp base) ---
    legacy_sizes = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
    for density, px in legacy_sizes.items():
        icon = rounded_src.resize((px, px), Image.LANCZOS)
        folder = ANDROID_RES / f"mipmap-{density}"
        write_png(icon, folder / "ic_launcher.png")
        round_icon = master.resize((px, px), Image.LANCZOS).convert("RGBA")
        round_icon.putalpha(circle_mask(px))
        write_png(round_icon, folder / "ic_launcher_round.png")

    # --- Android: splash drawables ---
    splash_sizes = {
        "drawable/splash.png": (480, 320),
        "drawable-land-mdpi/splash.png": (480, 320),
        "drawable-land-hdpi/splash.png": (800, 480),
        "drawable-land-xhdpi/splash.png": (1280, 720),
        "drawable-land-xxhdpi/splash.png": (1600, 960),
        "drawable-land-xxxhdpi/splash.png": (1920, 1280),
        "drawable-port-mdpi/splash.png": (320, 480),
        "drawable-port-hdpi/splash.png": (480, 800),
        "drawable-port-xhdpi/splash.png": (720, 1280),
        "drawable-port-xxhdpi/splash.png": (960, 1600),
        "drawable-port-xxxhdpi/splash.png": (1280, 1920),
    }
    for rel, (w, h) in splash_sizes.items():
        write_png(make_splash(w, h, rounded_src), ANDROID_RES / rel)

    # --- iOS: App Store icon 1024x1024 (без альфа-канала) ---
    if IOS_ASSETS.exists():
        write_png(
            fit_square(master, 1024),
            IOS_ASSETS / "AppIcon.appiconset" / "AppIcon-512@2x.png",
        )
        splash = make_splash(2732, 2732, rounded_src)
        splash_dir = IOS_ASSETS / "Splash.imageset"
        for name in ("splash-2732x2732.png", "splash-2732x2732-1.png", "splash-2732x2732-2.png"):
            write_png(splash, splash_dir / name)
    else:
        print("ios/App/App/Assets.xcassets не найден — пропускаю iOS (сначала npx cap add ios)")

    print("Иконки и splash-экраны обновлены.")


if __name__ == "__main__":
    main()
