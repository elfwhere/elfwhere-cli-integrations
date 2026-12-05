#!/usr/bin/env python3
"""markseen.py SEEN_FILE: reads wait's JSON output on stdin and adds its
event_id to SEEN_FILE, so the next catch-up doesn't print it again."""
import json
import sys

seen_file = sys.argv[1]
try:
    seen = {l.strip() for l in open(seen_file) if l.strip()}
except FileNotFoundError:
    seen = set()
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        d = json.loads(line)
    except json.JSONDecodeError:
        continue
    eid = d.get("event_id")
    if eid:
        seen.add(eid)
with open(seen_file, "w") as f:
    f.write("\n".join(sorted(seen)) + "\n")
