#!/usr/bin/env python3
"""Verify the newly started panel process using the protected local updater channel."""
import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path


def verify(port, target, job, updater_pid, token_path):
    try:
        token = Path(token_path).read_text(encoding="utf-8").strip()
        if not token:
            return False
        query = urllib.parse.urlencode({
            "runtime": "1",
            "internal": "1",
            "job_id": job,
            "updater_pid": int(updater_pid),
        })
        request = urllib.request.Request(
            f"http://127.0.0.1:{int(port)}/api/update/status?{query}",
            headers={"X-AgentControl-Update-Token": token},
        )
        with urllib.request.urlopen(request, timeout=2) as response:
            data = json.load(response)
        return (
            data.get("isolated") is True
            and data.get("runtime_sha") == target
            and data.get("lock_pid") == int(updater_pid)
            and data.get("job", {}).get("id") == job
            and data.get("job", {}).get("target") == target
            and data.get("job", {}).get("stage") in ("running", "verifying")
        )
    except Exception:
        return False


def main():
    if len(sys.argv) != 6:
        return 2
    return 0 if verify(*sys.argv[1:]) else 1


if __name__ == "__main__":
    raise SystemExit(main())
