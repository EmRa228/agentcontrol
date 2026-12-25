#!/usr/bin/env bash
# Stage an official OpenCode release binary only. Upstream bundles its own web UI;
# AgentControl neither patches nor rebuilds upstream source.
# --check | --version X --dry-run | --version X --stage EMPTY_DIRECTORY
set -euo pipefail
repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
state_dir="${STATE_DIR:-/var/lib/agentcontrol}"
target=""; stage=""; dry_run=0
usage() { echo "Usage: $0 --check | --version X --dry-run | --version X --stage EMPTY_DIR"; exit "${1:-0}"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --stage) stage="${2:-}"; shift 2 ;;
    --check) dry_run=2; shift ;;
    --dry-run) dry_run=1; shift ;;
    --version) target="${2:-}"; shift 2 ;;
    --version=*) target="${1#*=}"; shift ;;
    -h|--help) usage 0 ;;
    *) echo "Unknown argument: $1" >&2; usage 1 ;;
  esac
done
log() { echo "==> $*"; }
die() { echo "ERROR: $*" >&2; exit 1; }
resolve_latest() {
  local api latest effective
  # API is preferred (it also filters unusual tags); the releases/latest
  # redirect is a non-rate-limited fallback for shared CI egress IPs.
  api="$(curl -fsS --max-time 20 "https://api.github.com/repos/anomalyco/opencode/releases?per_page=30" 2>/dev/null || true)"
  if [[ -n "$api" ]]; then
    latest="$(printf '%s' "$api" | python3 -c 'import json,sys
rows=[]
for rel in json.load(sys.stdin):
    tag=(rel.get("tag_name") or "").lstrip("v")
    if rel.get("prerelease") or rel.get("draft") or len(tag.split("."))!=3: continue
    try: rows.append((tuple(int(p) for p in tag.split(".")), tag))
    except ValueError: pass
print(max(rows)[1] if rows else "")' 2>/dev/null || true)"
    if [[ -n "$latest" ]]; then printf '%s\n' "$latest"; return 0; fi
  fi
  effective="$(curl -fsSL --max-time 20 -o /dev/null -w '%{url_effective}' "https://github.com/anomalyco/opencode/releases/latest" 2>/dev/null || true)"
  if [[ "$effective" =~ /releases/tag/v?([0-9]+\.[0-9]+\.[0-9]+)([?#].*)?$ ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
  fi
}
if [[ "$dry_run" == 2 ]]; then
  latest="$(resolve_latest)"; [[ -n "$latest" ]] || die "could not resolve latest release"
  echo "latest: $latest"; exit 0
fi
[[ "$dry_run" == 1 || ( -d "$stage" && -z "$(ls -A "$stage")" ) ]] || die "Expected an empty staging directory"
[[ "$target" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Specify a stable version"
target="${target#v}"; log "Official OpenCode $target"
case "$(uname -m)" in x86_64|amd64) asset=opencode-linux-x64-baseline.tar.gz ;; aarch64|arm64) asset=opencode-linux-arm64.tar.gz ;; *) die "Unsupported architecture" ;; esac
work="$(mktemp -d)"; trap 'rm -rf -- "$work"' EXIT
release_json="$work/release.json"
digest=""
if curl -fsS --max-time 30 "https://api.github.com/repos/anomalyco/opencode/releases/tags/v$target" -o "$release_json" 2>/dev/null; then
  digest="$(python3 - "$release_json" "$asset" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
a=next((x for x in d.get('assets',[]) if x.get('name')==sys.argv[2]),None)
print(((a or {}).get('digest') or '').removeprefix('sha256:'))
PY
)"
fi
if [[ ! "$digest" =~ ^[0-9a-f]{64}$ ]]; then
  # Shared CI egress IPs can hit unauthenticated API rate limits; the published
  # release SHA256SUMS asset is the same digest source without API quota.
  digest="$(curl -fsSL --max-time 30 "https://github.com/anomalyco/opencode/releases/download/v$target/SHA256SUMS" 2>/dev/null | awk -v a="$asset" '$2==a {print $1; exit}' || true)"
fi
# Resolve immutable tag commit through the git ref API (not a moving branch).
revision="$(git ls-remote "https://github.com/anomalyco/opencode.git" "refs/tags/v$target" | awk '{print $1}' | head -n1)"
[[ "$revision" =~ ^[0-9a-f]{40}$ && "$revision" == "${AC_REVISION:-$revision}" ]] || die "Unexpected source revision"
[[ "$digest" =~ ^[0-9a-f]{64}$ && ( -z "${AC_ARCHIVE_SHA256:-}" || "$digest" == "$AC_ARCHIVE_SHA256" ) ]] || die "Missing or unapproved release digest"
if [[ "$dry_run" == 1 ]]; then log "dry run: official release metadata verified; nothing changed"; exit 0; fi
url="https://github.com/anomalyco/opencode/releases/download/v$target/$asset"
for attempt in "$url" "https://gh-proxy.com/$url"; do
  if curl -fsSL --connect-timeout 15 --max-time 600 --retry 2 -o "$work/opencode.tar.gz" "$attempt" \
    && printf '%s  %s\n' "$digest" "$work/opencode.tar.gz" | sha256sum --check --status; then break; fi
  rm -f "$work/opencode.tar.gz"
done
[[ -s "$work/opencode.tar.gz" ]] || die "binary download/checksum failed"
tar -xOzf "$work/opencode.tar.gz" opencode > "$work/opencode"; chmod 755 "$work/opencode"
binary_digest="$(sha256sum "$work/opencode" | awk '{print $1}')"
[[ "$binary_digest" =~ ^[0-9a-f]{64}$ && ( -z "${AC_BINARY_HASH:-}" || "$binary_digest" == "$AC_BINARY_HASH" ) ]] || die "Unexpected binary digest"
version="$("$work/opencode" --version 2>/dev/null | tail -n1 | sed 's/^opencode v//')"
[[ "$version" == "$target" ]] || die "Downloaded binary reports unexpected version"
cp -a "$work/opencode" "$stage/opencode"; printf '%s' "$revision" > "$stage/revision"; printf '%s' "$asset" > "$stage/asset-name"; printf '%s' "$digest" > "$stage/asset-sha256"; printf '%s' "$binary_digest" > "$stage/binary-sha256"; printf 'official' > "$stage/release-kind"
log "Official candidate staged. Active installation unchanged."
