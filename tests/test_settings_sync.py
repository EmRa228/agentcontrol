"""Settings sync (Fleet cross-server) + SSO-with-TOTP helper tests."""

import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

os.environ.setdefault("STATE_DIR", tempfile.mkdtemp(prefix="agentcontrol-sync-routes-"))
os.environ.setdefault("AGENTCONTROL_TIMER_DIR", tempfile.mkdtemp(prefix="agentcontrol-timers-"))
os.environ.setdefault("PANEL_DISABLE_BACKGROUND", "1")

import app  # noqa: E402
import opencode_panel  # noqa: E402
from panel import security  # noqa: E402


class FakeCredentialState:
    def __init__(self):
        self.credentials = []
        self.deleted = []
        self.lock = threading.Lock()

    def reset(self):
        with self.lock:
            self.credentials = []
            self.deleted = []


class FakeOpenCodeHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # noqa: A003
        pass

    def _send(self, code, payload=None):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        data = b"" if payload is None else json.dumps(payload).encode("utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if data:
            self.wfile.write(data)

    def _read(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        return json.loads(raw or b"{}")

    def do_GET(self):  # noqa: N802
        if self.path == "/api/credential":
            state = self.server.state
            with state.lock:
                data = [json.loads(json.dumps(item)) for item in state.credentials]
            self._send(200, {"data": data})
            return
        self._send(404, {"error": {"message": "not found"}})

    def do_POST(self):  # noqa: N802
        state = self.server.state
        if self.path == "/api/credential":
            body = self._read()
            with state.lock:
                credential_id = body.get("id")
                if credential_id and any(item["id"] == credential_id for item in state.credentials):
                    self._send(409, {"error": {"message": "conflict"}})
                    return
                if not credential_id:
                    credential_id = f"cred_test_{len(state.credentials) + 1}"
                integration = body["integrationID"]
                existing = [item for item in state.credentials if item["integrationID"] == integration]
                activate = body.get("activate") is not False or not existing
                if activate:
                    for item in state.credentials:
                        if item["integrationID"] == integration:
                            item["active"] = False
                elif existing and not any(item["active"] for item in existing):
                    existing[0]["active"] = True
                entry = {
                    "id": credential_id,
                    "integrationID": integration,
                    "label": body.get("label") or "default",
                    "active": bool(activate),
                    "value": body["value"],
                }
                state.credentials.append(entry)
                self._send(200, {"data": json.loads(json.dumps(entry))})
            return
        if self.path.startswith("/api/credential/") and self.path.endswith("/activate"):
            credential_id = self.path.split("/")[-2]
            with state.lock:
                target = next((item for item in state.credentials if item["id"] == credential_id), None)
                if target is None:
                    self._send(404, {"error": {"message": "not found"}})
                    return
                for item in state.credentials:
                    if item["integrationID"] == target["integrationID"]:
                        item["active"] = False
                target["active"] = True
            self._send(204)
            return
        self._send(404, {"error": {"message": "not found"}})

    def do_DELETE(self):  # noqa: N802
        if self.path.startswith("/api/credential/"):
            credential_id = self.path.split("/")[-1]
            state = self.server.state
            with state.lock:
                state.deleted.append(credential_id)
                state.credentials = [item for item in state.credentials if item["id"] != credential_id]
            self._send(204)
            return
        self._send(404, {"error": {"message": "not found"}})


class SyncRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.password_file = Path(cls.tmp.name) / "auth-password"
        cls.serve_password_file = Path(cls.tmp.name) / "opencode-serve-password"
        security.write_password_file(cls.password_file, "test-password-123")
        cls.original_password_file = app.CFG.get("auth_password_file")
        cls.original_serve_password_file = app.CFG.get("opencode_serve_password_file")
        cls.original_opencode_port = app.CFG.get("opencode_port")
        app.CFG["auth_password_file"] = str(cls.password_file)
        app.CFG["opencode_serve_password_file"] = str(cls.serve_password_file)
        cls.fake_state = FakeCredentialState()
        cls.fake_server = ThreadingHTTPServer(("127.0.0.1", 0), FakeOpenCodeHandler)
        cls.fake_server.state = cls.fake_state
        cls.fake_thread = threading.Thread(target=cls.fake_server.serve_forever, daemon=True)
        cls.fake_thread.start()
        app.CFG["opencode_port"] = cls.fake_server.server_address[1]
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
        app.CFG["opencode_serve_password_file"] = cls.original_serve_password_file
        app.CFG["opencode_port"] = cls.original_opencode_port
        app.CFG["opencode_config_file"] = cls.original_config_file
        app.CFG["opencode_secrets_file"] = cls.original_secrets_file
        app.CFG["opencode_env_file"] = cls.original_env_file
        app.CONFIG_FILE = cls.original_panel_config
        cls.fake_server.shutdown()
        cls.fake_server.server_close()
        cls.tmp.cleanup()

    def setUp(self):
        self.fake_state.reset()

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
        self.assertEqual(data["version"], 2)
        self.assertEqual(data["opencode_secrets"]["anthropic_api_key"], "sk-ant-test")
        self.assertEqual(data["opencode_json"]["providers"], {"anthropic": {}})
        self.assertEqual(
            data["model_store"]["favorite"][0]["modelID"],
            "z-ai/glm",
        )
        self.assertEqual(data["opencode_credentials"], [])

    def test_export_and_apply_opencode_credentials(self):
        self.fake_state.credentials = [
            {
                "id": "cred_or",
                "integrationID": "openrouter",
                "label": "OpenRouter",
                "active": True,
                "value": {"type": "key", "key": "sk-or-test"},
            },
            {
                "id": "cred_oa",
                "integrationID": "openai",
                "label": "OAuth",
                "active": True,
                "value": {
                    "type": "oauth",
                    "methodID": "chatgpt-browser",
                    "refresh": "refresh-1",
                    "access": "access-1",
                    "expires": 123456,
                    "metadata": {"accountID": "acct-1"},
                },
            },
        ]
        exported = self.client.get("/api/settings/sync", headers=self.headers)
        self.assertEqual(exported.status_code, 200)
        payload = exported.get_json()
        by_id = {item["id"]: item for item in payload["opencode_credentials"]}
        self.assertEqual(set(by_id), {"cred_or", "cred_oa"})
        self.assertTrue(by_id["cred_or"]["active"])
        self.assertEqual(by_id["cred_or"]["value"]["type"], "key")
        self.assertEqual(by_id["cred_oa"]["value"]["methodID"], "chatgpt-browser")

        self.fake_state.reset()
        before_files = {
            path: path.read_bytes() if path.is_file() else None
            for path in (self.cfg_file, self.secrets_file, self.env_file)
        }
        response = self.client.post(
            "/api/settings/sync",
            headers={**self.headers, "Content-Type": "application/json"},
            json={"opencode_credentials": payload["opencode_credentials"]},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["applied"], ["opencode_credentials"])
        after_files = {
            path: path.read_bytes() if path.is_file() else None
            for path in (self.cfg_file, self.secrets_file, self.env_file)
        }
        self.assertEqual(before_files, after_files)
        stored = {item["id"]: item for item in self.fake_state.credentials}
        self.assertEqual(set(stored), {"cred_or", "cred_oa"})
        self.assertTrue(stored["cred_or"]["active"])
        self.assertTrue(stored["cred_oa"]["active"])
        self.assertEqual(stored["cred_or"]["value"]["key"], "sk-or-test")

        # A second identical apply is idempotent and creates no duplicates.
        again = self.client.post(
            "/api/settings/sync",
            headers={**self.headers, "Content-Type": "application/json"},
            json={"opencode_credentials": payload["opencode_credentials"]},
        )
        self.assertEqual(again.status_code, 200)
        self.assertEqual(len(self.fake_state.credentials), 2)

    def test_credential_apply_replaces_key_without_deleting_oauth(self):
        self.fake_state.credentials = [
            {
                "id": "cred_or",
                "integrationID": "openrouter",
                "label": "OpenRouter",
                "active": True,
                "value": {"type": "key", "key": "old-key"},
            },
            {
                "id": "cred_oa",
                "integrationID": "openai",
                "label": "OAuth",
                "active": True,
                "value": {
                    "type": "oauth",
                    "methodID": "chatgpt-browser",
                    "refresh": "old-refresh",
                    "access": "old-access",
                    "expires": 1,
                },
            },
        ]
        incoming = [
            {
                "id": "cred_or",
                "integrationID": "openrouter",
                "label": "OpenRouter",
                "active": True,
                "value": {"type": "key", "key": "new-key"},
            },
            {
                "id": "cred_oa",
                "integrationID": "openai",
                "label": "OAuth",
                "active": True,
                "value": {
                    "type": "oauth",
                    "methodID": "chatgpt-browser",
                    "refresh": "new-refresh",
                    "access": "new-access",
                    "expires": 2,
                },
            },
        ]
        response = self.client.post(
            "/api/settings/sync",
            headers={**self.headers, "Content-Type": "application/json"},
            json={"opencode_credentials": incoming},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["applied"], ["opencode_credentials"])
        self.assertIn("cred_or", self.fake_state.deleted)
        self.assertNotIn("cred_oa", self.fake_state.deleted)

        openrouter = [item for item in self.fake_state.credentials if item["integrationID"] == "openrouter"]
        self.assertEqual(len(openrouter), 1)
        self.assertTrue(openrouter[0]["active"])
        self.assertEqual(openrouter[0]["value"]["key"], "new-key")

        openai = [item for item in self.fake_state.credentials if item["integrationID"] == "openai"]
        self.assertEqual(len(openai), 2)
        active = [item for item in openai if item["active"]]
        self.assertEqual(len(active), 1)
        self.assertEqual(active[0]["value"]["refresh"], "new-refresh")
        self.assertNotEqual(active[0]["id"], "cred_oa")

        # Re-applying the same source payload reuses the new active OAuth account.
        deleted_before = len(self.fake_state.deleted)
        again = self.client.post(
            "/api/settings/sync",
            headers={**self.headers, "Content-Type": "application/json"},
            json={"opencode_credentials": incoming},
        )
        self.assertEqual(again.status_code, 200)
        self.assertEqual(len(self.fake_state.deleted), deleted_before)
        self.assertEqual(len([item for item in self.fake_state.credentials if item["integrationID"] == "openai"]), 2)

    def test_sync_retry_idempotent_restart_and_payload_conflict(self):
        import contextlib
        from unittest.mock import patch
        root=Path(self.tmp.name)
        request_id='d'*32
        payload={'opencode_secrets':{'anthropic_api_key':'fixture-key'},'restart_serve':True,'request_id':request_id}
        with patch.object(app,'STATE_DIR',root), patch.object(app,'integration_flags',return_value={'cursor_enabled':True,'opencode_enabled':True}), patch.object(opencode_panel,'save_secrets',return_value={}) as save, patch.object(opencode_panel,'start_serve_process',side_effect=[{'ok':False},{'ok':True}]) as start, patch.object(app.releases,'exclusive',return_value=contextlib.nullcontext()):
            first=self.client.post('/api/settings/sync',headers={**self.headers,'Content-Type':'application/json'},json=payload)
            self.assertEqual(first.status_code,207)
            self.assertEqual(first.json['applied'],['opencode_secrets'])
            self.assertTrue(any('restart_serve' in item for item in first.json['errors']))
            self.assertEqual(save.call_count,1);self.assertEqual(start.call_count,1)
            retry=self.client.post('/api/settings/sync',headers={**self.headers,'Content-Type':'application/json'},json=payload)
            self.assertEqual(retry.status_code,200)
            self.assertEqual(retry.json['applied'],['opencode_secrets','restart_serve'])
            self.assertEqual(save.call_count,1);self.assertEqual(start.call_count,2)
            again=self.client.post('/api/settings/sync',headers={**self.headers,'Content-Type':'application/json'},json=payload)
            self.assertEqual(again.status_code,200)
            self.assertEqual(save.call_count,1);self.assertEqual(start.call_count,2)
            conflict=self.client.post('/api/settings/sync',headers={**self.headers,'Content-Type':'application/json'},json={**payload,'restart_serve':False})
            self.assertEqual(conflict.status_code,409)

    def test_sync_requires_admin_token(self):
        ops_token = security.create_token(app.STORE, "sync-ops", "ops")
        anon = app.app.test_client()
        response = anon.get("/api/settings/sync")
        self.assertEqual(response.status_code, 401)
        ops_client = app.app.test_client()
        response = ops_client.get("/api/settings/sync", headers={"X-AgentControl-Token": ops_token["token"]})
        self.assertEqual(response.status_code, 403)
        response = ops_client.get("/api/settings/sync?capabilities=1", headers={"X-AgentControl-Token": ops_token["token"]})
        self.assertEqual(response.status_code, 403)
        app.STORE.token_revoke(ops_token["id"])

    def test_capabilities_endpoint_returns_only_compatibility_metadata(self):
        from unittest.mock import patch
        response = self.client.get("/api/settings/sync?capabilities=1", headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {"version": 2, "enabled": True})
        with patch.object(app, "integration_flags", return_value={"cursor_enabled": True, "opencode_enabled": False}):
            disabled = self.client.get("/api/settings/sync?capabilities=1", headers=self.headers)
        self.assertEqual(disabled.status_code, 200)
        self.assertEqual(disabled.get_json(), {"version": 2, "enabled": False})
        self.assertNotIn("opencode_secrets", response.get_json())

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
