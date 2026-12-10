#!/usr/bin/env bash
set -euo pipefail

GCLOUD="${GCLOUD:-$HOME/.local/bin/gcloud}"
PROJECT_ID="${PROJECT_ID:-whatsapp-ai-bridge-261210}"
ZONE="${ZONE:-us-central1-a}"
VM_NAME="${VM_NAME:-whatsapp-baileys-vm}"

"$GCLOUD" compute ssh --quiet --tunnel-through-iap --project="$PROJECT_ID" --zone="$ZONE" "$VM_NAME" --command '
sudo systemctl restart whatsapp-baileys.service
sleep 3
sudo cat /var/lib/whatsapp-baileys/latest-qr.txt
' | tr -d '\r\n' | qrencode -t ANSIUTF8
