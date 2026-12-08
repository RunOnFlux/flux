#!/usr/bin/env bash
# Holds test-infra/docker-versions to the network: the default is the docker
# most Arcane nodes run, and every docker an Arcane node runs is listed. Asks
# the network's stats service; when that does not answer, says so and passes,
# since an unanswered question says nothing about the list.
#
#   usage: check-docker-versions.sh
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATS_URL="${STATS_URL:-https://stats.runonflux.io/fluxinfo?projection=flux}"
listed="$("$REPO_ROOT/test-infra/docker-versions.sh" | tr '\n' ' ')"
default="$("$REPO_ROOT/test-infra/docker-versions.sh" default)"
python3 -I - "$STATS_URL" "$default" "$listed" <<'PY'
import collections, json, sys, urllib.request
url, default, listed = sys.argv[1], sys.argv[2], sys.argv[3].split()
try:
    request = urllib.request.Request(url, headers={'User-Agent': 'flux-harness'})
    with urllib.request.urlopen(request, timeout=60) as response:
        nodes = json.load(response)['data']
except Exception as error:  # noqa: BLE001
    print(f'check-docker-versions: the stats service did not answer ({type(error).__name__}); not checked')
    sys.exit(0)
arcane = collections.Counter(n['flux'].get('dockerVersion') for n in nodes
                             if (n.get('flux') or {}).get('arcaneVersion') and n['flux'].get('dockerVersion'))
if not arcane:
    print('check-docker-versions: the stats service named no Arcane docker; not checked')
    sys.exit(0)
problems = []
common = arcane.most_common(1)[0][0]
if common != default:
    problems.append(f'the default is {default}, and most Arcane nodes run {common}')
problems += [f'{count} Arcane nodes run {version}, which is not listed' for version, count in arcane.items() if version not in listed]
seen = ', '.join(f'{v} on {c}' for v, c in arcane.most_common())
if problems:
    print(f'check-docker-versions: test-infra/docker-versions does not match the network ({seen}):', file=sys.stderr)
    for problem in problems:
        print(f'  {problem}', file=sys.stderr)
    sys.exit(1)
print(f'check-docker-versions: the default {default} is what Arcane runs ({seen})')
PY
