"""One hosted qualification: never emit private Go output or use test-only binaries for live checks."""
import json
import os
from pathlib import Path
import subprocess as sp
import sys

PINS = {
    "before3": ("f1c909903aff82957016feaef1fcd562eca0d60e", "9be6943ac271acc35af810f077993a85a69b85ac"),
    "after3": ("18baa36dd166ad313f0809c4c11aba9c4a5c700e", "57448734d24d5a99fe169d9bdfe7f247420323dc"),
    "before4": ("647260192d29fd34778152c2281eaa80fc27026c", "e4202805e1cd89e9ac09c15c855a06eea83737c4"),
    "after4": ("e2264ffe27ef8e100e44248258262c6800f76507", "2e66a84fbc09a2c7b56b100b19d9198da9e80877"),
}
PARENT = "e1dc72beb1d97033d670510d6f5739e4724f57ae"
TESTS = {
    "3": ("TestGatewayImportArchiveEntryLimit", "internal/occcli/agent_import_archive_test.go", "31fe92f7ae0efb1d31e27e74c26f3bc04bb955af"),
    "4": ("TestGatewaySettingsRoutingScopes", "internal/occcli/agent_import_test.go", "d632c17bffc298b853abf3c517e8ac9c677f83d4"),
}
SRC = {
    "3": ("internal/occcli/agent_import_archive.go","560fc243d0c7ac681be55e7b5ed1ce7d35a08be0","335d92c9077f81d04dc017b012b0a6bf338ebeb1"),
    "4": ("internal/occcli/agent_import_settings.go","8897a0bb8ad4d3b8bc86b5ed9bdf6ac236bb3725","099b8ca971210f5413a0fedf68616c59aa0145ca"),
}

def git(d,*args):
    return sp.check_output(["git","-C",str(d),*args],text=True,stderr=sp.DEVNULL).strip()

def evaluate(tag,rc,events):
    group=tag[-1];name=TESTS[group][0];before=tag.startswith("before")
    expect={name:"fail" if before else "pass"}
    if group=="3":
        for n in (16383,16384,16385):
            expect[f"{name}/{n}"]="fail" if before and n==16385 else "pass"
    actions=[(e["Test"],e["Action"]) for e in events if "Test" in e and e["Action"] in ("pass","fail","skip")]
    starts=[e["Test"] for e in events if e["Action"]=="run"]
    assert sorted(starts)==sorted(expect) and len(actions)==len(expect) and dict(actions)==expect
    assert not any(e["Action"]=="skip" for e in events)
    assert rc==(1 if before else 0)
    assert [e["Action"] for e in events if "Test" not in e and e["Action"] in ("pass","fail","skip")]==[expect[name]]
    if before:
        child=f"{name}/16385" if group=="3" else name
        evidence="".join(e.get("Output","") for e in events if e.get("Test")==child and e["Action"]=="output")
        wanted=("inventory of 16385: got install the OpenClaw CLI to verify this backup, want OpenClaw could not verify the backup: local archive check failed: backup exceeds the archive limit of 16384 entries; select a smaller full backup" if group=="3" else "expected separate default and main routing replacements")
        assert wanted in evidence
    if group=="3":
        print(f"CLI Go {tag}: 16383=verifier-missing 16384=verifier-missing 16385="+("verifier-missing" if before else "preflight-refusal")+"; exit="+str(rc)+"; skipped=0")
    else:
        print(f"CLI Go {tag}: "+("separate routing rows absent" if before else "separate default and main rows; private values absent")+"; exit="+str(rc)+"; skipped=0")

def main():
    os.umask(0o077);e=os.environ
    assert e["GITHUB_REPOSITORY"]=="roboclaw-bot/openclaw-enterprise" and e["GITHUB_ACTOR"]=="roboclaw-bot" and e["GITHUB_REF"]=="refs/heads/validation/gateway-import-check" and e["GITHUB_EVENT_NAME"]=="push" and e["RUNNER_ENVIRONMENT"]=="github-hosted"
    v=Path(e["GITHUB_WORKSPACE"])/"validation";tmp=Path(e["RUNNER_TEMP"]);mode=sys.argv[1]
    assert git(v,"rev-parse","HEAD")==e["GITHUB_SHA"]
    assert git(v,"show","-s","--format=%P","HEAD").split()==[PARENT,PINS["after3"][0],PINS["after4"][0]]
    def check(tag):
        d=tmp/("tree-"+tag);rev,tree=PINS[tag]
        assert git(d,"rev-parse","HEAD")==rev and git(d,"rev-parse","HEAD^{tree}")==tree
        return d
    if mode=="prepare":
        for tag,(rev,tree) in PINS.items():
            d=tmp/("tree-"+tag);assert not d.exists()
            assert rev in git(v,"rev-list","--max-count=1",rev)
            git(v,"worktree","add","--quiet","--detach",str(d),rev);check(tag)
            assert git(d,"status","--porcelain","--untracked-files=all")==""
            out=tmp/(tag+"-occ")
            sp.run(["go","build","-buildvcs=true","-trimpath","-o",str(out),"./cmd/occ"],cwd=d,check=True,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
            stamp=sp.check_output(["go","version","-m",str(out)],text=True);assert "vcs.revision="+rev in stamp and "vcs.modified=false" in stamp
            print(f"CLI built {tag} {rev} tree={tree}")
        for g in ("3","4"):
            old=check("before"+g);new=check("after"+g);_,f,blob=TESTS[g];p,b,integration=SRC[g]
            assert git(new,"rev-parse","HEAD^")==PINS["before"+g][0] and git(new,"hash-object",p)==b and git(new,"hash-object","tests/integration/dev-up-openshell-k3d-real.test.mjs")==integration and git(new,"hash-object",f)==blob
            (old/f).write_bytes((new/f).read_bytes())
            assert git(old,"hash-object",f)==blob
            assert git(old,"status","--porcelain","--untracked-files=all")==("?? " if g=="3" else "M ")+f
            assert git(new,"status","--porcelain","--untracked-files=all")==""
        print("CLI proof: four clean binaries; exact test-only overlays verified")
        return
    assert mode in PINS
    d=check(mode);n,f,blob=TESTS[mode[-1]];assert git(d,"hash-object",f)==blob
    proc=sp.run(["go","test","-json","-count=1","-run","^"+n+"$","./internal/occcli"],cwd=d,env={**e,"TMPDIR":str(tmp)},stdout=sp.PIPE,stderr=sp.PIPE,text=True,timeout=330)
    evaluate(mode,proc.returncode,[json.loads(l) for l in proc.stdout.splitlines() if l.strip()])

if __name__=="__main__":
    try:main()
    except Exception:
        print("CLI Go: required preparation or outcome not established")
        sys.exit(1)
