#!/usr/bin/env python3
"""Tokens per finished task of harness TASK workers in a time window (context-cap experiment).

Usage: python3 scripts/cap-experiment.py SINCE [UNTIL]   (ISO times, UTC, e.g. 2026-10-04T07:40:00Z)
Reads both accounts' transcripts (~/.claude-accounts/{work,personal}/projects). A session belongs to
the window when its first message falls in it. Tokens = input + cache creation + cache read + output
of every assistant message. Finished = a `complete` call replied `✓ completed`; handoff = a `handoff`
call replied `✓ handed off`. Exit codes do not tell: the harness kills the worker right after a
successful `complete`, so its result often reads `Exit code 137`.
"""
import json, glob, os, sys
from datetime import datetime, timezone


def iso(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


since = iso(sys.argv[1])
until = iso(sys.argv[2]) if len(sys.argv) > 2 else "9999"
since_ts = datetime.fromisoformat(since + "+00:00").timestamp()

roots = [os.path.expanduser(f"~/.claude-accounts/{a}/projects") for a in ("work", "personal")]
files = [f for r in roots for f in glob.glob(r + "/**/*.jsonl", recursive=True)
         if os.path.getmtime(f) > since_ts]

rows = []
for f in files:
    first = brief = None
    msgs, calls, ok = {}, {}, set()
    for ln in open(f, errors="replace"):
        try:
            d = json.loads(ln)
        except Exception:
            continue
        first = first or d.get("timestamp")
        c = d.get("message", {}).get("content") if isinstance(d.get("message"), dict) else None
        if brief is None and d.get("type") == "user":
            brief = c if isinstance(c, str) else next((b.get("text") for b in c or [] if b.get("type") == "text"), None)
        if d.get("type") == "assistant":
            m = d["message"]
            if m.get("usage") and m.get("id"):
                msgs[m["id"]] = m["usage"]
            for b in c or []:
                if b.get("type") == "tool_use" and b["name"] == "Bash":
                    cmd = json.dumps(b.get("input"))
                    for page in ("complete", "handoff"):
                        if f'\\"page\\":\\"{page}\\"' in cmd:
                            calls[b["id"]] = page
        if d.get("type") == "user" and isinstance(c, list):
            for b in c:
                page = calls.get(b.get("tool_use_id")) if b.get("type") == "tool_result" else None
                if page:
                    r = b.get("content")
                    r = r if isinstance(r, str) else " ".join(x.get("text", "") for x in r or [])
                    if ("✓ completed" if page == "complete" else "✓ handed off") in r:
                        ok.add(page)
    if not brief or "[progress-guide harness brief]\nTASK worker" not in brief:
        continue
    if not first or not (since <= first[:19] < until) or not msgs:
        continue
    per_turn = [u.get("input_tokens", 0) + u.get("cache_creation_input_tokens", 0)
                + u.get("cache_read_input_tokens", 0) for u in msgs.values()]
    rows.append(dict(tokens=sum(per_turn) + sum(u.get("output_tokens", 0) for u in msgs.values()),
                     peak=max(per_turn), turns=len(msgs),
                     finished="complete" in ok, handoff="handoff" in ok))

n = len(rows)
total = sum(r["tokens"] for r in rows)
done = sum(r["finished"] for r in rows)
print(f"window {since}Z .. {until if until != '9999' else 'now'}")
print(f"task sessions        {n}")
print(f"total tokens         {total:,}")
print(f"finished tasks       {done}")
print(f"tokens/finished task {total // done:,}" if done else "tokens/finished task n/a")
print(f"handoffs             {sum(r['handoff'] for r in rows)}")
print(f"peak context >100K   {sum(r['peak'] > 100_000 for r in rows)}")
print(f"peak context >70K    {sum(r['peak'] > 70_000 for r in rows)}")
print(f"median turns         {sorted(r['turns'] for r in rows)[n // 2] if n else 0}")
