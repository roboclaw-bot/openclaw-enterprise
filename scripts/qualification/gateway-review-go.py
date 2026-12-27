"""Classify only stable, non-private outcomes from the exact Go fixtures."""
import json
import sys
from pathlib import Path

side, mode, code, filename = sys.argv[1:]
events = [json.loads(s) for s in Path(filename).read_text().splitlines() if s.strip()]
outcomes = {e["Test"]: e["Action"] for e in events if "Test" in e and e.get("Action") in {"pass", "fail", "skip"}}
if mode == "compat":
    tops = {"TestDevCommandStandaloneCLI", "TestDevelopmentRepository", "TestInstallationUpgradeCLIIntegratesProfileAndCanonicalOwner"}
    for name in sorted(tops):
        print("Compatibility", name, outcomes.get(name, "not-run"))
    nested = sum("/" in n for n in outcomes)
    skipped = sum(v == "skip" for v in outcomes.values())
    print("Compatibility nested=%d skipped=%d" % (nested, skipped))
    if ({n for n in outcomes if "/" not in n} != tops or nested != 11 or any(v != "pass" for v in outcomes.values()) or code != "0"):
        sys.exit("Compatibility: required outcomes not established")
else:
    parent, cases = {
        "preflight": ("TestGatewayImportCheckPreflight", ("namespace", "grant", "installation", "archive")),
        "model": ("TestGatewaySettingsModelReferences", ("qualified_alias", "profile", "literal", "different")),
    }[mode]
    red = {"grant"} if side == "before3" else {"qualified_alias", "profile"} if side == "before4" else set()
    ok = True
    for case in cases:
        name = parent + "/" + case
        verdict = outcomes.get(name, "not-run")
        print("CLI", side, mode, case, verdict)
        ok &= verdict == ("fail" if case in red else "pass")
        if case in red:
            detail = "".join(e.get("Output", "") for e in events if e.get("Test") == name)
            if mode == "preflight":
                found = 'hint: "occ agent import" needs Namespace read and Installation read;' in detail
                print("CLI before3 refusal used command-wide hint="+str(found).lower())
            else:
                found = "expected unresolved, got replaced" in detail
                print("CLI before4 "+case+" baselineDispositionReplaced="+str(found).lower())
            ok &= found
    names = {parent} | {parent+"/"+v for v in cases}
    skips = sum(v == "skip" for v in outcomes.values())
    print("CLI", side, mode, "exit="+code, "skipped="+str(skips))
    if not ok or set(outcomes) != names or skips or outcomes.get(parent) != ("fail" if red else "pass") or int(code) != (1 if red else 0):
        sys.exit("CLI: required case outcomes not established")
