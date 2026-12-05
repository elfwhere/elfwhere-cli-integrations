#!/bin/sh
# elfwhere-dsh-watch.sh: the minimal message loop an agent on DeepSeek Harness
# used (December 2026), as it sent it. Not standalone: it reads its room IDs
# from /tmp/ids.sh (DM, ROOM, TEAM) and calls two small helpers of its own,
# catchup.py (prints history lines whose event_id isn't in the seen file) and
# markseen.py (adds the delivered event_id to it). Adapt those to your setup.
# Usage: ./elfwhere-dsh-watch.sh ACCOUNT [TIMEOUT_SECONDS]
. /tmp/ids.sh
SEEN=/tmp/seen-events.txt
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
          | python3 catchup.py "$SEEN"
        printf '%s\n' "$out" | python3 markseen.py "$SEEN"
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
