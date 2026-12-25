"""Agent Inbox panel pairing and one-click open tests."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("STATE_DIR", tempfile.mkdtemp(prefix="agentcontrol-inbox-routes-"))
os.environ.setdefault("PANEL_DISABLE_BACKGROUND", "1")

import app  # noqa: E402
import opencode_panel  # noqa: E402
from panel import security  # noqa: E402


class InboxRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.password_file = Path(cls.tmp.name) / "auth-password"
        security.write_password_file(cls.password_file, "test-password-123")
        cls.original_password_file = app.CFG.get("auth_password_file")
        app.CFG["auth_password_file"] = str(cls.password_file)
        cls.token = security.create_token(app.STORE, "inbox-route-test", "admin")
        cls.headers = {"X-AgentControl-Token": cls.token["token"]}
        cls.client = app.app.test_client()
        session_token = app.SESSIONS.create(3600, ip="127.0.0.1", ua="test")
        cls.client.set_cookie("agentcontrol_session", session_token)

    @classmethod
    def tearDownClass(cls):
        app.STORE.token_revoke(cls.token["id"])
        app.CFG["auth_password_file"] = cls.original_password_file
        cls.tmp.cleanup()

    def test_pair_and_unpair(self):
        path = Path(self.tmp.name) / "agent-inbox.json"
        secret_raw = b"\x07" * 32
        secret = base64.urlsafe_b64encode(secret_raw).decode().rstrip("=")
        challenge = "challenge-123"
        with patch.dict(os.environ, {"AGENT_INBOX_CONFIG": str(path)}), patch.object(app, "STATE_DIR", Path(self.tmp.name)):
            res = self.client.post(
                "/api/agent-inbox/pair",
                headers=self.headers,
                json={"origin": "https://fleet.example.com", "sourceId": "src_demo", "keyId": "key_demo", "secret": secret, "generation": 1, "challenge": challenge},
            )
            self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
            data = res.get_json()
            expected = hmac.new(secret_raw, challenge.encode(), hashlib.sha256).hexdigest()
            self.assertEqual(data["proof"], expected)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            stored = json.loads(path.read_text())
            self.assertEqual(stored["origin"], "https://fleet.example.com")
            caps = self.client.get("/api/agent-inbox/capabilities", headers=self.headers)
            self.assertTrue(caps.get_json()["paired"])
            # wrong origin must not overwrite the pairing
            bad = self.client.post(
                "/api/agent-inbox/pair",
                headers=self.headers,
                json={"origin": "https://evil.example", "sourceId": "x", "keyId": "y", "secret": secret, "generation": 1, "challenge": challenge},
            )
            self.assertEqual(bad.status_code, 403)
            unpair = self.client.post("/api/agent-inbox/unpair", headers=self.headers, json={})
            self.assertEqual(unpair.status_code, 200)
            self.assertFalse(path.exists())

    def test_session_launch_token_redirects_to_session_path(self):
        with (
            patch.object(app, "SESSIONS", app.SESSIONS),
            patch.object(app, "read_panel_password", return_value="test-password-123"),
            patch.object(app.panel_totp, "totp_enabled", return_value=False),
            patch.object(opencode_panel, "opencode_public_path", side_effect=lambda directory, sid=None, origin=None: f"/oc/server/key/session/{sid}"),
        ):
            token = opencode_panel.create_launch_path("/root/demo", "ses_abc").split("token=", 1)[1]
            response = self.client.get(f"/api/fleet/sso?token={token}")
            self.assertEqual(response.status_code, 302)
            self.assertEqual(response.headers["Location"], "/oc/server/key/session/ses_abc")
            # single use: the second click is rejected
            self.assertEqual(self.client.get(f"/api/fleet/sso?token={token}").status_code, 401)

    def test_ntfy_relay_forwards_prepared_payload(self):
        captured = {}

        class FakeResponse:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self, limit=-1):
                return b'{"event":"message"}'

        class FakeOpener:
            def open(self, req, timeout=0):
                captured["url"] = req.full_url
                captured["headers"] = {k.lower(): v for k, v in req.header_items()}
                captured["body"] = json.loads(req.data.decode("utf-8"))
                captured["timeout"] = timeout
                return FakeResponse()

        with patch("panel.routes.inbox.urllib.request.build_opener", return_value=FakeOpener()):
            response = self.client.post(
                "/api/agent-inbox/relay/ntfy",
                headers=self.headers,
                json={
                    "url": "https://ntfy.example.test",
                    "topic": "private_topic",
                    "token": "tk_secret",
                    "payload": {"title": "Chat · Server", "message": "ready", "priority": 3},
                },
            )
            self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
            self.assertEqual(response.get_json()["ok"], True)
            self.assertEqual(captured["url"], "https://ntfy.example.test/")
            self.assertEqual(captured["headers"]["authorization"], "Bearer tk_secret")
            self.assertEqual(captured["body"]["topic"], "private_topic")
            self.assertEqual(captured["body"]["title"], "Chat · Server")
        bad = self.client.post(
            "/api/agent-inbox/relay/ntfy",
            headers=self.headers,
            json={"url": "http://ntfy.example.test", "topic": "private_topic", "payload": {}},
        )
        self.assertEqual(bad.status_code, 400)

    def test_open_allows_sessions_inside_panel_install_directory(self):
        repo = Path(self.tmp.name) / "agentcontrol-repo"
        repo.mkdir(exist_ok=True)

        class FakeClient:
            def get_session(self, sid):
                return {"id": sid, "title": "Panel chat", "location": {"directory": str(repo)}}

        with (
            patch.object(app, "STATE_DIR", Path(self.tmp.name)),
            patch.object(app, "INSTALL_DIR", repo),
            patch.object(app, "integration_flags", return_value={"cursor_enabled": False, "opencode_enabled": True}),
            patch.object(app, "auth_enabled", return_value=True),
            patch.object(app, "panel_totp") as totp,
            patch.object(app, "opencode_sso_with_totp", return_value=True),
            patch.object(app, "read_panel_password", return_value="test-password-123"),
            patch.object(app, "touch_project", return_value=0),
            patch.object(app, "list_folders", return_value=[]),
            patch("panel.routes.inbox.opencode_client", return_value=FakeClient()),
            patch.object(opencode_panel, "web_install_required", return_value=False),
            patch.object(opencode_panel, "latest_installed_version", return_value="2.6.7"),
            patch.object(opencode_panel, "ensure_serve", return_value={"ok": True}),
            patch.object(opencode_panel, "opencode_public_path", side_effect=lambda directory, sid=None, origin=None: f"/oc/?directory={directory}&session={sid}"),
            patch.object(opencode_panel, "create_launch_path", return_value="/api/fleet/sso?token=abc"),
        ):
            totp.totp_enabled.return_value = False
            res = self.client.post(
                "/api/agent-inbox/open",
                headers=self.headers,
                json={"provider": "opencode", "sessionId": "ses_panel", "projectRef": "", "locationRef": ""},
            )
            self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
            self.assertTrue(res.get_json()["ok"])

    def test_open_returns_session_specific_launch_path(self):
        project = Path(self.tmp.name) / "demo"
        project.mkdir(exist_ok=True)

        class FakeClient:
            def get_session(self, sid):
                return {"id": sid, "title": "Demo", "location": {"directory": str(project)}}

        with (
            patch.object(app, "STATE_DIR", Path(self.tmp.name)),
            patch.object(app, "integration_flags", return_value={"cursor_enabled": False, "opencode_enabled": True}),
            patch.object(app, "auth_enabled", return_value=True),
            patch.object(app, "panel_totp") as totp,
            patch.object(app, "opencode_sso_with_totp", return_value=True),
            patch.object(app, "read_panel_password", return_value="test-password-123"),
            patch.object(app, "touch_project", return_value=0),
            patch.object(app, "list_folders", return_value=[{"name": "demo", "path": str(project)}]),
            patch("panel.routes.inbox.opencode_client", return_value=FakeClient()),
            patch.object(opencode_panel, "web_install_required", return_value=False),
            patch.object(opencode_panel, "latest_installed_version", return_value="2.6.7"),
            patch.object(opencode_panel, "ensure_serve", return_value={"ok": True}),
            patch.object(opencode_panel, "opencode_public_path", side_effect=lambda directory, sid=None, origin=None: f"/oc/?directory={directory}&session={sid}"),
            patch.object(opencode_panel, "create_launch_path", return_value="/api/fleet/sso?token=abc"),
        ):
            totp.totp_enabled.return_value = False
            res = self.client.post(
                "/api/agent-inbox/open",
                headers=self.headers,
                json={"provider": "opencode", "sessionId": "ses_1", "projectRef": "", "locationRef": ""},
            )
            self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
            data = res.get_json()
            self.assertTrue(data["ok"])
            self.assertEqual(data["opencode_path"], f"/oc/?directory={project}&session=ses_1")
            self.assertEqual(data["launch_path"], "/api/fleet/sso?token=abc")


if __name__ == "__main__":
    unittest.main()
