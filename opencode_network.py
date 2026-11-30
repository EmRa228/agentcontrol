"""OpenCode serve network routing: direct / bridge (hosts) / xray local proxy.

Managed pieces:
- ``opencode_network_mode`` config key: ``direct`` | ``bridge`` | ``xray``
- bridge mode writes a marked block into ``/etc/hosts`` so the OpenCode model
  endpoints resolve to the bridge IP (SNI passthrough on the bridge host).
- xray mode injects ``HTTPS_PROXY`` pointing at the local xray HTTP inbound
  into the ``opencode serve`` environment (build_serve_env).
- benchmark helper compares all three routes (latency + throughput + exit IP)
  so the panel can show which route is currently best.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

MODES = ("direct", "bridge", "xray")
DEFAULT_BRIDGE_IP = "193.163.201.14"
DEFAULT_DOMAINS = ("api.opencode.ai", "opencode.ai", "models.dev")
CONFIG_KEY_MODE = "opencode_network_mode"
CONFIG_KEY_BRIDGE_IP = "opencode_network_bridge_ip"
CONFIG_KEY_DOMAINS = "opencode_network_domains"
HOSTS_PATH = Path(os.environ.get("OPENCODE_NETWORK_HOSTS", "/etc/hosts"))
HOSTS_BEGIN = "# BEGIN OPENCODE NETWORK BRIDGE"
HOSTS_END = "# END OPENCODE NETWORK BRIDGE"
STATUS_FILE = Path(
    os.environ.get("OPENCODE_NETWORK_STATUS_FILE", "/var/lib/agentcontrol/opencode-network.json")
)
LATENCY_URL = "https://api.opencode.ai/"
THROUGHPUT_URL = "https://models.dev/api.json"
EXIT_IP_URL = "https://api.ipify.org"
LATENCY_TRIES = 4
CURL_BIN = os.environ.get("OPENCODE_NETWORK_CURL", "curl")

_PROXY_KEYS = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "http_proxy",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
)
ROUTE_ENV_KEY = "AGENTCONTROL_OPENCODE_ROUTE"


def normalize_mode(value: Any) -> str:
    mode = str(value or "").strip().lower()
    if mode not in MODES:
        raise ValueError(f"unsupported network mode: {value!r} (expected one of {', '.join(MODES)})")
    return mode


def get_settings(cfg: dict | None = None) -> dict[str, Any]:
    cfg = cfg or {}
    mode = normalize_mode(cfg.get(CONFIG_KEY_MODE) or "direct")
    bridge_ip = str(cfg.get(CONFIG_KEY_BRIDGE_IP) or DEFAULT_BRIDGE_IP).strip() or DEFAULT_BRIDGE_IP
    raw_domains = cfg.get(CONFIG_KEY_DOMAINS)
    if isinstance(raw_domains, str):
        raw_domains = [d.strip() for d in raw_domains.split(",") if d.strip()]
    domains = [str(d).strip() for d in (raw_domains or DEFAULT_DOMAINS) if str(d).strip()]
    if not domains:
        domains = list(DEFAULT_DOMAINS)
    return {"mode": mode, "bridge_ip": bridge_ip, "domains": domains}


# ---------------------------------------------------------------- /etc/hosts


def _strip_hosts_block(text: str) -> str:
    pattern = re.compile(rf"{re.escape(HOSTS_BEGIN)}.*?{re.escape(HOSTS_END)}\n?", re.DOTALL)
    return pattern.sub("", text)


def hosts_block_ip() -> str | None:
    """Return the bridge IP currently written in the managed hosts block."""
    try:
        text = HOSTS_PATH.read_text(encoding="utf-8")
    except OSError:
        return None
    match = re.search(
        rf"{re.escape(HOSTS_BEGIN)}\n(\S+)",
        text,
    )
    return match.group(1) if match else None


def hosts_block_active() -> bool:
    return hosts_block_ip() is not None


def apply_bridge_hosts(settings: dict[str, Any], *, enabled: bool | None = None) -> dict[str, Any]:
    """Write or remove the managed /etc/hosts block for OpenCode model domains.

    ``enabled`` defaults to ``settings["mode"] == "bridge"``. Idempotent: only
    the marked block is ever touched; the rest of the file is preserved.
    """
    if enabled is None:
        enabled = settings["mode"] == "bridge"
    try:
        text = HOSTS_PATH.read_text(encoding="utf-8")
    except OSError as exc:
        return {"ok": False, "error": f"cannot read {HOSTS_PATH}: {exc}", "active": False}

    stripped = _strip_hosts_block(text)
    if enabled:
        block = (
            f"{HOSTS_BEGIN}\n"
            f"{settings['bridge_ip']} {' '.join(settings['domains'])}\n"
            f"{HOSTS_END}\n"
        )
        new_text = stripped.rstrip("\n") + "\n\n" + block if stripped.strip() else block
    else:
        new_text = stripped if stripped.endswith("\n") or not stripped else stripped + "\n"

    changed = new_text != text
    if changed:
        tmp_path = HOSTS_PATH.with_name(HOSTS_PATH.name + ".opencode-network.tmp")
        tmp_path.write_text(new_text, encoding="utf-8")
        try:
            os.chmod(tmp_path, 0o644)
        except OSError:
            pass
        os.replace(tmp_path, HOSTS_PATH)
    return {"ok": True, "changed": changed, "active": bool(enabled and hosts_block_active())}


# ---------------------------------------------------------------- serve env


def _xray_state() -> dict[str, Any]:
    import xray_client

    settings = xray_client.load_client_settings()
    listening = False
    try:
        listening = xray_client.proxy_listening(settings)
    except Exception:
        listening = False
    return {
        "enabled": bool(settings.get("enabled")),
        "listening": listening,
        "proxy_url": xray_client.proxy_url(settings),
        "address": settings.get("address") or "",
    }


def apply_mode_to_env(cfg: dict | None, env: dict[str, str] | None = None) -> dict[str, str]:
    """Return the serve environment for the configured network mode.

    xray mode routes model traffic through the local xray HTTP proxy; when the
    proxy is not listening it fails safe to direct so the serve still starts.
    direct and bridge modes strip proxy variables.
    """
    settings = get_settings(cfg)
    merged = dict(env or os.environ)

    if settings["mode"] == "xray":
        try:
            state = _xray_state()
            if state["listening"]:
                proxy = state["proxy_url"]
                no_proxy = "localhost,127.0.0.1,::1"
                merged.update(
                    {
                        "HTTP_PROXY": proxy,
                        "HTTPS_PROXY": proxy,
                        "http_proxy": proxy,
                        "https_proxy": proxy,
                        "ALL_PROXY": proxy,
                        "all_proxy": proxy,
                        "NO_PROXY": no_proxy,
                        "no_proxy": no_proxy,
                    }
                )
                merged[ROUTE_ENV_KEY] = "xray"
                return merged
        except Exception:
            pass
        # fail-safe: proxy not ready → direct
        for key in _PROXY_KEYS:
            merged.pop(key, None)
        merged.pop("no_proxy", None)
        merged.pop("NO_PROXY", None)
        merged[ROUTE_ENV_KEY] = "xray-unavailable-fallback-direct"
        return merged

    for key in _PROXY_KEYS:
        merged.pop(key, None)
    merged.pop("no_proxy", None)
    merged.pop("NO_PROXY", None)
    merged[ROUTE_ENV_KEY] = settings["mode"]
    return merged


# ---------------------------------------------------------------- benchmark


def _run_curl(args: list[str], timeout: int = 15) -> dict[str, Any]:
    """Run curl and parse its -w metrics. Returns metrics + ok flag."""
    cmd = [CURL_BIN, "-s", "-o", "/dev/null", "-m", str(timeout)]
    cmd += args
    cmd += ["-w", "%{http_code} %{time_total} %{time_appconnect} %{speed_download} %{size_download}"]
    clean_env = {k: v for k, v in os.environ.items() if k.lower() not in ("http_proxy", "https_proxy", "all_proxy", "no_proxy")}
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout + 5, env=clean_env)
        parts = (proc.stdout or "").strip().split(" ")
        if len(parts) < 5 or not parts[0]:
            return {"ok": False, "error": (proc.stderr or "curl failed").strip()[:200]}
        return {
            "ok": parts[0] == "200",
            "status": parts[0],
            "total_s": float(parts[1]),
            "tls_s": float(parts[2]),
            "speed_bps": float(parts[3]),
            "size": float(parts[4]),
        }
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        return {"ok": False, "error": str(exc)[:200]}


def _resolve_args(settings: dict[str, Any], url_host: str) -> list[str]:
    return ["--resolve", f"{url_host}:443:{settings['bridge_ip']}"]


def _test_route(settings: dict[str, Any], mode: str) -> dict[str, Any]:
    from urllib.parse import urlparse

    result: dict[str, Any] = {"mode": mode, "ok": False}
    latency_host = urlparse(LATENCY_URL).hostname or "api.opencode.ai"

    if mode == "xray":
        state = _xray_state()
        if not state["listening"]:
            result["error"] = "xray proxy not listening — enable it in the Xray client section"
            return result
        extra = ["-x", state["proxy_url"]]
        exit_extra = list(extra)
    elif mode == "bridge":
        extra = _resolve_args(settings, latency_host)
        exit_extra = _resolve_args(settings, urlparse(EXIT_IP_URL).hostname or "api.ipify.org")
    else:
        extra = ["--noproxy", "*"]
        exit_extra = list(extra)

    samples_ms: list[int] = []
    fails = 0
    for _ in range(LATENCY_TRIES):
        probe = _run_curl(extra + [LATENCY_URL], timeout=12)
        if probe.get("ok"):
            samples_ms.append(int(probe["total_s"] * 1000))
        else:
            fails += 1
            if "error" not in result:
                result["error"] = probe.get("error") or f"HTTP {probe.get('status')}"
    result["fails"] = fails
    result["samples_ms"] = samples_ms
    if samples_ms:
        result["ok"] = True
        result["latency_avg_ms"] = int(sum(samples_ms) / len(samples_ms))
        result["latency_min_ms"] = min(samples_ms)

    throughput_host = urlparse(THROUGHPUT_URL).hostname or "models.dev"
    tp_extra = (
        ["-x", _xray_state()["proxy_url"]]
        if mode == "xray"
        else (_resolve_args(settings, throughput_host) if mode == "bridge" else ["--noproxy", "*"])
    )
    probe = _run_curl(tp_extra + [THROUGHPUT_URL], timeout=40)
    if probe.get("ok") and probe.get("size", 0) > 100_000:
        result["throughput_mbps"] = round(probe["speed_bps"] / 1_048_576, 1)
    elif "error2" not in result and not result.get("ok"):
        result.setdefault("error", probe.get("error") or f"HTTP {probe.get('status')}")

    # capture exit IP body (small response)
    cmd = [CURL_BIN, "-s", "-m", "12"] + exit_extra + [EXIT_IP_URL]
    clean_env = {k: v for k, v in os.environ.items() if k.lower() not in ("http_proxy", "https_proxy", "all_proxy", "no_proxy")}
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=17, env=clean_env)
        body = (proc.stdout or "").strip()
        if body and len(body) < 64 and re.match(r"^[0-9a-fA-F.:]+$", body):
            result["exit_ip"] = body
    except (OSError, subprocess.SubprocessError):
        pass
    return result


def test_routes(cfg: dict | None = None, *, save: bool = True) -> dict[str, Any]:
    """Benchmark direct / bridge / xray routes to the OpenCode model endpoints."""
    settings = get_settings(cfg)
    report: dict[str, Any] = {
        "at": datetime.now(timezone.utc).isoformat(),
        "bridge_ip": settings["bridge_ip"],
        "routes": {},
    }
    for mode in MODES:
        report["routes"][mode] = _test_route(settings, mode)
    candidates = [
        r["latency_avg_ms"]
        for r in report["routes"].values()
        if r.get("ok") and r.get("latency_avg_ms")
    ]
    report["winner"] = ""
    if candidates:
        best = min(candidates)
        for mode in MODES:
            route = report["routes"][mode]
            if route.get("ok") and route.get("latency_avg_ms") == best:
                report["winner"] = mode
                break
    if save:
        try:
            STATUS_FILE.parent.mkdir(parents=True, exist_ok=True)
            STATUS_FILE.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        except OSError:
            pass
    return report


# ---------------------------------------------------------------- status


def status(cfg: dict | None = None) -> dict[str, Any]:
    settings = get_settings(cfg)
    info: dict[str, Any] = {
        "mode": settings["mode"],
        "modes": list(MODES),
        "bridge_ip": settings["bridge_ip"],
        "domains": settings["domains"],
        "hosts_block_active": hosts_block_active(),
        "hosts_block_ip": hosts_block_ip(),
        "xray": _xray_state(),
        "route_env": os.environ.get(ROUTE_ENV_KEY, ""),
    }
    try:
        state = json.loads(STATUS_FILE.read_text(encoding="utf-8"))
        if isinstance(state, dict):
            info["last_test"] = state
    except (OSError, json.JSONDecodeError):
        pass
    return info


def record_mode_change(mode: str, detail: dict[str, Any] | None = None) -> None:
    try:
        STATUS_FILE.parent.mkdir(parents=True, exist_ok=True)
        current: dict[str, Any] = {}
        if STATUS_FILE.is_file():
            try:
                current = json.loads(STATUS_FILE.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                current = {}
        current["mode"] = mode
        current["mode_changed_at"] = datetime.now(timezone.utc).isoformat()
        if detail:
            current["mode_change_detail"] = detail
        STATUS_FILE.write_text(json.dumps(current, indent=2) + "\n", encoding="utf-8")
    except OSError:
        pass


def apply_mode(cfg: dict | None, settings: dict[str, Any], *, write_hosts: bool = True) -> dict[str, Any]:
    """Apply a network mode: /etc/hosts bridge block (managed) + status record."""
    hosts: dict[str, Any] = {"ok": True, "changed": False, "active": False}
    if write_hosts:
        hosts = apply_bridge_hosts(settings)
    record_mode_change(
        settings["mode"],
        {"bridge_ip": settings["bridge_ip"], "domains": settings["domains"], "hosts": hosts},
    )
    return {"ok": bool(hosts.get("ok")), "hosts": hosts}
