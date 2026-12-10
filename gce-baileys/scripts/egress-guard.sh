#!/usr/bin/env bash
set -euo pipefail

# Hard ₹0 guardrail for GCP Always Free 1 GB/month egress limit.
# Tracks cumulative network interface TX bytes for the current UTC month across reboots.
# If TX reaches EGRESS_LIMIT_BYTES (default 800 MiB = 838860800 bytes), it stops whatsapp-baileys.service
# so the VM never crosses 1 GB/month and never incurs ₹1 of egress charges.

STATE_DIR="/var/lib/whatsapp-egress"
LIMIT_BYTES="${EGRESS_LIMIT_BYTES:-838860800}" # 800 MiB buffer below 1 GiB free cap
SERVICE_NAME="${BAILEYS_SERVICE_NAME:-whatsapp-baileys.service}"

mkdir -p "$STATE_DIR"

# Detect primary non-loopback interface
IFACE="${NET_IFACE:-$(ip -o route show default 2>/dev/null | awk '{print $5; exit}')}"
if [[ -z "$IFACE" ]]; then
  IFACE="$(ip -6 -o route show default 2>/dev/null | awk '{print $5; exit}')"
fi
if [[ -z "$IFACE" || ! -r "/sys/class/net/${IFACE}/statistics/tx_bytes" ]]; then
  echo "Unable to determine primary network interface TX counter" >&2
  exit 1
fi

CUR_TX="$(cat "/sys/class/net/${IFACE}/statistics/tx_bytes")"
MONTH_KEY="$(date -u +%Y-%m)"
STATE_FILE="${STATE_DIR}/month-${MONTH_KEY}.state"

if [[ -f "$STATE_FILE" ]]; then
  # Format: <accumulated_bytes> <last_raw_tx>
  read -r ACCUM_BYTES LAST_RAW_TX < "$STATE_FILE"
else
  ACCUM_BYTES=0
  LAST_RAW_TX="$CUR_TX"
fi

if (( CUR_TX >= LAST_RAW_TX )); then
  DELTA=$(( CUR_TX - LAST_RAW_TX ))
else
  # Counter wrapped or VM rebooted since last sample
  DELTA="$CUR_TX"
fi

NEW_ACCUM=$(( ACCUM_BYTES + DELTA ))
printf '%s %s\n' "$NEW_ACCUM" "$CUR_TX" > "${STATE_FILE}.tmp"
mv "${STATE_FILE}.tmp" "$STATE_FILE"

PCT=$(( NEW_ACCUM * 100 / LIMIT_BYTES ))
echo "month=${MONTH_KEY} iface=${IFACE} tx_bytes=${NEW_ACCUM} limit_bytes=${LIMIT_BYTES} (${PCT}%)"

if (( NEW_ACCUM >= LIMIT_BYTES )); then
  logger -t whatsapp-egress-guard "CRITICAL: Monthly egress ${NEW_ACCUM} >= ${LIMIT_BYTES}. Stopping ${SERVICE_NAME} to enforce ₹0 GCP guardrail."
  systemctl stop "$SERVICE_NAME" || true
  systemctl disable "$SERVICE_NAME" || true
  touch "${STATE_DIR}/tripped-${MONTH_KEY}"
fi
