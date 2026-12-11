#!/usr/bin/env bash
set -euo pipefail

# Deploys the Baileys bridge + kernel-level nftables egress guardrail onto the GCE e2-micro Debian 12 VM via Cloud IAP SSH.
# Usage:
#   PROJECT_ID="whatsapp-ai-bridge-..." \
#   WEBHOOK_URL="https://whatsapp-ai-worker.<subdomain>.workers.dev/webhook/whatsapp" \
#   WEBHOOK_SECRET="..." \
#   ./scripts/deploy-vm.sh

GCLOUD="${GCLOUD:-$HOME/.local/bin/gcloud}"
PROJECT_ID="${PROJECT_ID:?Set PROJECT_ID}"
ZONE="${ZONE:-us-central1-a}"
VM_NAME="${VM_NAME:-whatsapp-baileys-vm}"
WEBHOOK_URL="${WEBHOOK_URL:?Set WEBHOOK_URL}"
WEBHOOK_SECRET="${WEBHOOK_SECRET:?Set WEBHOOK_SECRET}"

# Phase 2 AI assistant & media flags (default false for safe staged rollout)
AI_ENABLED="${AI_ENABLED:-false}"
AI_MEDIA_ENABLED="${AI_MEDIA_ENABLED:-false}"
AI_BRIDGE_INSTANCE_ID="${AI_BRIDGE_INSTANCE_ID:-${VM_NAME}}"
AI_ALLOWLIST_SEED_JSON="${AI_ALLOWLIST_SEED_JSON:-[]}"
AI_STATE_DB="${AI_STATE_DB:-/var/lib/whatsapp-baileys/assistant.sqlite}"
WHATSAPP_BOOTSTRAP_HISTORY="${WHATSAPP_BOOTSTRAP_HISTORY:-false}"

validate_single_line() {
  local name="$1"
  local val="$2"
  if [[ "$val" == *$'\n'* || "$val" == *$'\r'* ]]; then
    echo "Error: ${name} must not contain newline or carriage return characters." >&2
    exit 1
  fi
}

format_systemd_env_line() {
  local name="$1"
  local val="$2"
  validate_single_line "$name" "$val"
  # Escape \, ", `, $ for systemd.exec(5) double-quoted EnvironmentFile values
  val="${val//\\/\\\\}"
  val="${val//\"/\\\"}"
  val="${val//\`/\\\`}"
  val="${val//\$/\\\$}"
  printf '%s="%s"\n' "$name" "$val"
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

TMP_BUNDLE="$(mktemp -d)"
trap 'rm -rf "$TMP_BUNDLE"' EXIT

cp -r "${REPO_ROOT}/gce-baileys" "${TMP_BUNDLE}/gce-baileys"
rm -rf "${TMP_BUNDLE}/gce-baileys/node_modules"

{
  format_systemd_env_line "WEBHOOK_URL" "$WEBHOOK_URL"
  format_systemd_env_line "WEBHOOK_SECRET" "$WEBHOOK_SECRET"
  format_systemd_env_line "BAILEYS_AUTH_DIR" "/var/lib/whatsapp-baileys/auth"
  format_systemd_env_line "WEBHOOK_QUEUE_FILE" "/var/lib/whatsapp-baileys/queue.jsonl"
  format_systemd_env_line "QR_FILE" "/var/lib/whatsapp-baileys/latest-qr.txt"
  format_systemd_env_line "LOG_LEVEL" "info"
  format_systemd_env_line "BAILEYS_LOG_LEVEL" "warn"
  format_systemd_env_line "LOG_PRESENCE" "false"
  format_systemd_env_line "AI_ENABLED" "$AI_ENABLED"
  format_systemd_env_line "AI_MEDIA_ENABLED" "$AI_MEDIA_ENABLED"
  format_systemd_env_line "AI_BRIDGE_INSTANCE_ID" "$AI_BRIDGE_INSTANCE_ID"
  format_systemd_env_line "AI_ALLOWLIST_SEED_JSON" "$AI_ALLOWLIST_SEED_JSON"
  format_systemd_env_line "AI_STATE_DB" "$AI_STATE_DB"
  format_systemd_env_line "WHATSAPP_BOOTSTRAP_HISTORY" "$WHATSAPP_BOOTSTRAP_HISTORY"
} > "${TMP_BUNDLE}/env"

if [ ! -f "$HOME/.ssh/google_compute_engine" ]; then
  ssh-keygen -t ed25519 -f "$HOME/.ssh/google_compute_engine" -N "" -q
fi

echo "==> Copying gce-baileys bundle to VM via IAP tunnel..."
"$GCLOUD" compute scp --quiet --tunnel-through-iap --project="$PROJECT_ID" --zone="$ZONE" \
  --recurse "${TMP_BUNDLE}/gce-baileys" "${TMP_BUNDLE}/env" "${VM_NAME}:/tmp/whatsapp-deploy/"

echo "==> Provisioning OS packages, Node 22, 1GB swap, systemd services, and kernel nftables egress guardrail on VM..."
"$GCLOUD" compute ssh --quiet --tunnel-through-iap --project="$PROJECT_ID" --zone="$ZONE" "$VM_NAME" --command '
set -euo pipefail
export PATH="$PATH:/sbin:/usr/sbin"

# Ensure 1 GB swap file so e2-micro (1 GB RAM) handles bursts cleanly
if ! swapon --show | grep -q "/swapfile"; then
  sudo fallocate -l 1G /swapfile || sudo dd if=/dev/zero of=/swapfile bs=1M count=1024
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  if ! grep -q "/swapfile" /etc/fstab; then
    echo "/swapfile none swap sw 0 0" | sudo tee -a /etc/fstab >/dev/null
  fi
fi

# Install required Debian 12 OS packages over IPv6 (only if missing)
MISSING_PKGS=()
for pkg in poppler-utils ffmpeg nftables; do
  if ! dpkg -s "$pkg" >/dev/null 2>&1; then
    MISSING_PKGS+=("$pkg")
  fi
done
if [ "${#MISSING_PKGS[@]}" -gt 0 ]; then
  echo "==> Installing missing OS packages via IPv6 apt-get: ${MISSING_PKGS[*]}"
  sudo DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::ForceIPv6=true update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::ForceIPv6=true install -y --no-install-recommends "${MISSING_PKGS[@]}"
fi

# Install Node 22 LTS from nodejs.org (works cleanly over IPv6) if node < 20 or missing
if ! command -v node >/dev/null 2>&1 || [ "$(node -p "process.versions.node.split(\".\")[0]")" -lt 20 ]; then
  NODE_VER="v22.20.0"
  curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.xz" -o /tmp/node.tar.xz
  sudo tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
  rm -f /tmp/node.tar.xz
fi

# Create dedicated system user
if ! id -u whatsapp >/dev/null 2>&1; then
  sudo useradd --system --home /var/lib/whatsapp-baileys --shell /usr/sbin/nologin whatsapp
fi

# Preserve /var/lib/whatsapp-baileys/auth, assistant.sqlite, and existing Phase 1 egress state
sudo mkdir -p /opt/whatsapp-baileys /etc/whatsapp-baileys /var/lib/whatsapp-baileys/auth /var/lib/whatsapp-egress
sudo rm -rf /opt/whatsapp-baileys/src /opt/whatsapp-baileys/test
sudo cp -r /tmp/whatsapp-deploy/gce-baileys/* /opt/whatsapp-baileys/
sudo mv /tmp/whatsapp-deploy/env /etc/whatsapp-baileys/env
sudo chmod 600 /etc/whatsapp-baileys/env
sudo chown -R whatsapp:whatsapp /var/lib/whatsapp-baileys /opt/whatsapp-baileys
sudo chown root:root /var/lib/whatsapp-egress
sudo chmod 755 /var/lib/whatsapp-egress
sudo chmod 750 /etc/whatsapp-baileys
sudo chown root:whatsapp /etc/whatsapp-baileys /etc/whatsapp-baileys/env
sudo chmod 640 /etc/whatsapp-baileys/env

# Install npm dependencies (registry.npmjs.org supports IPv6; force prebuilt sharp binary to avoid C++ builds on 1 GB RAM)
cd /opt/whatsapp-baileys
sudo -u whatsapp SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm install --omit=dev --no-audit --no-fund

# Install egress guardrail & systemd units
sudo cp /opt/whatsapp-baileys/scripts/egress-guard.sh /usr/local/bin/egress-guard.sh
sudo chmod 755 /usr/local/bin/egress-guard.sh

# Fix ExecStart node path if installed in /usr/local/bin/node
NODE_BIN="$(command -v node)"
sudo sed "s|/usr/bin/node|${NODE_BIN}|g" /opt/whatsapp-baileys/systemd/whatsapp-baileys.service | sudo tee /etc/systemd/system/whatsapp-baileys.service >/dev/null
sudo cp /opt/whatsapp-baileys/systemd/whatsapp-egress-guard.service /etc/systemd/system/whatsapp-egress-guard.service
sudo cp /opt/whatsapp-baileys/systemd/whatsapp-egress-guard.timer /etc/systemd/system/whatsapp-egress-guard.timer

sudo systemctl daemon-reload
sudo systemctl enable whatsapp-egress-guard.service
sudo systemctl enable --now whatsapp-egress-guard.timer
sudo systemctl start whatsapp-egress-guard.service
sudo systemctl enable whatsapp-baileys.service
if [ ! -f /var/lib/whatsapp-egress/app-egress-blocked ]; then
  sudo systemctl restart whatsapp-baileys.service
else
  echo "==> App egress is blocked for the current Pacific billing month (/var/lib/whatsapp-egress/app-egress-blocked); skipping Baileys start."
fi

rm -rf /tmp/whatsapp-deploy
sudo systemctl status whatsapp-baileys.service --no-pager -l | head -n 25 || true
'