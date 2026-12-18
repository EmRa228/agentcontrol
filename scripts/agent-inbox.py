#!/usr/bin/env python3
"""Entry point for the per-host Agent Inbox watcher."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from panel.agents.watcher import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
