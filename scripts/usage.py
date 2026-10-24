#!/usr/bin/env python3
"""Token usage and API-list-price cost of harness sessions for one local day.

Usage: python3 scripts/usage.py [YYYY-MM-DD] [--hours N [--now ISO]] [--sources] [--json out.json]
Reads Claude Code transcripts of both accounts (~/.claude-accounts/{work,personal}/projects)
and OpenCode sessions (~/.local/share/opencode/opencode.db, read-only), and prints sessions and cost per role (TASK, VALIDATE, TRIAGE, ...). Default day: today.
--hours N: a sliding window of the N hours ending at --now (default: the moment it runs).
--sources: also split harness spend by what filled the context (brief, tool output, ...) and by task,
and list OpenCode runs by lane with tokens and cache share.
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
hours = now = None
if "--hours" in args:
    i = args.index("--hours"); hours = float(args[i + 1]); del args[i:i + 2]
if "--now" in args:
    i = args.index("--now"); now = datetime.fromisoformat(args[i + 1].replace("Z", "+00:00")); del args[i:i + 2]
show_sources = "--sources" in args
if show_sources:
    args.remove("--sources")
if hours is not None:
    end = (now or datetime.now()).astimezone()
    start = end - timedelta(hours=hours)
else:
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
    if not cc:  # no split recorded: assume 5m, the TTL the harness sets (CLAUDE_CODE_PROMPT_CACHE_TTL)
        w5m = u.get("cache_creation_input_tokens", 0)
    return (u.get("input_tokens", 0) * inp + u.get("output_tokens", 0) * out
            + u.get("cache_read_input_tokens", 0) * cr + w1h * inp * 2 + w5m * inp * 1.25) / 1e6


def guide_label(cmd):
    m = re.search(r'"(page|help)"\s*:\s*"([a-z-]+)"', cmd)
    if m:
        return "guide " + (m.group(2) if m.group(1) == "page" else "help " + m.group(2))
    m = re.search(r"\bguide\s+([a-z-]+)", cmd)
    return "guide " + (m.group(1) if m else "?")


def sources(lines):
    """Cost of one session split by what filled the context it re-read.

    Each turn pays for its whole prompt. That prompt is split across the chunks then in context
    (brief, each tool result, own earlier output, ...) by their size, ~4 chars a token; the rest of
    the measured prompt is the system prompt and tool schemas. Output is billed to "output".
    Also returns per-unit metrics for before/after checks: start page size, and the turn that re-sends
    `complete` after the end-rules stop (its output tokens and cost)."""
    cost = collections.Counter()
    unit = collections.Counter()
    stopped = False
    old = collections.Counter()  # source -> tokens in context, already cached
    fresh = collections.Counter()  # source -> tokens arrived since the last turn
    tool_of = {}  # tool_use_id -> source label
    read_paths = set()
    final = {}
    for d in lines:
        m = d.get("message") or {}
        if d.get("type") == "assistant" and m.get("id") and m.get("usage"):
            final[m["id"]] = (m.get("model"), m["usage"])
    seen = set()
    brief_done = False
    for d in lines:
        t = d.get("type")
        m = d.get("message") or {}
        if t == "attachment":
            a = d.get("attachment") or {}
            if a.get("type") != "prompt_snapshot":
                fresh["reminders/attachments"] += len(json.dumps(a)) / 4
        elif t == "user":
            c = m.get("content")
            if isinstance(c, str):
                fresh["brief" if not brief_done else "user/harness messages"] += len(c) / 4
                brief_done = True
                continue
            for b in c or []:
                if b.get("type") == "text":
                    fresh["brief" if not brief_done else "user/harness messages"] += len(b["text"]) / 4
                    brief_done = True
                elif b.get("type") == "tool_result":
                    cc = b.get("content")
                    label = tool_of.get(b.get("tool_use_id"), "tool ?")
                    if isinstance(cc, list):
                        for x in cc:
                            if x.get("type") == "image":
                                fresh["images"] += 1600
                            else:
                                fresh[label] += len(x.get("text", "")) / 4
                    else:
                        fresh[label] += len(cc or "") / 4
                    text = cc if isinstance(cc, str) else "".join(x.get("text", "") for x in cc or [])
                    # Only a complete call is refused for end rules; reading usage.py prints the phrase too.
                    stopped = stopped or (label == "guide complete"
                                          and "NOT complete yet — user end rules first." in text)
                    if label == "guide start" and "✓ started " in text:
                        unit["start pages"] += 1
                        unit["start page chars"] += len(text)
        elif t == "assistant" and m.get("id") in final:
            mid = m["id"]
            if mid not in seen:
                seen.add(mid)
                model, u = final[mid]
                read = u.get("cache_read_input_tokens", 0)
                written = u.get("input_tokens", 0) + u.get("cache_creation_input_tokens", 0)
                pread = price(model, dict(cache_read_input_tokens=read))
                pwrite = price(model, dict(u, output_tokens=0, cache_read_input_tokens=0))
                cost["output"] += price(model, dict(output_tokens=u.get("output_tokens", 0)))
                if stopped:
                    stopped = False
                    unit["end-rules re-sends"] += 1
                    unit["end-rules re-send output tokens"] += u.get("output_tokens", 0)
                    unit["end-rules re-send cost"] += price(model, u)
                if not old:  # first turn: the cached prefix and what the brief leaves are the system prompt
                    old["system prompt + tool schemas"] = read
                    fresh["system prompt + tool schemas"] = max(0, written - sum(fresh.values()))
                # Reads re-pay everything already in context; writes pay what arrived since the last
                # turn. A write well past that is the whole context written again: the cache expired.
                total_old = sum(old.values())
                if read and pread and total_old:
                    for k, v in old.items():
                        cost[k] += pread * v / total_old
                total_fresh = sum(fresh.values())
                if written and pwrite:
                    over = max(0, written - total_fresh - 2000) if total_old else 0
                    if over:
                        cost["cache re-written (expired)"] += pwrite * over / written
                    for k, v in fresh.items():
                        cost[k] += pwrite * (written - over) / written * v / total_fresh if total_fresh else 0
                old.update(fresh)
                fresh.clear()
                fresh["own earlier output"] += u.get("output_tokens", 0)
            for b in m.get("content", []) or []:
                if b.get("type") != "tool_use":
                    continue
                name, inp = b["name"], b.get("input") or {}
                if name == "Bash" and re.search(r"(^|[;&|(\s])guide\s", inp.get("command", "")):
                    label = guide_label(inp["command"])
                elif name == "Read":
                    p = inp.get("file_path", "")
                    label = "Read (same file again)" if p in read_paths else "Read"
                    read_paths.add(p)
                elif name == "Bash":
                    cmd = re.sub(r"^(\s*(cd \S+|[A-Z_]+=\S+)\s*(&&|;)?\s*)+", "", inp.get("command", ""))
                    label = "Bash " + (cmd.split() or ["?"])[0]
                else:
                    label = name
                tool_of[b.get("id")] = label
    return cost, unit


sessions = []
for f in files:
    s = dict(file=f, account="work" if "/work/" in f else "personal", models=collections.Counter(),
             msgs={}, tools=collections.Counter(), tool_result_chars=0, brief=None, entry=None,
             first=None, last=None, sidechain_msgs=0, errors=0, guide_calls=0, effort=None)
    try:
        lines = open(f).read().splitlines()
    except Exception:
        continue
    kept = []
    for ln in lines:
        try:
            d = json.loads(ln)
        except Exception:
            continue
        ts = d.get("timestamp")
        if ts and (ts < DAY_START or ts >= DAY_END):
            continue
        kept.append(d)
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
    # TASK briefs carry "(task:<id>)"; VALIDATE briefs open "task task:<id> is ...".
    task = re.search(r"\((task:[a-z0-9]+)\)", b) or re.search(r"\btask (?:task:)?([a-z0-9]{20})\b", b)
    s["task"] = ("task:" + task.group(1).removeprefix("task:")) if task else None
    s["folder"] = os.path.basename(os.path.dirname(f)).rsplit("-Projects-private-", 1)[-1]
    if show_sources and s["kind"].startswith("harness:"):
        cost, unit = sources(kept)
        s["sources"], s["unit"] = dict(cost), dict(unit)
    del s["msgs"]
    s["models"] = dict(s["models"]); s["tools"] = dict(s["tools"])
    sessions.append(s)

# OpenCode keeps its sessions in SQLite. Opened read-only: the database is live. Cost is what opencode
# recorded per turn. Untitled "New session" ones without a brief are the harness's reset probes.
oc_db = os.path.expanduser("~/.local/share/opencode/opencode.db")
if os.path.exists(oc_db):
    import sqlite3
    db = sqlite3.connect(f"file:{oc_db}?mode=ro", uri=True)
    lo, hi = start.timestamp() * 1000, end.timestamp() * 1000
    for sid, title, directory in db.execute(
            "select id, title, directory from session where time_updated >= ? and time_created < ?", (lo, hi)):
        row = db.execute("select p.data from part p join message m on m.id = p.message_id where p.session_id = ?"
                         " and json_extract(m.data, '$.role') = 'user' order by p.time_created limit 1", (sid,)).fetchone()
        b = (json.loads(row[0]).get("text") or "") if row else ""
        tot = collections.Counter(); models = collections.Counter(); first = last = None
        for (d,) in db.execute("select data from message where session_id = ? and time_created >= ? and time_created < ?"
                               " order by time_created", (sid, lo, hi)):
            m = json.loads(d)
            if m.get("role") != "assistant":
                continue
            t = m.get("tokens") or {}
            tot["in"] += t.get("input", 0); tot["out"] += t.get("output", 0); tot["reasoning"] += t.get("reasoning", 0)
            tot["cr"] += (t.get("cache") or {}).get("read", 0); tot["cw"] += (t.get("cache") or {}).get("write", 0)
            tot["cost"] += m.get("cost") or 0
            models[m.get("modelID")] += 1
            ts = datetime.fromtimestamp((m.get("time") or {}).get("created", 0) / 1000).astimezone().isoformat()
            first = first or ts; last = ts
        if not models:
            continue
        if "[progress-guide harness brief]" in b:
            role = re.search(r"brief\]\n([A-Z][A-Za-z ]+?)(?: worker|:)", b)
            kind = "opencode:" + (role.group(1).strip() if role else "other")
        elif title.startswith("New session - "):
            kind = "opencode:probe"
        else:
            kind = "opencode:other"
        task = re.search(r"\((task:[a-z0-9]+)\)", b) or re.search(r"\btask (?:task:)?([a-z0-9]{20})\b", b)
        sessions.append(dict(file=f"{oc_db}#{sid}", account="opencode", kind=kind, title=title,
                             folder=os.path.basename(directory), task=("task:" + task.group(1).removeprefix("task:")) if task else None,
                             models=dict(models), turns=sum(models.values()), tot=dict(tot), cost=tot["cost"],
                             first=first, last=last))

if json_out:
    json.dump(sessions, open(json_out, "w"))

by_kind = collections.defaultdict(list)
for s in sessions:
    by_kind[s["kind"]].append(s)

if hours is not None:
    print(f"{start:%Y-%m-%d %H:%M} .. {end:%Y-%m-%d %H:%M %Z} ({hours:g}h window), API list prices")
else:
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

if show_sources:
    harness = [s for s in sessions if "sources" in s]
    spend = sum(s["cost"] for s in harness) or 1
    for kind in sorted({s["kind"] for s in harness}) + ["all harness"]:
        ss = [s for s in harness if kind in ("all harness", s["kind"])]
        src = collections.Counter()
        for s in ss:
            src.update(s["sources"])
        part = sum(src.values()) or 1
        print(f"\n{kind}: ${part:.2f}, share by what filled the context")
        rows = [(k, v) for k, v in src.items() if not k.startswith(("guide ", "Bash "))]
        rows += [(f"{p} (all)", sum(v for k, v in src.items() if k.startswith(p + " "))) for p in ("guide", "Bash")]
        for k, v in sorted(rows, key=lambda kv: -kv[1])[:14]:
            print(f"  {k:<32}{v:>9.2f}{100 * v / part:>7.1f}%")
        if kind == "all harness":
            for p in ("guide", "Bash"):
                print(f"  {p} by {'page' if p == 'guide' else 'command'}:")
                for k, v in sorted(((k, v) for k, v in src.items() if k.startswith(p + " ")), key=lambda kv: -kv[1])[:8]:
                    print(f"    {k:<30}{v:>9.2f}{100 * v / part:>7.1f}%")
    unit = collections.Counter()
    for s in harness:
        unit.update(s["unit"])
    n = unit["end-rules re-sends"] or 1
    print(f"\nPer unit: {unit['start pages']} start pages, avg {unit['start page chars'] / (unit['start pages'] or 1):.0f} chars; "
          f"{unit['end-rules re-sends']} end-rules re-sends, avg {unit['end-rules re-send output tokens'] / n:.0f} output tokens, "
          f"${unit['end-rules re-send cost']:.2f} total")
    by_task = collections.defaultdict(list)
    for s in harness:
        by_task[(s["folder"], s["task"])].append(s)
    print("\nTop tasks: sessions, turns, cost, share of harness spend")
    for (folder, task), ss in sorted(by_task.items(), key=lambda kv: -sum(s["cost"] for s in kv[1]))[:12]:
        c = sum(s["cost"] for s in ss)
        roles = collections.Counter(s["kind"].split(":")[1] for s in ss)
        print(f"  {folder[:22]:<23}{task or '-':<28}{len(ss):>4}{sum(s['turns'] for s in ss):>6}{c:>8.2f}{100 * c / spend:>6.1f}%  "
              + ", ".join(f"{r} {n}" for r, n in roles.most_common()))
    oc = [s for s in sessions if s["account"] == "opencode"]
    if oc:
        print("\nOpenCode by lane (cost as opencode recorded it; cache share = cache read / prompt)")
        print(f"  {'Lane':<20}{'Runs':>5}{'Turns':>7}{'Input':>10}{'Output':>9}{'Reason':>8}{'CacheR':>10}{'CacheW':>9}{'Cache':>7}{'Cost':>8}")
        for kind in sorted({s["kind"] for s in oc}):
            ss = [s for s in oc if s["kind"] == kind]
            t = collections.Counter()
            for s in ss:
                t.update(s["tot"])
            share = 100 * t["cr"] / ((t["in"] + t["cr"] + t["cw"]) or 1)
            print(f"  {kind:<20}{len(ss):>5}{sum(s['turns'] for s in ss):>7}{t['in']:>10}{t['out']:>9}{t['reasoning']:>8}"
                  f"{t['cr']:>10}{t['cw']:>9}{share:>6.1f}%{t['cost']:>8.2f}")
        for s in sorted(oc, key=lambda s: s["first"]):
            if s["kind"] != "opencode:probe":
                print(f"    {s['first'][11:16]}-{s['last'][11:16]}  {s['kind']:<20}{s['task'] or '-':<28}{s['turns']:>4} turns  {s['title'][:50]}")
