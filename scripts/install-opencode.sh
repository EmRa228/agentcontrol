#!/usr/bin/env bash
# Install the current stable official OpenCode binary. Its bundled web UI
# needs no source checkout, patch or frontend build.
set -euo pipefail
umask 022
repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
state_dir="${STATE_DIR:-/var/lib/agentcontrol}"
mkdir -p "$state_dir/oc-releases"
exec 9>"$state_dir/opencode-install.lock"; flock -n 9
[[ ! -e "$state_dir/oc-releases/current" ]] || exit 0

latest="$(bash "$repo/scripts/update-opencode.sh" --check | awk '$1=="latest:" {print $2}')"
[[ "$latest" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Could not resolve the latest stable OpenCode release." >&2; exit 1; }

work="$(mktemp -d "$state_dir/.opencode-install.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
mkdir -m 700 "$work/stage"
STATE_DIR="$state_dir" bash "$repo/scripts/update-opencode.sh" --version "$latest" --stage "$work/stage"

release="$state_dir/oc-releases/$latest-$(date -u +%Y%m%d%H%M%S)-$$"
mv -T "$work/stage" "$release"
link="$state_dir/oc-releases/.current-$(date -u +%s%N)"
ln -s "$release" "$link"
mv -Tf "$link" "$state_dir/oc-releases/current"
echo "Official OpenCode $latest is ready."
