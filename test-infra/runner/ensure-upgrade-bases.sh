#!/bin/bash
# ensure-upgrade-bases.sh <suite file>...
#
# Builds, one at a time, the node image each named suite starts its upgraded nodes on
# (framework/upgrade-base.js) where this host has none, with the syncthing release the
# run's own node image carries. Exits 0 once every one is on the host, 2 when a suite's
# release or the run's syncthing cannot be resolved, 3 when a build fails, 4 when an
# image under the tag carries another syncthing than its tag names.
set -uo pipefail

cd "$(dirname "$0")" || exit 99

bases=$(node framework/upgrade-base.js "$@") || exit 2
[ -n "$bases" ] || exit 0

# one build at a time on a host, whichever run asks
exec 9>/tmp/e2e-upgrade-base.lock
flock 9

while IFS=$'\t' read -r file declared ref tag syncthing; do
  if ! docker image inspect "flux-e2e-fluxos-01:$tag" >/dev/null 2>&1; then
    echo "ensure-upgrade-bases: building flux-e2e-fluxos-01:$tag from $ref on syncthing $syncthing ($declared, for $(basename "$file"))"
    if ! FLUX_E2E_TAG="$tag" SYNCTHING_VERSION="$syncthing" ../build-release-image.sh "$ref"; then
      echo "ensure-upgrade-bases: the build of $ref failed"
      exit 3
    fi
  fi
  carried=$(docker image inspect "flux-e2e-fluxos-01:$tag" --format '{{index .Config.Labels "flux.e2e.syncthing"}}')
  if [ "$carried" != "$syncthing" ]; then
    echo "ensure-upgrade-bases: flux-e2e-fluxos-01:$tag carries syncthing ${carried:-none} and the run's nodes $syncthing: remove the image and run again"
    exit 4
  fi
done <<< "$bases"
