#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
base=https://whatsapp-baileys-demo.sanpro.workers.dev
demo_token=$(cat .token.local)
api() {
  curl -fsS --max-time 30 --config - "$@" <<< "header = \"Authorization: Bearer $demo_token\""
}
connect() {
  api -X POST "$base/connect" >/dev/null
  for attempt in {1..15}; do
    status=$(api "$base/status")
    if jq -e '.connection == "open" and .savedCredentials and (.qrReady | not)' <<< "$status" >/dev/null; then
      return
    fi
    sleep 2
  done
  jq '{connection, savedCredentials, qrReady, code}' <<< "$status"
  return 1
}
api -X POST "$base/disconnect" | jq '{afterDisconnect: .connection}'
connect
api "$base/status" | jq '{connection, savedCredentials, qrReady}'
self=$(api "$base/self" | jq -er '.id')
number=${self%@*}
api -G "$base/lookup" --data-urlencode "number=$number" | jq '{numberMatches: (.matches | length)}'
groups=$(api "$base/groups")
jq '{groups: (.groups | length)}' <<< "$groups"
group=$(jq -r '.groups[0].id // empty' <<< "$groups")
if [[ -n "$group" ]]; then
  api -G "$base/group" --data-urlencode "chat=$group" | jq '{groupMetadata: has("id"), participantCount}'
fi
api "$base/chats" | jq '{chatsOnFirstPage: (.chats | length)}'
api -G "$base/contacts" --data-urlencode "q=$self" | jq '{selfContactMatches: (.contacts | length)}'
api -G "$base/search" --data-urlencode "q=${group:-$self}" | jq '{chatMatches: (.chats | length), contactMatches: (.contacts | length)}'
api -X POST "$base/self-test" | jq -e '{selfTestSent: .sent} | select(.selfTestSent)'
for attempt in {1..10}; do
  result=$(api -G "$base/messages" --data-urlencode "chat=$self")
  if jq -e '.messages | length > 0' <<< "$result" >/dev/null; then break; fi
  sleep 1
done
jq '{selfChatMessages: (.messages | length)}' <<< "$result"
api -X POST "$base/history?chat=$self&limit=10" | jq -er '.requestId' | {
  read -r history_id
  for attempt in {1..10}; do
    result=$(api -G "$base/history" --data-urlencode "id=$history_id")
    if jq -e '.received' <<< "$result" >/dev/null; then break; fi
    sleep 3
  done
  jq '{historySubmitted: true, historyResponse: .received, olderMessages: .messages}' <<< "$result"
}
