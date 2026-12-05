#!/usr/bin/env bash
# Builds the flux-upnpd this branch pairs with, and routersim (the router emulator in the same
# repository), for nodes createTestEnv runs on the real flux-upnpd (`upnpd: 'binary'`). `pin`
# names the commit, the release flux_iso pins.
#
# dist/ (gitignored) receives the two binaries, flux-upnpd's systemd units and tmpfiles
# drop-in from the pinned checkout, and routersim's router profiles and captures. Skips when
# dist/ already matches the pin; --force rebuilds.
#
# The clone lives outside the repository ($HOME/.cache/flux-e2e/flux-upnpd), so its target/
# never enters the node image's build context. It is over ssh (a private repository): run with
# your agent forwarded, or push the pinned commit into that clone first, which needs no fetch.
#
#   bash test-infra/flux-upnpd/build.sh [--force]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="${UPNPD_REPO:-git@github.com:RunOnFlux/flux-upnpd.git}"
pin="$(tr -d '[:space:]' < "$here/pin")"
src="${UPNPD_SRC:-$HOME/.cache/flux-e2e/flux-upnpd}"
dist="$here/dist"
force=0
[ "${1:-}" = "--force" ] && force=1

if [ "$force" = 0 ] && [ -x "$dist/flux-upnpd" ] && [ -x "$dist/routersim" ] \
   && [ "$(cat "$dist/.built-ref" 2>/dev/null)" = "$pin" ]; then
  echo "flux-upnpd dist current at ${pin:0:12}; skipping (--force to rebuild)"
  exit 0
fi

if [ ! -d "$src/.git" ]; then
  mkdir -p "$(dirname "$src")"
  git clone "$repo" "$src"
fi
git -C "$src" cat-file -e "$pin^{commit}" 2>/dev/null || git -C "$src" fetch origin
git -C "$src" checkout -q "$pin"

# safe.directory: the builder runs as root against a clone the host user owns.
docker run --rm -v "$src:/src" -w /src \
  -v flux-e2e-cargo-cache:/usr/local/cargo/registry \
  rust:1-bookworm sh -c 'git config --global --add safe.directory /src && cargo build --release --locked -p flux-upnpd -p flux-upnpd-routersim'

rm -rf "$dist"
mkdir -p "$dist/captures"
install -m 0755 "$src/target/release/flux-upnpd" "$dist/flux-upnpd"
install -m 0755 "$src/target/release/routersim" "$dist/routersim"
install -m 0644 "$src/packaging/systemd/flux-upnpd.service" "$src/packaging/systemd/flux-upnpd.socket" "$dist/"
install -m 0644 "$src/packaging/tmpfiles/flux-upnpd.conf" "$dist/flux-upnpd.conf"
install -m 0644 "$src/flux-upnpd-routersim/profiles.json" "$dist/profiles.json"
cp -a "$src/flux-upnpd-igd/tests/fixtures/." "$dist/captures/"
echo "$pin" > "$dist/.built-ref"
echo "built flux-upnpd and routersim ${pin:0:12} -> $dist"
