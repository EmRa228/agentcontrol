#!/usr/bin/env bash
# Non-interactive panel update: git pull from GitHub + restart systemd service.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
INSTALL_DIR="${INSTALL_DIR:-/opt/agentcontrol}"
STATE_DIR="${STATE_DIR:-/var/lib/agentcontrol}"
LOCK_FILE="${STATE_DIR}/update.lock"
LOG_FILE="${STATE_DIR}/update.log"
REPO_URL="${AGENTCONTROL_REPO:-https://github.com/EmRa228/agentcontrol.git}"

if [[ ! -d "${INSTALL_DIR}/.git" ]] && [[ -d "${SCRIPT_DIR}/.git" ]]; then
  INSTALL_DIR="${SCRIPT_DIR}"
fi

mkdir -p "${STATE_DIR}"

if [[ -f "${LOCK_FILE}" ]]; then
  pid="$(cat "${LOCK_FILE}" 2>/dev/null || true)"
  if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
    echo "Update already running (pid ${pid})" | tee -a "${LOG_FILE}"
    exit 0
  fi
  rm -f "${LOCK_FILE}"
fi

exec 8>"$STATE_DIR/rollout.flock"
flock -n 8 || exit 1
echo "$$" > "${LOCK_FILE}"
finish_job() {
  [[ -n "${AC_JOB_ID:-}" ]] || return 0
  python3 - "$STATE_DIR/update-job.json" "$AC_JOB_ID" "$1" <<'PYJOB'
import sys,json,os,time
path,job,stage=sys.argv[1:]
with open(path) as f:data=json.load(f)
if data['id']==job:
    data.update(stage=stage,updated_at=time.time())
    with open(path+'.next','w') as f:json.dump(data,f)
    os.replace(path+'.next',path)
PYJOB
}
OUTCOME=failed
trap 'finish_job "$OUTCOME" || true; [[ -z "${AC_TARGET:-}" ]] || rm -f "${STATE_DIR}/update-runtime-token"; rm -f "$LOCK_FILE"' EXIT
finish_job running
log() { echo "$*" | tee -a "${LOG_FILE}"; }
if [[ -n "${AC_TARGET:-}" ]]; then
  [[ -n "${AC_JOB_ID:-}" ]] || { log "missing update job ID"; exit 1; }
  [[ -r "${STATE_DIR}/update-runtime-token" ]] || { log "missing updater credential"; exit 1; }
fi


GIT_FETCH_TIMEOUT="${GIT_FETCH_TIMEOUT:-180}"

ensure_https_origin() {
  local origin_url
  origin_url="$(git remote get-url origin 2>/dev/null || true)"
  case "${origin_url}" in
    git@github.com:*|ssh://git@github.com/*)
      log "origin uses GitHub SSH — switching to HTTPS (SSH is often blocked or slow)"
      git remote set-url origin "${REPO_URL}"
      ;;
  esac
}

sync_main_branch() {
  ensure_https_origin
  if ! timeout "${GIT_FETCH_TIMEOUT}" git fetch origin main; then
    log "git fetch failed or timed out after ${GIT_FETCH_TIMEOUT}s"
    exit 1
  fi
  local resolved
  resolved="$(git rev-parse origin/main)"
  if [[ -n "${AC_TARGET:-}" && "$resolved" != "$AC_TARGET" ]]; then log "Release changed; stopping"; exit 1; fi
  git reset --hard "$resolved"
}

{
  log "=== panel update started $(date -Iseconds) ==="
  log "INSTALL_DIR=${INSTALL_DIR}"

  if [[ ! -d "${INSTALL_DIR}/.git" ]]; then
    log "No git repo at ${INSTALL_DIR} — cloning"
    mkdir -p "$(dirname "${INSTALL_DIR}")"
    git clone "${REPO_URL}" "${INSTALL_DIR}"
  fi

  cd "${INSTALL_DIR}"
  PREV_SHA="$(git rev-parse HEAD 2>/dev/null || true)"
  log "previous commit: ${PREV_SHA:-unknown}"
  sync_main_branch
  install -m 0644 agentcontrol-opencode.service agentcontrol-worker@.service agentcontrol-oc-update.service /etc/systemd/system/
  for unit in agentcontrol-backup.service agentcontrol-backup.timer \
              agentcontrol-backup-maintain.service agentcontrol-backup-maintain.timer \
              agentcontrol-backup-verify.service agentcontrol-backup-verify.timer \
              agentcontrol-inbox.service; do
    if [[ -f "${unit}" ]]; then
      sed -e "s|@INSTALL_DIR@|${INSTALL_DIR}|g" -e "s|@STATE_DIR@|${STATE_DIR}|g" "${unit}" > "/etc/systemd/system/${unit}"
      chmod 0644 "/etc/systemd/system/${unit}"
    fi
  done
  systemctl daemon-reload
  systemctl enable agentcontrol-oc-update.service
  if [[ -f /etc/systemd/system/agentcontrol-inbox.service ]]; then
    systemctl enable agentcontrol-inbox.service >/dev/null 2>&1 || true
  fi
  chmod +x bootstrap.sh install.sh install-wizard.sh scripts/*.sh scripts/*.py 2>/dev/null || true

  if [[ -d "${INSTALL_DIR}/venv" ]]; then
    pip_ok=0
    for attempt in 1 2; do
      if timeout 240 "${INSTALL_DIR}/venv/bin/pip" install -r "${INSTALL_DIR}/requirements.txt" -q; then pip_ok=1; break; fi
      log "pip install attempt ${attempt} failed"
      sleep 2
    done
    [[ "${pip_ok}" == "1" ]] || log "pip install failed — continuing; health check will roll back if dependencies are incomplete"
  fi
  if systemctl is-enabled agentcontrol-backup.timer &>/dev/null; then
    systemctl enable --now agentcontrol-backup-verify.timer >/dev/null 2>&1 || true
  fi
  if [[ -f "${INSTALL_DIR}/scripts/backup.py" ]]; then
    backup_py="${INSTALL_DIR}/venv/bin/python"
    [[ -x "${backup_py}" ]] || backup_py="$(command -v python3)"
    CONFIG_FILE="${CONFIG_DIR:-/etc/agentcontrol}/config.yaml" STATE_DIR="${STATE_DIR}" \
      "${backup_py}" "${INSTALL_DIR}/scripts/backup.py" apply-schedule >> "${LOG_FILE}" 2>&1 \
      || log "Backup schedule refresh failed"
  fi

  if [[ -x "${INSTALL_DIR}/scripts/enable-caddy.sh" ]]; then
    # Every panel update runs after the owner-approved reset; pass the
    # resolved commit + job ID so enable-caddy.sh may perform the one-time
    # isolation bootstrap. The helper itself is idempotent and still refuses
    # to run for ordinary manual Caddy refreshes without both values.
    BOOTSTRAP_TARGET="${AC_TARGET:-$(git rev-parse HEAD 2>/dev/null || true)}"
    BOOTSTRAP_JOB="${AC_JOB_ID:-$(python3 -c 'import secrets; print(secrets.token_hex(16))')}"
    INSTALL_DIR="${INSTALL_DIR}" CONFIG_DIR="${CONFIG_DIR:-/etc/agentcontrol}" STATE_DIR="${STATE_DIR}" \
      AC_TARGET="${BOOTSTRAP_TARGET}" AC_JOB_ID="${BOOTSTRAP_JOB}" \
      bash "${INSTALL_DIR}/scripts/enable-caddy.sh" >> "${LOG_FILE}" 2>&1 \
      || log "Could not enable the bundled Caddy layout"
  fi

  INTERNAL_PORT="$(awk -v k='internal_port:' '$1==k { $1=""; sub(/^[ \t]+/, ""); print; exit }' "${CONFIG_DIR:-/etc/agentcontrol}/config.yaml" 2>/dev/null || true)"
  if [[ -z "${INTERNAL_PORT}" ]]; then
    INTERNAL_PORT="$(awk -v k='port:' '$1==k { $1=""; sub(/^[ \t]+/, ""); print; exit }' "${CONFIG_DIR:-/etc/agentcontrol}/config.yaml" 2>/dev/null || true)"
  fi
  INTERNAL_PORT="${INTERNAL_PORT:-30328}"

  health_ok() {
    curl -fsS --max-time 2 "http://127.0.0.1:${INTERNAL_PORT}/health" >/dev/null 2>&1
  }
  release_verified() {
    python3 "${INSTALL_DIR}/scripts/verify_panel_update.py" \
      "$INTERNAL_PORT" "$AC_TARGET" "$AC_JOB_ID" "$$" "${STATE_DIR}/update-runtime-token"
  }

  finish_job verifying
  if systemctl is-active agentcontrol &>/dev/null; then
    systemctl restart agentcontrol
    log "agentcontrol.service restarted"
    HEALTHY=0
    for _ in $(seq 1 30); do
      sleep 1
      if health_ok && { [[ -z "${AC_TARGET:-}" ]] || release_verified; }; then HEALTHY=1; break; fi
    done
    if [[ "$HEALTHY" != "1" ]]; then
      log "health check failed after restart"
      if [[ -n "${PREV_SHA}" ]]; then
        log "rolling back to ${PREV_SHA}"
        git reset --hard "${PREV_SHA}"
        "${INSTALL_DIR}/venv/bin/pip" install -r "${INSTALL_DIR}/requirements.txt" -q || true
        systemctl restart agentcontrol
        sleep 3
        if health_ok; then OUTCOME=rolled_back; log "rollback succeeded"; else log "rollback failed — manual intervention required"; fi
      fi
      exit 1
    fi
    log "health check passed"
    if [[ -f /etc/systemd/system/agentcontrol-inbox.service ]]; then
      systemctl daemon-reload >/dev/null 2>&1 || true
      systemctl enable agentcontrol-inbox.service >/dev/null 2>&1 || true
      if ! systemctl restart agentcontrol-inbox.service >> "${LOG_FILE}" 2>&1; then
        log "Agent Inbox watcher restart failed — see journalctl -u agentcontrol-inbox"
      fi
    fi
  elif [[ -f /.dockerenv ]]; then
    log "ERROR: panel runs in Docker — migrate to host: bash scripts/migrate-from-docker.sh"
    exit 1
  elif [[ -x "${INSTALL_DIR}/install.sh" ]]; then
    log "No agentcontrol systemd service — running install.sh"
    CONFIG_DIR="${CONFIG_DIR:-/etc/agentcontrol}" \
    STATE_DIR="${STATE_DIR}" \
    INSTALL_DIR="${INSTALL_DIR}" \
      bash "${INSTALL_DIR}/install.sh" >> "${LOG_FILE}" 2>&1
  else
    log "No agentcontrol systemd service — run: bash ${INSTALL_DIR}/install.sh"
    exit 1
  fi

  if [[ -x "${INSTALL_DIR}/scripts/install-caddy.sh" ]]; then
    log "Refreshing bundled Caddy"
    INSTALL_DIR="${INSTALL_DIR}" CONFIG_DIR="${CONFIG_DIR:-/etc/agentcontrol}" STATE_DIR="${STATE_DIR}" \
      bash "${INSTALL_DIR}/scripts/install-caddy.sh" >> "${LOG_FILE}" 2>&1 \
      || log "Caddy refresh failed — see ${LOG_FILE}"
  fi

  if [[ -x "${INSTALL_DIR}/scripts/install-logrotate.sh" ]]; then
    STATE_DIR="${STATE_DIR}" bash "${INSTALL_DIR}/scripts/install-logrotate.sh" >> "${LOG_FILE}" 2>&1 || true
  fi
  if [[ -x "${INSTALL_DIR}/scripts/install-fail2ban.sh" ]]; then
    CONFIG_FILE="${CONFIG_DIR:-/etc/agentcontrol}/config.yaml" STATE_DIR="${STATE_DIR}" \
      bash "${INSTALL_DIR}/scripts/install-fail2ban.sh" >> "${LOG_FILE}" 2>&1 || true
  fi
  if [[ -x "${INSTALL_DIR}/scripts/cleanup-builds.sh" ]]; then
    bash "${INSTALL_DIR}/scripts/cleanup-builds.sh" >> "${LOG_FILE}" 2>&1 || true
  fi

  OUTCOME=succeeded
  log "=== panel update finished $(date -Iseconds) ==="
} >> "${LOG_FILE}" 2>&1
