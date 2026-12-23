#!/bin/bash
set -e

ip addr add 169.254.43.43/32 dev lo 2>/dev/null || true

# Every mount shared, as systemd makes them at boot on a real host. syncthing
# runs in a mount namespace that is a slave of the node's, and a slave receives
# the app volumes FluxOS mounts after syncthing starts only from a shared mount.
mount --make-rshared /

# A default route, or deliberately none - declared by the suite, never inherited
# from the topology.
#
# The harness network is created Internal, so docker gives the container no
# default route at all. FluxOS decides whether this node holds a fixed public
# address by asking which device its internet traffic leaves by
# (fluxNetworkHelper.hasPublicIpOnInterface), so left to the wiring there is no
# such device, EVERY node reads UNKNOWN, and suite 21's static_ip deferrals
# never fire.
#
# This restores the FACT, not connectivity: an internal network's gateway
# forwards nothing outward, so the fleet stays exactly as isolated as Internal
# makes it. Installed here because a node reads its address once during boot -
# anything applied after the fleet is up is never seen.
#
# NOT swallowed. A `|| true` here would make the one failure that matters -
# the route not being installable - look exactly like a node that was never
# asked for one, and the suite would then fail somewhere far away on a
# classification it could not explain.
if [ -n "$FLUX_E2E_DEFAULT_ROUTE" ]; then
  if ! ip route replace default via "$FLUX_E2E_DEFAULT_ROUTE"; then
    echo "ERROR: could not install default route via $FLUX_E2E_DEFAULT_ROUTE;" \
         "this node would not read STATIC and any static-IP assertion would fail" >&2
    exit 1
  fi
fi

# App installs mount each app's FLUXFSVOL via `mount -o loop`. Loop devices are a
# shared host-kernel resource (not namespaced): the kernel hands out the lowest free
# number box-wide, across every fleet running on it, and a node can open only the
# device files its own /dev holds - the kernel's on-demand creation does not reach
# it. A number past this pool fails the mount with "failed to setup loop device", so
# the pool covers every volume the box's concurrent fleets mount at once, with room
# over: 256. Existing devices are skipped, so this is idempotent.
for i in $(seq 0 255); do
  [ -e "/dev/loop$i" ] || mknod -m660 "/dev/loop$i" b 7 "$i" 2>/dev/null || true
done

# A node whose app disk is a filesystem of its own, of FLUX_E2E_APP_DISK_GIB GiB:
# a sparse XFS image on the node's volume, mounted over it at /mnt/appdata, so
# app volume images, the node's docker and anything a suite writes there share a
# disk of that size, as they share a node's /dat. Through a device-mapper device,
# as a node's disk is: FluxOS places no image on a filesystem mounted from a loop
# device. The device and its loop go with the last mount of them, when the node's
# container does; a restarted node mounts the same image again.
if [ -n "$FLUX_E2E_APP_DISK_GIB" ]; then
  img=/mnt/appdata/.app-disk.img
  name="flux-$(hostname)-appdisk"
  [ -f "$img" ] || { truncate -s "${FLUX_E2E_APP_DISK_GIB}G" "$img" && mkfs.xfs -q "$img"; }
  if ! findmnt -n -o SOURCE /mnt/appdata | grep -q "^/dev/mapper/$name"; then
    loop="$(losetup -f --show "$img")"
    dmsetup create --noudevsync "$name" --table "0 $(blockdev --getsz "$loop") linear $loop 0"
    dmsetup mknodes "$name"
    mount "/dev/mapper/$name" /mnt/appdata
    dmsetup remove --deferred "$name"
    losetup -d "$loop"
  fi
fi

# A node that keeps the app swap pool, as an Arcane host does: /dat an XFS mount
# and no container marker. Its swap chunks are the host kernel's swap devices, so
# a suite with such a node runs alone (E2E_HOST_KERNEL=1). The image is sparse and
# lives on the node's volume, so a restarted node mounts the same pool again.
if [ "$FLUX_E2E_SWAP_POOL" = "true" ]; then
  img=/mnt/appdata/dat-xfs.img
  mkdir -p /mnt/appdata /dat
  [ -f "$img" ] || { truncate -s 32G "$img" && mkfs.xfs -q "$img"; }
  mountpoint -q /dat || mount -o loop "$img" /dat
  rm -f /.dockerenv
fi

mkdir -p /dat/var/lib/fluxd \
         /dat/usr/lib/syncthing \
         /dat/usr/lib/fluxbenchd \
         /dat/usr/lib/fluxwatchdog \
         /mnt/appdata/flux-apps

# A node whose apps folder is reached through a symlink: FLUX_APPS_FOLDER names
# the link, and this points it at the real folder.
if [ -n "$FLUX_E2E_APPS_FOLDER_TARGET" ]; then
  ln -sfn "$FLUX_E2E_APPS_FOLDER_TARGET" "$FLUX_APPS_FOLDER"
fi

# Mount a filesystem image through a device-mapper device of its own, so a suite
# can freeze it (every write held) or suspend the device (every read and write
# held), framework/host-stall.js. Device-mapper names are the host kernel's, so
# each carries the node's hostname. The device and its loop are released lazily:
# both go away with the last mount of them, when the node's container does.
mount_stallable() {
  local img="$1" mnt="$2" name loop
  mountpoint -q "$mnt" && return 0
  name="flux-$(hostname)-$(basename "$mnt")"
  loop="$(losetup -f --show "$img")"
  dmsetup create --noudevsync "$name" --table "0 $(blockdev --getsz "$loop") linear $loop 0"
  dmsetup mknodes "$name"
  mount "/dev/mapper/$name" "$mnt"
  dmsetup remove --deferred "$name"
  losetup -d "$loop"
}

# A node whose docker data a suite stalls (framework/host-stall.js) keeps it on a
# filesystem of its own, mounted before docker starts. Holding it holds docker's
# threads in the kernel, which is what a stalled host does to docker. The image
# lives on the node's volume, so a restarted node mounts the same data again.
if [ "$FLUX_FREEZABLE_DOCKER_ROOT" = "true" ]; then
  img=/mnt/appdata/docker-root.img
  [ -f "$img" ] || { truncate -s 8G "$img" && mkfs.ext4 -q -F "$img"; }
  mkdir -p /mnt/appdata/docker
  mount_stallable "$img" /mnt/appdata/docker
fi

# A node whose container directories a suite freezes (framework/host-stall.js
# freezeContainers) keeps them on a filesystem of their own, inside docker's data
# root, mounted before docker starts. Frozen, docker's own records of its
# containers are held and its image and layer stores are not.
if [ "$FLUX_FREEZABLE_CONTAINER_ROOT" = "true" ]; then
  img=/mnt/appdata/docker-containers.img
  [ -f "$img" ] || { truncate -s 2G "$img" && mkfs.ext4 -q -F "$img"; }
  mkdir -p /mnt/appdata/docker/containers
  mount_stallable "$img" /mnt/appdata/docker/containers
fi

# In stub mode FluxOS only needs somewhere to read an API key from; the calls
# themselves go to the shared stub. In binary mode the config is syncthing's own
# and this fixture must not be in the way of it.
if [ "$FLUX_SYNCTHING_MODE" != "binary" ]; then
  cp /flux/test-infra/fixtures/syncthing-config.xml /dat/usr/lib/syncthing/config.xml 2>/dev/null || true
fi

# The node's config overlay: its per-node file with the runner's overrides over it.
/flux/test-infra/write-node-config.sh

# A node whose discovery the harness has started rejoins the mesh by itself on
# every later start, the run's own discoveryAutostart notwithstanding.
node /flux/test-infra/rejoin-discovery.cjs apply

# The image ships these installed, which is the state a node is in on every boot
# after its first. A suite that wants to exercise the install asks for a node
# without them, and gets one here - before FluxOS starts, so monitorSystem()
# meets the same absence a real first boot does.
#
# Purge, not remove: a removed package leaves its configuration behind and
# dpkg-query reports `deinstall ok config-files`, which is neither installed nor
# absent. getPackageVersion returns '' for that as well as for absent, so the
# node would behave plausibly while sitting in a state no real node is ever in.
if [ "$FLUX_APT_SEEDED" = "false" ]; then
  DEBIAN_FRONTEND=noninteractive apt-get purge -y chrony syncthing netcat-openbsd >/dev/null 2>&1 || true
fi

# A source apt cannot reach, ALONGSIDE the good one rather than instead of it.
# apt-get update then exits non-zero exactly as it does on a real node behind an
# unreachable mirror, an expired key or a DNS blip - while the packages queued
# behind that failure stay installable from the repository the image built, so a
# node that survives the failure still finishes its checks. Replacing the good
# source instead would fail the installs too, and prove only that a broken node
# stays broken.
if [ "$FLUX_APT_BAD_SOURCE" = "true" ]; then
  echo "deb [trusted=yes] file:///opt/flux-apt-repo-does-not-exist ubuntu main" \
    > /etc/apt/sources.list.d/flux-e2e-unreachable.list
fi

# A firewalled node boots with ufw active as its install leaves it, before
# dockerd and FluxOS start, so FluxOS meets an active firewall and adds its own
# rules on top exactly as it does on a node.
#
# Legacy: fluxnode-multitool install_pro.sh, rule for rule, with this node's ssh
# port (22). Arcane: the ISO (flux_iso flux_fs/conf/user.rules - ufw's stock
# policies and a limit on OpenSSH) plus the FluxadmSSH profile flux_configd
# writes (config_builder.py, FluxadmSshUfwConfig), which FluxOS then allows.
# flux_configd's own runtime rules - its config webserver, the app profiles it
# manages and the SSDP reply rule behind NAT - are not reproduced: nothing here
# runs flux_configd.
#
# The OpenSSH profile comes with openssh-server. The ISO ships it, so an Arcane
# node gets the profile the package installs. The legacy installer's
# `ufw limit OpenSSH` fails silently where openssh-server is absent, so a legacy
# node carries that rule only when the profile exists.
#
# NOT swallowed: a node that should be firewalled and is not would pass every
# assertion about a firewall it does not have.
if [ "$FLUX_FIREWALL" = "true" ]; then
  if [ -n "$FLUXOS_PATH" ]; then
    cat > /etc/ufw/applications.d/openssh-server <<PROFILE
[OpenSSH]
title=Secure shell server, an rshd replacement
description=OpenSSH is a free implementation of the Secure Shell protocol.
ports=22/tcp
PROFILE
    cat > /etc/ufw/applications.d/fluxadm-ssh <<PROFILE
[FluxadmSSH]
title=Fluxadm admin ssh port
description=Temporary debug port until we get decent error reporting
ports=$((${FLUX_API_PORT:-16127} - 5))/tcp
PROFILE
    ufw_baseline="logging low
limit OpenSSH"
  else
    ufw_baseline="allow 22/tcp
logging on
default deny incoming
allow out from any to any port 123
allow out to any port 80
allow out to any port 443
allow out to any port 53
allow 16100:16199/tcp"
    if [ -f /etc/ufw/applications.d/openssh-server ]; then
      ufw_baseline="$ufw_baseline
limit OpenSSH"
    fi
  fi
  while IFS= read -r rule; do
    # shellcheck disable=SC2086
    if ! ufw $rule >/dev/null; then
      echo "ERROR: ufw $rule failed; this node would boot without the firewall it was asked for" >&2
      exit 1
    fi
  done <<< "$ufw_baseline"
  if ! ufw --force enable >/dev/null; then
    echo "ERROR: ufw would not enable; this node would boot without the firewall it was asked for" >&2
    exit 1
  fi
fi

# cgroup v2: move this container's processes into an init sub-cgroup so the root
# can hand its controllers down (same approach as official docker:dind). A group
# holding processes is refused permission to delegate, so the move has to leave
# the root empty and nothing may start into it afterwards - which is why this runs
# before anything is put in the background below.
#
# Verified rather than attempted. Without `memory` delegated, every container
# docker creates here is missing memory.max and cannot start, and the node says
# nothing about it: it boots looking healthy and fails every app it is ever given.
# Refusing the boot is the smaller fault, and names itself.
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  mkdir -p /sys/fs/cgroup/init
  for attempt in 1 2 3; do
    xargs -rn1 < /sys/fs/cgroup/cgroup.procs > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || :
    sed -e 's/ / +/g' -e 's/^/+/' < /sys/fs/cgroup/cgroup.controllers \
        > /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null || :
    if grep -qw memory /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null; then
      break
    fi
    echo "cgroup delegation not in effect (attempt ${attempt}), retrying" >&2
    sleep 1
  done
  if ! grep -qw memory /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null; then
    echo "ERROR: cgroup v2 root still holds $(wc -l < /sys/fs/cgroup/cgroup.procs) process(es)" >&2
    echo "ERROR: memory is not delegated, so no app container on this node can start" >&2
    exit 1
  fi
fi

# Syncthing listens on apiport+2 in production. The availability checker tests
# that port. Against the stub, the forward to it runs as a unit
# (syncthing-forward.service), so systemd supervises it like everything else.
SYNCTHING_LISTEN_PORT=$((${FLUX_API_PORT:-16127} + 2))
if [ "$FLUX_SYNCTHING_MODE" = "binary" ]; then
  # A real daemon, one per node. Nothing here writes syncthing's config: it
  # generates its own identity on first run, which is what gives each node a
  # distinct device id, and FluxOS then sets discovery off, NAT off and
  # listenAddresses to apiport+2 through the API exactly as it does on a node.
  # The endpoint is decided by the runner through the local.js written above,
  # which node-config loads last. No socat either way: whoever
  # starts the daemon, it binds apiport+2 itself.
  #
  # WHO starts it is the complement of FluxOS's own rule, which is that it
  # supervises a syncthing that is on this host and not Arcane. Binary mode is
  # the on-this-host half - the runner points the node at 127.0.0.1 for exactly
  # these nodes - so what is left to decide here is the Arcane half. Set, FluxOS
  # stands back and the OS supervises the daemon, and the harness stands in for
  # the OS. Unset, FluxOS supervises it itself and this must keep its hands off
  # or the node gets two.
  #
  # The two must stay complements. Answer this from a signal FluxOS does not
  # read and a node with one of them gets either two syncthings or none.
  if [ "$FLUX_SYNCTHING_FAULT" = "portTaken" ]; then
    # Something else holds apiport+2 on loopback, so syncthing cannot bind it and
    # nothing answers on it from outside.
    socat TCP-LISTEN:${SYNCTHING_LISTEN_PORT},bind=127.0.0.1,fork SYSTEM:true &
  fi
  if [ -n "$FLUXOS_PATH" ] && [ "$FLUX_SYNCTHING_FAULT" != "notStarted" ]; then
    # the flags a real Arcane node is supervised with, read off a live one
    /flux/test-infra/start-syncthing.sh
  fi
fi

# Trust test registry CA for dockerd (Node.js uses NODE_EXTRA_CA_CERTS directly).
# The registry is reached by a stable network alias (fluxregistry), not an IP, so
# this path is base-independent — dockerd pulls fluxregistry:5000/... under any subnet.
# fluxregistryfaults is the same registry through the external HTTP stub.
if [ -f /usr/local/share/ca-certificates/test-registry.crt ]; then
  for registry in fluxregistry:5000 fluxregistryfaults:5000; do
    mkdir -p "/etc/docker/certs.d/${registry}"
    cp /usr/local/share/ca-certificates/test-registry.crt "/etc/docker/certs.d/${registry}/ca.crt"
  done
fi

# Write boot_id for test harness control.
# FLUX_BOOT_ID is set per-container by the test harness.
# The harness seeds a heartbeat with matching or different value to
# control machineRebooted detection in readBootContext().
if [ -n "$FLUX_BOOT_ID" ]; then
  echo "$FLUX_BOOT_ID" > /tmp/flux-boot-id
fi

# ── systemd ────────────────────────────────────────────────────────────────
# The node runs a real systemd as PID 1, as a production host does: dockerd and
# FluxOS are units, anything FluxOS manages through systemctl behaves as it does
# there, and Docker places containers through systemd's cgroup driver.

# The Ubuntu base image's policy-rc.d refuses every service start a package
# install asks for. A host has none, so a package installed here starts its
# service as it does on a node.
rm -f /usr/sbin/policy-rc.d

# A node whose unit passes the node key as a credential, as the node image's unit
# does, and has no flux.conf: FluxOS reaches fluxd with the cookie and port fluxd
# publishes in its run files (flux-harness-fluxd.service).
# FLUX_E2E_NODE_KEY_FROM is the flux.conf fixture the key comes from,
# FLUX_E2E_FLUXD_LOGIN the cookie, FLUX_E2E_FLUXD_RPCPORT the port fluxd publishes.
# None of them reaches FluxOS's environment.
if [ -n "$FLUX_E2E_FLUXD_LOGIN" ]; then
  mkdir -p /etc/flux-harness/fluxd
  sed -n 's/^zelnodeprivkey=//p' "$FLUX_E2E_NODE_KEY_FROM" > /etc/flux-harness/node-key
  chmod 600 /etc/flux-harness/node-key
  if [ ! -s /etc/flux-harness/node-key ]; then
    echo "[entrypoint] FATAL: no zelnodeprivkey in $FLUX_E2E_NODE_KEY_FROM" >&2
    exit 3
  fi
  printf '%s' "$FLUX_E2E_FLUXD_LOGIN" > /etc/flux-harness/fluxd/rpc.cookie
  printf '{"address":"%s","pid":1,"rpcport":%s,"dirs":{"rpccookie":"/run/fluxd/rpc.cookie"}}\n' "$FLUX_NODE_IP" "$FLUX_E2E_FLUXD_RPCPORT" > /etc/flux-harness/fluxd/fluxd.json
  mkdir -p /etc/systemd/system/fluxos.service.d
  printf '[Service]\nLoadCredential=node-key:/etc/flux-harness/node-key\n' > /etc/systemd/system/fluxos.service.d/credential.conf
  unset FLUX_E2E_FLUXD_LOGIN FLUX_E2E_NODE_KEY_FROM FLUX_E2E_FLUXD_RPCPORT
fi

# A node behind the front proxy (createTestEnv's proxiedNodes), as the node image runs
# FluxOS: FluxOS serves on its socket, and fluxos-proxy serves its API port from it,
# beginning at the node's own.
if [ -n "$FLUX_E2E_FRONT_PROXY" ]; then
  api=${FLUX_API_PORT:-16127}
  mkdir -p /etc/flux-harness/front-proxy /etc/systemd/system/fluxos.service.d
  printf '{"uiPort":%s,"apiPort":%s,"apiPortHttps":%s}\n' $((api - 1)) "$api" $((api + 1)) > /etc/flux-harness/front-proxy/ports.json
  printf '[Unit]\nWants=fluxos-proxy.service\n[Service]\nRuntimeDirectory=fluxos\nRuntimeDirectoryPreserve=yes\nEnvironment=FLUXOS_API_SOCKET=/run/fluxos/api.sock\n' > /etc/systemd/system/fluxos.service.d/front-proxy.conf
  # Syncthing listens two above the API port the proxy serves, as FluxOS moves it.
  mkdir -p /etc/systemd/system/syncthing-forward.service.d
  printf '[Unit]\nAfter=fluxos-proxy.service\n[Service]\nExecStart=\nExecStart=/bin/bash -c '"'"'exec socat TCP-LISTEN:$$(( $$(jq -r .apiPort /run/flux-config/fluxos-proxy/ports.json) + 2 )),fork,reuseaddr TCP:$${FLUX_SYNCTHING_HOST}:$${FLUX_SYNCTHING_PORT:-8384}'"'"'\n' > /etc/systemd/system/syncthing-forward.service.d/front-proxy.conf
  unset FLUX_E2E_FRONT_PROXY
fi

# Container env does not cross into systemd services (the manager
# environment arrives empty), so dump it for the
# units' EnvironmentFile. node writes C-style-quoted values, which keeps
# NODE_CONFIG's embedded JSON quoting intact.
node -e '
  const fs = require("fs");
  const skip = new Set(["PATH", "HOSTNAME", "HOME", "PWD", "OLDPWD", "SHLVL", "TERM", "SHELL", "_", "DEBIAN_FRONTEND", "LS_COLORS"]);
  const lines = Object.entries(process.env)
    .filter(([k]) => !skip.has(k))
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  fs.writeFileSync("/etc/fluxos-harness.env", lines.join("\n") + "\n");
'

cp /flux/test-infra/systemd/*.service /etc/systemd/system/
mkdir -p /etc/systemd/system/multi-user.target.wants
for unit in dockerd flux-node-network; do
  ln -sf "/etc/systemd/system/$unit.service" "/etc/systemd/system/multi-user.target.wants/$unit.service"
done
# A legacy node the multitool installed runs FluxOS under pm2 as the operator's
# account (pm2-fluxuser.service); every other node runs the fluxos unit.
if [ "$FLUX_PM2" = "1" ]; then
  for unit in pm2-fluxuser flux-pm2-logs; do
    ln -sf "/etc/systemd/system/$unit.service" "/etc/systemd/system/multi-user.target.wants/$unit.service"
  done
else
  ln -sf /etc/systemd/system/fluxos.service /etc/systemd/system/multi-user.target.wants/fluxos.service
fi

# The node's output: dockerd's, FluxOS's and the network setup's lines go to the
# container's own stream, where the harness reads them, through this FIFO. Its
# reader is started here so it holds the container's stdout; opened read-write, it
# never sees an end of file when a writer stops.
mkdir -p /var/lib/flux-harness
rm -f /var/lib/flux-harness/stream
mkfifo /var/lib/flux-harness/stream
cat 0<>/var/lib/flux-harness/stream &
# An unprivileged node runs FluxOS as the operator's account, as an operator's own
# install does; systemd gives the service that account's HOME, from which a legacy
# node derives its flux directory. The apps folder is the account's, and nothing
# else changes hands.
if [ -n "$FLUX_FLUXOS_USER" ]; then
  mkdir -p /etc/systemd/system/fluxos.service.d
  printf '[Service]\nUser=%s\n' "$FLUX_FLUXOS_USER" > /etc/systemd/system/fluxos.service.d/user.conf
  chown "$(id -u "$FLUX_FLUXOS_USER"):$(id -g "$FLUX_FLUXOS_USER")" "${FLUX_APPS_FOLDER:-/mnt/appdata/flux-apps}"
fi
# A legacy node's FluxOS starts syncthing outside its own process tree, and pm2,
# which runs FluxOS on a legacy node, signals only that tree when FluxOS stops or
# dies: syncthing runs on. The fluxos unit signals FluxOS's own process alone.
if [ -z "$FLUXOS_PATH" ] && [ "$FLUX_PM2" != "1" ]; then
  mkdir -p /etc/systemd/system/fluxos.service.d
  printf '[Service]\nKillMode=process\n' > /etc/systemd/system/fluxos.service.d/legacy.conf
fi
# A held node boots with FluxOS not started until its first releaseFluxos, which
# removes this drop-in and leaves the marker that keeps it from coming back.
if [ "$FLUX_FLUXOS_HELD" = "1" ] && [ ! -e /var/lib/flux-harness/fluxos-released ]; then
  mkdir -p /etc/systemd/system/fluxos.service.d
  printf '[Unit]\nConditionPathExists=!/etc/systemd/system/fluxos.service.d/held.conf\n' > /etc/systemd/system/fluxos.service.d/held.conf
fi
if [ -f /etc/flux-harness/node-key ]; then
  ln -sf /etc/systemd/system/flux-harness-fluxd.service /etc/systemd/system/multi-user.target.wants/flux-harness-fluxd.service
fi
if [ -n "$FLUX_SYNCTHING_HOST" ]; then
  ln -sf /etc/systemd/system/syncthing-forward.service /etc/systemd/system/multi-user.target.wants/syncthing-forward.service
fi
# A node that runs fluxd as a legacy node does: zelcash.service and flux-cli.
if [ "$FLUX_LEGACY_FLUXD" = "1" ]; then
  ln -sf /flux/test-infra/legacy-fluxd/flux-cli /usr/local/bin/flux-cli
  ln -sf /etc/systemd/system/zelcash.service /etc/systemd/system/multi-user.target.wants/zelcash.service
fi
if [ "$FLUX_SYNCTHING_MODE" = "binary" ]; then
  ln -sf /etc/systemd/system/flux-syncthing-metrics.service /etc/systemd/system/multi-user.target.wants/flux-syncthing-metrics.service
fi
# A node whose ports flux-upnpd maps (createTestEnv upnpdNodes) runs the real flux-upnpd, the
# pin's build, under its own units, as configd leaves it on an ArcaneOS node: its config names
# the node's identity and API port. Its default route (above) is the fleet's router.
if [ -n "$FLUXUPNPD_CONNECTION" ]; then
  getent group flux-upnpd >/dev/null || groupadd -r flux-upnpd
  getent passwd flux-upnpd >/dev/null || useradd -r -g flux-upnpd -d /nonexistent -s /usr/sbin/nologin flux-upnpd
  install -D -m 0755 /opt/upnpd-dist/flux-upnpd /usr/libexec/flux/flux-upnpd
  install -m 0644 /opt/upnpd-dist/flux-upnpd.service /opt/upnpd-dist/flux-upnpd.socket /etc/systemd/system/
  install -D -m 0644 /opt/upnpd-dist/flux-upnpd.conf /usr/lib/tmpfiles.d/flux-upnpd.conf
  mkdir -p /flux/config
  printf 'port = %s\n[identity]\ntxId = "%s"\noutputId = %s\n' \
    "${FLUX_API_PORT:-16127}" "${FLUX_UPNPD_IDENTITY%%:*}" "${FLUX_UPNPD_IDENTITY##*:}" > /flux/config/flux-upnpd.toml
  mkdir -p /etc/systemd/system/sockets.target.wants
  ln -sf /etc/systemd/system/flux-upnpd.socket /etc/systemd/system/sockets.target.wants/flux-upnpd.socket
  ln -sf /etc/systemd/system/flux-upnpd.service /etc/systemd/system/multi-user.target.wants/flux-upnpd.service
fi

# Container hygiene: kernel modules cannot be loaded here, and a tmpfs
# over /tmp would shadow the harness's /tmp/flux-boot-config bind mount.
# kernel.*, fs.*, vm.* and binfmt_misc are the host's, not the container's,
# and a privileged node can write them: systemd-sysctl and systemd-binfmt
# would apply the image's settings to the shared runner host.
ln -sf /dev/null /etc/systemd/system/systemd-modules-load.service
ln -sf /dev/null /etc/systemd/system/systemd-sysctl.service
ln -sf /dev/null /etc/systemd/system/systemd-binfmt.service
ln -sf /dev/null /etc/systemd/system/tmp.mount

# docker-ce's packaged containerd.service would boot under systemd and
# dockerd then prefers it — with its snapshotter on the overlayfs root
# (EINVAL on overlay-on-overlay). Masked, dockerd spawns its own
# containerd under the data-root.
ln -sf /dev/null /etc/systemd/system/containerd.service

# docker-ce's own docker.service and docker.socket start a second dockerd on
# the same daemon.json. It takes the volume store's lock, then waits for the
# masked containerd, and dockerd.service can never open the store. Masked,
# dockerd.service is the node's only daemon.
ln -sf /dev/null /etc/systemd/system/docker.service
ln -sf /dev/null /etc/systemd/system/docker.socket

# The data-root and the image store, in the file the dockerd unit reads its
# configuration from. A fresh data root takes the containerd store unless the
# node is declared on the classic one, which nodes installed before Docker 29 run.
mkdir -p /etc/docker
if [ "$FLUX_E2E_DOCKER_STORE" = "classic" ]; then
  cat > /etc/docker/daemon.json <<EOF
{
  "data-root": "/mnt/appdata/docker",
  "features": { "containerd-snapshotter": false }
}
EOF
else
  cat > /etc/docker/daemon.json <<EOF
{
  "data-root": "/mnt/appdata/docker"
}
EOF
fi

# The handoff marker. Everything above runs as PID 1's shell, whose output IS the
# container's stdout; after it, the units' lines reach that stdout only through the
# stream FIFO, and systemd's own output does not reach it at all.
# So a container that died with this line in `docker logs` failed under systemd (read
# its journal), and one that died WITHOUT it failed in the setup above, where the
# failing command's own stderr is the diagnosis.
# systemd's FIRST act is to create an inotify instance to watch cgroups, and
# fs.inotify.max_user_instances is a PER-UID, HOST-WIDE pool that every container
# on the box draws from as root. Exhaust it and systemd cannot allocate its manager
# object and PID 1 exits 255 — having written the reason to /dev/console, which a
# container without a TTY does not have. That is total silence: no docker logs, no
# journal (journald never started), nothing.
#
# So ask the question here, where the answer can be printed. node is in this image;
# fs.watch allocates exactly the resource systemd is about to need.
if ! node -e 'const w=require("fs").watch("/tmp",()=>{}); w.close();' 2>/dev/null; then
  echo "[entrypoint] FATAL: cannot allocate an inotify instance — systemd will exit 255." >&2
  echo "[entrypoint] fs.inotify.max_user_instances=$(cat /proc/sys/fs/inotify/max_user_instances 2>/dev/null) is a HOST-WIDE per-uid pool" >&2
  echo "[entrypoint] shared by every container on this box. Raise it on the HOST, not here." >&2
  exit 3
fi
echo "[entrypoint] setup complete, handing off to systemd as pid 1"
# journal-or-kmsg, not the default: systemd's own messages go to the journal once
# journald exists, and to the KERNEL RING BUFFER before it does — which is the exact
# window a boot failure happens in. The default target leaves that window writing to
# /dev/console, and a container without a TTY has none, so a systemd that dies before
# journald is completely mute. The fallback only fires when the journal is
# unavailable, so a healthy boot writes nothing to kmsg.
#
# The harness clock (runner/framework/harness-clock.js) reaches the units through
# /etc/fluxos-harness.env above, never PID 1: systemd runs on the wall clock.
exec env -u LD_PRELOAD -u FAKETIME_TIMESTAMP_FILE -u FAKETIME_CACHE_DURATION -u DONT_FAKE_MONOTONIC \
  /lib/systemd/systemd --log-target=journal-or-kmsg
