"""Shared OpenCode serve process, secrets sync, and /oc reverse proxy helpers."""

from __future__ import annotations

import base64
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import threading
import time
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urljoin, urlsplit
from urllib.request import Request, urlopen

import simple_websocket
import websocket

_SERVE_LOCK = threading.Lock()
_SERVE_PROC: subprocess.Popen | None = None
_INSTALL_LOCK = threading.Lock()
_INSTALL_PROC: subprocess.Popen | None = None

DEFAULT_BIN_CANDIDATES = (
    Path("/root/.opencode/bin/opencode"),
    Path.home() / ".opencode/bin/opencode",
    Path("/usr/local/bin/opencode"),
)

LAUNCH_TOKEN_TTL = 60
_LAUNCH_LOCK = threading.Lock()
# token -> (directory, session_id, expires_at)
_LAUNCH_TOKENS: dict[str, tuple[str, str, float]] = {}
_VERSION_CACHE: dict[tuple[str, float], str] = {}
_BUILD_TOKEN_LOCK = threading.Lock()
_BUILD_TOKEN_CACHE: dict[str, tuple[float, str]] = {}


def _usable_file(path: str | Path | None, *, executable: bool = False) -> bool:
    if not path:
        return False
    candidate = Path(path)
    try:
        ok = candidate.is_file()
        return ok and (not executable or os.access(candidate, os.X_OK))
    except OSError:
        return False


def latest_installed_version(cfg: dict) -> str:
    version = binary_version(find_opencode_bin(cfg))
    if version:
        return version
    try:
        cache = RELEASE_ROOT / "current/opencode"
        return binary_version(cache) if _usable_file(cache) else ""
    except OSError:
        return ""


def binary_version(path: str | Path | None) -> str:
    if not path:
        return ""
    try:
        stat = os.stat(path)
    except OSError:
        return ""
    key = (str(path), stat.st_mtime)
    cached = _VERSION_CACHE.get(key)
    if cached is not None:
        return cached
    try:
        proc = subprocess.run(
            [str(path), "--version"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        version = (proc.stdout or "").strip().splitlines()
    except (OSError, subprocess.SubprocessError):
        version = []
    result = version[-1].strip().removeprefix("opencode v") if version else ""
    if len(_VERSION_CACHE) > 16:
        _VERSION_CACHE.clear()
    _VERSION_CACHE[key] = result
    return result


def official_web_enabled() -> bool:
    active = RELEASE_ROOT / 'current'
    try:
        return (active / 'release-kind').read_text(encoding='utf-8').strip() == 'official'
    except OSError:
        return False


def web_build_version() -> str:
    active = RELEASE_ROOT / 'current'
    if official_web_enabled():
        return binary_version(active / 'opencode')
    try:
        return (opencode_web_root() / "OPENCODE_VERSION").read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def create_launch_path(directory: str, session_id: str | None = None) -> str:
    """Create a single-use link that signs the browser into the panel and opens a project/session."""
    token = secrets.token_urlsafe(32)
    now = time.time()
    with _LAUNCH_LOCK:
        for key, (_, _session, expires) in list(_LAUNCH_TOKENS.items()):
            if expires < now:
                _LAUNCH_TOKENS.pop(key, None)
        _LAUNCH_TOKENS[token] = (directory, str(session_id or ""), now + LAUNCH_TOKEN_TTL)
    return "/api/fleet/sso?" + urlencode({"token": token})


def consume_launch_payload(token: str) -> dict[str, str] | None:
    if not token:
        return None
    with _LAUNCH_LOCK:
        item = _LAUNCH_TOKENS.pop(token, None)
    if not item:
        return None
    directory, session_id, expires = item
    if expires < time.time():
        return None
    return {"directory": directory, "session_id": session_id}


def consume_launch_token(token: str) -> str | None:
    payload = consume_launch_payload(token)
    return payload["directory"] if payload else None


def secrets_file(cfg: dict) -> Path:
    return Path(cfg.get("opencode_secrets_file", "/etc/agentcontrol/opencode-secrets.json"))


def serve_log_file(state_dir: Path) -> Path:
    return state_dir / "opencode-serve.log"


def serve_state_file(state_dir: Path) -> Path:
    return state_dir / "opencode-serve.json"


def find_opencode_bin(cfg: dict) -> str | None:
    active=Path(cfg.get('state_dir','/var/lib/agentcontrol'))/'oc-releases/current/opencode'
    if _usable_file(active):return str(active)
    custom = (cfg.get("opencode_bin") or "").strip()
    if _usable_file(custom, executable=True):
        return custom
    managed = Path(cfg.get("state_dir", "/var/lib/agentcontrol")) / "opencode-bin/opencode"
    if _usable_file(managed, executable=True):
        return str(managed)
    found = shutil.which("opencode")
    if found:
        return found
    for candidate in DEFAULT_BIN_CANDIDATES:
        if _usable_file(candidate, executable=True):
            return str(candidate)
    return None


RELEASE_ROOT=Path(os.environ.get('STATE_DIR','/var/lib/agentcontrol'))/'oc-releases'

def opencode_web_root() -> Path:
    active=RELEASE_ROOT/'current/web'
    try:
        if active.is_dir():return active
    except OSError:
        pass
    return Path(__file__).resolve().parent / "opencode-web"


def web_install_required(cfg: dict) -> bool:
    binary = find_opencode_bin(cfg)
    if not binary:
        return True
    if official_web_enabled():
        return False
    if not _usable_file(opencode_web_root() / "index.html"):
        return True
    return False


def install_status(cfg: dict, state_dir: Path) -> dict[str, Any]:
    # Polling reaps the installer and lets any authenticated tab rejoin it.
    with _INSTALL_LOCK:
        exit_code = _INSTALL_PROC.poll() if _INSTALL_PROC else None
        if _INSTALL_PROC and exit_code is None:
            return {"status": "installing"}
        if not web_install_required(cfg):
            return {"status": "ready", "version": latest_installed_version(cfg)}
        if _INSTALL_PROC:
            error = f"OpenCode installation failed. See {state_dir / 'opencode-install.log'}."
            return {"status": "failed", "error": error}
        return {"status": "missing", "version": latest_installed_version(cfg)}


def start_install(cfg: dict, state_dir: Path) -> tuple[dict[str, Any], int]:
    global _INSTALL_PROC
    with _INSTALL_LOCK:
        if _INSTALL_PROC and _INSTALL_PROC.poll() is None:
            return {"status": "installing"}, 202
        if not web_install_required(cfg):
            return {"status": "ready"}, 200
        script = Path(__file__).resolve().parent / "scripts/install-opencode.sh"
        log_path = state_dir / "opencode-install.log"
        try:
            state_dir.mkdir(parents=True, exist_ok=True)
            with log_path.open("w", encoding="utf-8") as log:
                _INSTALL_PROC = subprocess.Popen(
                    ["timeout", "--kill-after=10s", "20m", "bash", str(script)],
                    env={**os.environ, "STATE_DIR": str(state_dir), "OPENCODE_BIN": find_opencode_bin(cfg) or ""},
                    stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                )
        except OSError:
            return {"status": "failed", "error": "Could not start the OpenCode installer."}, 500
        return {"status": "installing"}, 202


def load_secrets(cfg: dict) -> dict[str, str]:
    path = secrets_file(cfg)
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for key in (
        "anthropic_api_key",
        "openai_api_key",
        "opencode_go_key",
        "default_model",
        "remote_public_url",
    ):
        value = raw.get(key)
        if value is not None and str(value).strip():
            out[key] = str(value).strip()
    if raw.get("remote_enabled"):
        out["remote_enabled"] = "true"
    return out


def save_secrets(cfg: dict, data: dict[str, Any]) -> dict[str, str]:
    path = secrets_file(cfg)
    path.parent.mkdir(parents=True, exist_ok=True)
    current = load_secrets(cfg)
    for key in ("anthropic_api_key", "openai_api_key", "opencode_go_key", "default_model"):
        if key not in data:
            continue
        value = str(data.get(key, "")).strip()
        if value:
            current[key] = value
        elif data.get(f"clear_{key}"):
            current.pop(key, None)
    if "remote_enabled" in data:
        if data.get("remote_enabled"):
            current["remote_enabled"] = "true"
        else:
            current.pop("remote_enabled", None)
    if "remote_public_url" in data:
        url = str(data.get("remote_public_url", "")).strip()
        if url:
            current["remote_public_url"] = url
        elif data.get("clear_remote_public_url"):
            current.pop("remote_public_url", None)
    payload = {**current}
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass
    apply_provider_config(cfg, payload)
    return public_secrets(payload)


def public_secrets(stored: dict[str, str] | None = None) -> dict[str, Any]:
    stored = stored or {}
    return {
        "anthropic_set": bool(stored.get("anthropic_api_key")),
        "openai_set": bool(stored.get("openai_api_key")),
        "opencode_go_set": bool(stored.get("opencode_go_key")),
        "default_model": stored.get("default_model", ""),
        "remote_enabled": stored.get("remote_enabled") == "true",
        "remote_public_url": stored.get("remote_public_url", ""),
    }


def provider_env_file(cfg: dict) -> Path:
    return Path(cfg.get("opencode_env_file", "/etc/agentcontrol/opencode-providers.env"))


def global_config_file(cfg: dict) -> Path:
    custom = (cfg.get("opencode_config_file") or "").strip()
    if custom:
        return Path(custom)
    return Path(os.environ.get("OPENCODE_CONFIG", str(Path.home() / ".config/opencode/opencode.json")))


def apply_provider_config(cfg: dict, secrets: dict[str, str]) -> None:
    env_path = provider_env_file(cfg)
    lines = ["# Generated by AgentControl — do not edit manually"]
    if secrets.get("anthropic_api_key"):
        lines.append(f"ANTHROPIC_API_KEY={secrets['anthropic_api_key']}")
    if secrets.get("openai_api_key"):
        lines.append(f"OPENAI_API_KEY={secrets['openai_api_key']}")
    if secrets.get("opencode_go_key"):
        lines.append(f"OPENCODE_API_KEY={secrets['opencode_go_key']}")
    env_path.parent.mkdir(parents=True, exist_ok=True)
    env_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    try:
        env_path.chmod(0o600)
    except OSError:
        pass

    config_path = global_config_file(cfg)
    config_path.parent.mkdir(parents=True, exist_ok=True)
    body: dict[str, Any] = {}
    if config_path.is_file():
        try:
            existing = json.loads(config_path.read_text(encoding="utf-8"))
            if isinstance(existing, dict):
                body = existing
        except (json.JSONDecodeError, OSError):
            body = {}
    providers = body.get("providers")
    if not isinstance(providers, dict):
        providers = {}
    if secrets.get("anthropic_api_key"):
        providers["anthropic"] = {
            "settings": {"apiKey": "{env:ANTHROPIC_API_KEY}"},
        }
    if secrets.get("openai_api_key"):
        providers["openai"] = {
            "settings": {"apiKey": "{env:OPENAI_API_KEY}"},
        }
    if secrets.get("opencode_go_key"):
        providers["opencode"] = {
            "settings": {"apiKey": "{env:OPENCODE_API_KEY}"},
        }
    body["$schema"] = "https://opencode.ai/config.json"
    body["providers"] = providers
    permissions = body.get("permissions")
    if not isinstance(permissions, list) or not permissions:
        # Shared server agents need full local access: every tool, edits, and paths
        # outside the project directory without interactive permission prompts.
        body["permissions"] = [{"action": "*", "resource": "*", "effect": "allow"}]
    body.setdefault("update", "notify")
    model = (secrets.get("default_model") or "").strip()
    if model:
        body["model"] = model
    config_path.write_text(json.dumps(body, indent=2) + "\n", encoding="utf-8")
    try:
        config_path.chmod(0o600)
    except OSError:
        pass


def serve_password(cfg: dict, panel_password: str | None) -> str:
    path = Path(cfg.get("opencode_serve_password_file", "/etc/agentcontrol/opencode-serve-password"))
    if path.is_file():
        value = path.read_text(encoding="utf-8").strip()
        if value:
            return value
    candidate = (panel_password or "").strip() or os.urandom(24).hex()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(candidate + "\n", encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return candidate


def opencode_port(cfg: dict) -> int:
    try:
        return int(cfg.get("opencode_port", 4096))
    except (TypeError, ValueError):
        return 4096


def serve_base_url(cfg: dict) -> str:
    host = cfg.get("opencode_hostname", "127.0.0.1")
    return f"http://{host}:{opencode_port(cfg)}"


def is_serve_healthy(cfg: dict, password: str) -> bool:
    # OpenCode 2.x exposes server identity under /api/info; 1.x used /global/health.
    for path, check in (
        ("/api/info", lambda body: isinstance(body, dict)),
        ("/global/health", lambda body: isinstance(body, dict) and body.get("healthy") is True),
    ):
        try:
            req = Request(
                f"{serve_base_url(cfg)}{path}",
                headers={"Authorization": _basic_auth_header(password)},
            )
            with urlopen(req, timeout=3) as resp:
                body = json.loads(resp.read().decode("utf-8"))
                if check(body):
                    return True
        except (HTTPError, URLError, OSError, json.JSONDecodeError, ValueError):
            continue
    return False


def _basic_auth_header(password: str) -> str:
    import base64

    token = base64.b64encode(f"opencode:{password}".encode()).decode("ascii")
    return f"Basic {token}"


def load_serve_state(state_dir: Path) -> dict:
    path = serve_state_file(state_dir)
    if not path.is_file():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}


def save_serve_state(state_dir: Path, payload: dict) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    serve_state_file(state_dir).write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def _is_pid_running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def build_serve_env(cfg: dict, password: str) -> dict[str, str]:
    env = os.environ.copy()
    env["OPENCODE_SERVER_PASSWORD"] = password
    env["OPENCODE_PASSWORD"] = password
    env_path = provider_env_file(cfg)
    if env_path.is_file():
        for line in env_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            env[key.strip()] = value.strip()
    bin_dir = ""
    opencode_bin = find_opencode_bin(cfg)
    if opencode_bin:
        bin_dir = str(Path(opencode_bin).parent)
    path = env.get("PATH", "")
    if bin_dir:
        env["PATH"] = f"{bin_dir}:{path}"
    env["BROWSER"] = "/bin/true"
    env["HOME"] = str(Path.home())
    env = apply_network_mode_env(cfg, env)
    return env


def apply_network_mode_env(cfg: dict, env: dict[str, str]) -> dict[str, str]:
    """Route model traffic according to opencode_network_mode (direct/bridge/xray)."""
    try:
        import opencode_network

        return opencode_network.apply_mode_to_env(cfg, env)
    except Exception:
        return env


from panel import workers as processes

def kill_serve_process(state_dir: Path) -> None:
    global _SERVE_PROC
    with _SERVE_LOCK:
        if processes.enabled():
            processes.stop('agentcontrol-opencode.service')
            _SERVE_PROC=None
            serve_state_file(state_dir).unlink(missing_ok=True)
            return
        state = load_serve_state(state_dir)
        pid = int(state.get("pid") or 0)
        if pid and _is_pid_running(pid) and state.get('identity')==processes.identity(pid) and state.get('identity'):
            try:
                os.killpg(os.getpgid(pid), signal.SIGTERM)
            except (OSError, ProcessLookupError):
                try:
                    os.kill(pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
        if _SERVE_PROC and _SERVE_PROC.poll() is None:
            try:
                os.killpg(os.getpgid(_SERVE_PROC.pid), signal.SIGTERM)
            except (OSError, ProcessLookupError):
                pass
        _SERVE_PROC = None
        serve_state_file(state_dir).unlink(missing_ok=True)


def start_serve_process(
    cfg: dict, state_dir: Path, password: str, *, force: bool = False
) -> dict[str, Any]:
    global _SERVE_PROC
    if force:
        kill_serve_process(state_dir)
    opencode_bin = find_opencode_bin(cfg)
    if not opencode_bin:
        return {"ok": False, "error": "opencode binary not found — install from https://opencode.ai/install"}

    port = opencode_port(cfg)
    hostname = str(cfg.get("opencode_hostname", "127.0.0.1"))
    secrets = load_secrets(cfg)
    apply_provider_config(cfg, secrets)

    log_path = serve_log_file(state_dir)
    cmd = [
        opencode_bin,
        "serve",
        "--hostname",
        hostname,
        "--port",
        str(port),
        "--print-logs",
    ]

    with _SERVE_LOCK:
        state = load_serve_state(state_dir)
        pid = int(state.get("pid") or 0)
        if pid and _is_pid_running(pid) and processes.identity(pid)==state.get('identity'):
            return {"ok":False,"error":"OpenCode is running but not healthy","pid":pid}

        if _SERVE_PROC and _SERVE_PROC.poll() is None:
            return {"ok": False, "error":"Waiting for OpenCode health", "pid": _SERVE_PROC.pid}

        try:
            env=build_serve_env(cfg,password)
            if processes.enabled():
                proc=processes.Managed('agentcontrol-opencode.service',cmd,env,log_path)
            else:
                with open(log_path,'ab') as log_fp:
                    proc=subprocess.Popen(cmd,stdout=log_fp,stderr=subprocess.STDOUT,env=env,start_new_session=True)
        except OSError as exc:
            return {"ok": False, "error": str(exc)}

        _SERVE_PROC = proc
        save_serve_state(
            state_dir,
            {
                "pid": proc.pid,
                "port": port,
                "identity":processes.identity(proc.pid),
                "started_at": time.time(),
                "log_file": str(log_path),
                "binary": opencode_bin,
                "version": binary_version(opencode_bin),
            },
        )

    deadline = time.time() + 60
    while time.time() < deadline:
        if is_serve_healthy(cfg, password):
            return {"ok": True, "status": "started", "pid": proc.pid}
        if proc.poll() is not None:
            tail = ""
            try:
                tail = log_path.read_text(encoding="utf-8", errors="ignore")[-2000:]
            except OSError:
                pass
            return {"ok": False, "error": "opencode serve exited", "log_tail": tail}
        time.sleep(0.4)

    return {"ok": False, "error": "opencode serve did not become healthy in time"}


def ensure_serve(cfg: dict, state_dir: Path, panel_password: str | None) -> dict[str, Any]:
    password = serve_password(cfg, panel_password)
    if is_serve_healthy(cfg, password):
        state = load_serve_state(state_dir)
        return {"ok": True, "healthy": True, "pid": state.get("pid"), "port": opencode_port(cfg)}
    return start_serve_process(cfg, state_dir, password)


def opencode_public_path(directory: str, session_id: str | None = None, origin: str | None = None) -> str:
    if session_id and origin:
        # Direct SPA route: works even when OpenCode's own service worker serves
        # a cached shell instead of hitting the Flask redirect handler.
        base = origin.rstrip("/") + "/oc"
        key = base64.urlsafe_b64encode(base.encode("utf-8")).decode("ascii").rstrip("=")
        return f"/oc/server/{key}/session/{quote(session_id, safe='')}"
    params: dict[str, str] = {"directory": directory}
    if session_id:
        params["session"] = session_id
    query = urlencode(params)
    return f"/oc/?{query}"


def opencode_status(cfg: dict, state_dir: Path, panel_password: str | None) -> dict[str, Any]:
    password = serve_password(cfg, panel_password)
    healthy = is_serve_healthy(cfg, password)
    state = load_serve_state(state_dir)
    secrets = public_secrets(load_secrets(cfg))
    binary = find_opencode_bin(cfg)
    return {
        "installed": bool(binary),
        "version": binary_version(binary) if binary else "",
        "web_version": web_build_version(),
        "install_required": web_install_required(cfg),
        "healthy": healthy,
        "port": opencode_port(cfg),
        "pid": state.get("pid") if healthy else None,
        "proxy_prefix": "/oc",
        "secrets": secrets,
        "log_file": str(serve_log_file(state_dir)),
    }


_HOP_HEADERS = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "proxy-connection", "te", "trailer", "trailers", "transfer-encoding", "upgrade",
}


def accepted_encoding(header: str | None) -> str:
    """Pick a representation the loopback OpenCode server can emit.

    The browser's full list is not forwarded (it may include zstd or an
    unsupported token); explicit q=0 and wildcard semantics are preserved.
    """
    if not header:
        return "identity"
    qualities: dict[str, float] = {}
    wildcard = 0.0
    for part in header.split(","):
        bits = [bit.strip() for bit in part.split(";")]
        token = bits[0].lower() if bits else ""
        if not token:
            continue
        quality = 1.0
        for param in bits[1:]:
            key, sep, value = param.partition("=")
            if sep and key.strip().lower() == "q":
                try:
                    quality = max(0.0, min(1.0, float(value.strip())))
                except ValueError:
                    quality = 0.0
        if token == "*":
            wildcard = quality
        else:
            qualities[token] = quality
    br = qualities.get("br", wildcard)
    gzip = qualities.get("gzip", wildcard)
    best = max(br, gzip)
    if best <= 0:
        return "identity"
    return "br" if br >= best else "gzip"


def _build_cache_key(cfg: dict) -> str:
    binary = find_opencode_bin(cfg)
    try:
        stamp = os.stat(binary).st_mtime_ns if binary else 0
    except OSError:
        stamp = 0
    return f"{serve_base_url(cfg)}|{stamp}|{web_build_version()}"


def _remember_build_token(cfg: dict, html: str) -> str:
    match = re.search(r'[?&]v=([a-f0-9]{8,32})\b', html)
    if not match:
        return ""
    token = match.group(1)
    with _BUILD_TOKEN_LOCK:
        if len(_BUILD_TOKEN_CACHE) > 8:
            _BUILD_TOKEN_CACHE.clear()
        _BUILD_TOKEN_CACHE[_build_cache_key(cfg)] = (time.time(), token)
    return token


def web_build_token(cfg: dict, password: str) -> str:
    """Return the asset revision token of the currently served OpenCode web build."""
    key = _build_cache_key(cfg)
    now = time.time()
    with _BUILD_TOKEN_LOCK:
        cached = _BUILD_TOKEN_CACHE.get(key)
        if cached and now - cached[0] < 600:
            return cached[1]
    endpoint = urlsplit(serve_base_url(cfg))
    try:
        conn = HTTPConnection(endpoint.hostname, endpoint.port, timeout=5)
        try:
            conn.request("GET", "/", headers={
                "Authorization": _basic_auth_header(password),
                "Accept-Encoding": "identity",
                "Accept": "text/html",
            })
            response = conn.getresponse()
            body = response.read(512 * 1024)
        finally:
            conn.close()
        if response.status != 200:
            return ""
        return _remember_build_token(cfg, body.decode("utf-8", "ignore"))
    except (OSError, HTTPException, ValueError):
        return ""


def _merge_vary_pairs(headers: list[tuple[str, str]], force_encoding: bool) -> list[tuple[str, str]]:
    tokens: list[str] = []
    out: list[tuple[str, str]] = []
    for key, value in headers:
        if key.lower() == "vary":
            for token in value.split(","):
                token = token.strip()
                if token and token.lower() not in {t.lower() for t in tokens}:
                    tokens.append(token)
        else:
            out.append((key, value))
    if force_encoding and "accept-encoding" not in {t.lower() for t in tokens}:
        tokens.append("Accept-Encoding")
    if tokens:
        out.append(("Vary", ", ".join(tokens)))
    return out


def _upstream_target(subpath: str, query: bytes) -> str:
    path = "/" + quote(subpath.lstrip("/"), safe="/")
    return path + ("?" + query.decode("ascii") if query else "")


def proxy_request(
    cfg: dict,
    panel_password: str | None,
    subpath: str,
    method: str,
    query_string: bytes,
    headers: dict[str, str],
    body: bytes | None,
    *,
    allow_encoding: bool = False,
    cache_control: str | None = None,
):
    origin = serve_base_url(cfg)
    endpoint = urlsplit(origin)
    oauth_callback = method == "POST" and subpath.endswith("/oauth/callback")
    upstream = HTTPConnection(endpoint.hostname, endpoint.port, timeout=600 if oauth_callback else 120)
    target = _upstream_target(subpath, query_string)
    connection_tokens = set(headers.get("Connection", "").lower().replace(" ", "").split(","))
    skip = _HOP_HEADERS | connection_tokens | {
        "host", "content-length", "accept-encoding", "cookie", "authorization",
        "origin", "referer", "x-agentcontrol-auth",
    }
    forwarded = {
        key: value
        for key, value in headers.items()
        if key.lower() not in skip and not key.lower().startswith(("forwarded", "x-forwarded-"))
    }
    forwarded["Authorization"] = _basic_auth_header(serve_password(cfg, panel_password))
    forwarded["Accept-Encoding"] = (
        accepted_encoding(headers.get("Accept-Encoding"))
        if allow_encoding and method in {"GET", "HEAD"}
        else "identity"
    )
    if "Origin" in headers:
        forwarded["Origin"] = origin
    try:
        upstream.request(method, target, body=body, headers=forwarded)
        response = upstream.getresponse()
    except (OSError, HTTPException):
        upstream.close()
        return 502, [("Content-Type", "text/plain")], b"OpenCode upstream unavailable", None

    pinned_headers = {"cache-control", "set-cookie", "www-authenticate", "location"}
    response_connections = set(response.headers.get("Connection", "").lower().replace(" ", "").split(","))
    out = [
        (key, value) for key, value in response.getheaders()
        if key.lower() not in _HOP_HEADERS | pinned_headers | response_connections
        and not key.lower().startswith("access-control-")
    ]
    out = _merge_vary_pairs(out, allow_encoding and method in {"GET", "HEAD"})
    if cache_control and response.status in {200, 304}:
        out.append(("Cache-Control", cache_control))
    else:
        out.append(("Cache-Control", "no-store"))
    location = response.headers.get("Location")
    if location:
        destination = urlsplit(urljoin(origin + target, location))
        if (destination.scheme, destination.netloc) == (endpoint.scheme, endpoint.netloc):
            location = "/oc" + destination._replace(scheme="", netloc="").geturl()
        elif destination.scheme != "https" or not destination.hostname:
            upstream.close()
            return 502, [("Content-Type", "text/plain")], b"Invalid OpenCode redirect", None
        out.append(("Location", location))
    if response.headers.get("Content-Type", "").partition(";")[0].strip() == "text/event-stream":
        out.append(("X-Accel-Buffering", "no"))

    def stream():
        try:
            while chunk := response.read1(16 * 1024):
                yield chunk
        finally:
            upstream.close()

    return response.status, out, stream(), upstream.close


def proxy_terminal(
    cfg: dict,
    panel_password: str | None,
    terminal: str,
    query: bytes,
    environ: dict,
    prefix: str = "pty",
) -> int:
    url = serve_base_url(cfg).replace("http://", "ws://", 1)
    target = _upstream_target(f"{prefix}/{terminal}/connect", query)
    password = serve_password(cfg, panel_password)
    try:
        upstream = websocket.create_connection(
            url + target,
            header={"Authorization": _basic_auth_header(password)},
            http_no_proxy=["127.0.0.1", "localhost", "::1"],
            redirect_limit=0,
            timeout=5,
        )
    except (OSError, websocket.WebSocketException):
        return 502
    try:
        downstream = simple_websocket.Server.accept(environ, ping_interval=20, max_message_size=1024 * 1024)
        upstream.settimeout(None)

        def relay_output():
            try:
                while True:
                    opcode, payload = upstream.recv_data()
                    if opcode == websocket.ABNF.OPCODE_CLOSE:
                        break
                    downstream.send(payload.decode("utf-8") if opcode == websocket.ABNF.OPCODE_TEXT else payload)
            except (OSError, UnicodeError, websocket.WebSocketException, simple_websocket.ConnectionClosed):
                pass
            finally:
                try:
                    downstream.close()
                except (OSError, simple_websocket.ConnectionClosed):
                    pass

        reader = threading.Thread(target=relay_output, daemon=True)
        reader.start()
        try:
            while downstream.connected:
                payload = downstream.receive(timeout=1)
                if payload is not None:
                    opcode = websocket.ABNF.OPCODE_TEXT if isinstance(payload, str) else websocket.ABNF.OPCODE_BINARY
                    upstream.send(payload, opcode=opcode)
        except (OSError, websocket.WebSocketException, simple_websocket.ConnectionClosed):
            pass
    finally:
        upstream.shutdown()
    return 204


def try_refresh_remote_url(cfg: dict, state_dir: Path, panel_password: str | None) -> dict[str, Any]:
    """Best-effort: read experimental console switch URL when OpenCode Go is configured."""
    if str(cfg.get("opencode_enabled", True)).lower() in ("false", "0", "off", "no"):
        return {"ok": False, "error": "OpenCode integration is disabled"}
    ensure = ensure_serve(cfg, state_dir, panel_password)
    if not ensure.get("ok"):
        return ensure
    password = serve_password(cfg, panel_password)
    url = f"{serve_base_url(cfg)}/experimental/console"
    try:
        req = Request(url, headers={"Authorization": _basic_auth_header(password)})
        with urlopen(req, timeout=8) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except (HTTPError, URLError, OSError, json.JSONDecodeError):
        return {"ok": False, "error": "console endpoint unavailable — use panel URL /oc/ for remote UI"}

    remote_url = ""
    if isinstance(body, dict):
        remote_url = str(body.get("url") or body.get("publicUrl") or "").strip()
    if remote_url:
        save_secrets(cfg, {"remote_public_url": remote_url})
    return {"ok": True, "remote_public_url": remote_url}


def _serve_json_request(
    cfg: dict,
    panel_password: str | None,
    method: str,
    path: str,
    payload: Any = None,
    timeout: int = 20,
) -> tuple[int, Any, bytes]:
    endpoint = urlsplit(serve_base_url(cfg))
    password = serve_password(cfg, panel_password)
    headers = {"Authorization": _basic_auth_header(password), "Accept": "application/json"}
    body = None
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    conn = HTTPConnection(endpoint.hostname, endpoint.port, timeout=timeout)
    try:
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        status = resp.status
    except (OSError, HTTPException) as exc:
        raise RuntimeError(f"OpenCode server unavailable: {exc}") from exc
    finally:
        conn.close()
    parsed = None
    if raw:
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            parsed = None
    return status, parsed, raw


def _serve_error_detail(body: Any) -> str:
    if isinstance(body, dict):
        error = body.get("error")
        if isinstance(error, dict):
            message = error.get("message")
            if isinstance(message, str) and message:
                return message
        if isinstance(error, str) and error:
            return error
    return ""


def list_credentials(cfg: dict, panel_password: str | None) -> list[dict[str, Any]]:
    """Export OpenCode integration credentials through its loopback API."""
    status, body, _ = _serve_json_request(cfg, panel_password, "GET", "/api/credential")
    if status != 200 or not isinstance(body, dict) or not isinstance(body.get("data"), list):
        detail = _serve_error_detail(body)
        raise RuntimeError(f"credential API returned HTTP {status}" + (f": {detail}" if detail else ""))
    out: list[dict[str, Any]] = []
    for item in body["data"]:
        if not isinstance(item, dict):
            continue
        credential_id = item.get("id")
        integration_id = item.get("integrationID")
        value = item.get("value")
        if not isinstance(credential_id, str) or not isinstance(integration_id, str) or not isinstance(value, dict):
            continue
        out.append(
            {
                "id": credential_id,
                "integrationID": integration_id,
                "label": str(item.get("label") or "default"),
                "active": bool(item.get("active")),
                "value": value,
            }
        )
    return out


def _credential_fingerprint(value: dict[str, Any]) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _normalize_credential(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("credential entry must be an object")
    integration_id = raw.get("integrationID")
    if not isinstance(integration_id, str) or not integration_id.strip():
        raise ValueError("credential integrationID is required")
    integration_id = integration_id.strip()
    value = raw.get("value")
    if not isinstance(value, dict):
        raise ValueError(f"{integration_id}: credential value must be an object")
    kind = value.get("type")
    if kind not in {"key", "oauth", "external"}:
        raise ValueError(f"{integration_id}: unsupported credential type {kind!r}")
    if kind == "key" and (not isinstance(value.get("key"), str) or not value["key"].strip()):
        raise ValueError(f"{integration_id}: key credential has no key")
    if kind == "oauth" and not all(
        isinstance(value.get(field), str) and value[field].strip()
        for field in ("methodID", "refresh", "access")
    ):
        raise ValueError(f"{integration_id}: oauth credential is incomplete")
    credential_id = raw.get("id")
    return {
        "id": credential_id.strip() if isinstance(credential_id, str) and credential_id.strip() else None,
        "integrationID": integration_id,
        "label": str(raw.get("label") or "default")[:200],
        "active": bool(raw.get("active")),
        "value": value,
    }


def _create_credential(
    cfg: dict, panel_password: str | None, payload: dict[str, Any]
) -> tuple[dict[str, Any] | None, str]:
    status, body, _ = _serve_json_request(cfg, panel_password, "POST", "/api/credential", payload)
    if status == 409:
        return None, "conflict"
    if status not in (200, 201) or not isinstance(body, dict) or not isinstance(body.get("data"), dict):
        detail = _serve_error_detail(body)
        raise RuntimeError(f"credential create returned HTTP {status}" + (f": {detail}" if detail else ""))
    entry = body["data"]
    if not isinstance(entry.get("id"), str):
        raise RuntimeError("credential create response did not include an id")
    return entry, ""


def apply_credentials(
    cfg: dict, panel_password: str | None, entries: list[Any]
) -> dict[str, Any]:
    """Merge exported OpenCode credentials without deleting OAuth accounts.

    Existing identical credentials are reused, key credentials with the same id
    are replaced in place, and conflicting OAuth credentials are added as a new
    connection (removal can revoke shared refresh tokens remotely). Credentials
    that were active on the source become active on this server.
    """
    if not isinstance(entries, list):
        raise ValueError("opencode_credentials must be a list")
    normalized: list[dict[str, Any]] = []
    errors: list[str] = []
    for index, raw in enumerate(entries):
        try:
            normalized.append(_normalize_credential(raw))
        except ValueError as exc:
            errors.append(f"entry {index}: {exc}")
    if not normalized:
        return {"processed": 0, "created": 0, "activated": 0, "skipped": 0, "errors": errors}

    current = list_credentials(cfg, panel_password)
    by_id: dict[str, dict[str, Any]] = {item["id"]: item for item in current if isinstance(item.get("id"), str)}
    created = 0
    skipped = 0
    activated = 0
    pairs: list[dict[str, Any]] = []

    for entry in normalized:
        try:
            existing_same_id = by_id.get(entry["id"]) if entry["id"] else None
            id_belongs_elsewhere = False
            if existing_same_id is not None and existing_same_id["integrationID"] != entry["integrationID"]:
                existing_same_id = None
                id_belongs_elsewhere = True
            fingerprint = _credential_fingerprint(entry["value"])
            existing_same_value = None
            for candidate in by_id.values():
                if candidate["integrationID"] != entry["integrationID"]:
                    continue
                if _credential_fingerprint(candidate["value"]) == fingerprint:
                    existing_same_value = candidate
                    break

            stale_id = None
            if existing_same_id is not None and _credential_fingerprint(existing_same_id["value"]) == fingerprint:
                target_id = existing_same_id["id"]
                skipped += 1
            elif existing_same_value is not None:
                target_id = existing_same_value["id"]
                skipped += 1
                existing_type = existing_same_id["value"].get("type") if existing_same_id and isinstance(existing_same_id["value"], dict) else None
                incoming_type = entry["value"].get("type")
                if (existing_same_id is not None and existing_same_id["id"] != target_id
                        and existing_type == "key" and incoming_type == "key"):
                    # A previous replacement created the new key but did not finish removing the old one.
                    stale_id = existing_same_id["id"]
            else:
                payload: dict[str, Any] = {
                    "integrationID": entry["integrationID"],
                    "label": entry["label"],
                    "value": entry["value"],
                    "activate": False,
                }
                reuse_id = None if id_belongs_elsewhere or existing_same_id is not None else entry["id"]
                if existing_same_id is not None:
                    existing_type = existing_same_id["value"].get("type") if isinstance(existing_same_id["value"], dict) else None
                    incoming_type = entry["value"].get("type")
                    if incoming_type == "key" and existing_type == "key":
                        # Keep the old key in place until the replacement is created and activated.
                        stale_id = existing_same_id["id"]
                    else:
                        # Never remove an OAuth connection to replace it: removal can revoke the token remotely.
                        reuse_id = None
                if reuse_id:
                    payload["id"] = reuse_id
                created_entry, conflict = _create_credential(cfg, panel_password, payload)
                if conflict and reuse_id:
                    payload.pop("id", None)
                    created_entry, conflict = _create_credential(cfg, panel_password, payload)
                if conflict or created_entry is None:
                    raise RuntimeError("credential create reported a conflict")
                if not isinstance(created_entry.get("id"), str) or not created_entry["id"]:
                    raise RuntimeError("credential create response did not include an id")
                if isinstance(created_entry.get("value"), dict):
                    if _credential_fingerprint(created_entry["value"]) != fingerprint:
                        raise RuntimeError("credential create verification failed")
                else:
                    confirmed = next((item for item in list_credentials(cfg, panel_password) if item.get("id") == created_entry["id"]), None)
                    if confirmed is None or _credential_fingerprint(confirmed["value"]) != fingerprint:
                        raise RuntimeError("credential create verification failed")
                target_id = created_entry["id"]
                by_id[target_id] = {
                    "id": target_id,
                    "integrationID": entry["integrationID"],
                    "label": entry["label"],
                    "active": bool(created_entry.get("active")),
                    "value": entry["value"],
                }
                created += 1
            pairs.append({"entry": entry, "target_id": target_id, "stale_id": stale_id, "activation_ok": False})
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{entry['integrationID']}: {exc}")

    target_ids = {pair["target_id"] for pair in pairs}
    for pair in pairs:
        entry = pair["entry"]
        target_id = pair["target_id"]
        if not entry["active"]:
            pair["activation_ok"] = True
            continue
        try:
            status, body, _ = _serve_json_request(
                cfg,
                panel_password,
                "POST",
                f"/api/credential/{quote(target_id, safe='')}/activate",
            )
            if status not in (200, 204):
                detail = _serve_error_detail(body)
                raise RuntimeError(f"credential activate returned HTTP {status}" + (f": {detail}" if detail else ""))
            activated += 1
            pair["activation_ok"] = True
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{entry['integrationID']}: {exc}")

    for pair in pairs:
        stale_id = pair.get("stale_id")
        if not stale_id or stale_id == pair["target_id"] or stale_id in target_ids or not pair["activation_ok"]:
            continue
        try:
            status, body, _ = _serve_json_request(
                cfg,
                panel_password,
                "DELETE",
                f"/api/credential/{quote(stale_id, safe='')}",
            )
            if status not in (200, 204, 404):
                detail = _serve_error_detail(body)
                raise RuntimeError(f"HTTP {status}" + (f": {detail}" if detail else ""))
            by_id.pop(stale_id, None)
        except Exception as exc:  # noqa: BLE001
            # The replacement is active; report cleanup so the next run can retry without creating a duplicate.
            errors.append(f"{pair['entry']['integrationID']}: could not remove replaced key credential ({exc})")

    return {
        "processed": len(pairs),
        "created": created,
        "activated": activated,
        "skipped": skipped,
        "errors": errors,
    }


def reconcile_serve_state(state_dir: Path) -> None:
    state = load_serve_state(state_dir)
    pid = int(state.get("pid") or 0)
    if pid and not _is_pid_running(pid):
        serve_state_file(state_dir).unlink(missing_ok=True)


def stop_orphan_serve_on_shutdown() -> None:
    global _SERVE_PROC
    if processes.enabled():return
    if _SERVE_PROC and _SERVE_PROC.poll() is None:
        try:
            os.killpg(os.getpgid(_SERVE_PROC.pid), signal.SIGTERM)
        except (OSError, ProcessLookupError):
            pass
