import json,glob,os,sys,re
lo,hi=sys.argv[1],sys.argv[2]
roots=[os.path.expanduser(f"~/.claude-accounts/{a}/projects") for a in ("work","personal")]
tot=lone=chained=par=0;runs=0
for f in (f for r in roots for f in glob.glob(r+"/**/*.jsonl",recursive=True)):
    if os.path.getmtime(f)<0: continue
    try: lines=[json.loads(l) for l in open(f)]
    except Exception: continue
    first=next((l for l in lines if l.get("type")=="user"),None)
    if not first or "TASK worker:" not in json.dumps(first)[:5000]: continue
    ts=first.get("timestamp","")
    if not(lo<=ts<hi): continue
    runs+=1
    turns={}
    for l in lines:
        if l.get("type")!="assistant": continue
        m=l.get("message",{}); mid=m.get("id")
        for c in m.get("content",[]) or []:
            if c.get("type")=="tool_use": turns.setdefault(mid,[]).append(c)
    for calls in turns.values():
        for c in calls:
            cmd=(c.get("input") or {}).get("command","") if c.get("name")=="Bash" else ""
            if not re.search(r'"page"\s*:\s*"progress"',cmd): continue
            tot+=1
            rest=re.sub(r"guide step\s+(-\s*<<'JSON'.*?\nJSON|'[^']*')","",cmd,flags=re.S).strip(" ;&\n")
            if len(calls)>1: par+=1
            elif rest:
                chained+=1
            else: lone+=1
print(f"runs={runs} progress={tot} lone={lone} chained={chained} parallel={par} lone_share={lone/max(tot,1):.1%}")
