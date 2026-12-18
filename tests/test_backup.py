"""Backup config, status and store tests."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from panel import backup_config
from panel.db import Store


class BackupConfigTests(unittest.TestCase):
    def test_defaults_merge(self):
        merged = backup_config.normalize_backup({"enabled": False, "restic": {"repository": "s3:x"}})
        self.assertFalse(merged["enabled"])
        self.assertEqual(merged["restic"]["repository"], "s3:x")
        self.assertEqual(merged["restic"]["keep_daily"], 7)
        self.assertIn("pgvector", merged["databases"]["image_substrings"])

    def test_defaults_on_garbage(self):
        merged = backup_config.normalize_backup("nope")
        self.assertTrue(merged["enabled"])

    def test_validate_requires_repository_when_enabled(self):
        cfg = backup_config.normalize_backup({})
        problems = backup_config.validate_backup(cfg)
        self.assertTrue(any("repository" in p for p in problems))
        cfg["restic"]["repository"] = "s3:https://example/bucket/restic"
        self.assertEqual(backup_config.validate_backup(cfg), [])

    def test_validate_env_file_alternative(self):
        cfg = backup_config.normalize_backup({"restic": {"repository": "", "env_file": "/etc/agentcontrol/backup.env"}})
        self.assertEqual(backup_config.validate_backup(cfg), [])

    def test_validate_bad_schedule(self):
        cfg = backup_config.normalize_backup({"restic": {"repository": "s3:x"}, "schedule": "not a calendar;;"})
        self.assertTrue(any("schedule" in p for p in backup_config.validate_backup(cfg)))

    def test_public_view_masks_password(self):
        cfg = backup_config.normalize_backup({"restic": {"repository": "s3:x", "password": "hunter2"}})
        public = backup_config.backup_public_view(cfg)
        self.assertEqual(public["restic"]["password"], "********")
        self.assertEqual(cfg["restic"]["password"], "hunter2")

    def test_backup_check_states(self):
        self.assertEqual(backup_config.backup_check({}, enabled=False)["status"], "info")
        self.assertEqual(backup_config.backup_check({}, enabled=True)["status"], "warning")
        now = backup_config.time_now(None)
        failed = backup_config.backup_check(
            {"status": "failed", "last_run_ts": now - 60, "message": "restic down"}, enabled=True
        )
        self.assertEqual(failed["status"], "critical")
        ok = backup_config.backup_check(
            {"status": "ok", "last_run_ts": now - 60, "containers": [{"ok": True}]}, enabled=True
        )
        self.assertEqual(ok["status"], "ok")
        stale = backup_config.backup_check(
            {"status": "ok", "last_run_ts": now - 10 * 86400}, enabled=True
        )
        self.assertEqual(stale["status"], "warning")

    def test_status_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            backup_config.status_path(state).write_text(
                json.dumps({"status": "ok", "last_run_ts": 123}), encoding="utf-8"
            )
            status = backup_config.load_backup_status(state)
            self.assertEqual(status["status"], "ok")
            self.assertEqual(backup_config.load_backup_status(state / "missing"), {})

    def test_apply_schedule_dropins(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / "timers"
            legacy = base / "agentcontrol-backup.timer.d"
            legacy.mkdir(parents=True)
            (legacy / "maintain.conf").write_text(
                "# Written by agentcontrol — do not edit (panel Settings → Backup)\n"
                "[Timer]\nUnit=agentcontrol-backup-maintain.timer\n"
            )
            written = backup_config.apply_schedule(
                "*-*-* 03:00:00", "Sun *-*-* 05:00:00", "Asia/Tehran",
                verify_schedule="Sun *-*-* 06:00:00",
                systemd_dir=base, daemon_reload=False,
            )
            content = (legacy / "schedule.conf").read_text(encoding="utf-8")
            self.assertIn("OnCalendar=\nOnCalendar=*-*-* 03:00:00 Asia/Tehran", content)
            self.assertNotIn("Unit=", content)
            self.assertFalse((legacy / "maintain.conf").exists())
            maintain = base / "agentcontrol-backup-maintain.timer.d" / "schedule.conf"
            verify = base / "agentcontrol-backup-verify.timer.d" / "schedule.conf"
            self.assertIn("OnCalendar=Sun *-*-* 05:00:00 Asia/Tehran", maintain.read_text(encoding="utf-8"))
            self.assertIn("OnCalendar=Sun *-*-* 06:00:00 Asia/Tehran", verify.read_text(encoding="utf-8"))
            self.assertIn("agentcontrol-backup-maintain.timer.d/schedule.conf", written)

    def test_backup_running_uses_flock(self):
        import fcntl
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            path = state / "backup.lock.flock"
            with path.open("a") as handle:
                self.assertFalse(backup_config.backup_running(state))
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.assertTrue(backup_config.backup_running(state))
                fcntl.flock(handle, fcntl.LOCK_UN)
                self.assertFalse(backup_config.backup_running(state))

    def test_schedule_uses_environment_root_at_call_time(self):
        with tempfile.TemporaryDirectory() as tmp:
            import os
            from unittest.mock import patch
            with patch.dict(os.environ, {"AGENTCONTROL_TIMER_DIR": tmp}):
                backup_config.apply_schedule("*-*-* 03:00:00", "Sun *-*-* 05:00:00", daemon_reload=False)
            self.assertTrue((Path(tmp) / "agentcontrol-backup.timer.d" / "schedule.conf").is_file())
            self.assertTrue((Path(tmp) / "agentcontrol-backup-maintain.timer.d" / "schedule.conf").is_file())
            self.assertTrue((Path(tmp) / "agentcontrol-backup-verify.timer.d" / "schedule.conf").is_file())

    def test_foreign_legacy_dropin_and_files_are_preserved(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / "timers"
            legacy = base / "agentcontrol-backup.timer.d"
            legacy.mkdir(parents=True)
            foreign = legacy / "maintain.conf"
            foreign.write_text("[Timer]\nOnCalendar=daily\n")
            backup_config.apply_schedule(
                "*-*-* 03:00:00", "Sun *-*-* 05:00:00",
                systemd_dir=base, daemon_reload=False,
            )
            self.assertTrue(foreign.exists())
            backup_config.remove_schedule_dropins(systemd_dir=base)
            self.assertTrue(foreign.exists())
            self.assertFalse((legacy / "schedule.conf").exists())
            with patch.dict(os.environ, {"PANEL_DISABLE_BACKGROUND": "0"}), \
                 patch.object(backup_config.shutil, "which", return_value="/bin/systemctl"), \
                 patch.object(backup_config.subprocess, "run") as run:
                run.return_value = type("R", (), {"returncode": 1, "stdout": "", "stderr": "boom"})()
                with self.assertRaisesRegex(RuntimeError, "systemctl daemon-reload failed"):
                    backup_config.apply_schedule("*-*-* 03:00:00", "Sun *-*-* 05:00:00",
                                                 systemd_dir=base, daemon_reload=True)

    def test_timer_update_failure_is_raised(self):
        from unittest.mock import patch
        with patch.dict(os.environ, {"PANEL_DISABLE_BACKGROUND": "0"}), \
             patch.object(backup_config.shutil, "which", return_value="/bin/systemctl"), \
             patch.object(backup_config.subprocess, "run") as run:
            run.return_value = type("R", (), {"returncode": 1, "stdout": "", "stderr": "denied"})()
            with self.assertRaisesRegex(RuntimeError, "systemctl enable failed"):
                backup_config.set_timers_enabled(True)

    def test_redis_is_opt_in(self):
        from unittest.mock import patch
        cfg = backup_config.normalize_backup({"databases": {"auto_discover": False, "containers": ["r"]}})
        self.assertFalse(cfg["databases"]["include_redis"])
        with patch.object(backup_config, "container_image", return_value="redis:7"):
            self.assertEqual(backup_config.discover_databases(cfg, strict=True), [])
            cfg["databases"]["include_redis"] = True
            found = backup_config.discover_databases(cfg, strict=True)
        self.assertEqual([item["engine"] for item in found], ["redis"])

    def test_discover_uses_explicit_list(self):
        cfg = backup_config.normalize_backup(
            {"databases": {"auto_discover": False, "containers": ["nonexistent-container-xyz"]}}
        )
        found = backup_config.discover_databases(cfg)
        self.assertEqual(found, [])  # inspect fails → skipped, no crash


class BackupStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / "panel.db")
        self.store.initialize()

    def tearDown(self):
        self.tmp.cleanup()

    def test_run_roundtrip(self):
        self.store.backup_run_add(kind="daily", status="ok", duration_s=12.5, message="all good",
                                  detail={"containers": [{"container": "pg", "ok": True}]})
        self.store.backup_run_add(kind="daily", status="failed", duration_s=3.0, message="boom")
        runs = self.store.backup_runs_list()
        self.assertEqual(len(runs), 2)
        self.assertEqual(runs[0]["status"], "failed")
        self.assertEqual(self.store.backup_runs_last_success("daily"), runs[1]["ts"])
        self.assertEqual(self.store.backup_runs_last_success("verify"), 0.0)

    def test_backup_tables_created_on_migrate(self):
        # A database created before backup_runs existed must gain the table.
        import sqlite3

        with tempfile.TemporaryDirectory() as tmp:
            legacy = Store(Path(tmp) / "panel.db")
            with sqlite3.connect(legacy.path) as con:
                con.executescript(
                    "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);"
                    "CREATE TABLE metrics (ts REAL PRIMARY KEY, cpu REAL);"
                )
            legacy.initialize()
            legacy.backup_run_add(kind="daily", status="ok", duration_s=1.0)
            self.assertEqual(len(legacy.backup_runs_list()), 1)


if __name__ == "__main__":
    unittest.main()
