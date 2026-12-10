#!/usr/bin/env bash
set -euo pipefail

# Hard ₹0 kernel-level nftables egress guardrail for GCP Always Free (1 GiB/month).
# Enforces a fail-closed 16 MiB durable grant ledger aligned to the Pacific billing month
# (America/Los_Angeles) so egress cannot exceed limits between polling ticks or across reboots.
#
# Budget allocation (total 732 MiB <= 1024 MiB Always Free cap):
#   - General application egress: 700 MiB (734003200 bytes)
#       * 500 MiB (524288000 bytes): warning flag (warn-<YYYY-MM>)
#       * 600 MiB (629145600 bytes): media-cutoff flag (media-blocked-<YYYY-MM>)
#       * 700 MiB (734003200 bytes): general app cutoff (app-egress-blocked + nft drop + stop service)
#   - Cloud IAP SSH reserve:       32 MiB (33554432 bytes) on 35.235.240.0/20 tcp port 22

STATE_DIR="${STATE_DIR:-/var/lib/whatsapp-egress}"
NFT_BIN="${NFT_BIN:-nft}"
SYS_NET_DIR="${SYS_NET_DIR:-/sys/class/net}"
NET_IFACE="${NET_IFACE:-}"
SERVICE_NAME="${BAILEYS_SERVICE_NAME:-whatsapp-baileys.service}"
NFT_TABLE="${NFT_TABLE:-whatsapp_egress}"

APP_BUDGET_BYTES="${APP_BUDGET_BYTES:-734003200}"              # 700 MiB
APP_WARN_BYTES="${APP_WARN_BYTES:-524288000}"                  # 500 MiB
APP_MEDIA_CUTOFF_BYTES="${APP_MEDIA_CUTOFF_BYTES:-629145600}"    # 600 MiB
SSH_BUDGET_BYTES="${SSH_BUDGET_BYTES:-33554432}"               # 32 MiB
CHUNK_BYTES="${CHUNK_BYTES:-16777216}"                         # 16 MiB
REFILL_THRESHOLD_BYTES="${REFILL_THRESHOLD_BYTES:-8388608}"    # 8 MiB
SSH_CHUNK_BYTES="${SSH_CHUNK_BYTES:-8388608}"                  # 8 MiB
SSH_REFILL_THRESHOLD_BYTES="${SSH_REFILL_THRESHOLD_BYTES:-4194304}" # 4 MiB
IFACE_HARD_LIMIT_BYTES="${IFACE_HARD_LIMIT_BYTES:-838860800}"  # 800 MiB defense-in-depth TX backstop

TEST_MODE="${EGRESS_TEST_MODE:-0}"
TEST_MONTH_KEY="${TEST_MONTH_KEY:-}"
SYSTEMCTL_SET=0
LOGGER_SET=0
if [[ -n "${SYSTEMCTL_BIN+x}" ]]; then SYSTEMCTL_SET=1; fi
if [[ -n "${LOGGER_BIN+x}" ]]; then LOGGER_SET=1; fi
SYSTEMCTL_BIN="${SYSTEMCTL_BIN:-systemctl}"
LOGGER_BIN="${LOGGER_BIN:-logger}"

usage() {
  cat <<'EOF'
Usage: egress-guard.sh [OPTIONS]
  --test-mode          Skip real systemctl/logger calls unless overridden via env
  --state-dir <dir>    Override state directory (default: /var/lib/whatsapp-egress)
  --iface <iface>      Override primary network interface
  --month <YYYY-MM>    Override Pacific month key (honored in --test-mode)
  -h, --help           Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --test-mode)
      TEST_MODE=1
      shift
      ;;
    --state-dir)
      STATE_DIR="${2:?Missing argument for --state-dir}"
      shift 2
      ;;
    --iface)
      NET_IFACE="${2:?Missing argument for --iface}"
      shift 2
      ;;
    --month)
      TEST_MONTH_KEY="${2:?Missing argument for --month}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

log_msg() {
  local level="$1"
  local msg="$2"
  echo "[${level}] ${msg}" >&2
  if [[ "$TEST_MODE" -eq 0 || "$LOGGER_SET" -eq 1 ]]; then
    "$LOGGER_BIN" -t whatsapp-egress-guard "${level}: ${msg}" || true
  fi
}

control_service() {
  local action="$1"
  if [[ "$TEST_MODE" -eq 0 || "$SYSTEMCTL_SET" -eq 1 ]]; then
    if [[ "$action" == "start" ]]; then
      # Use --no-block to avoid deadlock since whatsapp-baileys.service is ordered After=whatsapp-egress-guard.service
      "$SYSTEMCTL_BIN" start --no-block "$SERVICE_NAME" || true
    else
      "$SYSTEMCTL_BIN" "$action" "$SERVICE_NAME" || true
    fi
  fi
}

service_is_active() {
  if [[ "$TEST_MODE" -eq 0 || "$SYSTEMCTL_SET" -eq 1 ]]; then
    "$SYSTEMCTL_BIN" is-active --quiet "$SERVICE_NAME"
    return $?
  fi
  return 1
}

detect_iface() {
  local iface="$NET_IFACE"
  if [[ -z "$iface" ]]; then
    iface="$(ip -o route show default 2>/dev/null | awk '{print $5; exit}' || true)"
  fi
  if [[ -z "$iface" ]]; then
    iface="$(ip -6 -o route show default 2>/dev/null | awk '{print $5; exit}' || true)"
  fi
  if [[ -z "$iface" && "$TEST_MODE" -eq 1 && -d "$SYS_NET_DIR" ]]; then
    local candidate
    for candidate in "$SYS_NET_DIR"/*; do
      candidate="$(basename "$candidate")"
      if [[ "$candidate" != "lo" && -r "${SYS_NET_DIR}/${candidate}/statistics/tx_bytes" ]]; then
        iface="$candidate"
        break
      fi
    done
  fi
  if [[ -z "$iface" || ! -r "${SYS_NET_DIR}/${iface}/statistics/tx_bytes" ]]; then
    echo "Unable to determine primary network interface TX counter in ${SYS_NET_DIR}" >&2
    exit 1
  fi
  echo "$iface"
}

get_month_key() {
  if [[ "$TEST_MODE" -eq 1 && -n "$TEST_MONTH_KEY" ]]; then
    echo "$TEST_MONTH_KEY"
  else
    TZ=America/Los_Angeles date +%Y-%m
  fi
}

nft_table_loaded() {
  "$NFT_BIN" list table inet "$NFT_TABLE" >/dev/null 2>&1
}

extract_quota_field_from_json() {
  local json="$1"
  local qname="$2"
  local field="$3"
  printf '%s' "$json" | awk -v q="\"${qname}\"" -v fld="\"${field}\"" '
    BEGIN { RS="\\{\"quota\"" }
    NR > 1 && index($0, q) {
      pat = fld "[[:space:]]*:[[:space:]]*[0-9]+"
      if (match($0, pat)) {
        s = substr($0, RSTART, RLENGTH)
        sub("^" fld "[[:space:]]*:[[:space:]]*", "", s)
        print s
        found = 1
        exit
      }
      if (fld == "\"used\"") {
        print 0
        found = 1
        exit
      }
    }
    END { if (!found) exit 1 }
  '
}

apply_nft_ruleset() {
  local iface="$1"
  local app_grant="$2"
  local ssh_grant="$3"

  if (( app_grant < 0 )); then app_grant=0; fi
  if (( ssh_grant < 0 )); then ssh_grant=0; fi

  local ssh_rules=""
  if (( ssh_grant > 0 )); then
    ssh_rules="    quota name \"ssh_quota\" accept"
  fi

  local app_rule=""
  if (( app_grant > 0 )); then
    app_rule="    quota name \"app_quota\" accept"
  fi

  "$NFT_BIN" -f - <<EOF
table inet ${NFT_TABLE}
delete table inet ${NFT_TABLE}
table inet ${NFT_TABLE} {
  quota app_quota {
    until ${app_grant} bytes
  }
  quota ssh_quota {
    until ${ssh_grant} bytes
  }
  chain ssh_egress {
${ssh_rules}
    drop
  }
  chain app_egress {
${app_rule}
    drop
  }
  chain output {
    type filter hook output priority filter; policy accept;
    oifname "lo" accept
    oifname "${iface}" ip daddr 169.254.169.254 accept
    oifname "${iface}" ip6 daddr fe80::/10 accept
    oifname "${iface}" ip6 daddr ff02::/16 accept
    oifname "${iface}" ip daddr 35.235.240.0/20 tcp sport 22 jump ssh_egress
    oifname "${iface}" ip daddr 35.235.240.0/20 tcp dport 22 jump ssh_egress
    jump app_egress
  }
}
EOF
}

freeze_nft_egress() {
  "$NFT_BIN" -f - <<EOF
insert rule inet ${NFT_TABLE} app_egress position 0 drop comment "egress-guard-freeze"
insert rule inet ${NFT_TABLE} ssh_egress position 0 drop comment "egress-guard-freeze"
EOF
}

nft_freeze_active() {
  "$NFT_BIN" -j list chain inet "$NFT_TABLE" app_egress 2>/dev/null | grep -q "egress-guard-freeze"
}

persist_ledger() {
  local tmp_file="${STATE_DIR}/ledger.state.tmp.$$"
  cat > "$tmp_file" <<EOF
MONTH=${MONTH_KEY}
APP_USED=${APP_USED}
APP_BASE_USED=${APP_BASE_USED}
APP_GRANTED=${APP_GRANTED}
SSH_USED=${SSH_USED}
SSH_BASE_USED=${SSH_BASE_USED}
SSH_GRANTED=${SSH_GRANTED}
IFACE_TX_ACCUM=${IFACE_TX_ACCUM}
LAST_RAW_TX=${LAST_RAW_TX}
RELOAD_FROZEN=${RELOAD_FROZEN}
EOF
  sync "$tmp_file"
  mv -f "$tmp_file" "${STATE_DIR}/ledger.state"
  sync "${STATE_DIR}/ledger.state"
  sync "$STATE_DIR"
}

load_ledger() {
  local ledger_file="${STATE_DIR}/ledger.state"
  LEDGER_MONTH=""
  APP_USED=0
  APP_BASE_USED=0
  APP_GRANTED=0
  SSH_USED=0
  SSH_BASE_USED=0
  SSH_GRANTED=0
  IFACE_TX_ACCUM=0
  LAST_RAW_TX=0
  RELOAD_FROZEN=0

  if [[ -f "$ledger_file" ]]; then
    while IFS='=' read -r k v; do
      case "$k" in
        MONTH) LEDGER_MONTH="$v" ;;
        APP_USED) APP_USED="$v" ;;
        APP_BASE_USED) APP_BASE_USED="$v" ;;
        APP_GRANTED) APP_GRANTED="$v" ;;
        SSH_USED) SSH_USED="$v" ;;
        SSH_BASE_USED) SSH_BASE_USED="$v" ;;
        SSH_GRANTED) SSH_GRANTED="$v" ;;
        IFACE_TX_ACCUM) IFACE_TX_ACCUM="$v" ;;
        LAST_RAW_TX) LAST_RAW_TX="$v" ;;
        RELOAD_FROZEN) RELOAD_FROZEN="$v" ;;
      esac
    done < "$ledger_file"
  else
    # Phase 1 -> Phase 2 mid-month upgrade migration if month-<YYYY-MM>.state exists
    local legacy_file="${STATE_DIR}/month-${MONTH_KEY}.state"
    if [[ -f "$legacy_file" ]]; then
      local legacy_accum legacy_raw
      read -r legacy_accum legacy_raw < "$legacy_file" || true
      if [[ "${legacy_accum:-}" =~ ^[0-9]+$ && "${legacy_raw:-}" =~ ^[0-9]+$ ]]; then
        LEDGER_MONTH="$MONTH_KEY"
        APP_USED="$legacy_accum"
        APP_BASE_USED="$legacy_accum"
        APP_GRANTED="$legacy_accum"
        IFACE_TX_ACCUM="$legacy_accum"
        LAST_RAW_TX="$legacy_raw"
      fi
    fi
  fi
}

min_val() {
  if (( $1 < $2 )); then echo "$1"; else echo "$2"; fi
}

touch_flag() {
  local path="$1"
  if [[ ! -f "$path" ]]; then
    : > "$path"
    chmod 644 "$path"
    sync "$path"
    return 0
  fi
  return 1
}

evaluate_threshold_flags() {
  local warn_flag="${STATE_DIR}/warn-${MONTH_KEY}"
  local media_flag="${STATE_DIR}/media-blocked-${MONTH_KEY}"

  if (( APP_USED >= APP_WARN_BYTES )); then
    if touch_flag "$warn_flag"; then
      log_msg "WARNING" "Monthly app egress ${APP_USED} bytes >= 500 MiB warning threshold (${APP_WARN_BYTES})."
    fi
  fi

  if (( APP_USED >= APP_MEDIA_CUTOFF_BYTES )); then
    if touch_flag "$media_flag"; then
      log_msg "WARNING" "Monthly app egress ${APP_USED} bytes >= 600 MiB media-cutoff threshold (${APP_MEDIA_CUTOFF_BYTES}); media downloads/sends disabled."
    fi
  fi
}

main() {
  mkdir -p "$STATE_DIR"

  # Serialize concurrent executions (boot service, timer, or manual run)
  exec 9>"${STATE_DIR}/guard.lock"
  flock 9

  IFACE="$(detect_iface)"
  MONTH_KEY="$(get_month_key)"
  CUR_TX="$(tr -d '[:space:]' < "${SYS_NET_DIR}/${IFACE}/statistics/tx_bytes")"
  if ! [[ "$CUR_TX" =~ ^[0-9]+$ ]]; then
    echo "Invalid tx_bytes counter value: ${CUR_TX}" >&2
    exit 1
  fi

  load_ledger

  local block_flag="${STATE_DIR}/app-egress-blocked"
  local need_nft_reload=0
  local rollover=0
  local table_was_loaded=0

  # Handle new month or Pacific month rollover
  if [[ "$LEDGER_MONTH" != "$MONTH_KEY" ]]; then
    if [[ -n "$LEDGER_MONTH" ]]; then
      rollover=1
      log_msg "NOTICE" "Pacific billing month rolled over from ${LEDGER_MONTH} to ${MONTH_KEY}; resetting monthly egress ledger."
    fi
    rm -f "$block_flag"
    APP_USED=0
    APP_BASE_USED=0
    APP_GRANTED=0
    SSH_USED=0
    SSH_BASE_USED=0
    SSH_GRANTED=0
    IFACE_TX_ACCUM=0
    LAST_RAW_TX="$CUR_TX"
    RELOAD_FROZEN=0
    need_nft_reload=1
  else
    # Track raw interface TX delta (handles reboot counter reset cleanly)
    local tx_delta
    if (( CUR_TX >= LAST_RAW_TX )); then
      tx_delta=$(( CUR_TX - LAST_RAW_TX ))
    else
      tx_delta="$CUR_TX"
    fi
    IFACE_TX_ACCUM=$(( IFACE_TX_ACCUM + tx_delta ))
    LAST_RAW_TX="$CUR_TX"
  fi

  if ! nft_table_loaded; then
    # Fail-closed: keep app egress blocked in kernel immediately until ledger is reconciled & synced
    apply_nft_ruleset "$IFACE" 0 0

    if [[ "$LEDGER_MONTH" == "$MONTH_KEY" && ( "$APP_GRANTED" -gt "$APP_USED" || "$SSH_GRANTED" -gt "$SSH_USED" ) ]]; then
      # Unclean reboot or missing kernel table: charge the full previously granted chunk(s)
      log_msg "WARNING" "Kernel nftables table missing for ${MONTH_KEY}; charging unclosed grants (app ${APP_USED}->${APP_GRANTED}, ssh ${SSH_USED}->${SSH_GRANTED})."
      APP_USED="$APP_GRANTED"
      SSH_USED="$SSH_GRANTED"
    fi
    APP_BASE_USED="$APP_USED"
    SSH_BASE_USED="$SSH_USED"
    RELOAD_FROZEN=0
    need_nft_reload=1
  else
    table_was_loaded=1
    if (( rollover == 0 )); then
      if nft_freeze_active; then
        need_nft_reload=1
      fi
      if [[ "${RELOAD_FROZEN:-0}" == "1" ]] && nft_freeze_active; then
        # Previous run crashed AFTER persisting frozen ledger and BEFORE apply_nft_ruleset:
        # counters were already settled into APP_BASE_USED/SSH_BASE_USED, so do not re-add them.
        need_nft_reload=1
      else
        RELOAD_FROZEN=0
        local list_json kernel_app_used kernel_ssh_used kernel_app_limit kernel_ssh_limit
        list_json="$("$NFT_BIN" -j list quotas inet "$NFT_TABLE" 2>/dev/null || true)"
        kernel_app_used="$(extract_quota_field_from_json "$list_json" app_quota used || echo 0)"
        kernel_ssh_used="$(extract_quota_field_from_json "$list_json" ssh_quota used || echo 0)"
        kernel_app_limit="$(extract_quota_field_from_json "$list_json" app_quota bytes || echo 0)"
        kernel_ssh_limit="$(extract_quota_field_from_json "$list_json" ssh_quota bytes || echo 0)"
        APP_USED=$(( APP_BASE_USED + kernel_app_used ))
        SSH_USED=$(( SSH_BASE_USED + kernel_ssh_used ))

        # Detect limit drift (e.g., if a previous apply_nft_ruleset failed after ledger sync)
        local expected_app_limit=$(( APP_GRANTED - APP_BASE_USED ))
        local expected_ssh_limit=$(( SSH_GRANTED - SSH_BASE_USED ))
        if (( expected_app_limit < 0 )); then expected_app_limit=0; fi
        if (( expected_ssh_limit < 0 )); then expected_ssh_limit=0; fi
        if (( kernel_app_limit != expected_app_limit || kernel_ssh_limit != expected_ssh_limit )); then
          need_nft_reload=1
        fi
      fi
    fi
  fi

  # Determine whether a quota reload (refill, cutoff, rollover, or recovery) is needed
  local app_blocked=0
  if (( APP_USED >= APP_BUDGET_BYTES || IFACE_TX_ACCUM >= IFACE_HARD_LIMIT_BYTES )); then
    app_blocked=1
    if [[ ! -f "$block_flag" ]] || (( APP_GRANTED != APP_USED )); then
      need_nft_reload=1
    fi
  else
    local app_remaining=$(( APP_GRANTED - APP_USED ))
    if (( app_remaining < 0 )); then app_remaining=0; fi
    if (( APP_GRANTED == 0 || ( APP_GRANTED < APP_BUDGET_BYTES && app_remaining <= REFILL_THRESHOLD_BYTES ) )); then
      need_nft_reload=1
    fi
  fi

  local ssh_remaining=$(( SSH_GRANTED - SSH_USED ))
  if (( ssh_remaining < 0 )); then ssh_remaining=0; fi
  if (( SSH_USED >= SSH_BUDGET_BYTES )); then
    if (( SSH_GRANTED != SSH_USED )); then
      need_nft_reload=1
    fi
  elif (( SSH_GRANTED == 0 || ( SSH_GRANTED < SSH_BUDGET_BYTES && ssh_remaining <= SSH_REFILL_THRESHOLD_BYTES ) )); then
    need_nft_reload=1
  fi

  # Freeze both egress chains FIRST before reading counters and syncing ledger:
  # no packet can slip past app_quota/ssh_quota between reading counters and swapping the table,
  # and RELOAD_FROZEN=1 prevents double-counting if interrupted after persist_ledger.
  if (( need_nft_reload == 1 && table_was_loaded == 1 && rollover == 0 && RELOAD_FROZEN == 0 )); then
    freeze_nft_egress
    local frozen_json delta_app delta_ssh
    frozen_json="$("$NFT_BIN" -j list quotas inet "$NFT_TABLE")"
    delta_app="$(extract_quota_field_from_json "$frozen_json" app_quota used)"
    delta_ssh="$(extract_quota_field_from_json "$frozen_json" ssh_quota used)"
    APP_USED=$(( APP_BASE_USED + delta_app ))
    APP_BASE_USED="$APP_USED"
    SSH_USED=$(( SSH_BASE_USED + delta_ssh ))
    SSH_BASE_USED="$SSH_USED"
    RELOAD_FROZEN=1
  fi

  # Evaluate threshold flags after atomic settle
  evaluate_threshold_flags

  if (( APP_USED >= APP_BUDGET_BYTES || IFACE_TX_ACCUM >= IFACE_HARD_LIMIT_BYTES )); then
    app_blocked=1
    if touch_flag "$block_flag"; then
      log_msg "CRITICAL" "Monthly egress reached cutoff (app_used=${APP_USED}/${APP_BUDGET_BYTES}, iface_tx=${IFACE_TX_ACCUM}/${IFACE_HARD_LIMIT_BYTES}). Blocking app egress and stopping ${SERVICE_NAME}."
    fi
    APP_GRANTED="$APP_USED"
  else
    rm -f "$block_flag"
    if (( need_nft_reload == 1 )); then
      APP_BASE_USED="$APP_USED"
      if (( APP_GRANTED < APP_BUDGET_BYTES )); then
        local app_rem=$(( APP_GRANTED - APP_USED ))
        if (( APP_GRANTED == 0 || app_rem <= REFILL_THRESHOLD_BYTES )); then
          APP_GRANTED="$(min_val "$APP_BUDGET_BYTES" "$(( APP_USED + CHUNK_BYTES ))")"
        fi
      fi
    fi
  fi

  # Manage Cloud IAP SSH 32 MiB reserved quota independently of app cutoff
  if (( SSH_USED >= SSH_BUDGET_BYTES )); then
    SSH_GRANTED="$SSH_USED"
  elif (( need_nft_reload == 1 )); then
    SSH_BASE_USED="$SSH_USED"
    local ssh_rem=$(( SSH_GRANTED - SSH_USED ))
    if (( SSH_GRANTED == 0 || ssh_rem <= SSH_REFILL_THRESHOLD_BYTES )); then
      SSH_GRANTED="$(min_val "$SSH_BUDGET_BYTES" "$(( SSH_USED + SSH_CHUNK_BYTES ))")"
    fi
  fi

  # Fail-closed: always persist & sync ledger BEFORE expanding nftables kernel quota
  persist_ledger

  if (( need_nft_reload == 1 )); then
    local next_app_grant=$(( APP_GRANTED - APP_BASE_USED ))
    local next_ssh_grant=$(( SSH_GRANTED - SSH_BASE_USED ))
    if (( app_blocked == 1 )); then
      next_app_grant=0
    fi
    if ! apply_nft_ruleset "$IFACE" "$next_app_grant" "$next_ssh_grant"; then
      log_msg "CRITICAL" "Failed to apply nftables ruleset; enforcing fail-closed lock."
      if apply_nft_ruleset "$IFACE" 0 0; then
        RELOAD_FROZEN=0
        persist_ledger
      fi
      exit 1
    fi
    RELOAD_FROZEN=0
    persist_ledger
  fi

  if (( app_blocked == 1 )); then
    control_service stop
  elif (( rollover == 1 )); then
    if ! service_is_active; then
      control_service start
    fi
  fi

  local pct=$(( APP_USED * 100 / APP_BUDGET_BYTES ))
  echo "month=${MONTH_KEY} iface=${IFACE} app_used=${APP_USED} app_granted=${APP_GRANTED} app_limit=${APP_BUDGET_BYTES} (${pct}%) ssh_used=${SSH_USED} ssh_granted=${SSH_GRANTED} iface_tx=${IFACE_TX_ACCUM} blocked=${app_blocked}"
}

main
