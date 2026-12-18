"""Durable local Agent Inbox state (snapshot, dedup, requests, outbox).

Lives in the panel SQLite database. The remote Fleet Worker is the global
read/done source of truth; this database is deliberately local and holds the
exact mapping from session IDs to local project directories and the retryable
outbox. Nothing here contains panel/OpenCode credentials.
"""

from __future__ import annotations

import json
import secrets
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path
from typing import Any


class AgentStore:
    def __init__(self, path: str | Path):
        self.path = Path(path)
        self._lock = threading.RLock()

    def _connect(self) -> sqlite3.Connection:
        con = sqlite3.connect(self.path, timeout=15)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("PRAGMA synchronous=NORMAL")
        con.execute("PRAGMA busy_timeout=10000")
        con.execute("PRAGMA foreign_keys=ON")
        return con

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._lock, closing(self._connect()) as con:
            con.executescript(
                """
                CREATE TABLE IF NOT EXISTS agent_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS agent_sources (
                    source_id TEXT PRIMARY KEY,
                    provider TEXT NOT NULL DEFAULT 'opencode',
                    generation INTEGER NOT NULL DEFAULT 1,
                    last_sync_at REAL,
                    last_error_code TEXT NOT NULL DEFAULT '',
                    next_seq INTEGER NOT NULL DEFAULT 1
                );
                CREATE TABLE IF NOT EXISTS agent_runs (
                    provider TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    run_id TEXT NOT NULL,
                    project_ref TEXT NOT NULL DEFAULT '',
                    location_ref TEXT NOT NULL DEFAULT '',
                    parent_id TEXT NOT NULL DEFAULT '',
                    directory TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'running',
                    started_at REAL NOT NULL,
                    changed_at REAL NOT NULL,
                    last_progress_at REAL NOT NULL,
                    last_event_key TEXT NOT NULL DEFAULT '',
                    stalled_since REAL,
                    stalled_polls INTEGER NOT NULL DEFAULT 0,
                    revision INTEGER NOT NULL DEFAULT 1,
                    PRIMARY KEY (provider, session_id, run_id)
                );
                CREATE INDEX IF NOT EXISTS idx_agent_runs_active
                    ON agent_runs(provider, status, changed_at);
                CREATE INDEX IF NOT EXISTS idx_agent_runs_session
                    ON agent_runs(provider, session_id, changed_at DESC);
                CREATE TABLE IF NOT EXISTS agent_events (
                    event_key TEXT PRIMARY KEY,
                    provider TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    run_id TEXT NOT NULL DEFAULT '',
                    kind TEXT NOT NULL,
                    at REAL NOT NULL,
                    created_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_agent_events_session
                    ON agent_events(provider, session_id, created_at DESC);
                CREATE TABLE IF NOT EXISTS agent_requests (
                    provider TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    request_id TEXT NOT NULL,
                    run_id TEXT NOT NULL DEFAULT '',
                    kind TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'open',
                    created_at REAL NOT NULL,
                    resolved_at REAL,
                    PRIMARY KEY (provider, session_id, request_id)
                );
                CREATE INDEX IF NOT EXISTS idx_agent_requests_open
                    ON agent_requests(provider, session_id, status);
                CREATE TABLE IF NOT EXISTS agent_outbox (
                    seq INTEGER PRIMARY KEY,
                    event_id TEXT NOT NULL UNIQUE,
                    body TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    next_try_at REAL NOT NULL DEFAULT 0,
                    lease_until REAL,
                    ack_at REAL,
                    last_error_code TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS idx_agent_outbox_pending
                    ON agent_outbox(ack_at, next_try_at, seq);
                CREATE TABLE IF NOT EXISTS agent_delivery_errors (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts REAL NOT NULL,
                    seq INTEGER,
                    code TEXT NOT NULL,
                    message TEXT NOT NULL DEFAULT ''
                );
                """
            )
            con.commit()
        try:
            self.path.chmod(0o600)
        except OSError:
            pass

    # -- meta / sources -------------------------------------------------
    def meta_get(self, key: str, default: str = "") -> str:
        with self._lock, closing(self._connect()) as con:
            row = con.execute("SELECT value FROM agent_meta WHERE key=?", (key,)).fetchone()
        return str(row["value"]) if row else default

    def meta_set(self, key: str, value: str) -> None:
        with self._lock, closing(self._connect()) as con:
            con.execute(
                "INSERT INTO agent_meta(key,value) VALUES(?,?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (key, value),
            )
            con.commit()

    def source(self) -> dict[str, Any] | None:
        with self._lock, closing(self._connect()) as con:
            row = con.execute("SELECT * FROM agent_sources ORDER BY rowid LIMIT 1").fetchone()
        return dict(row) if row else None

    def ensure_source(self, provider: str = "opencode") -> dict[str, Any]:
        with self._lock, closing(self._connect()) as con:
            row = con.execute("SELECT * FROM agent_sources ORDER BY rowid LIMIT 1").fetchone()
            if row is None:
                source_id = "src_" + secrets.token_hex(16)
                con.execute(
                    "INSERT INTO agent_sources(source_id,provider,generation,next_seq) VALUES(?,?,1,1)",
                    (source_id, provider),
                )
                con.commit()
                row = con.execute("SELECT * FROM agent_sources WHERE source_id=?", (source_id,)).fetchone()
        return dict(row)

    def save_source(
        self,
        source_id: str,
        *,
        generation: int | None = None,
        last_sync_at: float | None = None,
        last_error_code: str | None = None,
    ) -> dict[str, Any]:
        with self._lock, closing(self._connect()) as con:
            existing = con.execute("SELECT * FROM agent_sources WHERE source_id=?", (source_id,)).fetchone()
            if existing is not None:
                con.execute(
                    """UPDATE agent_sources SET
                       generation=COALESCE(?,generation),
                       last_sync_at=COALESCE(?,last_sync_at),
                       last_error_code=COALESCE(?,last_error_code)
                       WHERE source_id=?""",
                    (generation, last_sync_at, last_error_code, source_id),
                )
                con.commit()
                row = con.execute("SELECT * FROM agent_sources WHERE source_id=?", (source_id,)).fetchone()
                return dict(row)
            con.execute(
                "INSERT INTO agent_sources(source_id,generation,last_sync_at,last_error_code,next_seq) VALUES(?,?,?,?,1)",
                (source_id, generation or 1, last_sync_at, last_error_code or ""),
            )
            con.commit()
            row = con.execute("SELECT * FROM agent_sources WHERE source_id=?", (source_id,)).fetchone()
            return dict(row)

    def reset_sequence(self, source_id: str, generation: int) -> None:
        """Used only after an explicit Fleet resync/generation reset."""
        with self._lock, closing(self._connect()) as con:
            con.execute("UPDATE agent_sources SET generation=?, next_seq=1, last_error_code='' WHERE source_id=?", (generation, source_id))
            con.execute("DELETE FROM agent_outbox")
            con.execute("DELETE FROM agent_events")
            con.execute("DELETE FROM agent_requests")
            con.execute("DELETE FROM agent_runs")
            con.commit()

    # -- runs ------------------------------------------------------------
    def upsert_run(
        self,
        provider: str,
        session_id: str,
        run_id: str,
        *,
        project_ref: str = "",
        location_ref: str = "",
        parent_id: str = "",
        status: str = "running",
        title: str = "",
        started_at: float | None = None,
        changed_at: float | None = None,
        progress_at: float | None = None,
    ) -> dict[str, Any]:
        now = time.time()
        started = started_at or now
        changed = changed_at or now
        progress = progress_at or changed
        with self._lock, closing(self._connect()) as con:
            existing = con.execute(
                "SELECT * FROM agent_runs WHERE provider=? AND session_id=? AND run_id=?",
                (provider, session_id, run_id),
            ).fetchone()
            if existing is None:
                con.execute(
                    """INSERT INTO agent_runs(provider,session_id,run_id,project_ref,location_ref,parent_id,
                       title,status,started_at,changed_at,last_progress_at,revision)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,1)""",
                    (provider, session_id, run_id, project_ref, location_ref, parent_id, title, status, started, changed, progress),
                )
            else:
                con.execute(
                    """UPDATE agent_runs SET parent_id=?, title=CASE WHEN ?<>'' THEN ? ELSE title END,
                       status=?, changed_at=?, last_progress_at=MAX(last_progress_at,?), revision=revision+1
                       WHERE provider=? AND session_id=? AND run_id=?""",
                    (parent_id or existing["parent_id"], title, title, status, changed, progress,
                     provider, session_id, run_id),
                )
            con.commit()
            row = con.execute(
                "SELECT * FROM agent_runs WHERE provider=? AND session_id=? AND run_id=?",
                (provider, session_id, run_id),
            ).fetchone()
        return dict(row)

    def get_run(self, provider: str, session_id: str, run_id: str) -> dict[str, Any] | None:
        with self._lock, closing(self._connect()) as con:
            row = con.execute(
                "SELECT * FROM agent_runs WHERE provider=? AND session_id=? AND run_id=?",
                (provider, session_id, run_id),
            ).fetchone()
        return dict(row) if row else None

    def latest_run(self, provider: str, session_id: str, active_only: bool = False) -> dict[str, Any] | None:
        sql = "SELECT * FROM agent_runs WHERE provider=? AND session_id=?"
        params: list[Any] = [provider, session_id]
        if active_only:
            sql += " AND status IN ('running','retrying','permission','question')"
        sql += " ORDER BY changed_at DESC, rowid DESC LIMIT 1"
        with self._lock, closing(self._connect()) as con:
            row = con.execute(sql, params).fetchone()
        return dict(row) if row else None

    def active_runs(self, provider: str | None = None) -> list[dict[str, Any]]:
        with self._lock, closing(self._connect()) as con:
            if provider:
                rows = con.execute(
                    "SELECT * FROM agent_runs WHERE provider=? AND status IN ('running','retrying','permission','question') ORDER BY changed_at",
                    (provider,),
                ).fetchall()
            else:
                rows = con.execute(
                    "SELECT * FROM agent_runs WHERE status IN ('running','retrying','permission','question') ORDER BY changed_at"
                ).fetchall()
        return [dict(r) for r in rows]

    def recent_runs(self, provider: str, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock, closing(self._connect()) as con:
            rows = con.execute(
                "SELECT * FROM agent_runs WHERE provider=? ORDER BY changed_at DESC LIMIT ?",
                (provider, max(1, min(limit, 500))),
            ).fetchall()
        return [dict(r) for r in rows]

    def update_run_fields(self, provider: str, session_id: str, run_id: str, **fields: Any) -> dict[str, Any] | None:
        allowed = {
            "project_ref", "location_ref", "parent_id", "directory", "title", "status",
            "started_at", "changed_at", "last_progress_at", "last_event_key",
            "stalled_since", "stalled_polls",
        }
        updates = {k: v for k, v in fields.items() if k in allowed}
        if not updates:
            return self.get_run(provider, session_id, run_id)
        assignments = ", ".join(f"{k}=?" for k in updates)
        with self._lock, closing(self._connect()) as con:
            con.execute(
                f"UPDATE agent_runs SET {assignments}, revision=revision+1 WHERE provider=? AND session_id=? AND run_id=?",
                (*updates.values(), provider, session_id, run_id),
            )
            con.commit()
        return self.get_run(provider, session_id, run_id)

    # -- requests -------------------------------------------------------
    def request_upsert(self, provider: str, session_id: str, request_id: str, kind: str, run_id: str = "") -> None:
        if not request_id:
            return
        now = time.time()
        with self._lock, closing(self._connect()) as con:
            con.execute(
                """INSERT INTO agent_requests(provider,session_id,request_id,run_id,kind,status,created_at)
                   VALUES(?,?,?,?,?,'open',?)
                   ON CONFLICT(provider,session_id,request_id) DO UPDATE SET
                     kind=CASE WHEN agent_requests.status='open' THEN agent_requests.kind ELSE excluded.kind END,
                     status='open', resolved_at=NULL""",
                (provider, session_id, request_id, run_id, kind, now),
            )
            con.commit()

    def request_resolve(self, provider: str, session_id: str, request_id: str) -> bool:
        tx = time.time()
        with self._lock, closing(self._connect()) as con:
            cur = con.execute(
                """UPDATE agent_requests SET status='resolved', resolved_at=?
                   WHERE provider=? AND session_id=? AND request_id=? AND status='open'""",
                (tx, provider, session_id, request_id),
            )
            con.commit()
            return bool(cur.rowcount)

    def open_requests(self, provider: str, session_id: str) -> list[dict[str, Any]]:
        with self._lock, closing(self._connect()) as con:
            rows = con.execute(
                "SELECT * FROM agent_requests WHERE provider=? AND session_id=? AND status='open' ORDER BY created_at",
                (provider, session_id),
            ).fetchall()
        return [dict(r) for r in rows]

    def resolve_all_requests(self, provider: str, session_id: str) -> int:
        with self._lock, closing(self._connect()) as con:
            cur = con.execute(
                "UPDATE agent_requests SET status='resolved', resolved_at=? WHERE provider=? AND session_id=? AND status='open'",
                (time.time(), provider, session_id),
            )
            con.commit()
            return int(cur.rowcount or 0)

    # -- event/outbox ---------------------------------------------------
    def event_exists(self, event_key: str) -> bool:
        with self._lock, closing(self._connect()) as con:
            return con.execute("SELECT 1 FROM agent_events WHERE event_key=?", (event_key,)).fetchone() is not None

    def emit_event(
        self,
        *,
        event_key: str,
        provider: str,
        session_id: str,
        run_id: str,
        project_ref: str,
        location_ref: str,
        kind: str,
        at: float,
        title: str = "",
        started_at: float | None = None,
        reason: str | None = None,
        request_id: str | None = None,
        parent_id: str | None = None,
        silent: bool = False,
        extra: dict[str, Any] | None = None,
    ) -> int | None:
        """Persist event + outbox row in one short transaction. Returns seq or None if duplicate."""
        now = time.time()
        with self._lock, closing(self._connect()) as con:
            if con.execute("SELECT 1 FROM agent_events WHERE event_key=?", (event_key,)).fetchone():
                return None
            # Ensure a source row exists.
            source = con.execute("SELECT * FROM agent_sources ORDER BY rowid LIMIT 1").fetchone()
            if source is None:
                con.execute("INSERT INTO agent_sources(source_id,provider,generation,next_seq) VALUES(?,?,1,1)",
                            ("src_" + secrets.token_hex(16), provider))
                source = con.execute("SELECT * FROM agent_sources ORDER BY rowid LIMIT 1").fetchone()
            seq = int(source["next_seq"] or 1)
            con.execute("UPDATE agent_sources SET next_seq=?, last_sync_at=? WHERE source_id=?", (seq + 1, now, source["source_id"]))
            con.execute(
                "INSERT INTO agent_events(event_key,provider,session_id,run_id,kind,at,created_at) VALUES(?,?,?,?,?,?,?)",
                (event_key, provider, session_id, run_id, kind, at, now),
            )
            body: dict[str, Any] = {
                "seq": seq,
                "id": event_key,
                "provider": provider,
                "sessionId": session_id,
                "runId": run_id,
                "projectRef": project_ref,
                "locationRef": location_ref,
                "kind": kind,
                "at": int(at * 1000),
                "startedAt": int((started_at or at) * 1000),
                "title": (title or "")[:200],
                "reason": (reason or None) and str(reason)[:500],
            }
            if request_id:
                body["requestId"] = str(request_id)[:200]
            if parent_id:
                body["parentId"] = str(parent_id)[:200]
            if silent:
                body["silent"] = True
            if extra:
                for k, v in extra.items():
                    if v is not None and k not in body:
                        body[k] = v
            con.execute(
                "INSERT INTO agent_outbox(seq,event_id,body,created_at) VALUES(?,?,?,?)",
                (seq, event_key, json.dumps(body, ensure_ascii=False, separators=(",", ":")), now),
            )
            con.commit()
            return seq

    def outbox_pending(self, limit: int = 50, now: float | None = None) -> list[dict[str, Any]]:
        current = now if now is not None else time.time()
        with self._lock, closing(self._connect()) as con:
            rows = con.execute(
                """SELECT * FROM agent_outbox
                   WHERE ack_at IS NULL AND next_try_at<=? AND (lease_until IS NULL OR lease_until<=?)
                   ORDER BY seq LIMIT ?""",
                (current, current, max(1, min(limit, 50))),
            ).fetchall()
        return [dict(r) for r in rows]

    def outbox_all_unacked(self, limit: int = 50) -> list[dict[str, Any]]:
        with self._lock, closing(self._connect()) as con:
            rows = con.execute(
                "SELECT * FROM agent_outbox WHERE ack_at IS NULL ORDER BY seq LIMIT ?",
                (max(1, min(limit, 50)),),
            ).fetchall()
        return [dict(r) for r in rows]

    def lease_outbox(self, rows: list[dict[str, Any]], seconds: float = 45) -> None:
        ids = [int(r["seq"]) for r in rows]
        if not ids:
            return
        until = time.time() + seconds
        marks = ",".join("?" for _ in ids)
        with self._lock, closing(self._connect()) as con:
            con.execute(f"UPDATE agent_outbox SET lease_until=? WHERE seq IN ({marks})", (until, *ids))
            con.commit()

    def ack_outbox(self, through: int) -> int:
        with self._lock, closing(self._connect()) as con:
            cur = con.execute(
                "UPDATE agent_outbox SET ack_at=?, lease_until=NULL, last_error_code='' WHERE seq<=? AND ack_at IS NULL",
                (time.time(), int(through)),
            )
            con.commit()
            return int(cur.rowcount or 0)

    def drop_before(self, seq: int) -> int:
        with self._lock, closing(self._connect()) as con:
            cur = con.execute("DELETE FROM agent_outbox WHERE seq<? AND ack_at IS NOT NULL", (int(seq),))
            con.commit()
            return int(cur.rowcount or 0)

    def rebase_sequence(self, expected_next: int) -> None:
        """Reconcile local sequence with a Fleet gap reply without dropping pending events."""
        expected_next = int(expected_next)
        if expected_next <= 0:
            return
        with self._lock, closing(self._connect()) as con:
            source = con.execute("SELECT * FROM agent_sources ORDER BY rowid LIMIT 1").fetchone()
            if source is None:
                return
            if expected_next > int(source["next_seq"] or 1):
                con.execute("UPDATE agent_sources SET next_seq=? WHERE source_id=?", (expected_next, source["source_id"]))
            if expected_next > 1:
                con.execute(
                    "UPDATE agent_outbox SET ack_at=?, lease_until=NULL, last_error_code='reconciled' "
                    "WHERE seq<? AND ack_at IS NULL",
                    (time.time(), expected_next),
                )
            con.commit()

    def mark_attempt(self, seq: int, *, error_code: str = "", next_try_at: float | None = None) -> None:
        with self._lock, closing(self._connect()) as con:
            con.execute(
                "UPDATE agent_outbox SET attempts=attempts+1, lease_until=NULL, last_error_code=?, next_try_at=COALESCE(?,next_try_at) WHERE seq=?",
                (error_code[:120], next_try_at, seq),
            )
            con.commit()

    def record_delivery_error(self, seq: int | None, code: str, message: str = "") -> None:
        with self._lock, closing(self._connect()) as con:
            con.execute(
                "INSERT INTO agent_delivery_errors(ts,seq,code,message) VALUES(?,?,?,?)",
                (time.time(), seq, code[:120], message[:500]),
            )
            con.execute(
                "DELETE FROM agent_delivery_errors WHERE id NOT IN (SELECT id FROM agent_delivery_errors ORDER BY id DESC LIMIT 100)"
            )
            con.commit()

    def prune(self, ack_days: int = 7, event_days: int = 90) -> None:
        now = time.time()
        with self._lock, closing(self._connect()) as con:
            con.execute("DELETE FROM agent_outbox WHERE ack_at IS NOT NULL AND ack_at<?", (now - max(1, ack_days) * 86400,))
            con.execute("DELETE FROM agent_events WHERE at<?", (now - max(1, event_days) * 86400,))
            con.execute("DELETE FROM agent_requests WHERE status='resolved' AND resolved_at<?", (now - 30 * 86400,))
            con.commit()

    def outbox_depth(self) -> int:
        with self._lock, closing(self._connect()) as con:
            return int(con.execute("SELECT COUNT(*) FROM agent_outbox WHERE ack_at IS NULL").fetchone()[0])

    def close_acknowledged(self) -> None:
        """After a fresh pairing, acked rows may be pruned immediately."""
        with self._lock, closing(self._connect()) as con:
            con.execute("DELETE FROM agent_outbox WHERE ack_at IS NOT NULL")
            con.commit()
