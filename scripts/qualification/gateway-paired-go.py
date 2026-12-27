"""Summarize only fixed Go test outcomes. Input is private go test -json output."""
import json
import re
import sys
from pathlib import Path

mode, side, rc, filename = sys.argv[1:]
expect = {
    "preflight": ("TestGatewayImportCheckPreflight", ["namespace", "installation", "archive"]),
    "identity": ("TestGatewaySettingsMainIdentity",
                 ["canonical", "mixed_case", "padded", "valid_trailing_hyphen", "different_agent", "ambiguous"]),
    "refusals": ("TestGatewayImportExplainsDedicatedRefusals",
                 ["settings", "outage", "unsupported", "nonprinting"]),
}
events = [json.loads(line) for line in Path(filename).read_text().splitlines() if line.strip()]
verdicts = {x["Test"]: x["Action"] for x in events if x.get("Test") and x.get("Action") in {"pass", "fail", "skip"}}
if mode == "compat":
    wanted = {"TestDevCommandStandaloneCLI", "TestDevelopmentRepository", "TestInstallationUpgradeCLIIntegratesProfileAndCanonicalOwner"}
    main = {n for n in verdicts if "/" not in n}
    nested = {n for n in verdicts if "/" in n}
    for n in sorted(wanted):
        print("CLI compatibility", n, verdicts.get(n, "not-run"))
    print("CLI compatibility: nested=%d skipped=%d" % (len(nested), sum(v=="skip" for v in verdicts.values())))
    if int(rc)!=0 or main!=wanted or len(nested)!=11 or any(v!="pass" for v in verdicts.values()):
        sys.exit("CLI compatibility did not qualify")
else:
    parent, names = expect[mode]
    want_fail = set()
    if side == "before3" and mode == "preflight":
        want_fail = {"installation", "archive"}
    if side == "before4" and mode == "identity":
        want_fail = {"mixed_case", "padded"}
    passed = True
    for name in names:
        key=parent+"/"+name
        state=verdicts.get(key, "not-run")
        print("CLI", side, mode, name, state)
        passed &= state==("fail" if name in want_fail else "pass")
    if side=="before3" and mode=="preflight":
        # Never print an untrusted error; distinguish the old observed remedy
        # from the quoted expected text in the assertion.
        for name, regex, label in [
            ("installation", r"got [\s\S]*hint: pass --namespace", "generic-namespace-hint"),
            ("archive", r"got [^\n]*install the OpenClaw CLI", "verifier-lookup-before-local-refusal"),
        ]:
            output="".join(x.get("Output","") for x in events if x.get("Test")==parent+"/"+name)
            observed=bool(re.search(regex,output))
            print("CLI before3",label,str(observed).lower()); passed &= observed
    actual = {k for k in verdicts if k.startswith(parent+"/")}
    if not passed or actual!={parent+"/"+n for n in names} or int(rc)!=(1 if want_fail else 0) or any(v=="skip" for v in verdicts.values()):
        sys.exit("CLI: required paired test outcomes not established")
