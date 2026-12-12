#!/usr/bin/env python3
"""Compare the "// TLA+:" comments in the code with the Comment column of the correspondence file.

usage: check-annotations.py [--lines]
  default   every comment in the code has a row with the same file and actions, and every row has its comment
  --lines   also: each comment sits right above the line the row names (true only while the code is at the bound head
            plus the comments)
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
SRC = os.path.join(ROOT, "packages", "sdk", "src")
TAG = "TLA+: docs/formal/session-consistency/TurnConsistency.tla"
CORR = [f for f in sorted(os.listdir(HERE)) if f.startswith("CORRESPONDENCE-")][-1]


def rows():
    out = []
    for line in open(os.path.join(HERE, CORR), encoding="utf-8"):
        cells = [c.strip() for c in line.strip().strip("|").split(" | ")]
        if len(cells) != 4 or not cells[3].startswith("yes:"):
            continue
        m = re.match(r"`([^`]+)` (\d+):", cells[1])
        assert m, f"a row with a comment needs `file` line: {line[:80]}"
        out.append((m.group(1), int(m.group(2)), tuple(re.findall(r"`([^`]+)`", cells[3]))))
    return out


def comments():
    out = []
    for folder, _dirs, files in os.walk(SRC):
        for name in files:
            path = os.path.join(folder, name)
            if not name.endswith(".ts"):
                continue
            with open(path, encoding="utf-8") as f:
                for number, line in enumerate(f, 1):
                    if TAG in line:
                        actions = tuple(a.strip() for a in line.split(TAG, 1)[1].split(","))
                        out.append((os.path.relpath(path, SRC).replace(os.sep, "/"), number, actions))
    return out


def main():
    want, have = rows(), comments()
    bad = 0
    a = sorted((f, acts) for f, _n, acts in want)
    b = sorted((f, acts) for f, _n, acts in have)
    for item in a:
        if a.count(item) != b.count(item):
            print(f"row without its comment (or twice): {item}")
            bad += 1
    for item in b:
        if a.count(item) != b.count(item):
            print(f"comment without its row (or twice): {item}")
            bad += 1
    if "--lines" in sys.argv:
        for name in sorted({f for f, _n, _a in want}):
            w = sorted((n, acts) for f, n, acts in want if f == name)
            h = sorted((n, acts) for f, n, acts in have if f == name)
            for i, ((wn, wa), (hn, ha)) in enumerate(zip(w, h)):
                if wa != ha or hn != wn + i:
                    print(f"{name}: comment {i + 1} at line {hn} {ha}; the row says {wn} (+{i}) {wa}")
                    bad += 1
    print(f"{CORR}: {len(want)} rows with a comment, {len(have)} comments in the code, {bad} differences")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
