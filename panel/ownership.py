"""Panel-local scoped launch, session ownership used by multi-user Fleet."""

from __future__ import annotations

import hashlib
import secrets
import sqlite3
import time
from pathlib import Path
from typing import Any


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _connect(path: str | Path) -> sqlite3.Connection:
    con = sqlite3.connect(str(path), timeout=15)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA busy_timeout=10000")
    return con


def ensure_schema(path: str | Path) -> None:
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with _connect(path) as con:
        con.executescript(
            """
            CREATE TABLE IF NOT EXISTS launch_grants (
                token_hash TEXT PRIMARY KEY,
                grant_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                directory TEXT NOT NULL,
                session_id TEXT NOT NULL DEFAULT '',
                expires_at REAL NOT NULL,
                consumed_at REAL,
                created_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS scoped_sessions (
                token_hash TEXT PRIMARY KEY,
                grant_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                directory TEXT NOT NULL,
                session_id TEXT NOT NULL DEFAULT '',
                expires_at REAL NOT NULL,
                revoked_at REAL,
                created_at REAL NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_scoped_sessions_user ON scoped_sessions(user_id, revoked_at);
            CREATE TABLE IF NOT EXISTS session_ownership (
                provider TEXT NOT NULL,
                session_id TEXT NOT NULL,
                owner_user_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                directory TEXT NOT NULL DEFAULT '',
                parent_session_id TEXT NOT NULL DEFAULT '',
                created_at REAL NOT NULL,
                PRIMARY KEY(provider, session_id)
            );
            CREATE INDEX IF NOT EXISTS idx_session_ownership_project ON session_ownership(project_id, owner_user_id);
            CREATE TABLE IF NOT EXISTS run_ownership (
                provider TEXT NOT NULL,
                session_id TEXT NOT NULL,
                run_id TEXT NOT NULL,
                owner_user_id TEXT NOT NULL,
                project_id TEXT NOT NULL,
                created_at REAL NOT NULL,
                PRIMARY KEY(provider, session_id, run_id)
            );
            """
        )
        con.commit()


def create_launch_grant(
    path: str | Path,
    *,
    grant_id: str,
    user_id: str,
    project_id: str,
    directory: str,
    session_id: str = "",
    ttl_seconds: float = 60.0,
) -> str:
    ensure_schema(path)
    token = secrets.token_urlsafe(32)
    now = time.time()
    with _connect(path) as con:
        con.execute(
            "INSERT INTO launch_grants(token_hash,grant_id,user_id,project_id,directory,session_id,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?)",
            (_hash(token), grant_id, user_id, project_id, directory, session_id, now + min(max(ttl_seconds, 1.0), 60.0), now),
        )
        con.commit()
    return token


def consume_launch_grant(path: str | Path, token: str) -> dict[str, Any] | None:
    if not token:
        return None
    ensure_schema(path)
    now = time.time()
    digest = _hash(token)
    with _connect(path) as con:
        row = con.execute(
            "SELECT * FROM launch_grants WHERE token_hash=? AND consumed_at IS NULL AND expires_at>?",
            (digest, now),
        ).fetchone()
        if row is None:
            return None
        cur = con.execute(
            "UPDATE launch_grants SET consumed_at=? WHERE token_hash=? AND consumed_at IS NULL AND expires_at>?",
            (now, digest, now),
        )
        if not cur.rowcount:
            return None
        con.commit()
        return dict(row)


def create_scoped_session(path: str | Path, grant: dict[str, Any]) -> str:
    ensure_schema(path)
    token = secrets.token_urlsafe(32)
    now = time.time()
    expires = max(now + 300.0, min(float(grant.get("expires_at") or now + 12 * 3600), now + 12 * 3600))
    with _connect(path) as con:
        con.execute(
            "INSERT INTO scoped_sessions(token_hash,grant_id,user_id,project_id,directory,session_id,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?)",
            (_hash(token), str(grant.get("grant_id") or ""), str(grant.get("user_id") or ""), str(grant.get("project_id") or ""), str(grant.get("directory") or ""), str(grant.get("session_id") or ""), expires, now),
        )
        con.commit()
    return token


def get_scoped_session(path: str | Path, token: str) -> dict[str, Any] | None:
    if not token:
        return None
    ensure_schema(path)
    now = time.time()
    with _connect(path) as con:
        row = con.execute(
            "SELECT * FROM scoped_sessions WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?",
            (_hash(token), now),
        ).fetchone()
    return dict(row) if row else None


def revoke_scoped_token(path: str | Path, token: str) -> bool:
    ensure_schema(path)
    with _connect(path) as con:
        cur = con.execute("UPDATE scoped_sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL", (time.time(), _hash(token)))
        con.commit()
        return bool(cur.rowcount)


def revoke_user(path: str | Path, user_id: str, grant_id: str = "") -> int:
    ensure_schema(path)
    now = time.time()
    with _connect(path) as con:
        if grant_id:
            cur = con.execute("UPDATE scoped_sessions SET revoked_at=? WHERE user_id=? AND grant_id=? AND revoked_at IS NULL", (now, user_id, grant_id))
        else:
            cur = con.execute("UPDATE scoped_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL", (now, user_id))
        con.commit()
        return int(cur.rowcount or 0)


def revoke_grant(path: str | Path, grant_id: str) -> int:
    ensure_schema(path)
    with _connect(path) as con:
        cur = con.execute("UPDATE scoped_sessions SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL", (time.time(), grant_id))
        con.commit()
        return int(cur.rowcount or 0)


def record_session_owner(
    path: str | Path,
    *,
    provider: str,
    session_id: str,
    owner_user_id: str,
    project_id: str,
    directory: str,
    parent_session_id: str = "",
) -> bool:
    if not session_id or not owner_user_id:
        return False
    ensure_schema(path)
    with _connect(path) as con:
        existing = con.execute("SELECT * FROM session_ownership WHERE provider=? AND session_id=?", (provider, session_id)).fetchone()
        if existing is not None:
            return str(existing["owner_user_id"]) == owner_user_id and str(existing["project_id"]) == project_id
        con.execute(
            "INSERT INTO session_ownership(provider,session_id,owner_user_id,project_id,directory,parent_session_id,created_at) VALUES(?,?,?,?,?,?,?)",
            (provider, session_id, owner_user_id, project_id, directory, parent_session_id, time.time()),
        )
        con.commit()
        return True


def session_owner(path: str | Path, provider: str, session_id: str) -> dict[str, Any] | None:
    ensure_schema(path)
    with _connect(path) as con:
        row = con.execute("SELECT * FROM session_ownership WHERE provider=? AND session_id=?", (provider, session_id)).fetchone()
    return dict(row) if row else None


def owns_session(path: str | Path, provider: str, session_id: str, user_id: str, project_id: str) -> bool:
    row = session_owner(path, provider, session_id)
    return bool(row and str(row["owner_user_id"]) == user_id and str(row["project_id"]) == project_id)


def owned_sessions(path: str | Path, provider: str, user_id: str, project_id: str) -> list[dict[str, Any]]:
    ensure_schema(path)
    with _connect(path) as con:
        rows = con.execute(
            "SELECT * FROM session_ownership WHERE provider=? AND owner_user_id=? AND project_id=? ORDER BY created_at DESC",
            (provider, user_id, project_id),
        ).fetchall()
    return [dict(r) for r in rows]


def record_run_owner(path: str | Path, *, provider: str, session_id: str, run_id: str, owner_user_id: str, project_id: str) -> bool:
    ensure_schema(path)
    with _connect(path) as con:
        row = con.execute("SELECT * FROM run_ownership WHERE provider=? AND session_id=? AND run_id=?", (provider, session_id, run_id)).fetchone()
        if row is not None:
            return str(row["owner_user_id"]) == owner_user_id and str(row["project_id"]) == project_id
        con.execute(
            "INSERT INTO run_ownership(provider,session_id,run_id,owner_user_id,project_id,created_at) VALUES(?,?,?,?,?,?)",
            (provider, session_id, run_id, owner_user_id, project_id, time.time()),
        )
        con.commit()
        return True
