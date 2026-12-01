"""Settings sync (Fleet cross-server) + SSO-with-TOTP helper tests."""

import os
import tempfile
import unittest
from pathlib import Path

os.environ.setdefault("STATE_DIR", tempfile.mkdtemp(prefix="agentcontrol-sync-routes-"))
os.environ.setdefault("AGENTCONTROL_TIMER_DIR", tempfile.mkdtemp(prefix="agentcontrol-timers-"))
os.environ.setdefault("PANEL_DISABLE_BACKGROUND", "1")

import app  # noqa: E402
from panel import security  # noqa: E402


class SyncRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.password_file = Path(cls.tmp.name) / "auth-password"
        security.write_password_file(cls.password_file, "test-password-123")
        cls.original_password_file = app.CFG.get("auth_password_file")
        app.CFG["auth_password_file"] = str(cls.password_file)
        cls.token = security.create_token(app.STORE, "sync-test", "admin")
        cls.headers = {"X-AgentControl-Token": cls.token["token"]}
        cls.client = app.app.test_client()
        cls.original_config_file = app.CFG.get("opencode_config_file")
        cls.original_secrets_file = app.CFG.get("opencode_secrets_file")
        cls.original_env_file = app.CFG.get("opencode_env_file")
        cls.original_panel_config = getattr(app, "CONFIG_FILE", None)
        # isolate every on-disk write in the temp dir (CI has no /etc/agentcontrol)
        cls.cfg_file = Path(cls.tmp.name) / "opencode.json"
        cls.secrets_file = Path(cls.tmp.name) / "opencode-secrets.json"
        cls.env_file = Path(cls.tmp.name) / "opencode-providers.env"
        cls.panel_config = Path(cls.tmp.name) / "config.yaml"
        app.CFG["opencode_config_file"] = str(cls.cfg_file)
        app.CFG["opencode_secrets_file"] = str(cls.secrets_file)
        app.CFG["opencode_env_file"] = str(cls.env_file)
        app.CONFIG_FILE = cls.panel_config

    @classmethod
    def tearDownClass(cls):
        app.STORE.token_revoke(cls.token["id"])
        app.CFG["auth_password_file"] = cls.original_password_file
        app.CFG["opencode_config_file"] = cls.original_config_file
        app.CFG["opencode_secrets_file"] = cls.original_secrets_file
        app.CFG["opencode_env_file"] = cls.original_env_file
        app.CONFIG_FILE = cls.original_panel_config
        cls.tmp.cleanup()

    def test_sso_helper_parsing(self):
        self.assertTrue(app.opencode_sso_with_totp())
        app.CFG["opencode_sso_with_totp"] = "false"
        self.assertFalse(app.opencode_sso_with_totp())
        app.CFG["opencode_sso_with_totp"] = 0
        self.assertFalse(app.opencode_sso_with_totp())
        app.CFG["opencode_sso_with_totp"] = True
        self.assertTrue(app.opencode_sso_with_totp())
        app.CFG.pop("opencode_sso_with_totp", None)
        self.assertTrue(app.opencode_sso_with_totp())

    def test_sync_apply_and_export(self):
        blob = {
            "version": 1,
            "opencode_secrets": {"anthropic_api_key": "sk-ant-test", "default_model": "gpt-x"},
            "opencode_json": {"providers": {"anthropic": {}}, "permissions": []},
            "model_store": {"user": [], "recent": [], "favorite": [{"providerID": "openrouter", "modelID": "z-ai/glm"}], "variant": {}},
        }
        response = self.client.post(
            "/api/settings/sync",
            headers={**self.headers, "Content-Type": "application/json"},
            json=blob,
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["applied"], ["opencode_secrets", "opencode_json", "model_store"])
        self.assertTrue(self.secrets_file.is_file())
        self.assertTrue(self.cfg_file.is_file())

        exported = self.client.get("/api/settings/sync", headers=self.headers)
        self.assertEqual(exported.status_code, 200)
        data = exported.get_json()
        self.assertEqual(data["opencode_secrets"]["anthropic_api_key"], "sk-ant-test")
        self.assertEqual(data["opencode_json"]["providers"], {"anthropic": {}})
        self.assertEqual(
            data["model_store"]["favorite"][0]["modelID"],
            "z-ai/glm",
        )

    def test_sync_requires_admin_token(self):
        ops_token = security.create_token(app.STORE, "sync-ops", "ops")
        anon = app.app.test_client()
        response = anon.get("/api/settings/sync")
        self.assertEqual(response.status_code, 401)
        ops_client = app.app.test_client()
        response = ops_client.get("/api/settings/sync", headers={"X-AgentControl-Token": ops_token["token"]})
        self.assertEqual(response.status_code, 403)
        app.STORE.token_revoke(ops_token["id"])

    def test_model_store_roundtrip(self):
        payload = {"model_store": {"favorite": [{"providerID": "p", "modelID": "m"}]}}
        response = self.client.post(
            "/api/opencode/model-store",
            headers={**self.headers, "Content-Type": "application/json"},
            json=payload,
        )
        self.assertEqual(response.status_code, 200)
        got = self.client.get("/api/opencode/model-store", headers=self.headers)
        self.assertEqual(got.get_json()["model_store"], payload["model_store"])
        bad = self.client.post(
            "/api/opencode/model-store",
            headers={**self.headers, "Content-Type": "application/json"},
            json={"model_store": "nope"},
        )
        self.assertEqual(bad.status_code, 400)


if __name__ == "__main__":
    unittest.main()
