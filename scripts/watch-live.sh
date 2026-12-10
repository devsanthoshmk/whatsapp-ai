#!/usr/bin/env bash
set -euo pipefail

# Streams live Cloudflare Worker invocations (POST /webhook/whatsapp, etc.) in real time.
# Usage: ./scripts/watch-live.sh
cd /home/santhoshmk/.t3/projects/whatsapp-ai/worker
exec wrangler tail --format pretty
