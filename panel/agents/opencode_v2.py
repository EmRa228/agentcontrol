"""Minimal, read-only OpenCode V2 HTTP/SSE client used by the local inbox watcher."""

from __future__ import annotations

import base64
import hashlib
import http.client
import json
import socket
import ssl
import time
from typing import Any, Iterable, Iterator
from urllib.parse import quote, urlencode, urlsplit


class OpenCodeError(RuntimeError):
    def __init__(self, message: str, status: int | None = None, code: str = "opencode_error"):
        super().__init__(message)
        self.status = status
        self.code = code


def _authorization(password: str) -> str:
    token = base64.b64encode(("opencode:" + (password or "")).encode("utf-8")).decode("ascii")
    return "Basic " + token


def project_ref(directory: str) -> str:
    return "p_" + hashlib.sha256((directory or "").encode("utf-8")).hexdigest()[:16]


def location_ref(session_id: str, directory: str) -> str:
    return "loc_" + hashlib.sha256((session_id + "\0" + (directory or "")).encode("utf-8")).hexdigest()[:16]


def parse_sse_lines(lines: Iterable[str]) -> Iterator[dict[str, Any]]:
    """Parse complete SSE events. Multi-line data and comments are supported."""
    event_name = ""
    event_id = ""
    data_lines: list[str] = []
    for raw in lines:
        if isinstance(raw, (bytes, bytearray)):
            raw = raw.decode("utf-8", errors="replace")
        line = raw.rstrip("\r\n")
        if line == "":
            if data_lines:
                text = "\n".join(data_lines)
                try:
                    data = json.loads(text)
                except json.JSONDecodeError:
                    data = text
                yield {"event": event_name, "id": event_id or None, "data": data}
            event_name = ""
            event_id = ""
            data_lines = []
            continue
        if line.startswith(":"):
            continue
        field, sep, value = line.partition(":")
        if sep and value.startswith(" "):
            value = value[1:]
        if field == "event":
            event_name = value
        elif field == "id":
            event_id = value
        elif field == "data":
            data_lines.append(value)
        # retry/other fields are intentionally ignored
    if data_lines:
        text = "\n".join(data_lines)
        try:
            data = json.loads(text)
        except json.JSONDecodeError:
            data = text
        yield {"event": event_name, "id": event_id or None, "data": data}


class OpenCodeClient:
    def __init__(self, base_url: str, password: str, timeout: float = 20.0):
        self.base_url = base_url.rstrip("/")
        self.password = password
        self.timeout = timeout
        parsed = urlsplit(self.base_url)
        self.scheme = parsed.scheme or "http"
        self.host = parsed.hostname or "127.0.0.1"
        self.port = parsed.port or (443 if self.scheme == "https" else 80)

    def _connection(self, timeout: float | None = None):
        timeout = self.timeout if timeout is None else timeout
        if self.scheme == "https":
            return http.client.HTTPSConnection(self.host, self.port, timeout=timeout, context=ssl.create_default_context())
        return http.client.HTTPConnection(self.host, self.port, timeout=timeout)

    def _headers(self) -> dict[str, str]:
        return {"Authorization": _authorization(self.password), "Accept": "application/json"}

    def request_json(self, method: str, path: str, timeout: float | None = None) -> Any:
        conn = self._connection(timeout)
        try:
            conn.request(method, path, headers=self._headers())
            resp = conn.getresponse()
            raw = resp.read()
        except (OSError, http.client.HTTPException, socket.timeout) as exc:
            raise OpenCodeError(f"OpenCode unavailable: {exc}", code="unavailable") from exc
        finally:
            conn.close()
        if resp.status == 401:
            raise OpenCodeError("OpenCode authentication failed", resp.status, "unauthorized")
        if resp.status == 404:
            raise OpenCodeError("OpenCode resource not found", resp.status, "not_found")
        if resp.status < 200 or resp.status >= 300:
            raise OpenCodeError(f"OpenCode HTTP {resp.status}", resp.status, "http_error")
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise OpenCodeError("OpenCode returned invalid JSON", resp.status, "invalid_json") from exc

    def info(self) -> dict[str, Any]:
        body = self.request_json("GET", "/api/info")
        return body.get("data", body) if isinstance(body, dict) else {}

    def list_active(self) -> dict[str, Any]:
        body = self.request_json("GET", "/api/session/active")
        data = body.get("data", body) if isinstance(body, dict) else {}
        return data if isinstance(data, dict) else {}

    def list_sessions(self, limit: int = 50, order: str = "desc", directory: str | None = None) -> list[dict[str, Any]]:
        query: dict[str, Any] = {"limit": str(max(1, min(int(limit), 200))), "order": order}
        if directory:
            query["directory"] = directory
        body = self.request_json("GET", "/api/session?" + urlencode(query))
        data = body.get("data", body) if isinstance(body, dict) else body
        return [x for x in (data or []) if isinstance(x, dict)]

    def get_session(self, session_id: str) -> dict[str, Any]:
        body = self.request_json("GET", "/api/session/" + quote(session_id, safe=""))
        data = body.get("data", body) if isinstance(body, dict) else body
        if not isinstance(data, dict) or not data.get("id"):
            raise OpenCodeError("Session not found", 404, "not_found")
        return data

    def list_messages(self, session_id: str, limit: int = 5, order: str = "desc") -> list[dict[str, Any]]:
        path = f"/api/session/{quote(session_id, safe='')}/message?limit={int(limit)}&order={order}"
        body = self.request_json("GET", path)
        data = body.get("data", body) if isinstance(body, dict) else body
        return [x for x in (data or []) if isinstance(x, dict)]

    def list_permissions(self, session_id: str) -> list[dict[str, Any]]:
        body = self.request_json("GET", f"/api/session/{quote(session_id, safe='')}/permission")
        data = body.get("data", body) if isinstance(body, dict) else body
        return [x for x in (data or []) if isinstance(x, dict)]

    def list_forms(self, session_id: str) -> list[dict[str, Any]]:
        body = self.request_json("GET", f"/api/session/{quote(session_id, safe='')}/form")
        data = body.get("data", body) if isinstance(body, dict) else body
        return [x for x in (data or []) if isinstance(x, dict)]

    def stream_events(self, connection_timeout: float = 30.0) -> Iterator[dict[str, Any]]:
        """Yield parsed SSE events from /api/event until the connection closes."""
        conn = self._connection(timeout=connection_timeout)
        conn.request("GET", "/api/event", headers={**self._headers(), "Accept": "text/event-stream"})
        resp = conn.getresponse()
        if resp.status != 200:
            conn.close()
            raise OpenCodeError(f"Event stream HTTP {resp.status}", resp.status, "sse_http")
        try:
            # readline on the response is line-buffered enough for SSE.
            yield from parse_sse_lines(iter(resp.readline, b""))
        finally:
            conn.close()
