#!/usr/bin/env python3
"""Black-box test of scripts/usage.py's OpenCode reader: a fake HOME holding only an opencode.db.

Run: python3 scripts/usage_test.py
"""
import json, os, sqlite3, subprocess, sys, tempfile, unittest

USAGE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "usage.py")
NOW = 1_800_000_000_000  # ms
BRIEF = "[progress-guide harness brief]\n{} worker: task task:abc is ..."


def make_db(home, sessions):
    d = os.path.join(home, ".local/share/opencode")
    os.makedirs(d)
    db = sqlite3.connect(os.path.join(d, "opencode.db"))
    db.executescript("""
        create table session (id text primary key, title text, directory text, time_created integer, time_updated integer);
        create table message (id text primary key, session_id text, time_created integer, time_updated integer, data text);
        create table part (id text primary key, message_id text, session_id text, time_created integer, time_updated integer, data text);
    """)
    n = 0
    for sid, title, directory, brief, turns in sessions:
        t = NOW - 3_600_000
        db.execute("insert into session values (?,?,?,?,?)", (sid, title, directory, t, t))
        n += 1
        db.execute("insert into message values (?,?,?,?,?)", (f"m{n}", sid, t, t, json.dumps({"role": "user"})))
        db.execute("insert into part values (?,?,?,?,?,?)", (f"p{n}", f"m{n}", sid, t, t,
                                                              json.dumps({"type": "text", "text": brief})))
        for tok in turns:
            n += 1; t += 1000
            db.execute("insert into message values (?,?,?,?,?)", (f"m{n}", sid, t, t, json.dumps({
                "role": "assistant", "modelID": "deepseek-x", "cost": tok.get("cost", 0),
                "time": {"created": t},
                "tokens": {"input": tok["in"], "output": tok["out"], "reasoning": 5,
                           "cache": {"read": tok["cr"], "write": 0}}})))
    db.commit()


def run(home, now="2027-01-15T08:00:00Z"):
    env = dict(os.environ, HOME=home)
    r = subprocess.run([sys.executable, USAGE, "--hours", "24", "--now",
                        now, "--sources"],
                       env=env, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    return r.stdout


class OpenCode(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp()

    def test_lanes_tokens_cache_cost(self):
        make_db(self.home, [
            ("s1", "guide validate:task:abc x", "/p", BRIEF.format("VALIDATE"),
             [{"in": 900, "out": 50, "cr": 100, "cost": 0.25},
              {"in": 100, "out": 50, "cr": 900, "cost": 0.25}]),
            ("s2", "Triage one message into tasks", "/p", BRIEF.format("TRIAGE"),
             [{"in": 1000, "out": 10, "cr": 0}]),
        ])
        out = run(self.home)
        lines = out.splitlines()
        val = next(l for l in lines if l.lstrip().startswith("opencode:VALIDATE") and "%" in l)
        tri = next(l for l in lines if l.lstrip().startswith("opencode:TRIAGE") and "%" in l)
        # VALIDATE: 1 run, 2 turns, input 1000, output 100, cache read 1000 of 2000 prompt = 50%, $0.50
        self.assertEqual(val.split()[1:4], ["1", "2", "1000"])
        self.assertIn("50.0%", val)
        self.assertIn("0.50", val)
        self.assertIn("0.0%", tri)
        self.assertIn("opencode:VALIDATE", out.split("\n\n")[0])  # main role table too

    def test_reset_probe_not_a_harness_run(self):
        make_db(self.home, [
            ("s1", "New session - 2027-01-15T07:00:00.000Z", "/private/var/folders/x/T", "Reply OK",
             [{"in": 0, "out": 0, "cr": 0}]),
        ])
        out = run(self.home)
        self.assertNotIn("opencode:VALIDATE", out)
        self.assertNotRegex(out, r"opencode:(?!probe)\w+\s+\d")
        self.assertIn("opencode:probe", out)

    def test_outside_window_ignored(self):
        make_db(self.home, [("s1", "t", "/p", BRIEF.format("TASK"), [{"in": 1, "out": 1, "cr": 1}])])
        out = run(self.home, now="2027-02-15T08:00:00Z")
        self.assertNotIn("opencode:", out)

    def test_no_db(self):
        out = run(self.home)
        self.assertNotIn("opencode:", out)


if __name__ == "__main__":
    unittest.main()
