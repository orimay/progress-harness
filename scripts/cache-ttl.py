#!/usr/bin/env python3
"""Cost of the 5-minute prompt cache against a 1-hour one, per harness lane.

Usage: python3 scripts/cache-ttl.py --since YYYY-MM-DD [--until YYYY-MM-DD]
Replays every harness session (both accounts) turn by turn. A turn whose cache write is well
past what arrived since the last turn re-wrote an expired cache. Counterfactual 1h: every write
costs 2x input instead of 1.25x, and a re-write after a gap of 5-60 min is a cache read instead.
"""
import json, glob, os, re, sys, collections
from datetime import datetime

PRICES = {"opus-5": (4.0, 20.0, 0.20), "sonnet-5": (2.0, 10.0, 0.20),
          "fable-5-1": (10.0, 50.0, 0.25), "haiku-4-5": (1.0, 5.0, 0.10)}

args = sys.argv[1:]
since = args[args.index("--since") + 1]
until = args[args.index("--until") + 1] if "--until" in args else "9999"
roots = [os.path.expanduser(f"~/.claude-accounts/{a}/projects") for a in ("work", "personal")]
t0 = datetime.fromisoformat(since).timestamp()
files = [f for r in roots for f in glob.glob(r + "/**/*.jsonl", recursive=True) if os.path.getmtime(f) > t0]


def ts(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()


lane = collections.defaultdict(collections.Counter)
for f in files:
    try:
        rows = [json.loads(ln) for ln in open(f) if ln.strip()]
    except Exception:
        continue
    rows = [d for d in rows if since <= (d.get("timestamp") or since) < until]
    brief = next((d["message"]["content"] if isinstance(d["message"]["content"], str)
                  else next((b.get("text", "") for b in d["message"]["content"] if b.get("type") == "text"), "")
                  for d in rows if d.get("type") == "user" and d.get("message")), "")
    if "[progress-guide harness brief]" not in brief:
        continue
    role = re.search(r"brief\]\s*\n?([A-Z][A-Za-z ]+?)(?: worker|:| lane)", brief)
    L = lane[role.group(1).strip() if role else "other"]
    L["sessions"] += 1
    seen, prev_ctx, prev_t = set(), 0, None
    for d in rows:
        m = d.get("message") or {}
        if d.get("type") != "assistant" or not m.get("usage") or m.get("id") in seen:
            if d.get("type") == "assistant" and m.get("id") in seen:
                prev_t = ts(d["timestamp"])  # last chunk of the same response
            continue
        seen.add(m["id"])
        key = next((k for k in PRICES if k in (m.get("model") or "")), None)
        if key is None:
            continue
        inp, outp, crp = PRICES[key]
        u = m["usage"]
        cc = u.get("cache_creation") or {}
        w5, w1 = cc.get("ephemeral_5m_input_tokens", 0), cc.get("ephemeral_1h_input_tokens", 0)
        if not cc:
            w5 = u.get("cache_creation_input_tokens", 0)
        written, read, fresh_in = w5 + w1, u.get("cache_read_input_tokens", 0), u.get("input_tokens", 0)
        ctx = written + read + fresh_in
        t = ts(d["timestamp"])
        gap = (t - prev_t) / 60 if prev_t else 0
        base = (fresh_in * inp + u.get("output_tokens", 0) * outp) / 1e6
        actual = base + (read * crp + w5 * inp * 1.25 + w1 * inp * 2) / 1e6
        # What was already in context last turn and was written again: the cache had expired.
        rewrite = min(written, max(0, prev_ctx - read)) if prev_ctx and written > (ctx - prev_ctx) + 2000 else 0
        hit_1h = rewrite and 5 < gap <= 60
        cf_read = read + (rewrite if hit_1h else 0)
        cf_write = written - (rewrite if hit_1h else 0)
        cf = base + (cf_read * crp + cf_write * inp * 2) / 1e6
        L["turns"] += 1
        L["actual $"] += actual
        L["1h $"] += cf
        if rewrite:
            L["expired turns"] += 1
            L["expiry re-write $"] += rewrite * inp * (1.25 if w5 else 2) / 1e6
            L["gap 5-60m turns"] += bool(hit_1h)
        L["gaps >5m"] += gap > 5
        prev_ctx, prev_t = ctx + u.get("output_tokens", 0), t

tot = collections.Counter()
print(f"{since} .. {until}: harness sessions, API list prices")
print(f"{'Lane':<12}{'Sess':>6}{'Turns':>8}{'Gaps>5m':>9}{'Expired':>9}{'Re-write $':>12}{'Share':>7}{'Actual $':>10}{'1h $':>10}{'1h vs 5m':>10}")
for name, L in sorted(lane.items(), key=lambda kv: -kv[1]["actual $"]):
    tot.update(L)
    a = L["actual $"] or 1
    print(f"{name:<12}{L['sessions']:>6}{L['turns']:>8}{L['gaps >5m']:>9}{L['expired turns']:>9}{L['expiry re-write $']:>12.2f}"
          f"{100 * L['expiry re-write $'] / a:>6.1f}%{L['actual $']:>10.2f}{L['1h $']:>10.2f}{100 * (L['1h $'] - L['actual $']) / a:>+9.1f}%")
a = tot["actual $"] or 1
print(f"{'all':<12}{tot['sessions']:>6}{tot['turns']:>8}{tot['gaps >5m']:>9}{tot['expired turns']:>9}{tot['expiry re-write $']:>12.2f}"
      f"{100 * tot['expiry re-write $'] / a:>6.1f}%{tot['actual $']:>10.2f}{tot['1h $']:>10.2f}{100 * (tot['1h $'] - tot['actual $']) / a:>+9.1f}%")
