import base64
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class MultiUserMigrationRehearsalTests(unittest.TestCase):
    def run_script(self, state, *args, env_extra=None, expect=0):
        env = {**os.environ, "FLEET_ENC_KEY": base64.b64encode(b"\x05" * 32).decode()}
        if env_extra:
            env.update(env_extra)
        proc = subprocess.run(
            [sys.executable and "node", str(ROOT / "fleet/scripts/migrate-multiuser.mjs"), "--state-dir", str(state), *args],
            capture_output=True, text=True, env=env, cwd=ROOT,
        )
        if proc.returncode != expect:
            self.fail(f"exit {proc.returncode} (expected {expect})\nstdout={proc.stdout}\nstderr={proc.stderr}")
        return proc

    def test_apply_verify_resume_and_sanitized_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            (state / "fleet-state.json").write_text(json.dumps({
                "fleet_auth": {"salt": base64.b64encode(b"s" * 16).decode(), "hash": base64.b64encode(b"h" * 32).decode()},
                "fleet_totp": {"enabled": True, "secret": "enc:AAAAAAAAAAAAAAAAAAAAAA==.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"},
                "recent_projects": [{"serverId": "srv-1", "project": "p1", "touchedAt": 1700000000}],
                "servers": [{"id": "srv-1"}],
            }), encoding="utf-8")
            inbox = sqlite3.connect(state / "inbox.db")
            inbox.executescript("""
                CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT INTO meta VALUES('channels','enc:legacy');
                CREATE TABLE tasks(id TEXT PRIMARY KEY, server_id TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'opencode', session_id TEXT NOT NULL, project_ref TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'ready', attention_rev INTEGER NOT NULL DEFAULT 0, changed_at INTEGER NOT NULL DEFAULT 0);
                INSERT INTO tasks(id,server_id,session_id,title,changed_at) VALUES('t1','srv-1','ses1','Legacy task',1);
                CREATE TABLE task_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, run_id TEXT, provider TEXT, state TEXT, started_at INTEGER, changed_at INTEGER, reason_code TEXT DEFAULT '', reason TEXT DEFAULT '');
                INSERT INTO task_runs(task_id,run_id,provider,state,started_at,changed_at) VALUES('t1','r1','opencode','ready',1,1);
                CREATE TABLE task_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, server_id TEXT, kind TEXT, revision INTEGER DEFAULT 0, attention_rev INTEGER DEFAULT 0, at INTEGER DEFAULT 0);
                INSERT INTO task_changes(task_id,server_id,kind,at) VALUES('t1','srv-1','state',1);
                CREATE TABLE deliveries(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, attention_rev INTEGER DEFAULT 0, target_id TEXT, channel TEXT, purpose TEXT, due_at INTEGER, state TEXT, lease_until INTEGER, attempts INTEGER DEFAULT 0, last_error_code TEXT DEFAULT '', sent_at INTEGER, created_at INTEGER, updated_at INTEGER);
                INSERT INTO deliveries(task_id,target_id,channel,purpose,due_at,state,created_at,updated_at) VALUES('t1','dev-old','push','notify',1,'queued',1,1);
                CREATE TABLE preferences(scope TEXT, scope_id TEXT DEFAULT '', channel TEXT DEFAULT 'global', settings_json TEXT DEFAULT '{}', revision INTEGER DEFAULT 1, updated_at INTEGER NOT NULL, PRIMARY KEY(scope,scope_id,channel));
                INSERT INTO preferences(scope,channel,settings_json,updated_at) VALUES('global','global','{}',1);
                CREATE TABLE devices(id TEXT PRIMARY KEY, label TEXT, user_agent TEXT DEFAULT '', created_at INTEGER NOT NULL, last_used INTEGER, last_seen INTEGER, revoked_at INTEGER, auth_epoch INTEGER DEFAULT 1);
                INSERT INTO devices(id,label,created_at) VALUES('dev-old','Old phone',1);
                CREATE TABLE subscriptions(endpoint_hash TEXT PRIMARY KEY, device_id TEXT NOT NULL, ciphertext TEXT NOT NULL, vapid_kid TEXT DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_ok INTEGER, disabled_at INTEGER, last_error TEXT DEFAULT '');
                INSERT INTO subscriptions(endpoint_hash,device_id,ciphertext,created_at,updated_at) VALUES('h','dev-old','enc',1,1);
                CREATE TABLE action_tokens(token_hash TEXT PRIMARY KEY, task_id TEXT, attention_rev INTEGER DEFAULT 0, action TEXT, expires_at INTEGER, used_at INTEGER, created_at INTEGER);
                INSERT INTO action_tokens(token_hash,task_id,action,expires_at,created_at) VALUES('tok','t1','done',9999999999999,1);
                CREATE TABLE presence(presence_id TEXT, task_id TEXT DEFAULT '', client_id TEXT DEFAULT '', device_id TEXT, visible INTEGER DEFAULT 0, focused INTEGER DEFAULT 0, visible_until INTEGER DEFAULT 0, active_until INTEGER DEFAULT 0, last_interaction_at INTEGER DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY(presence_id,task_id));
                INSERT INTO presence(presence_id,updated_at) VALUES('old',1);
                CREATE TABLE events(id TEXT PRIMARY KEY, source_id TEXT, generation INTEGER, seq INTEGER, task_id TEXT, run_id TEXT, kind TEXT, occurred_at INTEGER, safe_json TEXT, hash TEXT, received_at INTEGER);
                INSERT INTO events(id,source_id,generation,seq,task_id,kind,occurred_at,safe_json,hash,received_at) VALUES('e1','src',1,1,'t1','ready',1,'{}','h',1);
                CREATE TABLE device_sessions(token_hash TEXT PRIMARY KEY, device_id TEXT, family_id TEXT, created_at INTEGER, expires_at INTEGER, last_seen INTEGER);
                CREATE TABLE refresh_tokens(token_hash TEXT PRIMARY KEY, device_id TEXT, family_id TEXT, generation INTEGER, created_at INTEGER, expires_at INTEGER, used_at INTEGER, revoked_at INTEGER, grace_until INTEGER, replacement_hash TEXT, replacement_token_enc TEXT);
                CREATE TABLE idempotency(key TEXT PRIMARY KEY, response_json TEXT, created_at INTEGER);
            """)
            inbox.commit()
            inbox.close()
            dry = json.loads(self.run_script(state, "--mode", "dry-run").stdout)
            self.assertEqual(dry["inventory"]["legacy"]["recent_projects"], 1)
            apply = json.loads(self.run_script(state, "--mode", "apply", "--operation-id", "cutover-1", "--login", "Owner@Example.com").stdout)
            self.assertTrue(apply["ok"])
            self.assertEqual(apply["stages"]["registry"]["status"], "done")
            self.assertEqual(apply["stages"]["inbox"]["status"], "done")
            self.assertNotIn("fleet_auth", json.dumps(apply))
            # Verify registry owner, recents, inbox ownership, old devices inactive, owner channels.
            reg = sqlite3.connect(state / "registry.db")
            self.assertEqual(reg.execute("SELECT login_norm,role,status,password_record FROM users").fetchone()[0:3], ("owner@example.com", "owner", "active"))
            self.assertEqual(reg.execute("SELECT COUNT(*) FROM recent_projects").fetchone()[0], 1)
            self.assertEqual(reg.execute("SELECT migration_stage FROM auth_state WHERE id=1").fetchone()[0], "cutover")
            reg.close()
            ib = sqlite3.connect(state / "inbox.db")
            owner_id = apply["owner_id"]
            self.assertEqual(ib.execute("SELECT owner_user_id FROM tasks WHERE id='t1'").fetchone()[0], owner_id)
            self.assertEqual(ib.execute("SELECT owner_user_id FROM task_runs WHERE task_id='t1'").fetchone()[0], owner_id)
            self.assertEqual(ib.execute("SELECT owner_user_id FROM preferences").fetchone()[0], owner_id)
            self.assertNotEqual(ib.execute("SELECT revoked_at FROM devices WHERE id='dev-old'").fetchone()[0], None)
            self.assertNotEqual(ib.execute("SELECT disabled_at FROM subscriptions WHERE endpoint_hash='h'").fetchone()[0], None)
            self.assertEqual(ib.execute("SELECT state FROM deliveries WHERE id=1").fetchone()[0], "cancelled")
            self.assertIsNotNone(ib.execute("SELECT used_at FROM action_tokens WHERE token_hash='tok'").fetchone()[0])
            self.assertEqual(ib.execute("SELECT value FROM meta WHERE key=?", (f"channels:{owner_id}",)).fetchone()[0], "enc:legacy")
            self.assertIsNone(ib.execute("SELECT value FROM meta WHERE key='channels'").fetchone())
            ib.close()
            verify = self.run_script(state, "--mode", "verify", "--operation-id", "cutover-1")
            verdict = json.loads(verify.stdout)
            self.assertTrue(verdict["ok"], verdict)
            self.assertTrue(all(verdict["checks"].values()))
            self.assertTrue(verdict["backups"]["inbox"]["encrypted"])
            # Resume/rerun must not create a second Owner or duplicate recents.
            resumed = json.loads(self.run_script(state, "--mode", "resume", "--operation-id", "cutover-1", "--login", "Owner@Example.com").stdout)
            self.assertTrue(resumed["ok"])
            reg = sqlite3.connect(state / "registry.db")
            self.assertEqual(reg.execute("SELECT COUNT(*) FROM users").fetchone()[0], 1)
            self.assertEqual(reg.execute("SELECT COUNT(*) FROM recent_projects").fetchone()[0], 1)
            reg.close()
            # Missing verified credential fails closed.
            bad = Path(tmp) / "bad"
            bad.mkdir()
            (bad / "fleet-state.json").write_text("{}", encoding="utf-8")
            self.run_script(bad, "--mode", "apply", "--operation-id", "bad-1", "--login", "owner@example.com", expect=1)


if __name__ == "__main__":
    unittest.main()
