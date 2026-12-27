"""One hosted qualification: never emit private Go output or use test-only binaries for live checks."""
import json
import os
from pathlib import Path
import subprocess as sp
import sys

PINS = {
    "before5": ("700054b3775da2305509e9dd0aa0dbe5c5a418be", "e526a9d9003d49c87a92ced9e98c732f4494a320"),
    "after5": ("d56d32417913212386b4eab2a8de1d602ccac7ac", "61625c47c0c2596bc6bf8985d5a96340deb0e5be"),
}
PARENT = "16b215e55e6b5ab0743a7446ef09813ace71c507"
TESTS = {
    "archive": ("TestGatewayImportArchiveEntryLimit", "internal/occcli/agent_import_archive_test.go", "8c1243f6a3deaa3ad3f4a289066a93d21deaa60d"),
    "routing": ("TestGatewaySettingsRoutingScopes", "internal/occcli/agent_import_test.go", "181b7bac62715825ec54908f2a634135cf202971"),
}
SRC = {
    "internal/occcli/agent_import_workspace.go":"a4b0b39b4a534ac98b2a64641b078c290c0ffebe",
    "tests/helpers/gateway-import-source.mjs":"cca7dd45c0ce0539732a81a72d35cd077a26159a",
    "tests/helpers/gateway-import-version.ts":"80c47ad6561291cb51a2d7408f3823691db848d8",
    "internal/occcli/agent_import_archive.go": "403f23d072f316e6d3c853f3e8e0a701ba7f6d10",
    "internal/occcli/agent_import_settings.go": "5a401d4c186cf238750b8cbbaf202d337b0d0e69",
    "tests/integration/dev-up-openshell-k3d-real.test.mjs": "ba78bc899df5054ddd581c0a2e56115370260a6b",
}

def git(d,*args):
    return sp.check_output(["git","-C",str(d),*args],text=True,stderr=sp.DEVNULL).strip()

def overlay_ok(d):
    return (git(d,"diff","--name-only")==TESTS["routing"][1] and
            git(d,"ls-files","--others","--exclude-standard")==TESTS["archive"][1] and
            git(d,"diff","--cached","--name-only")=="" and
            all(git(d,"hash-object",f)==h for _,f,h in TESTS.values()))

def evaluate(group,tag,rc,events):
    name=TESTS[group][0]
    red=tag=="before5"
    expect={name:"fail" if red else "pass"}
    if group=="archive":
        for n in (16383,16384,16385):
            expect[f"{name}/{n}"]="fail" if red and n==16385 else "pass"
    else:
        for k in ("neutral","defaults","main","both"):
            expect[f"{name}/{k}"]="fail" if red and k!="defaults" else "pass"
    actions=[(e["Test"],e["Action"]) for e in events if "Test" in e and e["Action"] in ("pass","fail","skip")]
    starts=[e["Test"] for e in events if e["Action"]=="run"]
    assert sorted(starts)==sorted(expect) and len(actions)==len(expect) and dict(actions)==expect
    assert not any(e["Action"]=="skip" for e in events)
    assert rc==int(red)
    assert [e["Action"] for e in events if "Test" not in e and e["Action"] in ("pass","fail","skip")]==[expect[name]]
    if red and group=="archive":
        evidence="".join(e.get("Output","") for e in events if e.get("Test")==name+"/16385" and e["Action"]=="output")
        assert "inventory of 16385 (workspace=false): got install the OpenClaw CLI to verify this backup, want OpenClaw could not verify the backup: local archive check failed: backup exceeds the archive limit of 16384 entries; select a smaller full backup" in evidence
    if group=="archive":
        print(f"CLI Go archive {tag}: 16383/16384 plain+workspace verifier-missing; 16385="+("plain verifier-missing, workspace not reached" if red else "plain+workspace preflight-refusal, admitted index bounded")+f"; exit={rc}; skipped=0")
    else:
        if red:
            d="agents.defaults.models.*.agentRuntime.id";m="agents.entries.main.models.*.agentRuntime.id"
            for k,w in {"neutral":"agentRuntime.id","main":m,"both":d+","+m}.items():
                evidence="".join(e.get("Output","") for e in events if e.get("Test")==name+"/"+k and e["Action"]=="output")
                assert f'routing scope: got "{d}", want "{w}"' in evidence
        print(f"CLI Go routing {tag}: "+("defaults passed; neutral/main/both reported defaults only" if red else "neutral/defaults/main/both passed; private values absent")+f"; exit={rc}; skipped=0")

def main():
    os.umask(0o077);e=os.environ
    assert e["GITHUB_REPOSITORY"]=="roboclaw-bot/openclaw-enterprise" and e["GITHUB_ACTOR"]=="roboclaw-bot" and e["GITHUB_REF"]=="refs/heads/validation/gateway-import-check" and e["GITHUB_EVENT_NAME"]=="push" and e["RUNNER_ENVIRONMENT"]=="github-hosted"
    v=Path(e["GITHUB_WORKSPACE"])/"validation";tmp=Path(e["RUNNER_TEMP"]);mode=sys.argv[1]
    assert git(v,"rev-parse","HEAD")==e["GITHUB_SHA"]
    assert git(v,"show","-s","--format=%P","HEAD").split()==[PARENT,PINS["after5"][0]]
    def check(tag):
        d=tmp/("tree-"+tag);rev,tree=PINS[tag]
        assert git(d,"rev-parse","HEAD")==rev and git(d,"rev-parse","HEAD^{tree}")==tree
        return d
    if mode=="prepare":
        for tag,(rev,tree) in PINS.items():
            d=tmp/("tree-"+tag);assert not d.exists()
            assert rev==git(v,"rev-parse",rev+"^{commit}")
            git(v,"worktree","add","--quiet","--detach",str(d),rev);check(tag)
            assert git(d,"status","--porcelain","--untracked-files=all")==""
            out=tmp/(tag+"-occ")
            sp.run(["go","build","-buildvcs=true","-trimpath","-o",str(out),"./cmd/occ"],cwd=d,check=True,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
            stamp=sp.check_output(["go","version","-m",str(out)],text=True);assert "vcs.revision="+rev in stamp and "vcs.modified=false" in stamp
            print(f"CLI built {tag} {rev} tree={tree}")
        old=check("before5");new=check("after5")
        assert git(new,"rev-parse","HEAD^")==PINS["before5"][0]
        for f,blob in SRC.items():assert git(new,"hash-object",f)==blob
        for _,f,blob in TESTS.values():assert git(new,"hash-object",f)==blob
        for k,(_,f,blob) in TESTS.items():
            if k=="archive":assert not (old/f).exists()
            else:assert (old/f).is_file()
            (old/f).write_bytes((new/f).read_bytes())
            assert git(old,"hash-object",f)==blob
        assert overlay_ok(old) and not git(new,"status","--porcelain","--untracked-files=all")
        print("CLI proof: two clean binaries; exact two Go test overlays verified")
        return
    tag=sys.argv[2];assert mode in TESTS and tag in PINS
    d=check(tag);n,f,blob=TESTS[mode];assert git(d,"hash-object",f)==blob
    assert overlay_ok(d) if tag=="before5" else git(d,"status","--porcelain","--untracked-files=all")==""
    proc=sp.run(["go","test","-json","-count=1","-run","^"+n+"$","./internal/occcli"],cwd=d,env={**e,"TMPDIR":str(tmp)},stdout=sp.PIPE,stderr=sp.PIPE,text=True,timeout=330)
    evaluate(mode,tag,proc.returncode,[json.loads(l) for l in proc.stdout.splitlines() if l.strip()])

if __name__=="__main__":
    try:main()
    except Exception:
        print("CLI Go: required preparation or outcome not established")
        sys.exit(1)
