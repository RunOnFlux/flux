#!/usr/bin/env bash
#
# Memory-gated PARALLEL integration runner.
#
# run-all.sh runs every suite sequentially (~2h for the full set). This runs the
# same suites concurrently, exploiting the per-run isolation that run-all.sh +
# test-env.js already provide: each invocation auto-claims a distinct /24 (atomic
# mkdir-claim under /tmp/e2e-base-locks), stamps a unique flux-e2e-run label on
# every container/network/volume, and scopes its own cleanup to that label. So N
# suites can run side by side without colliding on subnets, fleets, or cleanup —
# each suite even builds its OWN registry/stubs (test-env.js), so suite 33 stopping
# "its" registry never touches another suite's.
#
# The ONLY shared resource is the host (CPU/RAM/dockerd). Rather than a fixed N-way
# split (which idles slots when light suites finish early and risks OOM when heavy
# 10-node fleets overlap), this launches one single-suite run-all.sh per suite and
# admits a new one only when BOTH hold:
#   * fewer than MAXN suites are in flight, AND
#   * at least MIN_FREE_MB of memory is free.
# So it self-throttles to 2 when fleets are heavy and 3 when light, never OOMs
# (an OOM-killed node is indistinguishable from a real failure — see the suite-37
# investigation), and auto-refills as suites finish.
#
# Usage (from anywhere):
#   test-infra/runner/run-parallel.sh                 # all suites, heavy-first
#   SUITES='28 37 35' test-infra/runner/run-parallel.sh   # a chosen subset
#   MAXN=2 MIN_FREE_MB=20000 test-infra/runner/run-parallel.sh
#
# Per-suite TAP + run-all output land under $E2E_LOG_DIR (default /tmp/e2e-logs/<n>/);
# progress + the final tally stream to $E2E_LOG_DIR/driver.log; capture sidecars
# (docker events, host mem/load watch, disk statistics, dmesg OOM) sit beside them
# as cap-*.log.
# Exit status is non-zero if any suite failed.

set -o pipefail   # NOTE: deliberately NOT `set -u` — empty associative-array
                  # expansions (${#A[@]} on a declared-but-empty -A array) trip
                  # "unbound variable" under -u and would abort the admit loop.

cd "$(dirname "$0")" || exit 99
RUNNER="$PWD/run-all.sh"

# The log root is established before the preflight checks rather than after them.
# Every one of those checks can refuse to start the gate, and a refusal is the
# run's whole outcome - so it is written down, not only printed at whoever
# happened to be watching the terminal.
LOGROOT="${E2E_LOG_DIR:-/tmp/e2e-logs}"
rm -rf "$LOGROOT"; mkdir -p "$LOGROOT"
DLOG="$LOGROOT/driver.log"
log(){ echo "$(date -u +%H:%M:%S) $*" | tee -a "$DLOG"; }

# Each refusal carries its own status, so a caller can tell WHICH precondition
# refused the gate and not merely that one did.
abort(){
  local code="$1"; shift
  local line
  for line in "$@"; do echo "$line" | tee -a "$DLOG"; done
  exit "$code"
}

# A host tuning bar that is not a whole number is not a lower bar - it is no bar
# at all. `[ "$x" -lt "$y" ]` on a non-numeric operand returns 2, and with
# `pipefail` but no `-e` an `if` reads 2 as false: the raise below is skipped and
# so is the ###ABORT beside it, so the gate runs on exactly the unraised host the
# block exists to refuse - a false red wearing a product bug's clothes, which is
# the failure these blocks were written to prevent. Both operands are checked
# here, before either is compared.
require_int(){
  case "$2" in
    '' | *[!0-9]*)
      abort 93 "###ABORT $1 is '$2', which is not a whole number." \
               "Set it to a number, or unset it to take the default." ;;
  esac
}

# Same host-FluxOS guard as run-all.sh (which every suite also runs through) -
# checked here too so the gate fails in one second instead of launching 48
# suites that each abort individually. See run-all.sh for the full rationale.
if [ -z "${E2E_ALLOW_HOST_FLUXOS:-}" ]; then
  for unit in fluxos.service flux-watchdog.timer flux-watchdog.service; do
    if systemctl is-active --quiet "$unit" 2>/dev/null; then
      abort 97 "###ABORT host FluxOS is running ($unit is active) - it stops/adopts harness containers." \
               "Stop it for the run:  sudo systemctl stop flux-watchdog.timer flux-watchdog.service fluxos.service" \
               "Or set E2E_ALLOW_HOST_FLUXOS=1 to run anyway."
    fi
  done
fi

# The other way a gate is wrong before it starts: an image built from an older
# tree runs this branch's suites and fails as though the product were broken. A
# stale syncthing-stub cost a whole 85-suite gate on 2026-08-11. Decide it once,
# in a second, rather than let the suites discover it one confusing failure at a
# time - and tell the per-suite runners it is settled so they do not each repeat
# a check that walks the whole build context.
if ! "$PWD/../verify-images.sh"; then
  abort 96 "###ABORT images do not match the tree - see above."
fi
export E2E_IMAGES_VERIFIED=1

# The default image runs the docker the network's nodes run (check-docker-versions.sh).
if ! "$PWD/../check-docker-versions.sh"; then
  abort 92 "###ABORT test-infra/docker-versions does not match the network - see above."
fi

# The kernel neighbor (ARP) table must hold every container across every
# concurrent fleet. At the default hard cap (gc_thresh3=1024) six 10-node
# fleets overflow it: new entries are refused, packets to whichever addresses
# lost the lottery silently drop, and one node per fleet goes dark while the
# host sits idle - a before-all boot timeout wearing a product bug's clothes
# (gate-3 suite 1209, and five suites of gate 4, were exactly this;
# /proc/net/stat/arp_cache table_fulls is the tell). Checked and raised here
# because a gate on an overflowing host produces false reds by design.
NEIGH_MIN="${E2E_NEIGH_GC_THRESH3:-8192}"
require_int E2E_NEIGH_GC_THRESH3 "$NEIGH_MIN"
neigh_now=$(sysctl -n net.ipv4.neigh.default.gc_thresh3 2>/dev/null || echo 0)
require_int net.ipv4.neigh.default.gc_thresh3 "$neigh_now"
if [ "$neigh_now" -lt "$NEIGH_MIN" ]; then
  sudo -n sysctl -q -w \
    "net.ipv4.neigh.default.gc_thresh1=$((NEIGH_MIN / 4))" \
    "net.ipv4.neigh.default.gc_thresh2=$((NEIGH_MIN / 2))" \
    "net.ipv4.neigh.default.gc_thresh3=$NEIGH_MIN" 2>/dev/null
  neigh_now=$(sysctl -n net.ipv4.neigh.default.gc_thresh3 2>/dev/null || echo 0)
  if [ "$neigh_now" -lt "$NEIGH_MIN" ]; then
    abort 95 "###ABORT neighbor table cap too small (gc_thresh3=$neigh_now < $NEIGH_MIN) and could not raise it." \
             "Raise it for the run:  sudo sysctl -w net.ipv4.neigh.default.gc_thresh3=$NEIGH_MIN (and thresh1/2 to a quarter/half)" \
             "Or lower the bar deliberately with E2E_NEIGH_GC_THRESH3."
  fi
  echo "# neighbor table cap raised to gc_thresh3=$neigh_now for the gate"
fi

# systemd's first act is to create an inotify instance to watch cgroups, and
# fs.inotify.max_user_instances is a PER-UID, HOST-WIDE pool that every container
# draws from as root. Exhaust it and systemd cannot allocate its manager object:
# PID 1 exits 255, having written the reason to /dev/console, which a container
# without a TTY does not have. No docker logs, no journal (journald never started)
# - the silent exit-255 class that went unexplained for three gates and survived
# six reproduction attempts, because a solo run never exhausts a host-wide pool.
#
# Every node's systemd holds instances for as long as the node runs, so the pool is
# sized far above any gate's need: an instance costs only a little kernel memory.
INOTIFY_MIN="${E2E_INOTIFY_MAX_USER_INSTANCES:-8192}"
require_int E2E_INOTIFY_MAX_USER_INSTANCES "$INOTIFY_MIN"
ino_now=$(sysctl -n fs.inotify.max_user_instances 2>/dev/null || echo 0)
require_int fs.inotify.max_user_instances "$ino_now"
if [ "$ino_now" -lt "$INOTIFY_MIN" ]; then
  sudo -n sysctl -q -w "fs.inotify.max_user_instances=$INOTIFY_MIN" 2>/dev/null
  ino_now=$(sysctl -n fs.inotify.max_user_instances 2>/dev/null || echo 0)
  if [ "$ino_now" -lt "$INOTIFY_MIN" ]; then
    abort 94 "###ABORT inotify instance pool too small (max_user_instances=$ino_now < $INOTIFY_MIN) and could not raise it." \
             "Every node's systemd needs one and the pool is host-wide, so a gate on this host" \
             "produces silent exit-255 boot deaths by design." \
             "Raise it for the run:  sudo sysctl -w fs.inotify.max_user_instances=$INOTIFY_MIN" \
             "Or lower the bar deliberately with E2E_INOTIFY_MAX_USER_INSTANCES."
  fi
  echo "# inotify instance pool raised to max_user_instances=$ino_now for the gate"
fi

MAXN="${MAXN:-3}"
MIN_FREE_MB="${MIN_FREE_MB:-15000}"
# Don't admit a new suite while the box is already CPU-saturated. Memory never
# binds on a big host (lesson from the first full gate: 3 fleets used ~3GB of
# 61GB) — CPU does, and a fleet admitted onto a hot box boots so slowly it can
# blow event-wait budgets while perfectly healthy. This is a launch-time backstop
# only; the boot semaphore in test-env.js is what serialises the contended phase
# itself (suites boot fleets mid-run too, which no admit gate can see).
MAX_LOAD="${MAX_LOAD:-$(( $(nproc) * 3 / 4 ))}"

# Default order: heavy reconciler/fleet suites first so the long pole starts ASAP;
# everything else after. Derived from tests/ so new suites are picked up; override
# with SUITES='..' (space-separated numeric prefixes).
if [ -z "${SUITES:-}" ]; then
  all=$(ls tests/*.js 2>/dev/null | sed -E 's#.*/([0-9]+)-.*#\1#' | sort -u)
  heavy=""; light=""
  for n in $all; do
    if [ "$((10#$n))" -ge 28 ]; then heavy="$heavy $n"; else light="$light $n"; fi
  done
  SUITES="$heavy $light"
fi

# A suite that upgrades a node declares the release it starts it on, on its first line
# (`// upgrades-from: release` or `// upgrades-from: vX.Y.Z`, see
# framework/upgrade-base.js). Every such image the chosen suites need is built before
# anything is launched, and the gate refuses when one cannot be, rather than letting
# the suite fail inside the run.
chosen_files=()
for s in $SUITES; do
  for f in tests/${s}-*.js; do [ -e "$f" ] && chosen_files+=("$f"); done
done
if [ ${#chosen_files[@]} -gt 0 ] && ! ./ensure-upgrade-bases.sh "${chosen_files[@]}" 2>&1 | tee -a "$DLOG"; then
  abort 91 "###ABORT a suite's upgrade base could not be built - see above."
fi

# A suite whose subject is docker's own behaviour says so in its first lines
# (`// docker: each`) and runs once more on every other docker in
# test-infra/docker-versions, from the images built under FLUX_E2E_TAG-d<version>.
# Each run is a slot of its own, <suite>-d<version>; the images of every version a
# slot needs are verified before anything is launched.
SLOTS="$SUITES"
other_dockers=$(../docker-versions.sh | tail -n +2)
docker_slots=""
for f in "${chosen_files[@]}"; do
  head -5 "$f" | grep -qx '// docker: each' || continue
  n=$(basename "$f" | sed -E 's#^([0-9]+)-.*#\1#')
  for v in $other_dockers; do docker_slots="$docker_slots ${n}-d${v}"; done
done
if [ -n "$docker_slots" ]; then
  for v in $other_dockers; do
    if ! FLUX_E2E_TAG="${FLUX_E2E_TAG:-latest}-d${v}" "$PWD/../verify-images.sh"; then
      abort 96 "###ABORT the docker ${v} images do not match the tree - build them with DOCKER_VERSIONS=all."
    fi
  done
  SLOTS="$SLOTS$docker_slots"
fi

free_mb(){ free -m | awk '/^Mem:/{print $7}'; }
load_1m(){ cut -d' ' -f1 /proc/loadavg | cut -d. -f1; }   # integer part is enough for a gate

# Gate-level sweep of harness-owned docker objects. run-all.sh disables ryuk
# (see the comment there), so a crashed suite's leftovers are no longer reaped
# automatically. Sweep before the gate (a dirty box makes every suite instant-fail
# on subnet collisions) and after it (leave the box clean).
#
# A leftover is an object no live process owns, and that is exactly what this
# asks. Every container, network and volume the harness creates carries
# flux-e2e-run=<RUN_LABEL>, and a run writes that label into the /24 claim it
# holds, so a live run's label is readable from outside it and anything else
# carrying the key belongs to a run that is gone. Nothing here is box-exclusive:
# a concurrent run-all.sh, or a second gate, keeps its own objects.
#
# The claim root and the boot lock are NOT swept, and must not be. Both already
# reclaim per entry on owner liveness - _scan_and_claim takes a dead run's /24
# under flock (run-all.sh), and bootQueue drops a ticket whose pid is gone on
# every read (framework/boot-lock.js) - so removing either wholesale reclaims
# nothing that is not already reclaimed, and takes the coordination state that
# live runs are holding. That is what destroyed another session's fleet on
# 2026-09-12: its containers, every flux-test- network, and then the claims and
# boot mutex its suites were still waiting on.
LOCK_ROOT="${E2E_BASE_LOCK_DIR:-/tmp/e2e-base-locks}"

# The run labels a live process holds. A claim whose owner is gone contributes
# nothing, which is what makes that run's objects sweepable.
live_run_labels(){
  local claim owner
  for claim in "$LOCK_ROOT"/*; do
    [ -d "$claim" ] || continue
    owner="$(cat "$claim/pid" 2>/dev/null)"
    [ -n "$owner" ] || continue
    kill -0 "$owner" 2>/dev/null || continue
    cat "$claim/run-label" 2>/dev/null
  done
}

# A live claim that names no run label is a run this sweep cannot identify - a
# run-all.sh from a clone predating the label file, or one already in flight when
# this gate started. Its objects are indistinguishable from leftovers, so the sweep
# stands down rather than guess. Identification is what makes the sweep safe; where
# it is unavailable the old box-exclusive caution is the only correct answer.
unidentified_live_runs(){
  local claim owner
  for claim in "$LOCK_ROOT"/*; do
    [ -d "$claim" ] || continue
    owner="$(cat "$claim/pid" 2>/dev/null)"
    [ -n "$owner" ] || continue
    kill -0 "$owner" 2>/dev/null || continue
    [ -s "$claim/run-label" ] && continue
    printf '  %s.0/24 held by pid %s, which names no run label\n' "${claim##*/}" "$owner"
  done
}

# The ids in $1 that are not in $2. An empty $2 is a pattern file with no patterns,
# so every id survives it - which is the right answer when no run is live.
not_owned(){
  [ -n "$1" ] || return 0
  printf '%s\n' "$1" | grep -vxF -f <(printf '%s\n' "$2")
}

# The ids of one object type matching a label filter. Three listers behind one
# name, so the same question can be asked of containers, networks and volumes
# without writing the subtraction out three times.
ids_by_label(){                  # $1 'ps'|'network'|'volume'  $2 label filter
  case "$1" in
    ps)      docker ps -aq --filter "$2" 2>/dev/null;;
    network) docker network ls -q --filter "$2" 2>/dev/null;;
    volume)  docker volume ls -q --filter "$2" 2>/dev/null;;
  esac
}

live_ids(){                      # $1 kind  $2 live labels
  local lbl
  for lbl in $2; do ids_by_label "$1" "label=flux-e2e-run=$lbl"; done
}

sweep_harness_leftovers(){
  local labels all unnamed containers volumes unknown

  # Listed before the live runs are read. A run claims its base, naming its label,
  # before it creates anything, so every object listed here belongs to a run the
  # read below finds live, or to one that has ended.
  containers="$(ids_by_label ps label=flux-e2e-run)"
  all="$(ids_by_label network label=flux-e2e-run)"
  unnamed="$(docker network ls --format '{{.ID}} {{.Name}}' 2>/dev/null | grep ' flux-test-' | awk '{print $1}' \
    | grep -vxF -f <(printf '%s\n' "$all"))"
  volumes="$(ids_by_label volume label=flux-e2e-run)"

  unknown="$(unidentified_live_runs)"
  if [ -n "$unknown" ]; then
    log "SKIP    sweep - a live run cannot be identified, so its objects cannot be told from leftovers"
    printf '%s\n' "$unknown" | tee -a "$DLOG"
    return 0
  fi

  labels="$(live_run_labels)"

  # -fv, or every force-removed container orphans its ANONYMOUS volumes. An image
  # with a VOLUME directive (mongo declares /data/db) gets one per container, and
  # they carry com.docker.volume.anonymous rather than our label - so the volume
  # sweep below cannot see them and nothing ever reclaims them. Measured on chud
  # after a gate: 34 dangling volumes, 8.9GB in local volumes with 2.2GB
  # reclaimable. testcontainers' own teardown already passes removeVolumes, so this
  # is only about the containers a sweep takes rather than a suite.
  not_owned "$containers" "$(live_ids ps "$labels")" \
    | xargs -r docker rm -fv >/dev/null 2>&1

  # Networks are taken by label, and by name as well: runLabels() is empty without
  # E2E_RUN_LABEL, so a suite run outside run-all.sh leaves a flux-test- network
  # carrying no label for any filter to find. An unlabelled network belonging to a
  # LIVE fleet survives anyway - a network with attached endpoints refuses removal,
  # and those containers are unlabelled too, so this sweep never detaches them.
  { not_owned "$all" "$(live_ids network "$labels")"
    [ -n "$unnamed" ] && printf '%s\n' "$unnamed"
  } | sort -u | xargs -r docker network rm >/dev/null 2>&1

  not_owned "$volumes" "$(live_ids volume "$labels")" \
    | xargs -r docker volume rm >/dev/null 2>&1
}
sweep_harness_leftovers

# ---- capture sidecars (best-effort; ended with the driver) ----
# Every capture waits on a pipe this driver holds the only write end of, and
# ends when the pipe reaches end of file. A process closes every file it holds
# however it dies, SIGKILL included, so the captures end with the driver. The
# dmesg capture's root half ends itself the same way: an unprivileged kill
# cannot reach `sudo` or `dmesg`, and `dmesg -wT` notices a closed reader only
# at the next kernel message. A long-lived process this driver starts must not
# inherit the write end, or the pipe stays open while it lives: each launch
# closes it.
capture_memory(){
  while true; do
    echo "$(date -u +%H:%M:%S) avail=$(free_mb)MB load=$(cut -d' ' -f1 /proc/loadavg) containers=$(docker ps -q 2>/dev/null | wc -l)"
    sleep 5
  done
}
# Extended statistics of the box's disks every 5 s, flushes included (f/s, f_await):
# what a run's file writes and fsyncs waited on. Loop and optical devices are left
# out; every node's volumes sit on the disks listed.
capture_io(){
  local disks
  disks=$(lsblk -dno NAME -e 7,11 2>/dev/null | tr '\n' ' ')
  if ! command -v iostat >/dev/null 2>&1 || [ -z "${disks// }" ]; then
    echo "no iostat, or no disk to watch: nothing recorded"
    return
  fi
  # shellcheck disable=SC2086
  S_TIME_FORMAT=ISO exec iostat -x -t -y 5 $disks
}
# Runs with the pipe's read end as its standard input. An asynchronous command
# reads /dev/null unless told otherwise, so the root half is handed it as fd 3.
run_captures(){
  local mem events io
  exec 3<&0
  sudo -n sh -c 'dmesg -wT & d=$!; read -r _; kill "$d"' 2>/dev/null <&3 \
    | grep --line-buffered -iE 'oom|killed process' > "$LOGROOT/cap-dmesg.log" &
  capture_memory > "$LOGROOT/cap-mem.log" 2>&1 &
  mem=$!
  capture_io > "$LOGROOT/cap-io.log" 2>&1 &
  io=$!
  docker events --filter event=die --filter event=kill --filter event=oom \
    --format '{{.Time}} {{.Action}} name={{.Actor.Attributes.name}} exitCode={{.Actor.Attributes.exitCode}}' \
    > "$LOGROOT/cap-events.log" 2>&1 &
  events=$!
  read -r _ <&3
  kill "$mem" "$events" "$io" 2>/dev/null
}
exec {CAPTURE_HOLD}> >(run_captures)
stop_captures(){
  exec {CAPTURE_HOLD}>&-
}
trap stop_captures EXIT

declare -A PID2SUITE

# A slot is a suite number, or <number>-d<docker version> for its run on another
# docker. Its lines name the suite by number, as every reader of this log
# matches it, and the docker after it.
slot_label(){
  local s=$1
  case "$s" in
    *-d*) printf '%s docker=%s' "${s%%-d*}" "${s#*-d}" ;;
    *) printf '%s' "$s" ;;
  esac
}

launch(){
  local s=$1 n=${1%%-d*} tag=${FLUX_E2E_TAG:-latest}
  case "$s" in *-d*) tag="${tag}-d${s#*-d}" ;; esac
  FLUX_E2E_TAG="$tag" SUITE_GLOB="tests/${n}-*.js" E2E_RUN_LABEL="par-${s}-$$" E2E_LOG_DIR="$LOGROOT/$s" \
    bash "$RUNNER" > "$LOGROOT/$s.out" 2>&1 {CAPTURE_HOLD}>&- &
  PID2SUITE[$!]=$s
  log "LAUNCH  suite $(slot_label "$s") pid=$! inflight=${#PID2SUITE[@]} avail=$(free_mb)MB"
}

reap(){
  local pid s rc res
  for pid in "${!PID2SUITE[@]}"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid"; rc=$?
      s=${PID2SUITE[$pid]}
      res=$(grep -aoE '###RUN-DONE.*' "$LOGROOT/$s.out" 2>/dev/null | tail -1)
      log "DONE    suite ${s%%-d*} rc=$rc$(case "$s" in *-d*) printf ' docker=%s' "${s#*-d}" ;; esac) :: ${res:-<no RUN-DONE marker>}"
      unset 'PID2SUITE[$pid]'
    fi
  done
}

log "START   MAXN=$MAXN MIN_FREE_MB=$MIN_FREE_MB MAX_LOAD=$MAX_LOAD suites=$(echo $SLOTS | wc -w) head=$(git -C "$PWD" rev-parse --short HEAD 2>/dev/null)"
for s in $SLOTS; do
  while :; do
    reap
    if [ "${#PID2SUITE[@]}" -lt "$MAXN" ] && [ "$(free_mb)" -gt "$MIN_FREE_MB" ] && [ "$(load_1m)" -lt "$MAX_LOAD" ]; then break; fi
    sleep 3
  done
  launch "$s"
  sleep 2   # small stagger so two fleets don't boot in lockstep
done
while [ "${#PID2SUITE[@]}" -gt 0 ]; do reap; sleep 3; done

# ---- aggregate ----
log "===== AGGREGATE ====="
pass=0; fail=0; failed=""
for s in $SLOTS; do
  rd=$(grep -aoE '###RUN-DONE suites_pass=[0-9]+ suites_fail=[0-9]+' "$LOGROOT/$s.out" 2>/dev/null | tail -1)
  sp=$(printf '%s' "$rd" | sed -nE 's/.*suites_pass=([0-9]+).*/\1/p')
  sf=$(printf '%s' "$rd" | sed -nE 's/.*suites_fail=([0-9]+).*/\1/p')
  # a slot passes when its run-all reported >=1 suite and zero failures. Never
  # match 'suites_pass=1' literally: a slot's glob can run SEVERAL suite files
  # (28 and 32 run two each), which a literal match miscounts as a failure.
  if [ "${sp:-0}" -ge 1 ] && [ "${sf:-1}" -eq 0 ]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1)); failed="$failed $s"
  fi
done
sweep_harness_leftovers

log "RESULT  suites_pass=$pass suites_fail=$fail FAILED:[$failed ]"
log "###PAR-DONE"
[ "$fail" -eq 0 ]
