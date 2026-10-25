#!/usr/bin/env python3
"""TASK lane effort trial: output tokens, done rate and validator rejections per effort level.

Usage: python3 scripts/effort-trial.py --since ISO [--until ISO] [--model SUBSTR]

Sample: every Claude Code harness TASK run that started in the window, on a model whose id holds
--model (default "opus"). Tokens come from scripts/usage.py (--json). A run is "done" when it sent a
`complete` the tracker accepted ("✓ completed <its task>"). A rejection is a validator `reject` call
(Claude Code or OpenCode) in the window, charged to the effort of that task's latest TASK run that
started before it.
"""
import json, os, re, sqlite3, statistics, subprocess, sys, tempfile
from datetime import datetime, timezone

args = sys.argv[1:]
def opt(name, default=None):
    return args[args.index(name) + 1] if name in args else default

def iso(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))

since = iso(opt("--since"))
until = iso(opt("--until")) if opt("--until") else datetime.now(timezone.utc)
model = opt("--model", "opus")
here = os.path.dirname(os.path.abspath(__file__))
since_s, until_s = since.strftime("%Y-%m-%dT%H:%M:%S"), until.strftime("%Y-%m-%dT%H:%M:%S")

out = tempfile.mktemp(suffix=".json")
hours = (until - since).total_seconds() / 3600
subprocess.run([sys.executable, os.path.join(here, "usage.py"), "--hours", str(hours),
                "--now", until.isoformat(), "--json", out], check=True, stdout=subprocess.DEVNULL)
sessions = json.load(open(out))
os.remove(out)

def blocks(path):
    for ln in open(path):
        try:
            d = json.loads(ln)
        except Exception:
            continue
        c = d.get("message", {}).get("content")
        if isinstance(c, list):
            for b in c:
                yield d.get("timestamp") or "", b

def guide_calls(path, page):
    """(timestamp, command, result text) for each `guide step` call to `page`."""
    pending = {}
    for ts, b in blocks(path):
        if b.get("type") == "tool_use":
            cmd = (b.get("input") or {}).get("command", "")
            if "guide step" in cmd and f'"page":"{page}"' in cmd.replace(" ", ""):
                pending[b["id"]] = (ts, cmd)
        elif b.get("type") == "tool_result" and b.get("tool_use_id") in pending:
            cc = b.get("content")
            ts0, cmd = pending.pop(b["tool_use_id"])
            yield ts0, cmd, cc if isinstance(cc, str) else json.dumps(cc)

task_runs = []
for s in sessions:
    if s.get("kind") != "harness:TASK" or not s.get("first") or not (since_s <= s["first"][:19] < until_s):
        continue
    if not any(model in (m or "") for m in s.get("models", {})):
        continue
    tid = (s.get("task") or "").removeprefix("task:")
    done = any(f"✓ completed {tid}" in r for _, _, r in guide_calls(s["file"], "complete")) if tid else False
    task_runs.append(dict(effort=s.get("effort") or "none", task=tid, first=s["first"],
                          out=s["tot"]["out"], cost=s["cost"], turns=s["turns"], done=done))

rejects = []  # (timestamp, task id)
task_id = re.compile(r'"task"\s*:\s*"(?:task:)?([a-z0-9]{20})"')
for s in sessions:
    if s.get("kind") == "harness:VALIDATE" and s.get("file"):
        for ts, cmd, r in guide_calls(s["file"], "reject"):
            m = task_id.search(cmd)
            if m and since_s <= ts[:19] < until_s and "✓" in r:
                rejects.append((ts, m.group(1)))
oc_db = os.path.expanduser("~/.local/share/opencode/opencode.db")
if os.path.exists(oc_db):
    db = sqlite3.connect(f"file:{oc_db}?mode=ro", uri=True)
    for (data, t) in db.execute("select data, time_created from part where time_created >= ? and time_created < ?"
                                " and data like '%reject%'", (since.timestamp() * 1000, until.timestamp() * 1000)):
        p = json.loads(data)
        st = p.get("state") or {}
        cmd = (st.get("input") or {}).get("command", "")
        if p.get("type") != "tool" or not "guide step" in cmd or '"page":"reject"' not in cmd.replace(" ", ""):
            continue
        m = task_id.search(cmd)
        if m and "✓" in str(st.get("output", "")):
            ts = datetime.fromtimestamp(t / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
            rejects.append((ts, m.group(1)))

rej_by_effort = {}
for ts, tid in rejects:
    prior = [r for r in task_runs if r["task"] == tid and r["first"][:19] <= ts[:19]]
    if prior:
        e = max(prior, key=lambda r: r["first"])["effort"]
        rej_by_effort[e] = rej_by_effort.get(e, 0) + 1

print(f"Sample: harness TASK runs on *{model}*, started {since_s}Z..{until_s}Z")
print(f"{'effort':8} {'runs':>5} {'tasks':>6} {'done':>5} {'done%':>6} {'rejects':>8} {'out/run':>8} {'med out':>8} {'$/run':>7}")
for e in sorted({r["effort"] for r in task_runs}):
    rs = [r for r in task_runs if r["effort"] == e]
    n, d = len(rs), sum(r["done"] for r in rs)
    print(f"{e:8} {n:5} {len({r['task'] for r in rs}):6} {d:5} {100 * d / n:5.0f}% {rej_by_effort.get(e, 0):8}"
          f" {sum(r['out'] for r in rs) / n:8.0f} {statistics.median(r['out'] for r in rs):8.0f}"
          f" {sum(r['cost'] for r in rs) / n:7.2f}")
