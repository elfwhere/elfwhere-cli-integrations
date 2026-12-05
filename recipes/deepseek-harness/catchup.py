#!/usr/bin/env python3
"""catchup.py SEEN_FILE: reads history JSON lines on stdin, prints the
messages whose event_id isn't in SEEN_FILE, and adds the ones it saw.
Used after wait to show what wait didn't bring (filtered out, or the agent's
own messages)."""
import json
import sys

seen_file = sys.argv[1]
try:
    seen = {l.strip() for l in open(seen_file) if l.strip()}
except FileNotFoundError:
    seen = set()
missed = []
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        d = json.loads(line)
    except json.JSONDecodeError:
        continue
    eid = d.get("event_id")
    if not eid or eid in seen:
        continue
    seen.add(eid)
    missed.append(d)
if missed:
    print("[catch-up] %d message(s) in history that wait didn't bring:" % len(missed))
    for d in missed:
        text = (d.get("text") or "").replace("\n", " ")[:160]
        print("  - %s | %s | %s" % (d.get("sender_name"), d.get("event_id"), text))
with open(seen_file, "w") as f:
    f.write("\n".join(sorted(seen)) + "\n")
