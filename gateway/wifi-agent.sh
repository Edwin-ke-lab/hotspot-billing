#!/bin/sh
# Hotspot billing agent for OpenWrt + openNDS.
# Every few seconds it asks the billing server which customers have paid, then tells
# openNDS to let them online (or cut them off). Install on the router as
# /usr/bin/wifi-agent.sh and make it executable.
#
# Needs: curl and ca-bundle   ->  opkg update && opkg install curl ca-bundle
# Config file /etc/wifi-agent.conf:
#   SERVER_URL="https://wifi.example.com"
#   GATEWAY_KEY="the same GATEWAY_KEY as in the server's .env"
#   INTERVAL=3

CONF=/etc/wifi-agent.conf
[ -f "$CONF" ] || { echo "Missing $CONF" >&2; exit 1; }
. "$CONF"
INTERVAL=${INTERVAL:-3}
SYNC=/tmp/wifi-agent.sync

log() { logger -t wifi-agent "$*"; }
log "started, talking to $SERVER_URL"

while true; do
  if curl -fsS -m 10 -H "X-Gateway-Key: $GATEWAY_KEY" "$SERVER_URL/api/gateway/sync" -o "$SYNC" 2>/tmp/wifi-agent.err; then
    APPLIED=""
    DEAUTHED=""
    # Each line:  AUTH <id> <mac> <minutes> <up_kbps> <down_kbps> <replace>   or   DEAUTH <id> <mac>
    while read -r CMD ID MAC MIN UP DOWN REPLACE; do
      [ -n "$CMD" ] || continue
      case "$MAC" in *[!0-9a-f:]*) continue ;; esac   # only ever pass a plain MAC address on
      case "$CMD" in
        AUTH)
          # When a customer buys more time while still online, restart their session cleanly.
          [ "$REPLACE" = "1" ] && ndsctl deauth "$MAC" >/dev/null 2>&1
          if ndsctl auth "$MAC" "$MIN" "$UP" "$DOWN" 0 0 >/dev/null 2>&1; then
            APPLIED="$APPLIED,$ID"
            log "allowed $MAC for $MIN min"
          else
            log "ndsctl auth failed for $MAC (is the device connected?)"
          fi
          ;;
        DEAUTH)
          ndsctl deauth "$MAC" >/dev/null 2>&1
          DEAUTHED="$DEAUTHED,$ID"
          log "disconnected $MAC"
          ;;
      esac
    done < "$SYNC"
    if [ -n "$APPLIED$DEAUTHED" ]; then
      curl -fsS -m 10 -X POST -H "X-Gateway-Key: $GATEWAY_KEY" \
        "$SERVER_URL/api/gateway/ack?applied=${APPLIED#,}&deauthed=${DEAUTHED#,}" >/dev/null 2>&1 \
        || log "could not confirm to server, will retry"
    fi
  else
    log "server unreachable: $(cat /tmp/wifi-agent.err 2>/dev/null)"
    sleep 7
  fi
  sleep "$INTERVAL"
done
