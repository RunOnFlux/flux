#!/usr/bin/env bash
# The docker releases listed in test-infra/docker-versions, one per line, the
# default first.
#
#   usage: docker-versions.sh          # every listed version
#          docker-versions.sh default  # the default image's
#          docker-versions.sh apt <v>  # the apt version docker's noble repo gives <v>
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
list() { sed -e 's/#.*//' -e 's/[[:space:]]//g' "$REPO_ROOT/test-infra/docker-versions" | grep -v '^$'; }
case "${1:-}" in
  '') list ;;
  default) list | head -1 ;;
  apt) printf '5:%s-1~ubuntu.24.04~noble\n' "${2:?usage: docker-versions.sh apt <version>}" ;;
  *) echo "usage: docker-versions.sh [default | apt <version>]" >&2; exit 2 ;;
esac
