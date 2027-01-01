#!/usr/bin/env python3
"""Совместимая обёртка над scripts/checker.py.

Раньше скрипт был заглушкой и отправлял тестовое сообщение в Telegram.
Теперь он запускает реальную сверку источников (scripts/checker.py), а
результат попадает в www/data/source_updates.json и показывается в приложении.
Telegram и другие внешние каналы не используются.
"""
from __future__ import annotations

import sys

import checker


def check_for_updates() -> int:
    return checker.main([])


if __name__ == "__main__":
    sys.exit(check_for_updates())
