"""Backup API route tests (admin auth, settings validation, run endpoint)."""

import os
import tempfile
import unittest
from pathlib import Path

os.environ.setdefault("STATE_DIR", tempfile.mkdtemp(prefix="agentcontrol-backup-routes-"))
os.environ.setdefault("AGENTCONTROL_TIMER_DIR", tempfile.mkdtemp(prefix="agentcontrol-timers-"))
os.environ.setdefault("PANEL_DISABLE_BACKGROUND", "1")

import app  # noqa: E402
from panel import security  # noqa: E402


class BackupRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.password_file = Path(cls.tmp.name) / "auth-password"
        security.write_password_file(cls.password_file, "test-password-123")
        cls.original_password_file = app.CFG.get("auth_password_file")
        app.CFG["auth_password_file"] = str(cls.password_file)
        cls.token = security.create_token(app.STORE, "backup-route-test", "admin")
        cls.headers = {"X-AgentControl-Token": cls.token["token"]}
        cls.client = app.app.test_client()
        session_token = app.SESSIONS.create(3600, ip="127.0.0.1", ua="test")
        cls.client.set_cookie("agentcontrol_session", session_token)
        cls.original_backup = app.CFG.get("backup")
        cls.original_panel_config = getattr(app, "CONFIG_FILE", None)
        # never write the real config file from tests
        app.CONFIG_FILE = Path(cls.tmp.name) / "config.yaml"

    @classmethod
    def tearDownClass(cls):
        app.STORE.token_revoke(cls.token["id"])
        app.CFG["auth_password_file"] = cls.original_password_file
        app.CONFIG_FILE = cls.original_panel_config
        if cls.original_backup is not None:
            app.CFG["backup"] = cls.original_backup
        else:
            app.CFG.pop("backup", None)
        cls.tmp.cleanup()

    def test_backup_status_endpoint(self):
        response = self.client.get("/api/backup", headers=self.headers)
        self.assertEqual(response.status_code, 200)
        data = response.get_json()
        self.assertIn("config", data)
        self.assertIn("status", data)
        self.assertIn("timer", data)
        self.assertIn("databases", data)
        # no repository configured yet → problems listed, but endpoint works
        self.assertIn("problems", data)

    def test_backup_settings_roundtrip_and_masking(self):
        response = self.client.post(
            "/api/backup/settings",
            headers={**self.headers, "Content-Type": "application/json"},
            json={"restic": {"repository": "s3:https://example/bucket", "password": "s3cret"}},
        )
        self.assertEqual(response.status_code, 200)
        data = response.get_json()
        self.assertEqual(data["backup"]["restic"]["repository"], "s3:https://example/bucket")
        self.assertEqual(data["backup"]["restic"]["password"], "********")

        # masked password in a follow-up PATCH must not overwrite the real one
        response = self.client.post(
            "/api/backup/settings",
            headers={**self.headers, "Content-Type": "application/json"},
            json={"restic": {"password": "********", "keep_daily": 9}},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(app.CFG["backup"]["restic"]["keep_daily"], 9)
        self.assertEqual(app.CFG["backup"]["restic"]["password"], "s3cret")

    def test_backup_settings_invalid(self):
        response = self.client.post(
            "/api/backup/settings",
            headers={**self.headers, "Content-Type": "application/json"},
            json={"restic": {"repository": "ftp://nope"}},
        )
        self.assertEqual(response.status_code, 400)

    def test_backup_settings_reports_timer_failure(self):
        from unittest.mock import patch
        from panel import backup_config
        with patch.object(backup_config, 'set_timers_enabled', side_effect=RuntimeError('systemctl enable failed')):
            response = self.client.post(
                '/api/backup/settings',
                headers={**self.headers, 'Content-Type': 'application/json'},
                json={'restic': {'repository': 's3:https://example/bucket'}},
            )
        self.assertEqual(response.status_code, 500)
        self.assertIn('timer update failed', response.get_json()['error'])

    def test_backup_run_while_locked_rejected(self):
        from unittest.mock import patch
        from panel import backup_config
        with patch.object(backup_config,'backup_running',return_value=True):
            response = self.client.post('/api/backup/run', headers={**self.headers, 'Content-Type': 'application/json'}, json={'kind': 'daily'})
        self.assertEqual(response.status_code, 409)

    def test_backup_run_invalid_kind(self):
        response = self.client.post(
            "/api/backup/run",
            headers={**self.headers, "Content-Type": "application/json"},
            json={"kind": "nope"},
        )
        self.assertEqual(response.status_code, 400)

    def test_backup_history(self):
        app.STORE.backup_run_add(kind="daily", status="ok", duration_s=1.0, message="test")
        response = self.client.get("/api/backup/history", headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertGreaterEqual(len(response.get_json()["runs"]), 1)

    def test_backup_requires_auth(self):
        anon = app.app.test_client()
        response = anon.get("/api/backup")
        self.assertEqual(response.status_code, 401)


if __name__ == "__main__":
    unittest.main()
