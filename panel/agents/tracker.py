"""Local Agent task tracking and reconciliation.

The watcher owns this module. It converts OpenCode V2 events and a periodic
reconciliation snapshot into durable state transitions and outbox events. It
never treats `idle` or process disappearance as success.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from typing import Any, Callable

from .opencode_v2 import OpenCodeError, location_ref, project_ref
from .store import AgentStore


def _ms_to_s(value: Any) -> float | None:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    if n <= 0:
        return None
    return n / 1000.0 if n > 1e12 else n


def _safe_reason(value: Any, limit: int = 300) -> str:
    if value is None:
        return ""
    if isinstance(value, (dict, list)):
        value = json.dumps(value, ensure_ascii=False)
    text = " ".join(str(value).split())
    # Keep reasons short and strip likely credentials/paths.
    if any(marker in text.lower() for marker in ("authorization:", "bearer ", "api_key=", "api key ")):
        text = "redacted"
    return text[:limit]


class Tracker:
    def __init__(
        self,
        store: AgentStore,
        adapter: Any,
        *,
        provider: str = "opencode",
        clock: Callable[[], float] | None = None,
        stall_seconds: float = 900.0,
        stall_polls_required: int = 2,
    ):
        self.store = store
        self.adapter = adapter
        self.provider = provider
        self.clock = clock or time.time
        self.stall_seconds = stall_seconds
        self.stall_polls_required = stall_polls_required
        self._session_cache: dict[str, dict[str, Any]] = {}
        self._lock = threading.RLock()

    # -- helpers --------------------------------------------------------
    def _meta_for(self, session_id: str, fallback: dict[str, Any] | None = None) -> dict[str, Any]:
        cached = self._session_cache.get(session_id)
        if cached is not None and (cached.get("_fetched_at", 0) + 30 > self.clock()):
            return cached
        info: dict[str, Any] = dict(cached or fallback or {})
        try:
            got = self.adapter.get_session(session_id)
            if isinstance(got, dict):
                info.update(got)
        except Exception:
            pass
        location = info.get("location") if isinstance(info.get("location"), dict) else {}
        directory = str(location.get("directory") or info.get("directory") or (fallback or {}).get("directory") or "")
        info["_directory"] = directory
        info["_project_ref"] = project_ref(directory) if directory else str(info.get("project_ref") or "")
        info["_location_ref"] = location_ref(session_id, directory) if directory else str(info.get("location_ref") or "")
        info["_parent_id"] = str(info.get("parentID") or info.get("parentId") or "")
        info["_title"] = str(info.get("title") or "")
        info["_fetched_at"] = self.clock()
        self._session_cache[session_id] = info
        return info

    def _ensure_run(
        self,
        session_id: str,
        run_id: str,
        *,
        status: str,
        started_at: float | None = None,
        title: str = "",
        silent: bool = False,
        reason: str | None = None,
        kind: str | None = None,
        request_id: str | None = None,
        event_key: str | None = None,
        force: bool = False,
    ) -> int | None:
        meta = self._meta_for(session_id)
        now = self.clock()
        existing = self.store.get_run(self.provider, session_id, run_id)
        started = existing["started_at"] if existing else (started_at or now)
        if existing is None:
            # Do not inherit a parent directory as the session location.
            self.store.upsert_run(
                self.provider,
                session_id,
                run_id,
                project_ref=meta.get("_project_ref", ""),
                location_ref=meta.get("_location_ref", ""),
                parent_id=meta.get("_parent_id", ""),
                status=status,
                title=title or meta.get("_title", ""),
                started_at=started,
                changed_at=now,
                progress_at=now,
            )
            self.store.update_run_fields(
                self.provider, session_id, run_id,
                directory=meta.get("_directory", ""),
                title=title or meta.get("_title", ""),
            )
        else:
            self.store.update_run_fields(
                self.provider, session_id, run_id,
                status=status,
                changed_at=now,
                directory=meta.get("_directory", ""),
                title=title or existing.get("title") or meta.get("_title", ""),
                parent_id=meta.get("_parent_id", "") or existing.get("parent_id", ""),
            )
        # The durable event_key (and the store's dedup index) is the source of
        # truth; a second permission request with the same aggregate state must
        # still produce an attention event.
        event_kind = kind or status
        key = event_key or f"{self.provider}:{session_id}:{run_id}:{event_kind}:{int(now * 1000)}"
        return self.store.emit_event(
            event_key=key,
            provider=self.provider,
            session_id=session_id,
            run_id=run_id,
            project_ref=meta.get("_project_ref", ""),
            location_ref=meta.get("_location_ref", ""),
            kind=event_kind,
            at=now,
            title=title or meta.get("_title", ""),
            started_at=started,
            reason=reason or None,
            request_id=request_id,
            parent_id=meta.get("_parent_id") or None,
            silent=silent,
        )

    def _active_run(self, session_id: str) -> dict[str, Any] | None:
        return self.store.latest_run(self.provider, session_id, active_only=True)

    def _run_for_event(self, session_id: str, event_id: str) -> str:
        run = self._active_run(session_id)
        if run:
            return str(run["run_id"])
        return "run_" + (event_id or hashlib.sha256(session_id.encode()).hexdigest()[:16])

    def _current_event_id(self, event: dict[str, Any], data: dict[str, Any], kind: str) -> str:
        for candidate in (event.get("id"), data.get("id"), event.get("seq")):
            if candidate:
                return str(candidate)
        created = data.get("created") or event.get("created") or self.clock()
        return f"{kind}:{created}"

    def _normalize(self, event: Any) -> tuple[str, dict[str, Any], str, dict[str, Any]]:
        """Return (kind, data, event_id, envelope)."""
        if isinstance(event, str):
            event = json.loads(event)
        if not isinstance(event, dict):
            return "", {}, "", {}
        envelope = event
        inner = event.get("data")
        if isinstance(inner, str):
            try:
                inner = json.loads(inner)
            except json.JSONDecodeError:
                inner = None
        # SSE envelope {event, id, data} where data is the V2 event object.
        if isinstance(inner, dict) and inner.get("type"):
            nested = inner
            kind = str(nested.get("type") or "")
            data = nested.get("data") if isinstance(nested.get("data"), dict) else {}
            event_id = str(nested.get("id") or event.get("id") or "")
            return kind, data, event_id, nested
        kind = str(event.get("type") or event.get("event") or "")
        data = inner if isinstance(inner, dict) else {}
        event_id = str(event.get("id") or "")
        return kind, data, event_id, envelope

    # -- event handling -------------------------------------------------
    def handle_event(self, raw: Any) -> None:
        with self._lock:
            self._handle_event(raw)

    def _handle_event(self, raw: Any) -> None:
        kind, data, event_id, envelope = self._normalize(raw)
        if not kind:
            return
        form_data = data.get("form") if isinstance(data.get("form"), dict) else {}
        session_id = str(
            data.get("sessionID") or data.get("sessionId") or data.get("session")
            or form_data.get("sessionID") or form_data.get("sessionId") or ""
        )
        now = self.clock()
        created = envelope.get("created")
        at = (_ms_to_s(created) or now) if isinstance(created, (int, float)) else now

        if kind.startswith("session.step.") or kind in {
            "session.text.started", "session.text.ended", "session.reasoning.started",
            "session.reasoning.ended", "session.step.started", "session.step.ended",
            "session.step.first-token", "session.step.failed", "session.step.streamed",
        }:
            if session_id:
                run = self._active_run(session_id)
                if run:
                    # Progress is evidence from the model/tool, not merely a network heartbeat.
                    self.store.update_run_fields(
                        self.provider, session_id, str(run["run_id"]),
                        last_progress_at=now, stalled_polls=0, stalled_since=None,
                    )
            return
        if not session_id:
            return
        if kind == "session.execution.started":
            run_id = self._run_for_event(session_id, event_id)
            run = self.store.get_run(self.provider, session_id, run_id)
            # A previous completed execution must not be mistaken for this new run.
            if run and run.get("status") in {"ready", "failed", "interrupted", "stopped"}:
                run_id = "run_" + (event_id or f"{int(at * 1000)}")
            self._ensure_run(
                session_id, run_id, status="running", started_at=at,
                title=str(data.get("title") or ""), kind="running",
                event_key=f"execution.started:{session_id}:{event_id or run_id}",
            )
            return
        if kind in {"session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"}:
            status = {"session.execution.succeeded": "ready", "session.execution.failed": "failed",
                      "session.execution.interrupted": "interrupted"}[kind]
            run_id = self._run_for_event(session_id, event_id)
            reason = ""
            if status == "failed":
                reason = _safe_reason(data.get("error") or data.get("message") or "execution failed")
            elif status == "interrupted":
                reason = _safe_reason(data.get("reason") or "interrupted")
            self.store.resolve_all_requests(self.provider, session_id)
            self._ensure_run(
                session_id, run_id, status=status, started_at=at, reason=reason,
                kind=status, event_key=f"execution.{status}:{session_id}:{event_id or run_id}",
            )
            return
        if kind == "session.retry.scheduled":
            run_id = self._run_for_event(session_id, event_id)
            self._ensure_run(
                session_id, run_id, status="retrying", started_at=at,
                reason=_safe_reason(data.get("error") or "scheduled retry"),
                kind="retrying", event_key=f"retry:{session_id}:{event_id or run_id}",
                silent=True,
            )
            return
        if kind == "session.idle":
            # Not proof of success. Reconciliation checks the session outcome.
            return
        if kind == "session.deleted":
            run_id = self._run_for_event(session_id, event_id)
            self.store.resolve_all_requests(self.provider, session_id)
            self._ensure_run(
                session_id, run_id, status="stopped", reason="session deleted",
                kind="stopped", event_key=f"deleted:{session_id}:{event_id}",
                silent=True,
            )
            return
        if kind == "permission.asked":
            request_id = str(data.get("id") or data.get("requestID") or "")
            run_id = self._run_for_event(session_id, event_id)
            self.store.request_upsert(self.provider, session_id, request_id, "permission", run_id)
            self._ensure_run(
                session_id, run_id, status="permission", started_at=at,
                title=str(data.get("action") or "Permission required"),
                kind="permission", request_id=request_id,
                reason=_safe_reason(data.get("message") or data.get("action") or "permission required"),
                event_key=f"permission:{session_id}:{request_id or event_id}",
            )
            return
        if kind == "permission.replied":
            request_id = str(data.get("requestID") or data.get("id") or "")
            if self.store.request_resolve(self.provider, session_id, request_id):
                self._after_request(session_id, self._run_for_event(session_id, event_id))
            return
        if kind in {"form.created", "form.replied", "form.cancelled"}:
            form = data.get("form") if isinstance(data.get("form"), dict) else {}
            request_id = str(data.get("id") or form.get("id") or "")
            if kind == "form.created":
                run_id = self._run_for_event(session_id, event_id)
                self.store.request_upsert(self.provider, session_id, request_id, "question", run_id)
                self._ensure_run(
                    session_id, run_id, status="question", started_at=at,
                    title=str(form.get("title") or "Question"), kind="question",
                    request_id=request_id, reason="waiting for your answer",
                    event_key=f"question:{session_id}:{request_id or event_id}",
                )
            else:
                if self.store.request_resolve(self.provider, session_id, request_id):
                    self._after_request(session_id, self._run_for_event(session_id, event_id))
            return
        if kind in {"session.execution.started", "session.reply"}:
            return

    def _after_request(self, session_id: str, run_id: str) -> None:
        open_requests = self.store.open_requests(self.provider, session_id)
        if open_requests:
            # Keep a deterministic attention state for remaining requests.
            request = open_requests[0]
            state = "question" if request["kind"] == "question" else "permission"
            self._ensure_run(
                session_id, str(request.get("run_id") or run_id), status=state,
                kind=state, request_id=str(request["request_id"]),
                event_key=f"{state}:remaining:{session_id}:{len(open_requests)}:{request['request_id']}",
            )
            return
        active = False
        try:
            active = session_id in self.adapter.list_active()
        except Exception:
            active = False
        if active:
            self._ensure_run(
                session_id, run_id, status="running", kind="running",
                event_key=f"resumed:{session_id}:{run_id}",
            )
            return
        outcome = ""
        try:
            info = self._meta_for(session_id)
            outcome = str(info.get("outcome") or "")
        except Exception:
            outcome = ""
        if outcome == "succeeded":
            self._ensure_run(
                session_id, run_id, status="ready", kind="ready",
                event_key=f"resolved:{session_id}:{run_id}:ready",
            )
        elif outcome in {"failed", "error"}:
            self._ensure_run(
                session_id, run_id, status="failed", kind="failed",
                reason="execution failed", event_key=f"resolved:{session_id}:{run_id}:failed",
            )
        elif outcome in {"interrupted", "cancelled", "canceled"}:
            self._ensure_run(
                session_id, run_id, status="interrupted", kind="interrupted",
                reason="interrupted", event_key=f"resolved:{session_id}:{run_id}:interrupted",
            )
        # Otherwise leave the run as-is; reconciliation will decide later.

    # -- periodic reconciliation ---------------------------------------
    def sync_once(self, *, baseline: bool = False) -> None:
        with self._lock:
            try:
                active = self.adapter.list_active()
                sessions = self.adapter.list_sessions(limit=50)
            except Exception:
                self._service_offline()
                return
            self.store.meta_set("service_online", "1")
            if self.store.meta_get("service_was_offline") == "1":
                self.store.meta_set("service_was_offline", "0")
                self.store.emit_event(
                    event_key=f"service.online:{self.provider}:{int(self.clock())}",
                    provider=self.provider,
                    session_id="__service__",
                    run_id="service",
                    project_ref="",
                    location_ref="",
                    kind="online",
                    at=self.clock(),
                    title="OpenCode service",
                    reason="recovered",
                )
            active_ids = set(active.keys()) if isinstance(active, dict) else set()
            by_id = {str(s.get("id")): s for s in sessions if isinstance(s, dict) and s.get("id")}
            now = self.clock()

            # Active sessions -> running. A new busy time starts a new run.
            for sid in active_ids:
                if sid not in by_id:
                    try:
                        by_id[sid] = self.adapter.get_session(sid)
                    except Exception:
                        by_id[sid] = {"id": sid}
                session = by_id[sid]
                t = session.get("time") if isinstance(session.get("time"), dict) else {}
                run_anchor = t.get("busy") or t.get("updated") or t.get("created") or int(now * 1000)
                run_id = f"run_{sid}_{run_anchor}"
                local = self.store.latest_run(self.provider, sid)
                if local and local.get("status") in {"running", "retrying", "permission", "question"}:
                    meta = self._meta_for(sid, session)
                    self.store.update_run_fields(
                        self.provider, sid, str(local["run_id"]),
                        project_ref=meta.get("_project_ref", ""),
                        location_ref=meta.get("_location_ref", ""),
                        directory=meta.get("_directory", ""),
                        title=meta.get("_title", "") or local.get("title", ""),
                    )
                    # Continue the active run. If it was marked retrying and is active
                    # without a pending request, reflect running again only on transition.
                    if local.get("status") == "retrying":
                        self._ensure_run(sid, str(local["run_id"]), status="running", kind="running",
                                         event_key=f"resumed:{sid}:{local['run_id']}")
                    run = local
                else:
                    run = self.store.get_run(self.provider, sid, run_id)
                    if run is None or run.get("status") not in {"running", "retrying"}:
                        self._ensure_run(
                            sid, run_id, status="running", started_at=now,
                            title=str(session.get("title") or ""), kind="running",
                            event_key=f"running:{sid}:{run_id}",
                        )
                self._sync_requests(sid, str((run or local or {}).get("run_id") or run_id))

            # Active local runs whose session is no longer active.
            for run in self.store.active_runs(self.provider):
                sid = str(run["session_id"])
                if sid in active_ids:
                    continue
                if self.store.open_requests(self.provider, sid):
                    # A permission/question may legitimately outlive the active
                    # execution flag; do not turn it into unknown while waiting.
                    continue
                session = by_id.get(sid)
                if session is None:
                    try:
                        session = self.adapter.get_session(sid)
                    except OpenCodeError as exc:
                        if exc.status == 404:
                            self.store.resolve_all_requests(self.provider, sid)
                            self._ensure_run(
                                sid, str(run["run_id"]), status="unknown",
                                reason="session no longer available", kind="unknown",
                                event_key=f"unknown:{sid}:{run['run_id']}:gone",
                            )
                        continue
                    except Exception:
                        continue
                # Only reconcile when this is the most recent run for the session;
                # a child or an old run must not overwrite a newer state.
                latest = self.store.latest_run(self.provider, sid)
                if latest and latest.get("run_id") != run.get("run_id"):
                    continue
                outcome = str(session.get("outcome") or "").lower()
                mapped = {
                    "succeeded": "ready", "completed": "ready", "failed": "failed", "error": "failed",
                    "interrupted": "interrupted", "cancelled": "interrupted", "canceled": "interrupted",
                }.get(outcome)
                if mapped:
                    self.store.resolve_all_requests(self.provider, sid)
                    self._ensure_run(
                        sid, str(run["run_id"]), status=mapped, kind=mapped,
                        reason="" if mapped == "ready" else f"session outcome: {outcome}",
                        event_key=f"sync:{sid}:{run['run_id']}:{mapped}:{session.get('time', {}).get('updated', '')}",
                    )
                else:
                    # Do not turn a missing active entry into success.
                    self._maybe_unknown(sid, str(run["run_id"]), run)
            # Pending requests on recently active sessions.
            for sid, session in by_id.items():
                if sid in active_ids:
                    continue
                t = session.get("time") if isinstance(session.get("time"), dict) else {}
                if not baseline and now - (_ms_to_s(t.get("updated")) or 0) < 3600:
                    self._sync_requests(sid, "")
            self.store.save_source(
                self.store.ensure_source(self.provider)["source_id"],
                last_sync_at=now,
                last_error_code="",
            )

    def _maybe_unknown(self, session_id: str, run_id: str, run: dict[str, Any]) -> None:
        # Session detail without a terminal outcome: wait one reconciliation cycle,
        # then surface an honest "needs review" state.
        polls = int(run.get("stalled_polls") or 0) + 1
        if polls >= 2:
            self.store.resolve_all_requests(self.provider, session_id)
            self._ensure_run(
                session_id, run_id, status="unknown",
                reason="session stopped without a terminal outcome", kind="unknown",
                event_key=f"unknown:{session_id}:{run_id}",
            )
        else:
            self.store.update_run_fields(self.provider, session_id, run_id, stalled_polls=polls)

    def _sync_requests(self, session_id: str, run_id: str) -> None:
        expected: set[str] = set()
        try:
            for perm in self.adapter.list_permissions(session_id):
                rid = str(perm.get("id") or perm.get("requestID") or "")
                if not rid:
                    continue
                expected.add(rid)
                self.store.request_upsert(self.provider, session_id, rid, "permission", run_id)
                if not self.store.event_exists(f"permission:{session_id}:{rid}"):
                    self._ensure_run(
                        session_id, run_id or self._run_for_event(session_id, f"perm-{rid}"),
                        status="permission", title=str(perm.get("action") or "Permission required"),
                        kind="permission", request_id=rid,
                        reason=_safe_reason(perm.get("message") or perm.get("action") or "permission required"),
                        event_key=f"permission:{session_id}:{rid}",
                    )
        except Exception:
            pass
        try:
            for form in self.adapter.list_forms(session_id):
                rid = str(form.get("id") or "")
                if not rid:
                    continue
                expected.add(rid)
                self.store.request_upsert(self.provider, session_id, rid, "question", run_id)
                if not self.store.event_exists(f"question:{session_id}:{rid}"):
                    self._ensure_run(
                        session_id, run_id or self._run_for_event(session_id, f"form-{rid}"),
                        status="question", title=str(form.get("title") or "Question"),
                        kind="question", request_id=rid, reason="waiting for your answer",
                        event_key=f"question:{session_id}:{rid}",
                    )
        except Exception:
            pass
        for req in self.store.open_requests(self.provider, session_id):
            if str(req["request_id"]) not in expected:
                self.store.request_resolve(self.provider, session_id, str(req["request_id"]))
                self._after_request(session_id, str(req.get("run_id") or run_id))

    def _service_offline(self) -> None:
        if self.store.meta_get("service_was_offline") == "1":
            return
        self.store.meta_set("service_was_offline", "1")
        self.store.emit_event(
            event_key=f"service.offline:{self.provider}:{int(self.clock())}",
            provider=self.provider, session_id="__service__", run_id="service",
            project_ref="", location_ref="", kind="offline", at=self.clock(),
            title="OpenCode service", reason="OpenCode is unreachable",
        )

    def check_stalled(self) -> None:
        with self._lock:
            now = self.clock()
            for run in self.store.active_runs(self.provider):
                if run.get("status") != "running":
                    continue
                sid = str(run["session_id"])
                if self.store.open_requests(self.provider, sid):
                    continue
                last_progress = float(run.get("last_progress_at") or run.get("changed_at") or now)
                if now - last_progress < self.stall_seconds:
                    self.store.update_run_fields(self.provider, sid, str(run["run_id"]), stalled_polls=0, stalled_since=None)
                    continue
                polls = int(run.get("stalled_polls") or 0) + 1
                if polls >= self.stall_polls_required:
                    # Confirm independently that the session is still running but idle.
                    try:
                        active = self.adapter.list_active()
                        if sid not in (active or {}):
                            continue
                    except Exception:
                        continue
                    self._ensure_run(
                        sid, str(run["run_id"]), status="stalled", kind="stalled",
                        reason="no progress for a while", event_key=f"stalled:{sid}:{run['run_id']}",
                    )
                else:
                    self.store.update_run_fields(self.provider, sid, str(run["run_id"]), stalled_polls=polls)
