#!/usr/bin/env bash
# Install the pinned official OpenCode binary. Its bundled web UI needs no source
# checkout, patch or frontend build.
set -euo pipefail
umask 022
repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo/scripts/opencode-versions.sh"
state_dir="${STATE_DIR:-/var/lib/agentcontrol}"
bin_dir="$state_dir/opencode-bin"; mkdir -p "$bin_dir" "$state_dir/oc-releases"
exec 9>"$state_dir/opencode-install.lock"; flock -n 9
[[ ! -e "$state_dir/oc-releases/current" ]] || exit 0
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) oc_asset="$opencode_x64_asset"; oc_hash="$opencode_x64_sha256" ;;
  Linux:aarch64|Linux:arm64) oc_asset="$opencode_arm64_asset"; oc_hash="$opencode_arm64_sha256" ;;
  *) echo "OpenCode installation supports Linux x86_64 and ARM64." >&2; exit 1 ;;
esac
managed="$bin_dir/opencode"
version_of() { [[ -x "$1" ]] || return 1; "$1" --version 2>/dev/null | tail -n1 | sed 's/^opencode v//'; }
opencode="${OPENCODE_BIN:-}"
if [[ ! -x "$opencode" ]]; then
  opencode="$(command -v opencode || true)"
  for candidate in "$opencode" "$managed" "$HOME/.opencode/bin/opencode" /usr/local/bin/opencode; do
    [[ -x "$candidate" ]] && { opencode="$candidate"; break; }
  done
fi
current_version="$(version_of "$opencode" || true)"; managed_version="$(version_of "$managed" || true)"
if [[ "$current_version" != "$opencode_version" && "$managed_version" != "$opencode_version" ]]; then
  work="$(mktemp -d "$bin_dir/.install.XXXXXXXX")"; trap 'rm -rf -- "$work"' EXIT
  url="https://github.com/anomalyco/opencode/releases/download/v$opencode_version/$oc_asset"
  for attempt in "$url" "https://gh-proxy.com/$url"; do
    curl --fail --silent --show-error --location --connect-timeout 15 --max-time 600 --retry 2 --output "$work/opencode.tar.gz" "$attempt" || continue
    printf '%s  %s\n' "$oc_hash" "$work/opencode.tar.gz" | sha256sum --check --status && break
    rm -f "$work/opencode.tar.gz"
  done
  [[ -s "$work/opencode.tar.gz" ]] || { echo "Could not download OpenCode $opencode_version" >&2; exit 1; }
  tar -xOzf "$work/opencode.tar.gz" opencode > "$work/opencode"; chmod 755 "$work/opencode"
  [[ "$(version_of "$work/opencode")" == "$opencode_version" ]] || { echo 'Unexpected OpenCode version' >&2; exit 1; }
  printf 'official' > "$work/release-kind"; printf '%s' "$opencode_revision" > "$work/revision"
  mv -Tf "$work" "$state_dir/oc-releases/current"
fi
echo "Official OpenCode $opencode_version is ready."
