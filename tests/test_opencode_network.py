import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import opencode_network
from opencode_network import (
    apply_bridge_hosts,
    apply_mode_to_env,
    get_settings,
    hosts_block_active,
    hosts_block_ip,
    normalize_mode,
)


class NetworkSettingsTests(unittest.TestCase):
    def test_normalize_mode_valid(self):
        for mode in ("direct", "bridge", "xray", " XRAY "):
            self.assertEqual(normalize_mode(mode), mode.strip().lower())

    def test_normalize_mode_invalid(self):
        with self.assertRaises(ValueError):
            normalize_mode("vpn")
        with self.assertRaises(ValueError):
            normalize_mode(None)

    def test_get_settings_defaults(self):
        s = get_settings({})
        self.assertEqual(s["mode"], "direct")
        self.assertEqual(s["bridge_ip"], opencode_network.DEFAULT_BRIDGE_IP)
        self.assertIn("api.opencode.ai", s["domains"])

    def test_get_settings_domains_from_csv(self):
        s = get_settings(
            {
                "opencode_network_mode": "bridge",
                "opencode_network_bridge_ip": "1.2.3.4",
                "opencode_network_domains": "a.example, b.example ,",
            }
        )
        self.assertEqual(s["mode"], "bridge")
        self.assertEqual(s["bridge_ip"], "1.2.3.4")
        self.assertEqual(s["domains"], ["a.example", "b.example"])


class HostsBlockTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.hosts = Path(self.tmp.name) / "hosts"
        self.hosts.write_text("127.0.0.1\tlocalhost\n192.0.2.1\told.example\n", encoding="utf-8")
        patcher = mock.patch.object(opencode_network, "HOSTS_PATH", self.hosts)
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        self.tmp.cleanup()

    def _settings(self, mode="bridge", ip="193.163.201.14"):
        return get_settings(
            {"opencode_network_mode": mode, "opencode_network_bridge_ip": ip}
        )

    def test_add_block_preserves_existing_lines(self):
        result = apply_bridge_hosts(self._settings())
        self.assertTrue(result["ok"])
        self.assertTrue(result["changed"])
        self.assertTrue(result["active"])
        text = self.hosts.read_text(encoding="utf-8")
        self.assertIn("127.0.0.1\tlocalhost", text)
        self.assertIn("192.0.2.1\told.example", text)
        self.assertIn("193.163.201.14 api.opencode.ai", text)
        self.assertEqual(hosts_block_ip(), "193.163.201.14")

    def test_remove_block(self):
        apply_bridge_hosts(self._settings())
        result = apply_bridge_hosts(self._settings(mode="direct"))
        self.assertTrue(result["ok"])
        self.assertTrue(result["changed"])
        self.assertFalse(result["active"])
        text = self.hosts.read_text(encoding="utf-8")
        self.assertNotIn(opencode_network.HOSTS_BEGIN, text)
        self.assertIn("127.0.0.1\tlocalhost", text)

    def test_idempotent(self):
        apply_bridge_hosts(self._settings())
        result = apply_bridge_hosts(self._settings())
        self.assertTrue(result["ok"])
        self.assertFalse(result["changed"])
        self.assertTrue(result["active"])

    def test_replaces_stale_block(self):
        apply_bridge_hosts(self._settings(ip="203.0.113.9"))
        apply_bridge_hosts(self._settings(ip="198.51.100.7"))
        text = self.hosts.read_text(encoding="utf-8")
        self.assertEqual(text.count(opencode_network.HOSTS_BEGIN), 1)
        self.assertEqual(hosts_block_ip(), "198.51.100.7")


class ModeEnvTests(unittest.TestCase):
    def test_direct_strips_proxy_vars(self):
        env = apply_mode_to_env({"opencode_network_mode": "direct"}, {"HTTPS_PROXY": "http://x:1", "HOME": "/root"})
        self.assertNotIn("HTTPS_PROXY", env)
        self.assertEqual(env["HOME"], "/root")
        self.assertEqual(env[opencode_network.ROUTE_ENV_KEY], "direct")

    def test_bridge_strips_proxy_vars(self):
        env = apply_mode_to_env({"opencode_network_mode": "bridge"}, {"http_proxy": "http://x:1"})
        self.assertNotIn("http_proxy", env)
        self.assertEqual(env[opencode_network.ROUTE_ENV_KEY], "bridge")

    def test_xray_applies_proxy_when_listening(self):
        state = {"enabled": False, "listening": True, "proxy_url": "http://127.0.0.1:30229", "address": "ir"}
        with mock.patch.object(opencode_network, "_xray_state", return_value=state):
            env = apply_mode_to_env({"opencode_network_mode": "xray"}, {"HOME": "/root"})
        self.assertEqual(env["HTTPS_PROXY"], "http://127.0.0.1:30229")
        self.assertEqual(env["http_proxy"], "http://127.0.0.1:30229")
        self.assertEqual(env["NO_PROXY"], "localhost,127.0.0.1,::1")
        self.assertEqual(env[opencode_network.ROUTE_ENV_KEY], "xray")

    def test_xray_falls_back_to_direct_when_not_listening(self):
        state = {"enabled": False, "listening": False, "proxy_url": "http://127.0.0.1:30229", "address": ""}
        with mock.patch.object(opencode_network, "_xray_state", return_value=state):
            env = apply_mode_to_env({"opencode_network_mode": "xray"}, {"HTTPS_PROXY": "http://stale:1"})
        self.assertNotIn("HTTPS_PROXY", env)
        self.assertEqual(env[opencode_network.ROUTE_ENV_KEY], "xray-unavailable-fallback-direct")


if __name__ == "__main__":
    unittest.main()
