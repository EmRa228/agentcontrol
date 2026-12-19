"""Signed HTTPS delivery of local events to the Fleet Worker."""

from __future__ import annotations

import base64
import hashlib
import hmac
import http.client
import json
import secrets
import ssl
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from .store import AgentStore


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def unb64url(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def signature_payload(method: str, path: str, key_id: str, timestamp: str, nonce: str, body: bytes) -> str:
    digest = hashlib.sha256(body).hexdigest()
    return "\n".join([method.upper(), path, key_id, str(timestamp), nonce, digest])


def sign_headers(secret: str, method: str, path: str, key_id: str, body: bytes, *, now: int | None = None) -> dict[str, str]:
    timestamp = str(int(now if now is not None else time.time()))
    nonce = b64url(secrets.token_bytes(16))
    raw_secret = unb64url(secret)
    payload = signature_payload(method, path, key_id, timestamp, nonce, body)
    signature = b64url(hmac.new(raw_secret, payload.encode("utf-8"), hashlib.sha256).digest())
    return {
        "X-AC-Key-Id": key_id,
        "X-AC-Timestamp": timestamp,
        "X-AC-Nonce": nonce,
        "X-AC-Signature": signature,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "AgentControl-Inbox/1",
    }


def load_config(path: str | Path) -> dict[str, Any] | None:
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(raw, dict):
        return None
    required = ("origin", "sourceId", "keyId", "secret", "generation")
    if any(not raw.get(k) for k in required):
        return None
    origin = str(raw["origin"]).rstrip("/")
    parsed = urlsplit(origin)
    if parsed.scheme != "https" or not parsed.hostname or parsed.path not in {"", "/"}:
        return None
    try:
        secret = unb64url(str(raw["secret"]))
    except Exception:
        return None
    if len(secret) != 32:
        return None
    return {
        "origin": origin,
        "sourceId": str(raw["sourceId"]),
        "keyId": str(raw["keyId"]),
        "secret": str(raw["secret"]),
        "generation": int(raw["generation"]),
    }


class OutboxSender:
    EVENTS_PATH = "/api/agent-inbox/v1/events"
    PRESENCE_PATH = "/api/agent-inbox/v1/presence"

    def __init__(
        self,
        store: AgentStore,
        config: dict[str, Any],
        *,
        clock=time.time,
        timeout: float = 20.0,
        transport=None,
    ):
        self.store = store
        self.config = config
        self.clock = clock
        self.timeout = timeout
        self._transport = transport
        parsed = urlsplit(config["origin"])
        self.scheme = parsed.scheme
        self.host = parsed.hostname or ""
        self.port = parsed.port or 443

    def _post(self, path: str, body: bytes, headers: dict[str, str]) -> tuple[int, dict[str, str], bytes]:
        if self._transport is not None:
            status, resp_headers, payload = self._transport(path, body, headers)
            return status, resp_headers, payload
        if self.scheme != "https":
            raise ValueError("Fleet origin must use HTTPS")
        conn = http.client.HTTPSConnection(
            self.host, self.port, timeout=self.timeout, context=ssl.create_default_context()
        )
        try:
            conn.request("POST", path, body=body, headers=headers)
            resp = conn.getresponse()
            payload = resp.read(262144)
            return resp.status, {k.lower(): v for k, v in resp.getheaders()}, payload
        finally:
            conn.close()

    def _send(self, path: str, payload: dict[str, Any]) -> tuple[int, dict[str, str], dict[str, Any]]:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        headers = sign_headers(
            self.config["secret"], "POST", path, self.config["keyId"], body, now=int(self.clock())
        )
        status, resp_headers, raw = self._post(path, body, headers)
        try:
            parsed = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            parsed = {}
        return status, resp_headers, parsed if isinstance(parsed, dict) else {}

    @staticmethod
    def _backoff(attempt: int, retry_after: str = "") -> float:
        # Exponential with jitter, capped at five minutes.
        base = min(300.0, 2.0 ** min(max(articulate_attempt(attempt), 0), 8))
        if retry_after:
            try:
                base = max(base, max(0.0, float(retry_after)))
            except ValueError:
                pass
        return base + secrets.randbelow(500) / 1000.0

    def send_pending(self, limit: int = 50) -> dict[str, Any]:
        rows = self.store.outbox_pending(limit=limit, now=self.clock())
        if not rows:
            return {"sent": 0, "ackThrough": None, "status": "idle"}
        self.store.lease_outbox(rows, seconds=60)
        events = [json.loads(row["body"]) for row in rows]
        payload = {
            "v": 1,
            "sourceId": self.config["sourceId"],
            "generation": self.config["generation"],
            "events": events,
        }
        try:
            status, headers, data = self._send(self.EVENTS_PATH, payload)
        except Exception as exc:
            code = type(exc).__name__
            next_at = self.clock() + self._backoff(int(rows[0].get("attempts") or 0) + 1)
            for row in rows:
                self.store.mark_attempt(int(row["seq"]), error_code=code, next_try_at=next_at)
            self.store.record_delivery_error(int(rows[0]["seq"]), code, str(exc))
            return {"sent": 0, "status": "retry", "error": code, "retryAt": next_at}

        if status == 200 and isinstance(data.get("ackThrough"), (int, float)):
            through = int(data["ackThrough"])
            ack = self.store.ack_outbox(through)
            return {"sent": ack, "ackThrough": through, "status": "ok"}
        if status == 409:
            expected = data.get("expectedNext")
            if isinstance(expected, (int, float)) and int(expected) > 0:
                self.store.rebase_sequence(int(expected))
            for row in rows:
                self.store.mark_attempt(
                    int(row["seq"]), error_code="gap", next_try_at=self.clock() + 1.0
                )
            return {"sent": 0, "status": "gap", "expectedNext": expected}
        retry_after = headers.get("retry-after", "") if isinstance(headers, dict) else ""
        if status in (401, 403):
            code = "pairing_required"
            delay = 300.0
        elif status in (400, 422):
            code = "invalid_event"
            delay = 3600.0
        elif status == 429 or status >= 500 or status == 0:
            code = "rate_limited" if status == 429 else "unavailable"
            delay = self._backoff(int(rows[0].get("attempts") or 0) + 1, retry_after)
        else:
            code = f"http_{status}"
            delay = 300.0
        next_at = self.clock() + delay
        for row in rows:
            self.store.mark_attempt(int(row["seq"]), error_code=code, next_try_at=next_at)
        self.store.record_delivery_error(int(rows[0]["seq"]), code, f"HTTP {status}")
        return {"sent": 0, "status": "error", "code": code, "http": status, "retryAt": next_at}

    def send_presence(self, presence: dict[str, Any]) -> bool:
        payload = {
            "v": 1,
            "sourceId": self.config["sourceId"],
            "generation": self.config["generation"],
            "clientId": str(presence.get("clientId") or "")[:128],
            "visible": bool(presence.get("visible")),
            "focused": bool(presence.get("focused")),
            "sessionId": str(presence.get("sessionId") or "")[:200],
            "owner_user_id": str(presence.get("owner_user_id") or "")[:120],
            "lastInteractionAt": int(presence.get("lastInteractionAt") or 0),
            "at": int(self.clock() * 1000),
        }
        try:
            status, _, _ = self._send(self.PRESENCE_PATH, payload)
            return status == 200
        except Exception:
            return False


def articulate_attempt(value: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0
