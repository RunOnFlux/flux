#!/bin/bash

#information
SERVICE_NAME='zelcash'
COIN_NAME='flux'
COIN_DAEMON='fluxd'
COIN_CLI='flux-cli'
COIN_PATH='/usr/local/bin'
#end of required details

# add to path
PATH=$PATH:"$COIN_PATH"
export PATH

#Closing zelcash daemon and start reindex
sudo systemctl stop "$SERVICE_NAME" >/dev/null 2>&1 && sleep 3
"$COIN_CLI" stop >/dev/null 2>&1 && sleep 3
sudo killall "$COIN_DAEMON" >/dev/null 2>&1
sudo killall -s SIGKILL zelcashd >/dev/null 2>&1
sudo killall -s SIGKILL zelbenchd >/dev/null 2>&1
sudo killall -s SIGKILL fluxbenchd >/dev/null 2>&1
sleep 2

if sudo systemctl list-units --full --no-legend --no-pager --plain --all --type service "$SERVICE_NAME.service" | grep -Foq "$SERVICE_NAME.service"; then
  # The daemon runs under its service from its first moment, so what the service gives a daemon
  # (its user, its runtime directory) is there for the reindex too. The reindex is asked for by
  # a drop-in that lasts for this one start; a daemon restarted during a reindex goes on with it
  # by itself.
  DROPIN_DIR="/run/systemd/system/$SERVICE_NAME.service.d"
  sudo mkdir -p "$DROPIN_DIR"
  printf '[Service]\nExecStart=\nExecStart=%s -daemon -reindex\n' "$COIN_PATH/$COIN_DAEMON" | sudo tee "$DROPIN_DIR/reindex.conf" >/dev/null
  sudo systemctl daemon-reload
  sudo systemctl start "$SERVICE_NAME"
  started=$?
  sudo rm -f "$DROPIN_DIR/reindex.conf"
  sudo systemctl daemon-reload
  exit $started
fi

"$COIN_DAEMON" -reindex
