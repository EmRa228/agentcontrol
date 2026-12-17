#!/usr/bin/env bash
# Build a candidate only; activation requires the reviewed catalog and release service.
# --check | --version X --dry-run | --version X --stage EMPTY_DIRECTORY
set -euo pipefail

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
state_dir="${STATE_DIR:-/var/lib/agentcontrol}"
bin_dir="$state_dir/opencode-bin"
versions_file="$repo/scripts/opencode-versions.sh"
current_version="$(sed -n 's/^opencode_version=//p' "$versions_file")"
target=""
stage=""
reuse_patch=""
dry_run=0

usage() { sed -n '2,12p' "$0"; exit "${1:-0}"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --stage) stage="${2:-}"; shift 2 ;;
    --check) dry_run=2; shift ;;
    --dry-run) dry_run=1; shift ;;
    --version) target="${2:-}"; shift 2 ;;
    --version=*) target="${1#*=}"; shift ;;
    --reuse-patch) reuse_patch="${2:-}"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) echo "Unknown argument: $1" >&2; usage 1 ;;
  esac
done

log() { echo "==> $*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

resolve_latest() {
  curl -fsS --max-time 20 "https://api.github.com/repos/anomalyco/opencode/releases?per_page=30" \
    | python3 -c 'import json,sys
rows=[]
for rel in json.load(sys.stdin):
    tag=(rel.get("tag_name") or "").lstrip("v")
    if rel.get("prerelease") or rel.get("draft") or len(tag.split("."))!=3: continue
    try: rows.append((tuple(int(p) for p in tag.split(".")), tag))
    except ValueError: pass
print(max(rows)[1] if rows else "")'
}

if [[ "$dry_run" == 2 ]]; then
  latest="$(resolve_latest)"
  [[ -n "$latest" ]] || die "could not resolve the latest release"
  echo "pinned: $current_version"
  echo "latest:    $latest"
  echo "Upstream information only; see the panel for approved versions."
  exit 0
fi

[[ "$dry_run" == 1 || ( -d "$stage" && -z "$(ls -A "$stage")" ) ]] || die "Expected an empty staging directory"
[[ -z "$reuse_patch" || ( "$dry_run" == 1 && "${CI:-}" == true ) ]] || die "Patch reuse is CI dry-run only"
[[ "$target" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Specify a stable version"
mkdir -p "$state_dir"
[[ -n "$target" ]] || die "could not resolve a target version"
target="${target#v}"
if [[ -n "$stage" ]]; then stage="$(realpath "$stage")"; fi
log "target OpenCode $target (installed $current_version)"

release_json="$state_dir/.opencode-release-$target.json"
curl -fsS --max-time 30 "https://api.github.com/repos/anomalyco/opencode/releases/tags/v$target" -o "$release_json"
mapfile -t meta < <(python3 - "$release_json" <<'PY'
import json,sys
data=json.load(open(sys.argv[1]))
assets={a["name"]: (a.get("digest") or "") for a in data.get("assets",[])}
print(assets.get("opencode-linux-x64-baseline.tar.gz","").removeprefix("sha256:"))
print(assets.get("opencode-linux-arm64.tar.gz","").removeprefix("sha256:"))
PY
)
x64_digest="${meta[0]:-}"
arm_digest="${meta[1]:-}"
[[ -n "$x64_digest" && -n "$arm_digest" ]] || die "release assets/digests missing for v$target"

patch_file="$repo/scripts/opencode-web-$target.patch"
if [[ -n "$reuse_patch" ]]; then
  patch_file="$repo/scripts/opencode-web-${reuse_patch#v}.patch"
fi
[[ -f "$patch_file" ]] || die "no frontend patch for v$target: create scripts/opencode-web-$target.patch (or pass --reuse-patch <ver>)"

work="$(mktemp -d)"
cleanup() { rm -rf -- "$work"; }
trap cleanup EXIT

download_verified() {
  local url="$1" out="$2" digest="$3" attempt
  for attempt in "$url" "https://gh-proxy.com/${url}"; do
    if curl --fail --silent --show-error --location --connect-timeout 15 --max-time 600 --retry 2 --output "$out" "$attempt"; then
      if printf '%s  %s\n' "$digest" "$out" | sha256sum --check --status; then
        return 0
      fi
      log "checksum mismatch from $attempt"
      rm -f -- "$out"
    fi
  done
  return 1
}

log "resolving source revision"
revision="$(git ls-remote "https://github.com/anomalyco/opencode.git" "refs/tags/v$target" 2>/dev/null | awk '{print $1}' | head -n1)"
[[ -n "$revision" ]] || die "could not resolve the tag commit for v$target"

[[ "$revision" =~ ^[0-9a-f]{40}$ && "$revision" == "${AC_REVISION:-$revision}" ]] || die "Unexpected source revision"
log "downloading source v$target"
curl -fsSL --max-time 300 -o "$work/source.tar.gz" "https://github.com/anomalyco/opencode/archive/$revision.tar.gz" \
  || die "source download failed"
mkdir -p "$work/source"
tar -xzf "$work/source.tar.gz" -C "$work/source" --strip-components=1

log "applying $(basename "$patch_file") (3-way)"
cd "$work/source"
git init -q
git config user.email agentcontrol@localhost
git config user.name agentcontrol
git add -A >/dev/null 2>&1
git commit -q -m "opencode v$target" >/dev/null 2>&1
if ! git apply --3way "$patch_file" 2>"$work/patch.err"; then
  log "git apply --3way failed; trying patch -p1"
  if ! patch -p1 --forward --batch < "$patch_file" >>"$work/patch.log" 2>&1; then
    cat "$work/patch.err" >&2
    cat "$work/patch.log" >&2 || true
    die "patch does not apply to v$target — update scripts/opencode-web-$target.patch"
  fi
fi

source "$versions_file"
bun="$(command -v "${BUN_BIN:-bun}" || true)"
if [[ -z "$bun" || "$("$bun" --version)" != "$bun_version" ]]; then
  log "downloading Bun $bun_version"
  case "$(uname -m)" in
    x86_64|amd64) bun_asset=bun-linux-x64-baseline; bun_hash=e0446eb55995772eb9894bebae9a6be368d985a8b9271ee124486f9946eedd76 ;;
    aarch64|arm64) bun_asset=bun-linux-aarch64; bun_hash=baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e ;;
    *) die "unsupported architecture $(uname -m)" ;;
  esac
  download_verified "https://github.com/oven-sh/bun/releases/download/bun-v$bun_version/$bun_asset.zip" "$work/bun.zip" "$bun_hash" || die "Bun download failed"
  python3 -m zipfile -e "$work/bun.zip" "$work"
  bun="$work/$bun_asset/bun"
  chmod 755 "$bun"
fi

log "building the web frontend"
(
  cd "$work/source"
  "$bun" install --frozen-lockfile --ignore-scripts
  cd packages/app
  "$bun" run --bun build --base=/oc/ --sourcemap=false
  test -s dist/index.html
  printf '%s\n' "$target" > dist/OPENCODE_VERSION
) >"$work/build.log" 2>&1 || {
  tail -n 80 "$work/build.log" >&2
  die "frontend build failed"
}

[[ -s "$work/source/packages/app/dist/index.html" ]] || die "build output missing index.html"
[[ -d "$work/source/packages/app/dist/assets" ]] || die "build output missing assets/"

if [[ "$dry_run" == 1 ]]; then
  log "dry run: build succeeded; web, pins and binary unchanged"
  exit 0
fi

case "$(uname -m)" in
  x86_64|amd64) asset=opencode-linux-x64-baseline.tar.gz; digest="$x64_digest" ;;
  aarch64|arm64) asset=opencode-linux-arm64.tar.gz; digest="$arm_digest" ;;
  *) die "unsupported architecture $(uname -m)" ;;
esac
log "downloading binary $asset"
download_verified "https://github.com/anomalyco/opencode/releases/download/v$target/$asset" "$work/opencode.tar.gz" "$digest" \
  || die "binary download/checksum failed"
tar -xOzf "$work/opencode.tar.gz" opencode > "$work/opencode"
chmod 755 "$work/opencode"
if [[ -n "${AC_BINARY_HASH:-}" ]]; then
  printf '%s  %s\n' "$AC_BINARY_HASH" "$work/opencode" | sha256sum --check --status || die 'Unapproved binary'
fi
[[ "$("$work/opencode" --version 2>/dev/null | tail -n1 | sed 's/^opencode v//')" == "$target" ]] \
  || die "downloaded binary reports an unexpected version"

cp -a "$work/source/packages/app/dist" "$stage/web"
cp -a "$work/opencode" "$stage/opencode"
printf '%s' "$revision" >"$stage/revision"
log "Candidate staged. Active installation unchanged."
