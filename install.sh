#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/agentcontrol}"
CONFIG_DIR="${CONFIG_DIR:-/etc/agentcontrol}"
STATE_DIR="${STATE_DIR:-/var/lib/agentcontrol}"
REPO_URL="${AGENTCONTROL_REPO:-https://github.com/EmRa228/agentcontrol.git}"

export PATH="/root/.local/bin:/usr/local/bin:${PATH:-/usr/bin:/bin}"

log() { echo "==> $*"; }

caddy_configured() {
  local cfg="${CONFIG_DIR}/config.yaml"
  [[ -f "${cfg}" ]] || return 1
  grep -qE '^internal_port:[[:space:]]*[1-9][0-9]*' "${cfg}" || return 1
}

need_root() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    echo "Run as root: sudo $0"
    exit 1
  fi
}

remove_legacy() {
  systemctl stop agentstart 2>/dev/null || true
  systemctl disable agentstart 2>/dev/null || true
  rm -f /etc/systemd/system/agentstart.service

  if [[ -d /etc/agentstart ]] && [[ ! -d "${CONFIG_DIR}" ]]; then
    log "Migrating /etc/agentstart → ${CONFIG_DIR}"
    cp -a /etc/agentstart "${CONFIG_DIR}"
  fi
  if [[ -d /var/lib/agentstart ]] && [[ ! -d "${STATE_DIR}" ]]; then
    log "Migrating /var/lib/agentstart → ${STATE_DIR}"
    cp -a /var/lib/agentstart "${STATE_DIR}"
  fi
  if [[ -d /opt/agentstart ]] && [[ "${INSTALL_DIR}" != "/opt/agentstart" ]]; then
    log "Removing legacy /opt/agentstart"
    rm -rf /opt/agentstart
  fi
  systemctl daemon-reload
}

install_packages() {
  if command -v python3 >/dev/null 2>&1 && command -v rsync >/dev/null 2>&1 \
     && command -v git >/dev/null 2>&1 && command -v curl >/dev/null 2>&1 \
     && python3 -c 'import venv, ensurepip' >/dev/null 2>&1; then
    return
  fi
  if command -v apt-get &>/dev/null; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq || log "apt-get update failed — continuing with installed packages"
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-venv rsync git curl ca-certificates || log "Package install failed — continuing with installed packages"
  fi
}

install_cursor_agent() {
  if command -v agent &>/dev/null; then
    log "agent CLI already installed: $(command -v agent)"
    return
  fi
  log "Installing Cursor agent CLI…"
  if ! curl -fsS https://cursor.com/install | bash; then
    log "Cursor agent CLI install failed — continuing without it"
  fi
  export PATH="/root/.local/bin:${PATH}"
}

git_fetch_timeout() {
  local dir="$1"
  local timeout_sec="${GIT_FETCH_TIMEOUT:-180}"
  local origin_url
  origin_url="$(git -C "${dir}" remote get-url origin 2>/dev/null || true)"
  case "${origin_url}" in
    git@github.com:*|ssh://git@github.com/*)
      log "Switching origin to HTTPS for ${dir}"
      git -C "${dir}" remote set-url origin "${REPO_URL}"
      ;;
  esac
  timeout "${timeout_sec}" git -C "${dir}" fetch origin main
}

ensure_repo() {
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

  if [[ "${SCRIPT_DIR}" == "${INSTALL_DIR}" ]] && [[ -d "${INSTALL_DIR}/.git" ]]; then
    log "Pulling latest code"
    git_fetch_timeout "${INSTALL_DIR}"
    git -C "${INSTALL_DIR}" reset --hard origin/main
  elif [[ ! -f "${INSTALL_DIR}/app.py" ]]; then
    if [[ -d "${INSTALL_DIR}/.git" ]]; then
      log "Updating ${INSTALL_DIR}"
      git_fetch_timeout "${INSTALL_DIR}"
      git -C "${INSTALL_DIR}" reset --hard origin/main
    else
      log "Cloning ${REPO_URL} → ${INSTALL_DIR}"
      mkdir -p "$(dirname "${INSTALL_DIR}")"
      git clone "${REPO_URL}" "${INSTALL_DIR}"
    fi
  fi

  if [[ "${SCRIPT_DIR}" != "${INSTALL_DIR}" ]] && [[ -f "${SCRIPT_DIR}/app.py" ]]; then
    mkdir -p "${INSTALL_DIR}"
    rsync -a --exclude venv --exclude .git "${SCRIPT_DIR}/" "${INSTALL_DIR}/"
  fi
}

setup_api_key() {
  mkdir -p "${CONFIG_DIR}"
  if [[ -n "${CURSOR_API_KEY:-}" ]]; then
    printf '%s' "${CURSOR_API_KEY}" > "${CONFIG_DIR}/api-key"
    chmod 600 "${CONFIG_DIR}/api-key"
    log "API key updated in ${CONFIG_DIR}/api-key"
    return
  fi
  if [[ -s "${CONFIG_DIR}/api-key" ]]; then
    log "Keeping existing API key: ${CONFIG_DIR}/api-key"
    return
  fi
  if [[ ! -t 0 ]]; then
    log "No API key yet — set later in the web UI or ${CONFIG_DIR}/api-key"
    return
  fi
  echo ""
  echo "Cursor personal API key (optional — can set in web UI on first visit)"
  echo "https://cursor.com/settings"
  read -rsp "Paste API key (Enter to skip): " key
  echo ""
  if [[ -z "${key}" ]]; then
    log "Skipping API key — configure in panel Settings on first visit"
    return
  fi
  printf '%s' "${key}" > "${CONFIG_DIR}/api-key"
  chmod 600 "${CONFIG_DIR}/api-key"
}

setup_panel_password() {
  AUTH_FILE="${CONFIG_DIR}/auth-password"
  mkdir -p "${CONFIG_DIR}"
  if [[ -n "${PANEL_PASSWORD:-}" ]]; then
    if [[ -x "${INSTALL_DIR}/venv/bin/python" ]]; then
      PANEL_PASSWORD="${PANEL_PASSWORD}" CONFIG_DIR="${CONFIG_DIR}" INSTALL_DIR="${INSTALL_DIR}" \
        "${INSTALL_DIR}/venv/bin/python" - <<'PY' || printf '%s' "${PANEL_PASSWORD}" > "${AUTH_FILE}"
import os
from pathlib import Path
import sys
sys.path.insert(0, os.environ.get("INSTALL_DIR", "/opt/agentcontrol"))
from panel.security import write_password_file
write_password_file(Path(os.environ["CONFIG_DIR"]) / "auth-password", os.environ["PANEL_PASSWORD"])
PY
    else
      printf '%s' "${PANEL_PASSWORD}" > "${AUTH_FILE}"
    fi
    chmod 600 "${AUTH_FILE}"
    log "Panel password updated in ${AUTH_FILE}"
    return
  fi
  if [[ -s "${AUTH_FILE}" ]]; then
    log "Keeping existing panel password: ${AUTH_FILE}"
    return
  fi
  log "Panel password not set — configure it in the web UI on first visit"
}

install_app() {
  log "Installing agentcontrol to ${INSTALL_DIR}"

  if [[ ! -d "${INSTALL_DIR}/venv" ]]; then
    python3 -m venv "${INSTALL_DIR}/venv"
  fi
  "${INSTALL_DIR}/venv/bin/pip" install --upgrade pip -q || log "pip self-upgrade failed — continuing"
  if ! timeout 240 "${INSTALL_DIR}/venv/bin/pip" install -r "${INSTALL_DIR}/requirements.txt" -q; then
    log "pip install failed — retrying once"
    timeout 240 "${INSTALL_DIR}/venv/bin/pip" install -r "${INSTALL_DIR}/requirements.txt" -q || log "pip install failed — continuing"
  fi

  mkdir -p "${CONFIG_DIR}" "${STATE_DIR}"

  if [[ ! -f "${CONFIG_DIR}/config.yaml" ]]; then
    cp "${INSTALL_DIR}/config.example.yaml" "${CONFIG_DIR}/config.yaml"
  fi
  if [[ ! -f "${CONFIG_DIR}/notifications.yaml" && -f "${INSTALL_DIR}/notifications.example.yaml" ]]; then
    cp "${INSTALL_DIR}/notifications.example.yaml" "${CONFIG_DIR}/notifications.yaml"
    chmod 600 "${CONFIG_DIR}/notifications.yaml"
  fi
  ln -sf "${CONFIG_DIR}/config.yaml" "${INSTALL_DIR}/config.yaml"

  if [[ ! -s "${CONFIG_DIR}/setup-token" ]]; then
    python3 -c 'import secrets; print(secrets.token_urlsafe(24))' > "${CONFIG_DIR}/setup-token"
    chmod 600 "${CONFIG_DIR}/setup-token"
  fi

  AGENT_PATH="$(command -v agent 2>/dev/null || true)"
  if [[ -n "${AGENT_PATH}" ]] && [[ -f "${CONFIG_DIR}/config.yaml" ]]; then
    sed -i "s|^agent_bin:.*|agent_bin: ${AGENT_PATH}|" "${CONFIG_DIR}/config.yaml"
  fi

  cp "${INSTALL_DIR}/agentcontrol-oc-update.service" "${INSTALL_DIR}/agentcontrol-worker@.service" "${INSTALL_DIR}/agentcontrol-opencode.service" /etc/systemd/system/
  cp "${INSTALL_DIR}/agentcontrol.service" /etc/systemd/system/agentcontrol.service
  if [[ -f "${INSTALL_DIR}/agentcontrol-inbox.service" ]]; then
    sed -e "s|@INSTALL_DIR@|${INSTALL_DIR}|g" -e "s|@STATE_DIR@|${STATE_DIR}|g" \
      "${INSTALL_DIR}/agentcontrol-inbox.service" > /etc/systemd/system/agentcontrol-inbox.service
    chmod 0644 /etc/systemd/system/agentcontrol-inbox.service
  fi
  systemctl daemon-reload
  systemctl enable agentcontrol agentcontrol-oc-update.service
  if [[ -f /etc/systemd/system/agentcontrol-inbox.service ]]; then
    systemctl enable --now agentcontrol-inbox.service || log "Could not enable/start Agent Inbox watcher"
  fi

  # Move Flask behind the bundled Caddy before it restarts, so every install and
  # update gets HTTPS on the public port with the same layout. The updater
  # credential also lets the one-time isolation migration run automatically
  # (including when this script upgrades a legacy v1.18 panel).
  BOOTSTRAP_TARGET="$(git -C "${INSTALL_DIR}" rev-parse HEAD 2>/dev/null || true)"
  BOOTSTRAP_JOB="$(python3 -c 'import secrets; print(secrets.token_hex(16))' 2>/dev/null || true)"
  INSTALL_DIR="${INSTALL_DIR}" CONFIG_DIR="${CONFIG_DIR}" STATE_DIR="${STATE_DIR}" \
    CONFIG_FILE="${CONFIG_DIR}/config.yaml" \
    AC_TARGET="${BOOTSTRAP_TARGET}" AC_JOB_ID="${BOOTSTRAP_JOB}" \
    bash "${INSTALL_DIR}/scripts/enable-caddy.sh" || log "Could not enable the bundled Caddy layout"

  systemctl restart agentcontrol
  write_host_only_guard

  log "Installing/refreshing the bundled Caddy reverse proxy"
  INSTALL_DIR="${INSTALL_DIR}" CONFIG_DIR="${CONFIG_DIR}" STATE_DIR="${STATE_DIR}" \
    bash "${INSTALL_DIR}/scripts/install-caddy.sh" || log "Caddy setup failed — panel is on the internal port until this is fixed"
}

install_maintenance() {
  if [[ -f "${INSTALL_DIR}/agentcontrol-maintenance.service" ]]; then
    sed -e "s|@INSTALL_DIR@|${INSTALL_DIR}|g" \
        -e "s|@CONFIG_DIR@|${CONFIG_DIR}|g" \
        -e "s|@STATE_DIR@|${STATE_DIR}|g" \
        "${INSTALL_DIR}/agentcontrol-maintenance.service" > /etc/systemd/system/agentcontrol-maintenance.service
    cp "${INSTALL_DIR}/agentcontrol-maintenance.timer" /etc/systemd/system/agentcontrol-maintenance.timer
    systemctl daemon-reload
    systemctl enable --now agentcontrol-maintenance.timer >/dev/null 2>&1 || log "Could not enable the maintenance timer"
  fi
  if [[ -x "${INSTALL_DIR}/scripts/install-logrotate.sh" ]]; then
    STATE_DIR="${STATE_DIR}" bash "${INSTALL_DIR}/scripts/install-logrotate.sh" || log "logrotate setup failed"
  fi
  if [[ -x "${INSTALL_DIR}/scripts/install-fail2ban.sh" ]]; then
    CONFIG_FILE="${CONFIG_DIR}/config.yaml" STATE_DIR="${STATE_DIR}" \
      bash "${INSTALL_DIR}/scripts/install-fail2ban.sh" || log "fail2ban setup failed (panel lockout still applies)"
  fi
}

install_backup() {
  local py="${INSTALL_DIR}/venv/bin/python"
  [[ -x "${py}" ]] || py="$(command -v python3)"

  for unit in agentcontrol-backup.service agentcontrol-backup.timer \
              agentcontrol-backup-maintain.service agentcontrol-backup-maintain.timer \
              agentcontrol-backup-verify.service agentcontrol-backup-verify.timer; do
    sed -e "s|@INSTALL_DIR@|${INSTALL_DIR}|g" \
        -e "s|@STATE_DIR@|${STATE_DIR}|g" \
        "${INSTALL_DIR}/${unit}" > "/etc/systemd/system/${unit}"
  done

  # One-time migration from the legacy /opt/dockerbackup setup (restic repo,
  # AWS keys, retention) into the agentcontrol backup config. The importer
  # itself skips when a repository is already configured.
  local cfg="${CONFIG_DIR}/config.yaml"
  if [[ -f /opt/dockerbackup/.env && -f "${cfg}" ]]; then
    log "Importing legacy dockerbackup config (if not already imported)"
    CONFIG_FILE="${cfg}" STATE_DIR="${STATE_DIR}" "${py}" "${INSTALL_DIR}/scripts/backup.py" import-legacy || true
  fi

  systemctl daemon-reload
  CONFIG_FILE="${cfg}" STATE_DIR="${STATE_DIR}" "${py}" "${INSTALL_DIR}/scripts/backup.py" apply-schedule >/dev/null 2>&1 || log "Backup schedule refresh failed"

  # Backup is enabled by default once a repository is configured.
  if grep -qE '^backup:' "${cfg}" && grep -A2 '^backup:' "${cfg}" | grep -q 'enabled: false'; then
    log "Backup disabled in config — timers not started"
    systemctl disable --now agentcontrol-backup.timer agentcontrol-backup-maintain.timer agentcontrol-backup-verify.timer 2>/dev/null || true
  else
    systemctl enable --now agentcontrol-backup.timer >/dev/null 2>&1 || log "Could not enable the backup timer"
    systemctl enable --now agentcontrol-backup-maintain.timer >/dev/null 2>&1 || true
    systemctl enable --now agentcontrol-backup-verify.timer >/dev/null 2>&1 || true
  fi

  # Retire the legacy vps-backup timers once agentcontrol took over.
  if systemctl is-enabled vps-backup-daily.timer >/dev/null 2>&1; then
    log "Disabling legacy vps-backup timers (now handled by agentcontrol)"
    systemctl disable --now vps-backup-daily.timer vps-backup-maintain.timer vps-backup-verify.timer 2>/dev/null || true
  fi
}

write_host_only_guard() {
  mkdir -p "${CONFIG_DIR}"
  cat > "${CONFIG_DIR}/HOST_ONLY" <<EOF
# AgentControl must run on host systemd (${INSTALL_DIR}), not Docker.
# Do NOT run: docker compose up (agentcontrol service)
# Interactive host setup: bash install-wizard.sh
# To update panel: cd ${INSTALL_DIR} && git pull && bash install.sh
installed_at=$(date -Iseconds)
EOF
  chmod 644 "${CONFIG_DIR}/HOST_ONLY"
}

main() {
  need_root
  remove_legacy
  install_packages
  install_cursor_agent
  ensure_repo
  install_app
  setup_api_key
  setup_panel_password
  install_maintenance
  install_backup

  IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  echo ""
  echo "Done."
  host="$(awk -v k='public_hostname:' '$1==k { $1=""; sub(/^[ \t]+/, ""); print; exit }' "${CONFIG_DIR}/config.yaml")"
  port="$(awk -v k='port:' '$1==k { $1=""; sub(/^[ \t]+/, ""); print; exit }' "${CONFIG_DIR}/config.yaml")"
  if caddy_configured; then
    echo "Panel: https://${host:-${IP:-localhost}}:${port:-30228}"
    [[ -z "$host" ]] && echo "Set public_hostname (with DNS pointing here) for a trusted certificate."
  else
    echo "Panel: http://${IP:-localhost}:${port:-30228}"
  fi
  echo "Set panel password and Cursor API key in the web UI on first visit."
  if [[ ! -s "${CONFIG_DIR}/auth-password" || ! -s "${CONFIG_DIR}/api-key" ]]; then
    echo "First-run setup token: $(cat "${CONFIG_DIR}/setup-token" 2>/dev/null || echo '(see ${CONFIG_DIR}/setup-token)')"
    echo "Open: https://HOST:${port:-30228}/?setup=TOKEN  (required from non-loopback addresses)"
  fi
  echo "API key: ${CONFIG_DIR}/api-key"
  echo "Logs:    journalctl -u agentcontrol -f"
}

main "$@"
