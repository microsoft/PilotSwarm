#!/usr/bin/env python3
"""Compare the "// TLA+:" comments of SnapshotStore.tla in the code with the model and its correspondence file.

usage: check-annotations.py
  1. every name in a comment is a definition of SnapshotStore.tla (no comment names a step that the model lost)
  2. every row of the latest correspondence file that says "yes:" has a comment with the same file and names
  3. every comment that names a definition which that file lists as new has such a row
The older correspondence files have no comment column: check 1 covers their comments.
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
SRC = os.path.join(ROOT, "packages", "sdk", "src")
MODEL = "SnapshotStore.tla"
TAG = "TLA+: docs/formal/session-orchestration/" + MODEL
CORR = sorted((f for f in os.listdir(HERE) if re.fullmatch(r"CORRESPONDENCE-[0-9a-f]+-ss\d+\.md", f)),
              key=lambda f: int(re.search(r"-ss(\d+)\.md$", f).group(1)))[-1]


def definitions():
    text = open(os.path.join(HERE, MODEL), encoding="utf-8").read()
    return set(re.findall(r"^([A-Za-z_][A-Za-z0-9_]*)(?:\([^)]*\))? ==", text, re.M))


def rows():
    out, new = [], set()
    for line in open(os.path.join(HERE, CORR), encoding="utf-8"):
        if line.startswith("New definitions of this batch:"):
            new = set(re.findall(r"`([^`]+)`", line))
        cells = [c.strip() for c in line.strip().strip("|").split(" | ")]
        if len(cells) != 4 or not cells[3].startswith("yes:"):
            continue
        m = re.match(r"`([^`]+)` (\d+):", cells[1])
        assert m, f"a row with a comment needs `file` line: {line[:80]}"
        out.append((m.group(1), tuple(re.findall(r"`([^`]+)`", cells[3]))))
    return out, new


def comments():
    out = []
    for folder, _dirs, files in os.walk(SRC):
        for name in files:
            if not name.endswith(".ts"):
                continue
            path = os.path.join(folder, name)
            with open(path, encoding="utf-8") as f:
                for line in f:
                    if TAG in line:
                        names = tuple(a.strip() for a in line.split(TAG, 1)[1].split(","))
                        out.append((os.path.relpath(path, SRC).replace(os.sep, "/"), names))
    return out


def main():
    defs = definitions()
    (want, new), have = rows(), comments()
    bad = 0
    for name, names in have:
        for n in names:
            if n not in defs:
                print(f"{name}: a comment names {n!r}, which {MODEL} does not define")
                bad += 1
    for _name, names in want:
        for n in names:
            if n not in defs:
                print(f"{CORR}: a row names {n!r}, which {MODEL} does not define")
                bad += 1
    covered = sorted(item for item in have if set(item[1]) & new)
    a = sorted(want)
    for item in a:
        if a.count(item) != covered.count(item):
            print(f"row without its comment (or twice): {item}")
            bad += 1
    for item in covered:
        if a.count(item) != covered.count(item):
            print(f"comment without its row (or twice): {item}")
            bad += 1
    print(f"{MODEL}: {len(have)} comments in the code, every name defined: {'yes' if not bad else 'see above'}; "
          f"{CORR}: {len(want)} rows with a comment, {len(covered)} comments that name a new definition, {bad} differences")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
