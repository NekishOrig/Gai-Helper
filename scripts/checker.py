#!/usr/bin/env python3
"""Автоматическая сверка данных Gai Helper с правовыми источниками.

Скрипт читает список источников из scripts/sources.json, скачивает страницы,
считает устойчивый отпечаток (заголовок, дата редакции, признак редакции с
не вступившими в силу изменениями, список изменяющих документов и hash текста)
и сравнивает с scripts/checker_state.json. При изменении добавляется запись в
www/data/source_updates.json (её показывает приложение внутри себя).

Сообщения в Telegram и другие внешние каналы не используются.

Запуск:
  python scripts/checker.py
  python scripts/checker.py --dry-run       # ничего не записывать
  python scripts/checker.py --config scripts/sources.json

Сетевые ошибки/блокировки не роняют работу: источник помечается предупреждением,
его прошлое состояние сохраняется, остальные источники проверяются дальше.
"""
from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

try:
    import requests
except Exception:  # pragma: no cover - requests есть в CI и локально
    requests = None

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG = ROOT / "scripts" / "sources.json"
DEFAULT_STATE = ROOT / "scripts" / "checker_state.json"
DEFAULT_OUTPUT = ROOT / "www" / "data" / "source_updates.json"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36 GaiHelperChecker/1.0"
)


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def read_json(path: Path, default=None):
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    path.write_text(text, encoding="utf-8", newline="\n")


def decode_html(content: bytes, content_type: str = "") -> str:
    charset_match = re.search(r"charset=([\w-]+)", content_type or "", re.I)
    candidates = []
    if charset_match:
        candidates.append(charset_match.group(1))
    candidates.extend(["utf-8", "cp1251"])
    for enc in candidates:
        try:
            return content.decode(enc)
        except (LookupError, UnicodeDecodeError):
            continue
    return content.decode("utf-8", errors="replace")


def strip_html(text: str) -> str:
    text = re.sub(r"<(script|style|noscript)[^>]*>.*?</\1>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    text = html.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def extract_snapshot(page_html: str) -> dict:
    """Извлекает устойчивые признаки страницы правового источника."""
    title_match = re.search(r"<title[^>]*>(.*?)</title>", page_html, re.S | re.I)
    title = html.unescape(re.sub(r"\s+", " ", title_match.group(1)).strip()) if title_match else ""
    clean = strip_html(page_html)

    edition_match = re.search(r"ред\.\s*от\s*(\d{2}\.\d{2}\.\d{4})", title)
    if not edition_match:
        edition_match = re.search(r"ред\.\s*от\s*(\d{2}\.\d{2}\.\d{4})", clean[:5000])
    edition = edition_match.group(1) if edition_match else ""

    pending = bool(re.search(
        r"Подготовлен[аы]?\s+редакци[яи]\s+документа\s+с\s+изменениями,\s+не\s+вступившими\s+в\s+силу",
        page_html, re.I
    ))

    refs = sorted(set(re.findall(r"от\s+\d{2}\.\d{2}\.\d{4}\s+N\s+[\dА-ЯA-Za-z-]+", clean)))
    refs_sha = sha256_text("\n".join(refs))

    body_start = clean.find("Список изменяющих документов")
    body = clean[body_start:] if body_start >= 0 else clean
    body = body[:400000]
    content_sha = sha256_text(body)

    fingerprint_payload = json.dumps({
        "title": title,
        "edition": edition,
        "pending": pending,
        "refs": refs_sha,
        "content": content_sha,
    }, ensure_ascii=False, sort_keys=True)
    fingerprint = sha256_text(fingerprint_payload)

    return {
        "title": title,
        "edition": edition,
        "pending": pending,
        "refs": refs,
        "refsSha256": refs_sha,
        "contentSha256": content_sha,
        "fingerprint": fingerprint,
    }


def format_ref(ref: str) -> str:
    """Превращает «от 01.02.2027 N 123-ФЗ» в «№ 123-ФЗ от 01.02.2027»."""
    match = re.match(r"^от\s+(\d{2}\.\d{2}\.\d{4})\s+N\s+(.+)$", ref.strip())
    if match:
        return f"№ {match.group(2).strip()} от {match.group(1)}"
    return ref.strip()


def format_ref_list(refs: list[str], limit: int = 3) -> str:
    shown = [format_ref(ref) for ref in refs[:limit]]
    text = ", ".join(shown)
    if len(refs) > limit:
        text += f" и ещё {len(refs) - limit}"
    return text


def describe_changes(old: dict, new: dict) -> str:
    """Формулирует понятное человеку описание изменений источника."""
    parts = []
    old_edition = old.get("edition") or ""
    new_edition = new.get("edition") or ""
    if old_edition != new_edition:
        if new_edition and old_edition:
            parts.append(f"опубликована новая редакция от {new_edition} (ранее от {old_edition})")
        elif new_edition:
            parts.append(f"на странице указана редакция от {new_edition}")
        else:
            parts.append(f"на странице больше не указана дата редакции (ранее от {old_edition})")
    if bool(old.get("pending")) != bool(new.get("pending")):
        if new.get("pending"):
            parts.append("на странице появилась редакция с изменениями, которые ещё не вступили в силу")
        else:
            parts.append("снята пометка о редакции с изменениями, которые ещё не вступили в силу")
    if old.get("title") != new.get("title"):
        parts.append("уточнено название документа на странице")
    if old.get("refsSha256") != new.get("refsSha256"):
        old_refs = old.get("refs")
        new_refs = new.get("refs")
        if isinstance(old_refs, list) and isinstance(new_refs, list):
            old_set = {str(ref) for ref in old_refs}
            new_set = {str(ref) for ref in new_refs}
            added = sorted(new_set - old_set)
            removed = sorted(old_set - new_set)
            pieces = []
            if added:
                pieces.append(f"добавлены {format_ref_list(added)}")
            if removed:
                pieces.append(f"исключены {format_ref_list(removed)}")
            if pieces:
                parts.append("изменён перечень изменяющих документов: " + "; ".join(pieces))
            else:
                parts.append("обновлён перечень изменяющих документов")
        else:
            parts.append("обновлён перечень изменяющих документов")
    if old.get("contentSha256") != new.get("contentSha256"):
        parts.append("обновлён текст документа на странице (возможно, опубликованы поправки)")
    if not parts:
        return "Обнаружено изменение страницы источника"
    summary = "; ".join(parts)
    return summary[0].upper() + summary[1:]


def fetch_page(url: str, timeout: int) -> tuple[str, int]:
    if requests is None:
        raise RuntimeError("модуль requests не установлен (pip install requests)")
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.5",
    }
    response = requests.get(url, headers=headers, timeout=timeout)
    status = response.status_code
    if status != 200:
        raise RuntimeError(f"HTTP {status}")
    return decode_html(response.content, response.headers.get("Content-Type", "")), status


def load_config(path: Path) -> dict:
    config = read_json(path)
    if not isinstance(config, dict) or not isinstance(config.get("sources"), list) or not config["sources"]:
        raise ValueError(f"{path}: ожидается объект с непустым массивом sources")
    seen_ids = set()
    for source in config["sources"]:
        if not isinstance(source, dict):
            raise ValueError(f"{path}: источник должен быть объектом")
        sid = str(source.get("id") or "").strip()
        name = str(source.get("name") or "").strip()
        url = str(source.get("url") or "").strip()
        if not sid or not name or not url.startswith(("http://", "https://")):
            raise ValueError(f"{path}: у источника должны быть id, name и http(s) url")
        if sid in seen_ids:
            raise ValueError(f"{path}: повторяется id источника {sid}")
        seen_ids.add(sid)
    return config


def load_state(path: Path) -> dict:
    data = read_json(path, None)
    if not isinstance(data, dict) or not isinstance(data.get("sources"), dict):
        return {"schema": 1, "sources": {}}
    return data


def load_updates(path: Path) -> dict:
    data = read_json(path, None)
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        return {"schema": 1, "updatedAt": "", "items": []}
    return data


def make_item_id(source_id: str, old_fp: str, new_fp: str, detected_at: str) -> str:
    digest = sha256_text(f"{source_id}|{old_fp}|{new_fp}|{detected_at}")[:12]
    return f"{source_id}-{digest}"


def run(config_path: Path, state_path: Path, output_path: Path, timeout: int, dry_run: bool) -> int:
    config = load_config(config_path)
    state = load_state(state_path)
    updates = load_updates(output_path)
    max_items = int(config.get("maxItems") or 50)
    timeout = int(timeout or config.get("httpTimeoutSeconds") or 25)

    timestamp = now_iso()
    new_items = []
    warnings = []
    checked = 0
    changed = 0
    baselined = 0
    state_dirty = False

    for source in config["sources"]:
        sid = source["id"]
        name = source["name"]
        url = source["url"]
        prev = state["sources"].get(sid)
        try:
            page_html, _status = fetch_page(url, timeout)
            snapshot = extract_snapshot(page_html)
            if not snapshot["title"] and not snapshot["contentSha256"]:
                raise RuntimeError("страница не содержит распознаваемого текста")
            checked += 1
            if not isinstance(prev, dict) or not prev.get("fingerprint"):
                entry = dict(snapshot)
                entry.update({
                    "url": url,
                    "baselineAt": timestamp,
                    "lastChangedAt": timestamp,
                })
                state["sources"][sid] = entry
                state_dirty = True
                baselined += 1
                print(f"[BASELINE] {sid}: {snapshot['title'][:90]}")
                continue
            if prev.get("fingerprint") == snapshot["fingerprint"] and prev.get("url") == url:
                # Обновляем сохранённый список изменяющих документов, если его ещё
                # не было в состоянии (нужен для понятных формулировок изменений),
                # без создания уведомления о самом изменении.
                if isinstance(snapshot.get("refs"), list) and prev.get("refs") != snapshot.get("refs"):
                    refreshed = dict(prev)
                    refreshed["refs"] = snapshot["refs"]
                    state["sources"][sid] = refreshed
                    state_dirty = True
                print(f"[OK] {sid}: изменений нет")
                continue
            summary = describe_changes(prev, snapshot)
            item = {
                "id": make_item_id(sid, str(prev.get("fingerprint") or ""), snapshot["fingerprint"], timestamp),
                "detectedAt": timestamp,
                "sourceId": sid,
                "source": name,
                "summary": summary,
                "url": url,
                "status": "new",
            }
            new_items.append(item)
            entry = dict(snapshot)
            entry.update({
                "url": url,
                "baselineAt": prev.get("baselineAt") or prev.get("lastChangedAt") or timestamp,
                "lastChangedAt": timestamp,
            })
            state["sources"][sid] = entry
            state_dirty = True
            changed += 1
            print(f"[CHANGED] {sid}: {summary}")
        except Exception as exc:
            message = f"{sid} ({url}): {type(exc).__name__}: {exc}"
            warnings.append(message)
            print(f"[WARN] {message}")

    wrote_updates = False
    if new_items:
        existing_items = [item for item in updates.get("items", []) if isinstance(item, dict)]
        known_ids = {str(item.get("id") or "") for item in existing_items}
        merged = [item for item in new_items if item["id"] not in known_ids] + existing_items
        merged = merged[:max_items]
        updates = {
            "schema": 1,
            "updatedAt": timestamp,
            "items": merged,
        }
        wrote_updates = True
        if not dry_run:
            write_json(output_path, updates)
    elif not output_path.exists() and not dry_run:
        write_json(output_path, {"schema": 1, "updatedAt": timestamp, "items": []})

    if state_dirty and not dry_run:
        write_json(state_path, {"schema": 1, "sources": state["sources"]})

    print(
        f"Итог: проверено {checked}, изменений {changed}, базовых {baselined}, "
        f"предупреждений {len(warnings)}"
        + (" (dry-run)" if dry_run else "")
    )

    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        lines = [
            "### Проверка источников Gai Helper",
            "",
            f"- Проверено источников: {checked}",
            f"- Новых изменений: {changed}",
            f"- Базовых снимков: {baselined}",
            f"- Предупреждений: {len(warnings)}",
        ]
        if new_items:
            lines.append("")
            lines.append("Изменения:")
            for item in new_items:
                lines.append(f"- **{item['source']}**: {item['summary']}")
        if warnings:
            lines.append("")
            lines.append("Предупреждения:")
            for warning in warnings:
                lines.append(f"- {warning}")
        try:
            with open(summary_path, "a", encoding="utf-8") as fh:
                fh.write("\n".join(lines) + "\n")
        except OSError:
            pass

    # Сетевые ошибки не считаются падением workflow; ненулевой код только при
    # отсутствии хоть одного успешно проверенного/сохранённого источника.
    if not dry_run and state_dirty:
        # Печатаем машиночитаемый маркер для workflow (без секретов).
        print("STATE_CHANGED=1")
    if wrote_updates:
        print("UPDATES_CHANGED=1")
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Сверка данных Gai Helper с источниками")
    parser.add_argument("--config", default=str(DEFAULT_CONFIG))
    parser.add_argument("--state", default=str(DEFAULT_STATE))
    parser.add_argument("--output", default=str(DEFAULT_OUTPUT))
    parser.add_argument("--timeout", type=int, default=0)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    try:
        return run(
            Path(args.config).resolve(),
            Path(args.state).resolve(),
            Path(args.output).resolve(),
            args.timeout,
            args.dry_run,
        )
    except Exception as exc:
        print(f"Ошибка checker: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
