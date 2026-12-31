#!/usr/bin/env python3
"""Generate the bounded callback-lifetime cases, not TLC settings files."""
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
rows = [
    ("single", "implementation", 1, 1, "none", "PASS", ["OneUse", "NoCancelledEffect", "SiblingIsolation", "NoCrossMemberResult", "ReleaseKeepsNewBinding", "CancellationVisible"]),
    ("siblings", "implementation", 2, 1, "none", "PASS", ["OneUse", "NoCancelledEffect", "SiblingIsolation", "NoCrossMemberResult", "ReleaseKeepsNewBinding", "CancellationVisible"]),
    ("rebind", "implementation", 1, 2, "none", "PASS", ["OneUse", "NoCancelledEffect", "SiblingIsolation", "NoCrossMemberResult", "ReleaseKeepsNewBinding", "CancellationVisible"]),
    ("late-callback", "fault", 1, 1, "late-admission", "VIOLATION", ["NoCancelledEffect"]),
    ("replayed-callback", "fault", 1, 1, "late-admission", "VIOLATION", ["OneUse"]),
    ("missing-release-abort", "fault", 1, 1, "no-release-abort", "VIOLATION", ["NoCancelledEffect"]),
    ("cross-cancel", "fault", 2, 1, "cross-cancel", "VIOLATION", ["SiblingIsolation"]),
    ("stale-release", "fault", 1, 2, "stale-release", "VIOLATION", ["ReleaseKeepsNewBinding"]),
    ("shared-callid-collision", "fault", 2, 1, "shared-callid-collision", "VIOLATION", ["NoCrossMemberResult"]),
    ("wit-shared-same-callid", "witness", 2, 1, "none", "VIOLATION", ["W_NoSharedSameCallIdIsolated"]),
]
cases = []
for name, group, owners, attempts, fault, expected, properties in rows:
    case_id = f"inv.{name}"
    invariants = ["TypeOK", *properties]
    cases.append({
        "id": case_id, "module": "WorkflowToolInvocation", "group": group,
        "spec": "Spec", "config": f"{case_id}.cfg", "invariants": invariants, "properties": [],
        "expected": expected, "deadlock": False, "batch": "inv1", "head": "see README correspondence",
        "note": "Bounded safety: " + ", ".join(properties),
        "tlc": {"comment": f"{case_id}: expected {expected}", "spec": "Spec",
                "constants": {"Owners": str(owners), "Attempts": str(attempts), "Fault": json.dumps(fault)},
                "invariants": invariants, "properties": [], "deadlock": False},
    })
(HERE / "cases.json").write_text(json.dumps(cases, indent=2) + "\n")
(HERE / "cases.tsv").write_text("".join(f"{c['id']}\t{c['config']}\t{c['module']}\n" for c in cases))
