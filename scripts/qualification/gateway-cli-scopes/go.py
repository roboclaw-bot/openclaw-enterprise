"""One hosted qualification: never emit private Go output or use test-only binaries for live checks."""
import json
import os
from pathlib import Path
import subprocess as sp
import sys

PINS = {
    "before4": ("e2264ffe27ef8e100e44248258262c6800f76507", "2e66a84fbc09a2c7b56b100b19d9198da9e80877"),
    "after4": ("f5b662ee8b9bd2f3074d60245de514d94b553b26", "c87a19f3d6ea3b41ddbc0a899e1127dad752b319"),
}
PARENT = "42ea1c285e7e78d99d1f3df871533a857e15e7f4"
TESTS = {
    "archive": ("TestGatewayImportArchiveEntryLimit", "internal/occcli/agent_import_archive_test.go", "0931d9cca09ee0f9c4d3356dc4e79b7cd1c97ef1"),
    "routing": ("TestGatewaySettingsRoutingScopes", "internal/occcli/agent_import_test.go", "d632c17bffc298b853abf3c517e8ac9c677f83d4"),
}
SRC = {
    "internal/occcli/agent_import_archive.go": "ada0ee3e693e012069d70e0b39117a3f538a80ff",
    "internal/occcli/agent_import_settings.go": "8897a0bb8ad4d3b8bc86b5ed9bdf6ac236bb3725",
    "tests/integration/dev-up-openshell-k3d-real.test.mjs": "b0721e4354c5eba647d1d40c0ac654fd98e8c976",
}

def git(d,*args):
    return sp.check_output(["git","-C",str(d),*args],text=True,stderr=sp.DEVNULL).strip()

def evaluate(group,tag,rc,events):
    name=TESTS[group][0]
    red=group=="archive" and tag=="before4"
    expect={name:"fail" if red else "pass"}
    if group=="archive":
        for n in (16383,16384,16385):
            expect[f"{name}/{n}"]="fail" if red and n==16385 else "pass"
    actions=[(e["Test"],e["Action"]) for e in events if "Test" in e and e["Action"] in ("pass","fail","skip")]
    starts=[e["Test"] for e in events if e["Action"]=="run"]
    assert sorted(starts)==sorted(expect) and len(actions)==len(expect) and dict(actions)==expect
    assert not any(e["Action"]=="skip" for e in events)
    assert rc==int(red)
    assert [e["Action"] for e in events if "Test" not in e and e["Action"] in ("pass","fail","skip")]==[expect[name]]
    if red:
        evidence="".join(e.get("Output","") for e in events if e.get("Test")==name+"/16385" and e["Action"]=="output")
        assert "inventory of 16385: got install the OpenClaw CLI to verify this backup, want OpenClaw could not verify the backup: local archive check failed: backup exceeds the archive limit of 16384 entries; select a smaller full backup" in evidence
    if group=="archive":
        print(f"CLI Go archive {tag}: 16383=verifier-missing 16384=verifier-missing 16385="+("verifier-missing" if red else "preflight-refusal")+f"; exit={rc}; skipped=0")
    else:
        print(f"CLI Go routing {tag}: separate default and main rows; private values absent; exit=0; skipped=0")

def main():
    os.umask(0o077);e=os.environ
    assert e["GITHUB_REPOSITORY"]=="roboclaw-bot/openclaw-enterprise" and e["GITHUB_ACTOR"]=="roboclaw-bot" and e["GITHUB_REF"]=="refs/heads/validation/gateway-import-check" and e["GITHUB_EVENT_NAME"]=="push" and e["RUNNER_ENVIRONMENT"]=="github-hosted"
    v=Path(e["GITHUB_WORKSPACE"])/"validation";tmp=Path(e["RUNNER_TEMP"]);mode=sys.argv[1]
    assert git(v,"rev-parse","HEAD")==e["GITHUB_SHA"]
    assert git(v,"show","-s","--format=%P","HEAD").split()==[PARENT,PINS["after4"][0]]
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
        old=check("before4");new=check("after4")
        assert git(new,"rev-parse","HEAD^")==PINS["before4"][0]
        for f,blob in SRC.items():assert git(new,"hash-object",f)==blob
        for _,f,blob in TESTS.values():assert git(new,"hash-object",f)==blob
        _,f,blob=TESTS["archive"]
        assert not (old/f).exists()
        (old/f).write_bytes((new/f).read_bytes())
        assert git(old,"hash-object",f)==blob and git(old,"status","--porcelain","--untracked-files=all")=="?? "+f
        assert git(new,"status","--porcelain","--untracked-files=all")==""
        print("CLI proof: two clean binaries; exact archive test-only overlay verified")
        return
    tag=sys.argv[2];assert mode in TESTS and tag in PINS
    d=check(tag);n,f,blob=TESTS[mode];assert git(d,"hash-object",f)==blob
    overlay=TESTS["archive"][1];assert git(d,"status","--porcelain","--untracked-files=all")==("?? "+overlay if tag=="before4" else "")
    proc=sp.run(["go","test","-json","-count=1","-run","^"+n+"$","./internal/occcli"],cwd=d,env={**e,"TMPDIR":str(tmp)},stdout=sp.PIPE,stderr=sp.PIPE,text=True,timeout=330)
    evaluate(mode,tag,proc.returncode,[json.loads(l) for l in proc.stdout.splitlines() if l.strip()])

if __name__=="__main__":
    try:main()
    except Exception:
        print("CLI Go: required preparation or outcome not established")
        sys.exit(1)
