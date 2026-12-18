"""Standalone local Agent Inbox watcher loop."""

from __future__ import annotations

import json
import os
import queue
import random
import signal
import threading
import time
from pathlib import Path
from typing import Any

import yaml

from .opencode_v2 import OpenCodeClient
from .outbox import OutboxSender, load_config
from .store import AgentStore
from .tracker import Tracker

DEFAULT_CONFIG_FILE = "/etc/agentcontrol/config.yaml"
DEFAULT_PAIRING_FILE = "/etc/agentcontrol/agent-inbox.json"


def _config_path() -> Path:
    return Path(os.environ.get("AGENTCONTROL_CONFIG", DEFAULT_CONFIG_FILE))


def pairing_file(cfg: dict[str, Any] | None = None) -> Path:
    if cfg and cfg.get("agent_inbox_config_file"):
        return Path(str(cfg["agent_inbox_config_file"]))
    return Path(os.environ.get("AGENT_INBOX_CONFIG", DEFAULT_PAIRING_FILE))


def load_panel_config() -> dict[str, Any]:
    path = _config_path()
    try:
        loaded = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    except OSError:
        loaded = {}
    return loaded if isinstance(loaded, dict) else {}


def opencode_client(cfg: dict[str, Any]) -> OpenCodeClient:
    host = str(cfg.get("opencode_hostname") or "127.0.0.1")
    try:
        port = int(cfg.get("opencode_port") or 4096)
    except (TypeError, ValueError):
        port = 4096
    password_file = Path(str(cfg.get("opencode_serve_password_file") or "/etc/agentcontrol/opencode-serve-password"))
    try:
        password = password_file.read_text(encoding="utf-8").strip()
    except OSError:
        password = ""
    return OpenCodeClient(f"http://{host}:{port}", password, timeout=20.0)


def _sse_worker(client: OpenCodeClient, out: "queue.Queue[dict[str, Any]]", stop: threading.Event, wake: threading.Event) -> None:
    delay = 1.0
    while not stop.is_set():
        try:
            for event in client.stream_events(connection_timeout=35.0):
                if stop.is_set():
                    break
                out.put(event)
                delay = 1.0
            # EOF without error: reconnect with a small pause.
            wake.set()
        except Exception:
            wake.set()
        if stop.is_set():
            break
        wait = min(60.0, delay) + random.random() * min(5.0, delay / 2.0)
        stop.wait(wait)
        delay = min(60.0, delay * 2.0)


def run_watcher(
    *,
    store_path: str | Path,
    client: OpenCodeClient | None = None,
    config_path: str | Path | None = None,
    stop_event: threading.Event | None = None,
    clock=None,
    once: bool = False,
) -> int:
    stop = stop_event or threading.Event()
    cfg = load_panel_config()
    state_dir = Path(str(cfg.get("state_dir") or "/var/lib/agentcontrol"))
    store = AgentStore(store_path)
    store.initialize()
    store.ensure_source("opencode")
    client = client or opencode_client(cfg)
    clock = clock or time.time
    tracker = Tracker(store, client, clock=clock)
    pair_path = Path(config_path) if config_path else pairing_file(cfg)

    events: "queue.Queue[dict[str, Any]]" = queue.Queue(maxsize=500)
    wake = threading.Event()
    thread = threading.Thread(target=_sse_worker, args=(client, events, stop, wake), name="inbox-sse", daemon=True)
    thread.start()

    sender: OutboxSender | None = None
    sender_key = ""
    last_sync = 0.0
    last_stall = 0.0
    last_heartbeat = 0.0
    last_presence = 0.0
    last_prune = 0.0
    last_seen_write = 0.0
    last_send_attempt = 0.0
    needs_sync = True
    last_config_check = 0.0

    def refresh_sender() -> None:
        nonlocal sender, sender_key, last_config_check
        now = clock()
        if now - last_config_check < 1.0 and sender is not None:
            return
        try:
            pstat = pair_path.stat()
            mtime = pstat.st_mtime_ns
        except OSError:
            mtime = 0
        last_config_check = now
        candidate = load_config(pair_path)
        key = f"{candidate['sourceId']}:{candidate['keyId']}:{candidate['generation']}" if candidate else ""
        if candidate and (not sender_key or key != sender_key or mtime != getattr(refresh_sender, "_mtime", None)):
            sender = OutboxSender(store, candidate, clock=clock)
            sender_key = key
            refresh_sender._mtime = mtime  # type: ignore[attr-defined]
            store.meta_set("pair_source_id", candidate["sourceId"])
            store.save_source(store.ensure_source("opencode")["source_id"], generation=candidate["generation"])
            store.close_acknowledged()
        elif not candidate and sender is not None:
            sender = None
            sender_key = ""

    try:
        # First synchronous snapshot before processing live events; the stream is
        # already connected and buffering, so no gap is lost.
        try:
            tracker.sync_once(baseline=True)
        except Exception:
            pass
        last_sync = clock()
        while not stop.is_set():
            wake.wait(0.2) if events.empty() else None
            wake.clear()
            refresh_sender()
            now = clock()
            if now - last_seen_write >= 30.0:
                try:
                    store.meta_set("watcher_seen_at", str(int(now)))
                    last_seen_write = now
                except Exception:
                    pass

            # Process live events; on reconnect/overflow ask for reconciliation.
            processed = 0
            while processed < 100:
                try:
                    raw = events.get_nowait()
                except queue.Empty:
                    break
                processed += 1
                try:
                    tracker.handle_event(raw)
                except Exception:
                    store.record_delivery_error(None, "tracker_event_error", type(raw).__name__)
            if needs_sync or now - last_sync >= 60.0:
                try:
                    tracker.sync_once(baseline=False)
                except Exception:
                    pass
                needs_sync = False
                last_sync = now

            if now - last_stall >= 30.0:
                try:
                    tracker.check_stalled()
                except Exception:
                    pass
                last_stall = now

            if sender is not None:
                if now - last_send_attempt >= 1.0 and store.outbox_depth() > 0:
                    sender.send_pending()
                    last_send_attempt = now
                elif now - last_send_attempt >= 15.0:
                    sender.send_pending()
                    last_send_attempt = now
                if now - last_heartbeat >= 300.0:
                    store.emit_event(
                        event_key=f"heartbeat:{int(now * 1000)}",
                        provider="opencode", session_id="", run_id="", project_ref="", location_ref="",
                        kind="heartbeat", at=now, silent=True,
                    )
                    last_heartbeat = now
                if now - last_presence >= 20.0:
                    try:
                        raw_presence = json.loads(store.meta_get("presence", "{}"))
                        if isinstance(raw_presence, dict) and raw_presence:
                            sender.send_presence(raw_presence)
                    except Exception:
                        pass
                    last_presence = now
            if now - last_prune >= 3600.0:
                try:
                    store.prune()
                except Exception:
                    pass
                last_prune = now
            if once:
                if processed == 0:
                    break
    finally:
        stop.set()
        thread.join(timeout=2.0)
    return 0


def main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="AgentControl local Agent Inbox watcher")
    parser.add_argument("--store", default=os.environ.get("AGENT_INBOX_DB") or str(
        Path(os.environ.get("STATE_DIR", "/var/lib/agentcontrol")) / "panel.db"
    ))
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args(argv)
    # Single instance per host/state directory.
    lock_path = Path(args.store).with_suffix(".inbox.lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_file = open(lock_path, "w")
    try:
        import fcntl
        try:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return 0
    except ImportError:
        pass
    stop = threading.Event()

    def handle(signum, _frame):
        stop.set()

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, handle)
        except (ValueError, OSError):
            pass
    return run_watcher(store_path=args.store, stop_event=stop, once=args.once)


if __name__ == "__main__":
    raise SystemExit(main())
