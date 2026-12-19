import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("STATE_DIR", tempfile.mkdtemp(prefix="agentcontrol-scoped-"))
os.environ.setdefault("PANEL_DISABLE_BACKGROUND", "1")

import app  # noqa: E402
import opencode_panel  # noqa: E402
from panel import ownership, security  # noqa: E402


class ScopedLaunchTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "projects" / "demo"
        self.root.mkdir(parents=True)
        self.password_file = Path(self.tmp.name) / "auth-password"
        security.write_password_file(self.password_file, "test-password-123")
        self.orig_password = app.CFG.get("auth_password_file")
        app.CFG["auth_password_file"] = str(self.password_file)
        self.orig_state = app.STATE_DIR
        self.orig_totp = app.CFG.get("opencode_sso_with_totp")
        app.STATE_DIR = Path(self.tmp.name)
        app.CFG["opencode_sso_with_totp"] = True
        self.admin = app.app.test_client()
        token = app.SESSIONS.create(3600, ip="127.0.0.1", ua="test")
        self.admin.set_cookie("agentcontrol_session", token)
        self.headers = {"X-AgentControl-Fleet": "1"}
        self.anon = app.app.test_client()

    def tearDown(self):
        app.CFG["auth_password_file"] = self.orig_password
        app.STATE_DIR = self.orig_state
        if self.orig_totp is None:
            app.CFG.pop("opencode_sso_with_totp", None)
        else:
            app.CFG["opencode_sso_with_totp"] = self.orig_totp
        self.tmp.cleanup()

    def _issue(self, session_id=""):
        with (
            patch("panel.routes.scoped.list_folders", return_value=[{"name": "demo", "path": str(self.root)}]),
            patch("panel.routes.scoped.folder_path", return_value=self.root),
            patch("panel.routes.scoped.auth_enabled", return_value=True),
            patch("panel.routes.scoped.panel_session_ok", return_value=True),
        ):
            res = self.admin.post("/api/fleet/scoped-launch/issue", headers=self.headers, json={
                "grant_id": "lg_1", "user_id": "user-a", "project_id": "p_demo", "project_name": "demo",
                "session_id": session_id, "expires_at": (time.time() + 30) * 1000,
            })
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        return res.get_json()["launch_path"]

    def test_scoped_launch_issue_redeem_cookie_and_revoke(self):
        path = self._issue()
        with patch.object(app, "panel_session_ok", return_value=True), patch.object(app, "auth_enabled", return_value=True):
            conflict = self.admin.get(path)
        self.assertEqual(conflict.status_code, 409)
        with patch("panel.routes.scoped.auth_enabled", return_value=True), patch("panel.routes.scoped.panel_session_ok", return_value=True):
            res = self.anon.get(path)
        self.assertEqual(res.status_code, 302)
        self.assertIn("/oc/", res.headers["Location"])
        cookie = res.headers.get("Set-Cookie", "")
        self.assertIn("ac_scoped=", cookie)
        # single use
        self.assertEqual(self.anon.get(path).status_code, 401)
        # scoped cookie cannot use admin panel API
        api = self.anon.get("/api/system")
        self.assertEqual(api.status_code, 403)
        # revoke invalidates the scoped cookie
        with patch("panel.routes.scoped.auth_enabled", return_value=True), patch("panel.routes.scoped.panel_session_ok", return_value=True):
            rev = self.admin.post("/api/fleet/scoped-launch/revoke", headers=self.headers, json={"user_id": "user-a"})
        self.assertEqual(rev.status_code, 200)
        self.assertGreaterEqual(rev.get_json()["revoked"], 1)
        # proxy rejects revoked cookie
        with patch.object(app, "panel_session_ok", return_value=False):
            resp = self.anon.get("/oc/api/session")
        self.assertEqual(resp.status_code, 401)

    def test_scoped_proxy_filters_sessions_and_denies_settings(self):
        # create a grant and redeem it with a valid cookie
        path = self._issue()
        with patch("panel.routes.scoped.auth_enabled", return_value=True), patch("panel.routes.scoped.panel_session_ok", return_value=True):
            res = self.anon.get(path)
        self.assertEqual(res.status_code, 302)
        db = Path(self.tmp.name) / "panel.db"
        ownership.ensure_schema(db)
        ownership.record_session_owner(db, provider="opencode", session_id="ses_a", owner_user_id="user-a", project_id="p_demo", directory=str(self.root), parent_session_id="")
        ownership.record_session_owner(db, provider="opencode", session_id="ses_b", owner_user_id="user-b", project_id="p_other", directory=str(self.root), parent_session_id="")
        # patch upstream proxy for /oc/api/session
        def fake_proxy(cfg, pwd, subpath, method, query, headers, body):
            return 200, [("Content-Type", "application/json")], iter([b'{"data":[{"id":"ses_a"},{"id":"ses_b"}]}']), None
        with patch.object(opencode_panel, "proxy_request", side_effect=fake_proxy):
            listing = self.anon.get("/oc/api/session")
        self.assertEqual(listing.status_code, 200)
        self.assertIn(b"ses_a", listing.data)
        self.assertNotIn(b"ses_b", listing.data)
        with patch.object(opencode_panel, "proxy_request", side_effect=fake_proxy):
            denied = self.anon.get("/oc/api/settings")
        self.assertEqual(denied.status_code, 403)
        with patch.object(opencode_panel, "proxy_request", side_effect=fake_proxy):
            foreign = self.anon.get("/oc/api/session/ses_b")
        self.assertEqual(foreign.status_code, 403)


if __name__ == "__main__":
    unittest.main()
