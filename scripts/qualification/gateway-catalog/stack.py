"""Hosted-only stock occ startup, bounded diagnostics, and run-owned absence checks."""

import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

env = os.environ
stage = "runner-guard"


def require(ok):
    if not ok:
        raise RuntimeError()


def private(path, mode, directory=False):
    st = path.lstat()
    require(path.resolve(strict=True) == path and st.st_uid == os.getuid())
    require(stat.S_IMODE(st.st_mode) == mode)
    require(stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode))


def absent(path):
    return not path.exists() and not path.is_symlink()


def nothing_named(cluster):
    # Exact owner label as well as generated names; never remove an unrecorded resource.
    name = "^k3d-" + cluster
    for args in [
        ["ps", "-aq", "--filter", "label=k3d.cluster=" + cluster],
        ["ps", "-aq", "--filter", "name=^/k3d-" + cluster + "-"],
        ["network", "ls", "-q", "--filter", "label=k3d.cluster=" + cluster],
        ["network", "ls", "-q", "--filter", "name=" + name + "$"],
        ["volume", "ls", "-q", "--filter", "label=k3d.cluster=" + cluster],
        ["volume", "ls", "-q", "--filter", "name=" + name + "-"],
    ]:
        out = subprocess.check_output(
            ["docker", "--host", "unix:///var/run/docker.sock", *args],
            stderr=subprocess.DEVNULL,
            timeout=15,
        )
        require(not out.strip())


def launch(release, selected):
    # Parse privately in bounded chunks. Never print a line or capture group from the launcher.
    fixed = (
        ("legacy-iptables-unloaded", b"the host kernel has not loaded the legacy iptables modules"),
        ("legacy-iptables-missing", b"provides no legacy iptables nat table"),
        ("bridge-netfilter-unloaded", b"the host kernel has not loaded the bridge netfilter module"),
        ("bridge-netfilter-missing", b"provides no bridge netfilter module"),
        ("cluster-exists", b"k3d cluster already exists:"),
        ("disk-full", b"no space left on device"),
    )
    primary = (b"deadline", b"canceled", b"controller-image-import", b"routing",
               b"network-verification", b"network-cleanup", b"registry-detach",
               b"platform-namespace", b"openshell-preparation", b"codex-sandbox-preparation", b"rollback")
    observed = set()
    tail = b""
    with subprocess.Popen(
        ["./bin/occ", "dev", "up"], cwd=release, env=selected,
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    ) as proc:
        while True:
            part = proc.stdout.read1(8192)
            if not part:
                break
            chunk = tail + part
            for key, phrase in fixed:
                if phrase in chunk.lower():
                    observed.add(key)
            for x in primary:
                if b"[occ-dev-startup] primary_stage=" + x + b" " in chunk:
                    observed.add(x.decode("ascii"))
            tail = chunk[-256:]
        rc = proc.wait()
    if rc != 0:
        category = next((x.decode("ascii") for x in primary if x.decode("ascii") in observed), None)
        if category is None:
            category = next((key for key, _ in fixed if key in observed), "unclassified")
        print("Catalog: release dev up failed category=" + category, flush=True)
        raise RuntimeError()


def main():
    global stage
    os.umask(0o077)
    require(len(sys.argv) == 2 and sys.argv[1] in ("claim", "up", "down"))
    action = sys.argv[1]
    for key, value in {
        "GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted",
        "RUNNER_OS": "Linux", "RUNNER_ARCH": "X64", "GITHUB_ACTOR": "roboclaw-bot",
        "GITHUB_REPOSITORY": "roboclaw-bot/openclaw-enterprise",
        "GITHUB_REF": "refs/heads/validation/gateway-import-check", "GITHUB_EVENT_NAME": "push",
        "GITHUB_RUN_ATTEMPT": "1",
        "RELEASE_SHA": "433db8334ceb6f1c23b4d0ababe67899fcb76112",
    }.items():
        require(env.get(key) == value)
    require(re.fullmatch(r"[1-9][0-9]*", env["GITHUB_RUN_ID"]))
    require(not any(env.get(k) for k in ("DOCKER_HOST", "DOCKER_CONTEXT", "KUBECONFIG",
                "OCC_DEVELOPMENT_KUBERNETES_CLUSTER", "OCC_DEVELOPMENT_KEEP_ON_FAILURE")))
    os_release = Path("/etc/os-release").read_text().splitlines()
    require("ID=ubuntu" in os_release and 'VERSION_ID="24.04"' in os_release)
    temp = Path(env["RUNNER_TEMP"])
    require(temp.resolve(strict=True) == temp)
    release = Path(env["GITHUB_WORKSPACE"]) / "release"
    state = temp / "disposable-state"
    require(env.get("OCC_DEVELOPMENT_STATE_DIRECTORY", str(state)) == str(state))
    cluster = "occ-dev-" + hashlib.sha256(("catalog:" + env["GITHUB_RUN_ID"] + ":1").encode()).hexdigest()[:10]
    intent = temp / ("catalog-stack-" + env["GITHUB_RUN_ID"] + "-1.intent")
    selected = {**env, "OCC_DEVELOPMENT_STATE_DIRECTORY": str(state), "OCC_DEVELOPMENT_KUBERNETES_CLUSTER": cluster}
    if action == "down" and absent(intent) and absent(state):
        stage = "unclaimed-absence"
        nothing_named(cluster)
        print("Catalog: run-owned stack absent", flush=True)
        return
    require(release.resolve(strict=True) == release)
    require(subprocess.check_output(["git","-C",release,"rev-parse","HEAD"],stderr=subprocess.DEVNULL).decode().strip()==env["RELEASE_SHA"])
    if action == "claim":
        stage = "cluster-preclaim"
        require(absent(intent) and absent(state))
        nothing_named(cluster)
        with intent.open("x") as output:
            output.write(cluster)
        return
    private(intent, 0o600)
    require(intent.read_text() == cluster)
    if action == "up":
        stage = "stock-dev-up"
        require(absent(state))
        nothing_named(cluster)
        launch(release, selected)
        stage = "stock-dev-check"
        subprocess.run(["./bin/occ", "dev", "check"], cwd=release, env=selected, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        print("Catalog: release occ dev check passed", flush=True)
        return
    try:
        stage = "recorded-ownership"
        if not absent(state):
            private(state, 0o700, directory=True)
            private(state / "state.json", 0o600)
            private(state / ".openclaw-development", 0o600)
            require((state / ".openclaw-development").read_text().strip()=="openclaw-enterprise-development-v3")
            s = json.loads((state / "state.json").read_bytes())
            require(s.get("cluster")==cluster and s.get("version")==3 and s.get("repository")==str(release)
                    and s.get("deploymentMode")=="k3d" and s.get("computeDriver")=="kubernetes"
                    and s.get("containerEngine")=="docker" and s.get("sandboxDriver")=="openshell"
                    and s.get("dockerHost") in ("unix:///run/docker.sock","unix:///var/run/docker.sock"))
            stage = "stock-dev-down"
            subprocess.run(["./bin/occ","dev","down"],cwd=release,env=selected,stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True)
            print("Catalog: occ dev down completed",flush=True)
        else:
            print("Catalog: no recorded release stack",flush=True)
    except Exception:
        print("Catalog: failed stage=" + stage, flush=True)
        raise
    finally:
        stage = "stack-absence"
        nothing_named(cluster)
        require(absent(state))
        print("Catalog: run-owned stack absent", flush=True)
    intent.unlink()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("Catalog: failed stage=" + stage, flush=True)
        sys.exit(1)
