#!/usr/bin/env python3
"""Bounded test-fixture admission, matching and replay cases."""
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE = dict(Mode="replay", Admission="admitted", Scopes=1, ScopeKind="branches",
            Granted=True, Identical=True, Seeded=False, ErrorFirst=False,
            MaxCrash=1, Fault="none")
SAFETY = ["AdmissionStable", "StableCallIds", "NoWrongAnswer", "NoMismatch",
          "ScopeIsolation", "FailClosed"]
ROWS = [
    ("selectors", dict(Mode="selection", MaxCrash=0), ["SelectorPriority", "FixtureReuse"], "PASS"),
    ("legacy-fresh", dict(Admission="legacy"), SAFETY, "PASS"),
    ("legacy-identical", dict(Admission="legacy", Seeded=True), SAFETY, "PASS"),
    ("legacy-distinct", dict(Admission="legacy", Seeded=True, Identical=False), SAFETY, "PASS"),
    ("new-fresh", {}, SAFETY, "PASS"),
    ("new-redelivery", dict(Seeded=True), SAFETY, "PASS"),
    ("new-error", dict(ErrorFirst=True), SAFETY, "PASS"),
    ("legacy-error", dict(Admission="legacy", ErrorFirst=True), SAFETY, "PASS"),
    ("ungranted-oversize", dict(Granted=False, Admission="legacy"), SAFETY, "PASS"),
    ("branches", dict(Scopes=2), SAFETY, "PASS"),
    ("states", dict(Scopes=2, ScopeKind="states"), SAFETY, "PASS"),
    ("visits", dict(Scopes=2, ScopeKind="visits"), SAFETY, "PASS"),
    ("unknown", dict(Admission="unknown"), SAFETY, "PASS"),
    ("missing", dict(Admission="missing"), SAFETY, "PASS"),
    ("old-code-distinct", dict(Admission="legacy", Seeded=True, Identical=False, Fault="pre-fix"),
     ["NoMismatch"], "VIOLATION"),
    ("old-code-identical", dict(Admission="legacy", Seeded=True, Fault="pre-fix"),
     ["NoWrongAnswer"], "VIOLATION"),
    ("worker-gate", dict(Admission="legacy", Seeded=True, Fault="worker-gate"),
     ["StableCallIds"], "VIOLATION"),
    ("count-refusal", dict(Fault="count-refusal"), ["StableCallIds"], "VIOLATION"),
    ("shared-scope", dict(Scopes=2, Fault="shared-scope"), ["ScopeIsolation"], "VIOLATION"),
    ("state-first", dict(Mode="selection", MaxCrash=0, Fault="state-first"), ["SelectorPriority"], "VIOLATION"),
    ("consume", dict(Mode="selection", MaxCrash=0, Fault="consume"), ["FixtureReuse"], "VIOLATION"),
    ("default-invalid", dict(Admission="unknown", Fault="default-invalid"), ["FailClosed"], "VIOLATION"),
    ("crash-witness", {}, ["WCrashAfterCommit"], "VIOLATION"),
    ("refusal-witness", dict(Admission="unknown"), ["WRefused"], "VIOLATION"),
]
cases = []
for name, changes, invariants, expected in ROWS:
    config = BASE | changes
    case_id = f"tf.{name}"
    constants = {key: ("TRUE" if value else "FALSE") if isinstance(value, bool)
                 else str(value) if isinstance(value, int) else json.dumps(value)
                 for key, value in config.items()}
    cases.append({
        "id": case_id, "module": "WorkflowTestFixtures", "config": f"{case_id}.cfg",
        "expected": expected, "note": ", ".join(invariants), "head": "see CORRESPONDENCE.md",
        "tlc": {"comment": f"{case_id}: expected {expected}: {', '.join(invariants)}",
                "spec": "Spec", "constants": constants, "invariants": ["TypeOK", *invariants],
                "properties": [], "deadlock": expected == "PASS"},
    })
(HERE / "cases.json").write_text(json.dumps(cases, indent=2) + "\n")
(HERE / "cases.tsv").write_text("".join(f"{c['id']}\t{c['config']}\t{c['module']}\n" for c in cases))
(HERE / "tlc-templates.json").write_text(json.dumps({
    "WorkflowTestFixtures": {"indent": 4, "constants": list(BASE), "lists": "block", "deadlockFirst": False}
}, indent=2) + "\n")
