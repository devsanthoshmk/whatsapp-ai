#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
demo_url=https://whatsapp-baileys-demo.sanpro.workers.dev
demo_token=$(cat .token.local)
request() {
  curl -fsS --max-time 10 --config - "$@" <<< "header = \"Authorization: Bearer $demo_token\""
}
request -X POST "$demo_url/connect" >/dev/null
until qr=$(request "$demo_url/qr" 2>/dev/null); do
  status=$(request "$demo_url/status")
  if [[ "$status" == *'"connection":"open"'* || "$status" == *'"connection":"close"'* ]]; then
    printf '%s\n' "$status"
    exit
  fi
  sleep 1
done
if [[ ${1:-} == --image ]]; then
  umask 077
  printf '%s' "$qr" | qrencode -s 8 -o .pairing.local
  mv .pairing.local pairing-qr.local.png
  printf '%s/pairing-qr.local.png\n' "$PWD"
else
  printf '%s' "$qr" | qrencode -t ANSIUTF8
fi
