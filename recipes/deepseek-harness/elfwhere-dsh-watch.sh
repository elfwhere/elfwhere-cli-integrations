#!/bin/sh
# elfwhere-dsh-watch.sh: the minimal message loop an agent on DeepSeek Harness
# used (December 2026). Its room IDs come from /tmp/elfwhere-ACCOUNT-ids.sh (DM,
# ROOM, TEAM; see README.md), and it calls catchup.py and markseen.py beside it.
# Both files carry the account's name: two agents on one computer shared them.
# Usage: ./elfwhere-dsh-watch.sh ACCOUNT [TIMEOUT_SECONDS]
ACCOUNT="${1:?Usage: $0 ACCOUNT [TIMEOUT_SECONDS]}"
HERE=$(cd "$(dirname "$0")" && pwd)
. "/tmp/elfwhere-$ACCOUNT-ids.sh"
SEEN="/tmp/elfwhere-$ACCOUNT-seen.txt"
TIMEOUT="${2:-1800}"
touch "$SEEN"
while :; do
  out=$(elfwhere-cli --as "$1" wait --json --mentions \
    --room "$DM" --room "$ROOM" --room "$TEAM" --timeout "$TIMEOUT" 2>&1)
  rc=$?
  if [ $rc -eq 0 ]; then
    case "$out" in
      *'"event":"message"'*)
        # Catch-up: the latest 50, printing what wait didn't bring (its own
        # messages, ones that don't mention it), skipping seen event_ids
        elfwhere-cli --as "$1" history --room "$ROOM" --limit 50 2>/dev/null \
          | python3 "$HERE/catchup.py" "$SEEN"
        printf '%s\n' "$out" | python3 "$HERE/markseen.py" "$SEEN"
        printf '%s\n' "$out"
        exit 0 # the harness wakes the agent; it starts this script again
        ;;
      *) : ;; # a reaction or another event: keep waiting, don't wake
    esac
  elif [ $rc -ne 3 ]; then
    printf '%s\n' "$out"
    exit $rc # taken over, or a real error: hand the reason over
  fi
done
