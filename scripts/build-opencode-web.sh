#!/usr/bin/env bash
set -euo pipefail

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo/scripts/opencode-versions.sh"
state_dir="${STATE_DIR:-/var/lib/agentcontrol}"
mkdir -p "$state_dir"
if [[ ! /proc/$$/fd/9 -ef "$state_dir/opencode-install.lock" ]]; then
  exec 9>"$state_dir/opencode-install.lock"
  flock -n 9
fi
[[ ! -e "$state_dir/oc-releases/current" ]] || exit 1
if [[ -s "$repo/opencode-web/index.html" && -s "$repo/opencode-web/OPENCODE_VERSION" && "$(cat "$repo/opencode-web/OPENCODE_VERSION")" != "$opencode_version" ]]; then
  echo 'Use verified paired updates for an existing frontend.' >&2
  exit 1
fi
version="$opencode_version"
bun="$(command -v "${BUN_BIN:-bun}")"
if [[ "$("$bun" --version)" != "$bun_version" ]]; then
    echo "OpenCode $version requires Bun $bun_version for this build." >&2
    exit 1
fi

# /tmp may be a small tmpfs; node_modules does not fit there.
work="$(mktemp -d "${TMPDIR:-/var/tmp}/opencode-web.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
git clone --depth 1 --branch "v$version" https://github.com/anomalyco/opencode.git "$work/source"
cd "$work/source"
test "$(git rev-parse HEAD)" = "$opencode_revision"
git apply "$repo/scripts/opencode-web-$version.patch"
"$bun" install --frozen-lockfile --ignore-scripts
cd packages/app
"$bun" run --bun build --base=/oc/ --sourcemap=false
test -s dist/index.html
printf '%s\n' "$version" > dist/OPENCODE_VERSION

# Prepare a complete release before switching the path served by Flask.
mkdir -p "$repo/.opencode-web-builds"
release="$(mktemp -d "$repo/.opencode-web-builds/$version.XXXXXXXX")"
cp -a dist/. "$release/"
link="$(mktemp -d "$repo/.opencode-web-link.XXXXXXXX")"
ln -s ".opencode-web-builds/${release##*/}" "$link/opencode-web"
mv -Tf -- "$link/opencode-web" "$repo/opencode-web"
rmdir -- "$link"
printf 'Installed OpenCode web %s at %s/opencode-web\n' "$version" "$repo"
