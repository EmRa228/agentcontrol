"""Agent Inbox local tracker, outbox and signing tests."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import tempfile
import unittest
from pathlib import Path

from panel.agents.opencode_v2 import OpenCodeError, parse_sse_lines
from panel.agents.outbox import OutboxSender, load_config, sign_headers
from panel.agents.store import AgentStore
from panel.agents.tracker import Tracker


class FakeAdapter:
    def __init__(self):
        self.active = {}
        self.sessions = {}
        self.permissions = {}
        self.forms = {}

    def list_active(self):
        return dict(self.active)

    def list_sessions(self, limit=50, order="desc", directory=None):
        return list(self.sessions.values())[:limit]

    def get_session(self, sid):
        if sid not in self.sessions:
            raise OpenCodeError("missing", 404, "not_found")
        return self.sessions[sid]

    def list_permissions(self, sid):
        return list(self.permissions.get(sid, []))

    def list_forms(self, sid):
        return list(self.forms.get(sid, []))


def make_tracker(tmp):
    store = AgentStore(Path(tmp) / "panel.db")
    store.initialize()
    store.ensure_source("opencode")
    now = [1000.0]
    adapter = FakeAdapter()
    tracker = Tracker(store, adapter, clock=lambda: now[0])
    return store, adapter, tracker, now


class TrackerTests(unittest.TestCase):
    def test_parse_sse_multiline_and_utf8(self):
        raw = [': hello\n'.encode(), b'event: message\n', b'id: 7\n', b'data: {"type":"ready",\n', 'data: "x":"سلام"}\n'.encode(), b'\n']
        events = list(parse_sse_lines(raw))
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["event"], "message")
        self.assertEqual(events[0]["id"], "7")
        self.assertEqual(events[0]["data"]["x"], "سلام")

    def test_event_mapping_and_dedup(self):
        with tempfile.TemporaryDirectory() as tmp:
            store, adapter, tracker, now = make_tracker(tmp)
            adapter.sessions["ses_a"] = {"id": "ses_a", "title": "کار", "location": {"directory": "/root/demo"}}
            base = {"id": "evt-start", "created": 1_000_000, "type": "session.execution.started", "data": {"sessionID": "ses_a"}}
            tracker.handle_event(base)
            tracker.handle_event(base)  # replay is deduplicated
            self.assertEqual(store.outbox_depth(), 1)
            tracker.handle_event({"id": "evt-ready", "created": 1_001_000, "type": "session.execution.succeeded", "data": {"sessionID": "ses_a"}})
            self.assertEqual(store.outbox_depth(), 2)
            body = json.loads(store.outbox_pending()[1]["body"])
            self.assertEqual(body["kind"], "ready")
            self.assertEqual(body["title"], "کار")

    def test_permission_form_and_children(self):
        with tempfile.TemporaryDirectory() as tmp:
            store, adapter, tracker, now = make_tracker(tmp)
            adapter.sessions["ses_parent"] = {"id": "ses_parent", "title": "Parent", "location": {"directory": "/root/demo"}}
            adapter.sessions["ses_child"] = {"id": "ses_child", "parentID": "ses_parent", "title": "Child", "location": {"directory": "/root/demo"}}
            tracker.handle_event({"id": "p-start", "created": 1_000_000, "type": "session.execution.started", "data": {"sessionID": "ses_parent"}})
            tracker.handle_event({"id": "p-ask", "created": 1_001_000, "type": "permission.asked", "data": {"id": "perm_1", "sessionID": "ses_parent", "action": "bash"}})
            body = json.loads(store.outbox_pending()[-1]["body"])
            self.assertEqual(body["kind"], "permission")
            self.assertEqual(body["requestId"], "perm_1")
            tracker.handle_event({"id": "p-reply", "created": 1_002_000, "type": "permission.replied", "data": {"sessionID": "ses_parent", "requestID": "perm_1", "reply": "always"}})
            self.assertEqual(store.open_requests("opencode", "ses_parent"), [])
            tracker.handle_event({"id": "f-create", "created": 1_003_000, "type": "form.created", "data": {"form": {"id": "form_1", "title": "Question?"}, "sessionID": "ses_child"}})
            body = json.loads(store.outbox_pending()[-1]["body"])
            self.assertEqual(body["kind"], "question")
            self.assertEqual(body["parentId"], "ses_parent")
            self.assertEqual(body["sessionId"], "ses_child")

    def test_no_false_success_and_stalled(self):
        with tempfile.TemporaryDirectory() as tmp:
            store, adapter, tracker, now = make_tracker(tmp)
            adapter.sessions["ses_a"] = {"id": "ses_a", "title": "job", "location": {"directory": "/root/demo"}}
            adapter.active = {"ses_a": {"type": "running"}}
            tracker.sync_once(baseline=True)
            self.assertIn("running", [json.loads(r["body"])["kind"] for r in store.outbox_pending()])
            # idle/absence is not ready: unknown after two reconciliations with no outcome.
            adapter.active = {}
            adapter.sessions["ses_a"] = {"id": "ses_a", "title": "job", "location": {"directory": "/root/demo"}, "outcome": ""}
            now[0] += 1
            tracker.sync_once()
            self.assertNotIn("ready", [json.loads(r["body"])["kind"] for r in store.outbox_pending()])
            now[0] += 1
            tracker.sync_once()
            self.assertIn("unknown", [json.loads(r["body"])["kind"] for r in store.outbox_pending()])

    def test_stalled_requires_two_progress_checks(self):
        with tempfile.TemporaryDirectory() as tmp:
            store, adapter, tracker, now = make_tracker(tmp)
            adapter.sessions["ses_a"] = {"id": "ses_a", "title": "job", "location": {"directory": "/root/demo"}}
            adapter.active = {"ses_a": {"type": "running"}}
            tracker.sync_once(baseline=True)
            store.update_run_fields("opencode", "ses_a", store.latest_run("opencode", "ses_a")["run_id"], last_progress_at=now[0] - 901, stalled_polls=0)
            tracker.stall_polls_required = 2
            tracker.check_stalled()
            self.assertNotIn("stalled", [json.loads(r["body"])["kind"] for r in store.outbox_pending()])
            tracker.check_stalled()
            self.assertIn("stalled", [json.loads(r["body"])["kind"] for r in store.outbox_pending()])

    def test_offline_is_deduplicated(self):
        with tempfile.TemporaryDirectory() as tmp:
            store, adapter, tracker, now = make_tracker(tmp)
            adapter.list_active = lambda: (_ for _ in ()).throw(OpenCodeError("down", code="unavailable"))
            tracker.sync_once()
            tracker.sync_once()
            kinds = [json.loads(r["body"])["kind"] for r in store.outbox_pending()]
            self.assertEqual(kinds.count("offline"), 1)


class OutboxTests(unittest.TestCase):
    def test_signature_contract_and_utf8(self):
        secret = base64.urlsafe_b64encode(b"\x01" * 32).decode().rstrip("=")
        body = json.dumps({"title": "سلام"}, ensure_ascii=False, separators=(",", ":")).encode()
        headers = sign_headers(secret, "POST", "/api/agent-inbox/v1/events", "key_1", body, now=1700000000)
        digest = hashlib.sha256(body).hexdigest()
        payload = "\n".join(["POST", "/api/agent-inbox/v1/events", "key_1", "1700000000", headers["X-AC-Nonce"], digest])
        expected = base64.urlsafe_b64encode(hmac.new(b"\x01" * 32, payload.encode(), hashlib.sha256).digest()).decode().rstrip("=")
        self.assertEqual(headers["X-AC-Signature"], expected)

    def test_outbox_ack_replay_gap_and_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = AgentStore(Path(tmp) / "panel.db")
            store.initialize()
            store.ensure_source("opencode")
            store.emit_event(event_key="e1", provider="opencode", session_id="s", run_id="r", project_ref="p", location_ref="l", kind="running", at=10)
            store.emit_event(event_key="e2", provider="opencode", session_id="s", run_id="r", project_ref="p", location_ref="l", kind="ready", at=11)
            secret = base64.urlsafe_b64encode(b"\x02" * 32).decode().rstrip("=")
            cfg = {"origin": "https://fleet.example.com", "sourceId": "src", "keyId": "key", "secret": secret, "generation": 1}
            calls = []

            def transport(path, body, headers):
                calls.append(json.loads(body))
                return 200, {}, json.dumps({"ackThrough": 2, "expectedNext": 3}).encode()

            sender = OutboxSender(store, cfg, transport=transport, clock=lambda: 100)
            result = sender.send_pending()
            self.assertEqual(result["sent"], 2)
            self.assertEqual(store.outbox_depth(), 0)
            self.assertEqual(calls[0]["events"][0]["id"], "e1")
            # New event starts at seq 3 (never reuses acked sequence numbers).
            store.emit_event(event_key="e3", provider="opencode", session_id="s", run_id="r", project_ref="p", location_ref="l", kind="ready", at=12)
            self.assertEqual(json.loads(store.outbox_pending()[0]["body"])["seq"], 3)

            # Gap response reconciles expectedNext without silently dropping queue.
            def gap(path, body, headers):
                return 409, {}, json.dumps({"expectedNext": 4, "ackThrough": 3}).encode()
            result = OutboxSender(store, cfg, transport=gap, clock=lambda: 100).send_pending()
            self.assertEqual(result["status"], "gap")
            # Temporary network error retains event and schedules backoff.
            store.emit_event(event_key="e4", provider="opencode", session_id="s", run_id="r", project_ref="p", location_ref="l", kind="ready", at=13)

            def down(path, body, headers):
                raise OSError("offline")
            result = OutboxSender(store, cfg, transport=down, clock=lambda: 200).send_pending()
            self.assertEqual(result["status"], "retry")
            self.assertGreater(store.outbox_depth(), 0)

    def test_load_config_rejects_http(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "pair.json"
            secret = base64.urlsafe_b64encode(b"\x03" * 32).decode().rstrip("=")
            path.write_text(json.dumps({"origin": "http://hub.example", "sourceId": "s", "keyId": "k", "secret": secret, "generation": 1}))
            self.assertIsNone(load_config(path))


if __name__ == "__main__":
    unittest.main()
