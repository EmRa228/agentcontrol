import http.server
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("STATE_DIR", tempfile.mkdtemp(prefix="agentcontrol-proxy-"))
os.environ.setdefault("PANEL_DISABLE_BACKGROUND", "1")

import opencode_panel
from panel.routes import opencode as opencode_routes


class FakeUpstream(http.server.BaseHTTPRequestHandler):
    seen_encoding = None

    def do_GET(self):
        FakeUpstream.seen_encoding = self.headers.get("Accept-Encoding")
        if self.path.startswith("/missing"):
            self.send_response(404)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(b"missing")
            return
        if self.path.startswith("/app.js"):
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript")
            self.send_header("Content-Encoding", "br")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("ETag", '"asset-br"')
            self.send_header("Vary", "Origin")
            body = b"compressed-fixture"
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(b"<html></html>")

    def log_message(self, *args):
        pass


class ProxyEncodingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeUpstream)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.cfg = {"opencode_hostname": "127.0.0.1", "opencode_port": cls.server.server_address[1]}

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def proxy(self, path, headers, **kwargs):
        with mock.patch.object(opencode_panel, "serve_password", return_value="password"):
            status, response_headers, stream, close = opencode_panel.proxy_request(
                self.cfg, "panel-password", path, "GET", b"", headers, None, **kwargs
            )
            try:
                body = b"".join(stream)
            finally:
                if close:
                    close()
        return status, {key.lower(): value for key, value in response_headers}, body

    def test_compressed_asset_preserves_encoding_and_cache_metadata(self):
        status, headers, body = self.proxy(
            "app.js", {"Accept-Encoding": "br, gzip"}, allow_encoding=True,
            cache_control="private, max-age=31536000, immutable",
        )
        self.assertEqual(status, 200)
        self.assertEqual(FakeUpstream.seen_encoding, "br")
        self.assertEqual(headers["content-encoding"], "br")
        self.assertEqual(headers["cache-control"], "private, max-age=31536000, immutable")
        self.assertEqual(headers["etag"], '"asset-br"')
        self.assertIn("Accept-Encoding", headers["vary"])
        self.assertIn("Origin", headers["vary"])
        self.assertEqual(body, b"compressed-fixture")

    def test_disabled_encodings_forward_identity_and_404_is_never_cached(self):
        status, headers, _ = self.proxy(
            "app.js", {"Accept-Encoding": "br;q=0, gzip;q=0"}, allow_encoding=True,
            cache_control="private, no-cache",
        )
        self.assertEqual(status, 200)
        self.assertEqual(FakeUpstream.seen_encoding, "identity")
        self.assertEqual(headers["cache-control"], "private, no-cache")
        status, headers, _ = self.proxy(
            "missing.js", {"Accept-Encoding": "br"}, allow_encoding=True,
            cache_control="private, max-age=31536000, immutable",
        )
        self.assertEqual(status, 404)
        self.assertEqual(headers["cache-control"], "no-store")

    def test_data_requests_stay_no_store_and_identity(self):
        status, headers, _ = self.proxy(
            "app.js", {"Accept-Encoding": "br, gzip"}, allow_encoding=False,
        )
        self.assertEqual(status, 200)
        self.assertEqual(FakeUpstream.seen_encoding, "identity")
        self.assertEqual(headers["cache-control"], "no-store")

    def test_encoding_preference_parser(self):
        self.assertEqual(opencode_panel.accepted_encoding("br, gzip"), "br")
        self.assertEqual(opencode_panel.accepted_encoding("gzip, br;q=0"), "gzip")
        self.assertEqual(opencode_panel.accepted_encoding("gzip;q=.4, br;q=.8"), "br")
        self.assertEqual(opencode_panel.accepted_encoding("br;q=0, gzip;q=0"), "identity")
        self.assertEqual(opencode_panel.accepted_encoding(None), "identity")
        self.assertEqual(opencode_panel.accepted_encoding("*"), "br")


class OfficialProxyRouteTests(unittest.TestCase):
    def setUp(self):
        import app as panel
        import panel_sessions
        from panel import security
        self.panel = panel
        self.panel_sessions = panel_sessions
        self.security = security
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.store = panel_sessions.SessionStore(root / "sessions.db")
        self.store.initialize()
        self.password_file = root / "auth-password"
        security.write_password_file(self.password_file, "test-password-123")
        self.previous_password_file = panel.CFG.get("auth_password_file")
        panel.CFG["auth_password_file"] = str(self.password_file)
        self.addCleanup(lambda: panel.CFG.__setitem__("auth_password_file", self.previous_password_file))
        self.session_patch = mock.patch.object(panel, "SESSIONS", self.store)
        self.session_patch.start()
        self.addCleanup(self.session_patch.stop)
        self.client = panel.app.test_client()
        token = self.store.create(3600, ip="127.0.0.1", ua="test")
        self.client.set_cookie("agentcontrol_session", token)

    def test_official_navigation_injects_theme_and_asset_cache_policy(self):
        html = b'<html><head><script type="module" src="/oc/boot.js?v=abc12345"></script></head></html>'
        calls = []

        def fake_proxy(cfg, password, subpath, method, query, headers, body, **kwargs):
            calls.append((subpath, kwargs))
            if subpath in {"", "index.html"}:
                return 200, [("Content-Type", "text/html; charset=utf-8"),
                             ("Content-Security-Policy", "script-src 'self'")], iter([html]), None
            if subpath == "app.js":
                return 200, [("Content-Type", "application/javascript"), ("Content-Encoding", "br"),
                             ("Cache-Control", kwargs.get("cache_control") or "no-store")], iter([b"js"]), None
            return 500, [("Content-Type", "text/plain"), ("Cache-Control", "no-store")], iter([b"error"]), None

        with (
            mock.patch.object(opencode_routes, "opencode_proxy_access", return_value=None),
            mock.patch.object(opencode_routes.opencode_panel, "official_web_enabled", return_value=True),
            mock.patch.object(opencode_routes.opencode_panel, "proxy_request", side_effect=fake_proxy) as proxy,
            mock.patch.object(opencode_routes.opencode_panel, "web_build_token", return_value="abc12345"),
            mock.patch.object(opencode_routes, "serve_password_for_panel", return_value="fixture-serve-password"),
        ):
            nav = self.client.get("/oc/", headers={"Accept": "text/html"})
            self.assertEqual(nav.status_code, 200)
            self.assertIn(b'<base href="/oc/">', nav.data)
            self.assertIn(b'/oc/__agentcontrol_theme.js', nav.data)
            self.assertIn(b'/oc/__agentcontrol_launch.js', nav.data)
            self.assertEqual(nav.headers["Content-Security-Policy"], "script-src 'self'")
            theme_js = self.client.get("/oc/__agentcontrol_theme.js")
            self.assertEqual(theme_js.status_code, 200)
            self.assertIn(b"localStorage", theme_js.data)
            self.assertEqual(theme_js.headers["Cache-Control"], "no-store")
            launch_js = self.client.get("/oc/__agentcontrol_launch.js")
            self.assertEqual(launch_js.status_code, 200)
            self.assertIn(b"browserLastWindow", launch_js.data)
            self.assertIn(b"lastActiveUrl", launch_js.data)
            self.assertEqual(launch_js.headers["Cache-Control"], "no-store")
            self.assertEqual(nav.headers["Cache-Control"], "no-store")
            self.assertIn(("", {"allow_encoding": False, "cache_control": "no-store"}), calls)

            session = self.client.get("/oc/?session=ses_test")
            self.assertEqual(session.status_code, 200)
            self.assertEqual(proxy.call_args.args[4], b"session=ses_test")
            self.assertNotIn("Location", session.headers)
            self.assertIn(b"boot.js", session.data)
            self.assertIn(b'/oc/__agentcontrol_launch.js', session.data)
            self.assertNotIn(b"__agentcontrol_bridge.js", session.data)
            with mock.patch.object(opencode_routes.opencode_panel, "official_web_enabled", return_value=False):
                legacy = self.client.get("/oc/?session=ses_test")
                self.assertEqual(legacy.status_code, 302)
                self.assertTrue(legacy.location.endswith("/session/ses_test"))

            immutable = self.client.get("/oc/app.js?v=abc12345")
            self.assertEqual(immutable.status_code, 200)
            self.assertEqual(immutable.headers["Cache-Control"], "private, max-age=31536000, immutable")
            self.assertEqual(calls[-1][0], "app.js")
            self.assertTrue(calls[-1][1]["allow_encoding"])

            stale = self.client.get("/oc/app.js?v=wrong999")
            self.assertEqual(stale.headers["Cache-Control"], "private, no-cache")

            api = self.client.get("/oc/api/session", headers={"Accept": "text/html"})
            self.assertEqual(calls[-1][0], "api/session")
            self.assertFalse(calls[-1][1].get("allow_encoding", False))
            self.assertEqual(api.headers["Cache-Control"], "no-store")

    def test_theme_bootstrap_sets_light_only_when_no_preference(self):
        body = self.client.get("/oc/__agentcontrol_theme.js").data.decode()
        self.assertIn("opencode-color-scheme", body)
        self.assertIn("'light'", body)
        self.assertIn("localStorage.getItem", body)
