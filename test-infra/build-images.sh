#!/usr/bin/env bash
# Build every image the harness runs, under one tag.
#
# One box hosts more than one branch's harness work at a time and the image
# names are fixed, so an untagged rebuild silently replaces whatever another
# branch built - and a run then mixes this branch's tree with that branch's
# images, which fails in ways that look like product bugs. Tag per branch and
# both can sit side by side:
#
#   FLUX_E2E_TAG=placement ./test-infra/build-images.sh
#   FLUX_E2E_TAG=placement npx mocha "tests/76-*.js" --timeout 400000
#
# The default tag is `latest`, which is what an untagged `docker build`
# produces, so single-branch use is unchanged.
#
# Pass image names to build a subset:
#   FLUX_E2E_TAG=placement ./test-infra/build-images.sh fluxos-01 external-http-stub
#
# Every image is stamped with `flux.e2e.src`, the digest of the sources it was
# built from (test-infra/image-digest.sh). verify-images.sh recomputes that from
# the working tree before a run and refuses to start when they differ, so an
# image left behind by another branch cannot quietly decide a gate.
set -euo pipefail

TAG="${FLUX_E2E_TAG:-latest}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# The syncthing the node image runs: one of the versions in
# test-infra/syncthing-versions, the first when unset. Each version is an image
# of its own, so build each under its own tag:
#
#   FLUX_E2E_TAG=placement-st2015 SYNCTHING_VERSION=2.0.15 ./test-infra/build-images.sh
SYNCTHING_VERSION="${SYNCTHING_VERSION:-$(head -1 test-infra/syncthing-versions)}"
if ! grep -qx "$SYNCTHING_VERSION" test-infra/syncthing-versions; then
  echo "build-images: syncthing ${SYNCTHING_VERSION} is not one of test-infra/syncthing-versions" >&2
  exit 1
fi

# Where the node image takes its Ubuntu packages from. Passed through only when set, so
# the default stays whatever the Dockerfile declares and an ordinary build is unchanged.
# A box that cannot reach Canonical names a mirror instead:
#
#   UBUNTU_MIRROR=http://mirrors.edge.kernel.org/ubuntu ./test-infra/build-images.sh
#
# It reaches the node image only. No stub uses apt - they are node:20-slim plus npm - so
# there is nothing to thread it through to.
# if/then rather than `[ ... ] && ...`: under `set -e` an AND-list whose test fails is a
# non-zero statement, so the unset case - the normal one - would abort the build script.
MIRROR_ARGS=()
if [ -n "${UBUNTU_MIRROR:-}" ]; then
  MIRROR_ARGS+=(--build-arg "UBUNTU_MIRROR=${UBUNTU_MIRROR}")
fi
if [ -n "${UBUNTU_SECURITY_MIRROR:-}" ]; then
  MIRROR_ARGS+=(--build-arg "UBUNTU_SECURITY_MIRROR=${UBUNTU_SECURITY_MIRROR}")
fi
# The node's docker: one of test-infra/docker-versions, the first when unset. The
# default's images are built under FLUX_E2E_TAG and every other version's under
# FLUX_E2E_TAG-d<version> (verify-images.sh holds each tag to its version), so
# DOCKER_VERSIONS=all builds the whole matrix:
#
#   FLUX_E2E_TAG=gate DOCKER_VERSIONS=all ./test-infra/build-images.sh
#   FLUX_E2E_TAG=gate-d29.10.0 DOCKER_VERSION=29.10.0 ./test-infra/build-images.sh
if [ "${DOCKER_VERSIONS:-}" = all ]; then
  for version in $(test-infra/docker-versions.sh); do
    if [ "$version" = "$(test-infra/docker-versions.sh default)" ]; then
      FLUX_E2E_TAG="$TAG" DOCKER_VERSION="$version" DOCKER_VERSIONS= "$REPO_ROOT/test-infra/build-images.sh" "$@"
    else
      FLUX_E2E_TAG="${TAG}-d${version}" DOCKER_VERSION="$version" DOCKER_VERSIONS= "$REPO_ROOT/test-infra/build-images.sh" "$@"
    fi
  done
  exit 0
fi
DOCKER_VERSION="${DOCKER_VERSION:-$(test-infra/docker-versions.sh default)}"
if ! test-infra/docker-versions.sh | grep -qx "$DOCKER_VERSION"; then
  echo "build-images: docker ${DOCKER_VERSION} is not one of test-infra/docker-versions" >&2
  exit 1
fi
MIRROR_ARGS+=(--build-arg "DOCKER_VERSION=$(test-infra/docker-versions.sh apt "$DOCKER_VERSION")")

# The stub set is DERIVED, never listed: it differs by lineage (v9 carries a
# fluxdrive-stub the development lineage neither builds nor references), and a
# hardcoded list silently skips whichever image the other lineage added.
mapfile -t STUBS < <(
  for dir in test-infra/*/; do
    [ -f "${dir}Dockerfile" ] && basename "$dir"
  done
)

build_fluxos() {
  # The fixture binaries the suites need (test-infra/fixtures.sh): gitignored,
  # so they survive branch switches and are easy to forget after a clean. Each is
  # built only when a product is missing or older than its sources. Built BEFORE
  # the digest is taken - they sit in the build context, so they are part of
  # what the image is.
  local fixture
  for fixture in $(test-infra/fixtures.sh stale); do
    echo "==> fixture ${fixture}"
    bash "${fixture}/build.sh"
  done
  echo "==> flux-e2e-fluxos-01:${TAG} (syncthing ${SYNCTHING_VERSION}, docker ${DOCKER_VERSION})"
  docker build -f test-infra/Dockerfile.fluxos \
    ${MIRROR_ARGS[@]+"${MIRROR_ARGS[@]}"} \
    --build-arg "SYNCTHING_VERSION=${SYNCTHING_VERSION}" \
    --label "flux.e2e.src=$(test-infra/image-digest.sh fluxos-01)" \
    --label "flux.e2e.syncthing=${SYNCTHING_VERSION}" \
    --label "flux.e2e.docker=${DOCKER_VERSION}" \
    -t "flux-e2e-fluxos-01:${TAG}" .
}

build_stub() {
  echo "==> flux-e2e-$1:${TAG}"
  # The tag reaches every stub so one can build FROM the node image under the same
  # tag; a stub whose Dockerfile declares no such ARG ignores it. external-http-stub
  # does, which is why fluxos-01 is built first - and why its digest folds in the
  # node image's, so a stale base makes the stub read stale too.
  docker build --build-arg "FLUX_E2E_TAG=${TAG}" \
    --label "flux.e2e.src=$(test-infra/image-digest.sh "$1")" \
    -t "flux-e2e-$1:${TAG}" "test-infra/$1"
}

targets=("$@")
if [ ${#targets[@]} -eq 0 ]; then
  targets=(fluxos-01 "${STUBS[@]}")
fi

for target in "${targets[@]}"; do
  if [ "$target" = "fluxos-01" ]; then
    build_fluxos
  else
    build_stub "$target"
  fi
done

echo
echo "built under tag '${TAG}':"
docker images --format '  {{.Repository}}:{{.Tag}}  {{.CreatedSince}}' \
  | grep -E "flux-e2e-.*:${TAG}\b" || true
echo
echo "run with:  FLUX_E2E_TAG=${TAG} npx mocha \"tests/NN-*.js\" --timeout 400000"
