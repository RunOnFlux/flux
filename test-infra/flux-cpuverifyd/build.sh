#!/usr/bin/env bash
# Builds the flux-cpuverifyd this branch pairs with, for the suite that runs the real
# one on a node. `pin` names the commit, the release flux_iso pins.
#
# dist/ (gitignored) receives the binary. Skips when dist/ already matches the pin;
# --force rebuilds.
#
# The clone lives outside the repository ($HOME/.cache/flux-e2e/flux-cpuverifyd), so its
# target/ never enters the node image's build context. It is over ssh (a private
# repository): run with your agent forwarded, or push the pinned commit into that clone
# first, which needs no fetch.
#
#   bash test-infra/flux-cpuverifyd/build.sh [--force]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="${CPUVERIFYD_REPO:-git@github.com:RunOnFlux/flux-cpuverifyd.git}"
pin="$(tr -d '[:space:]' < "$here/pin")"
src="${CPUVERIFYD_SRC:-$HOME/.cache/flux-e2e/flux-cpuverifyd}"
dist="$here/dist"
force=0
[ "${1:-}" = "--force" ] && force=1

if [ "$force" = 0 ] && [ -x "$dist/flux-cpuverifyd" ] \
   && [ "$(cat "$dist/.built-ref" 2>/dev/null)" = "$pin" ]; then
  echo "flux-cpuverifyd dist current at ${pin:0:12}; skipping (--force to rebuild)"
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
  rust:1-bookworm sh -c 'git config --global --add safe.directory /src && cargo build --release --locked'

rm -rf "$dist"
mkdir -p "$dist"
install -m 0755 "$src/target/release/flux-cpuverifyd" "$dist/flux-cpuverifyd"
echo "$pin" > "$dist/.built-ref"
echo "built flux-cpuverifyd ${pin:0:12} -> $dist"
