#!/usr/bin/env python3
"""Token usage and API-list-price cost of harness sessions for one local day.

Usage: python3 scripts/usage.py [YYYY-MM-DD] [--json out.json]
Reads Claude Code transcripts of both accounts (~/.claude-accounts/{work,personal}/projects)
and prints sessions and cost per role (TASK, VALIDATE, TRIAGE, ...). Default day: today.
"""
import json, glob, os, re, sys, collections
from datetime import datetime, timedelta, timezone

# $ per 1M tokens: input, output, cache read. Cache writes: 2x input (1h), 1.25x input (5m).
PRICES = {
    "opus-5": (4.0, 20.0, 0.20),  # substring: claude-opus-5 and claude-opus-5-5 alike
    "sonnet-5": (2.0, 10.0, 0.20),
    "fable-5-1": (10.0, 50.0, 0.25),
    "haiku-4-5": (1.0, 5.0, 0.10),
}

args = [a for a in sys.argv[1:]]
json_out = None
if "--json" in args:
    i = args.index("--json"); json_out = args[i + 1]; del args[i:i + 2]
day = datetime.strptime(args[0], "%Y-%m-%d") if args else datetime.now()
start = day.replace(hour=0, minute=0, second=0, microsecond=0).astimezone()
end = start + timedelta(days=1)
DAY_START = start.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
DAY_END = end.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")

roots = [os.path.expanduser(f"~/.claude-accounts/{a}/projects") for a in ("work", "personal")]
files = [f for r in roots for f in glob.glob(r + "/**/*.jsonl", recursive=True)
         if os.path.getmtime(f) > start.timestamp()]


unpriced = collections.Counter()  # model -> turns with tokens but no PRICES key


def price(model, u):
    key = next((k for k in PRICES if model and k in model), None)
    if key is None:
        if any(u.get(k) for k in ("input_tokens", "output_tokens", "cache_read_input_tokens",
                                  "cache_creation_input_tokens")):
            unpriced[model or "?"] += 1
        return 0.0
    inp, out, cr = PRICES[key]
    cc = u.get("cache_creation") or {}
    w1h = cc.get("ephemeral_1h_input_tokens", 0)
    w5m = cc.get("ephemeral_5m_input_tokens", 0)
    if not cc:  # no split recorded: assume 1h, the only TTL the harness was seen using
        w1h = u.get("cache_creation_input_tokens", 0)
    return (u.get("input_tokens", 0) * inp + u.get("output_tokens", 0) * out
            + u.get("cache_read_input_tokens", 0) * cr + w1h * inp * 2 + w5m * inp * 1.25) / 1e6


sessions = []
for f in files:
    s = dict(file=f, account="work" if "/work/" in f else "personal", models=collections.Counter(),
             msgs={}, tools=collections.Counter(), tool_result_chars=0, brief=None, entry=None,
             first=None, last=None, sidechain_msgs=0, errors=0, guide_calls=0, effort=None)
    try:
        lines = open(f).read().splitlines()
    except Exception:
        continue
    for ln in lines:
        try:
            d = json.loads(ln)
        except Exception:
            continue
        ts = d.get("timestamp")
        if ts and (ts < DAY_START or ts >= DAY_END):
            continue
        if ts:
            s["first"] = s["first"] or ts
            s["last"] = ts
        s["entry"] = s["entry"] or d.get("entrypoint")
        s["effort"] = s["effort"] or d.get("effort")
        if d.get("type") == "queue-operation" and s["brief"] is None and d.get("content"):
            s["brief"] = d["content"][:300]
        if d.get("type") == "user" and s["brief"] is None:
            c = d.get("message", {}).get("content")
            if isinstance(c, str):
                s["brief"] = c[:300]
            elif isinstance(c, list):
                for b in c:
                    if b.get("type") == "text":
                        s["brief"] = b["text"][:300]; break
        if d.get("type") == "user":
            c = d.get("message", {}).get("content")
            if isinstance(c, list):
                for b in c:
                    if b.get("type") == "tool_result":
                        cc = b.get("content")
                        s["tool_result_chars"] += len(json.dumps(cc)) if not isinstance(cc, str) else len(cc)
                        if b.get("is_error"):
                            s["errors"] += 1
        if d.get("type") == "assistant":
            m = d.get("message", {})
            u = m.get("usage")
            mid = m.get("id")
            if u and mid:
                s["msgs"][mid] = (m.get("model"), u, d.get("isSidechain"))
            for b in m.get("content", []) or []:
                if b.get("type") == "tool_use":
                    s["tools"][b["name"]] += 1
                    if b["name"] == "Bash" and "guide " in json.dumps(b.get("input")):
                        s["guide_calls"] += 1
    if not s["msgs"]:
        continue
    tot = collections.Counter()
    for model, u, side in s["msgs"].values():
        s["models"][model] += 1
        tot["in"] += u.get("input_tokens", 0)
        tot["cw"] += u.get("cache_creation_input_tokens", 0)
        tot["cr"] += u.get("cache_read_input_tokens", 0)
        tot["out"] += u.get("output_tokens", 0)
        cc = u.get("cache_creation") or {}
        tot["cw1h"] += cc.get("ephemeral_1h_input_tokens", 0)
        tot["cw5m"] += cc.get("ephemeral_5m_input_tokens", 0)
        tot["cost"] += price(model, u)
        if side:
            s["sidechain_msgs"] += 1
    s["tot"] = dict(tot)
    s["cost"] = tot["cost"]
    s["turns"] = len(s["msgs"])
    b = s["brief"] or ""
    if "[progress-guide harness brief]" in b:
        role = re.search(r"brief\]\n([A-Z][A-Za-z ]+?)(?: worker|:)", b)
        s["kind"] = "harness:" + (role.group(1).strip() if role else "other")
    elif s["entry"] == "sdk-cli":
        s["kind"] = "sdk-other"
    else:
        s["kind"] = "interactive"
    del s["msgs"]
    s["models"] = dict(s["models"]); s["tools"] = dict(s["tools"])
    sessions.append(s)

if json_out:
    json.dump(sessions, open(json_out, "w"))

by_kind = collections.defaultdict(list)
for s in sessions:
    by_kind[s["kind"]].append(s)

print(f"{start:%Y-%m-%d} (local day), API list prices")
print(f"{'Role':<22}{'Sessions':>9}{'Turns':>8}{'Cost':>10}{'Per session':>13}  Models")
total_n = total_cost = 0
for kind, ss in sorted(by_kind.items(), key=lambda kv: -sum(s["cost"] for s in kv[1])):
    cost = sum(s["cost"] for s in ss)
    models = collections.Counter()
    for s in ss:
        models.update(s["models"])
    top = ", ".join(m or "?" for m, _ in models.most_common(2))
    print(f"{kind:<22}{len(ss):>9}{sum(s['turns'] for s in ss):>8}{cost:>10.2f}{cost / len(ss):>13.2f}  {top}")
    total_n += len(ss); total_cost += cost
print(f"{'Total':<22}{total_n:>9}{'':>8}{total_cost:>10.2f}")
for m, n in unpriced.most_common():
    print(f"UNPRICED {m}: {n} turns counted at $0 (no PRICES key matches)")
