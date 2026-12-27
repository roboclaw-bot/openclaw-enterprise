import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";

export const env = process.env;
export const {
  VP_ROOT: root,
  VP_RAM: ram,
  VP_SRC: src,
  VP_BEFORE: before,
  CANDIDATE: candidate,
  BASELINE: baseline,
  OCC_DEVELOPMENT_STATE_DIRECTORY: state,
  PROOF_PUBLISHED_RUNTIME: runtime,
} = env;
export const checkout = join(env.GITHUB_WORKSPACE, "validation");
export const owner = env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT;
export const fixture = join(checkout, "scripts/qualification/gateway-older-archive");
export const repository = "ghcr.io/openclaw/openclaw-enterprise-runtime";
export const index = "sha256:cc86cb57551c4ab3a0c9ac18967950f716af84a6700a5f6a867f53c4b5d163b2";
export const child =
  repository + "@sha256:aae3146cc19ef16dc153ab5e1a6ede8790ccd0c1460d55047023ae07c4ea6c12";
export const old =
  repository + "@sha256:e714827960c28f1db775968baf23bfc235591cdb96644bc7823a1ef7ab74a273";
export const release = "433db8334ceb6f1c23b4d0ababe67899fcb76112";
export const core = "8ed97a8df5fed1fa52fe6684302fe71728d0d2fe";
export const sourceHash = "35b09d235fbe077d0018f6dd3816458b6d8aa82060ccbda8f457b2159b2ca03d";
export const occ = join(root, "occ"),
  key = join(state, "initial-admin-service-key.json");
export const url = "http://127.0.0.1:3000";
export const json = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
export const save = (p, v) => fs.writeFileSync(p, JSON.stringify(v), { flag: "wx", mode: 0o600 });
export function exec(bin, args, opts = {}) {
  return execFileSync(bin, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 8 << 20,
    ...opts,
  });
}
export function quiet(bin, args, opts = {}) {
  exec(bin, args, { stdio: "ignore", ...opts });
}
export const git = (dir, ...args) => exec("git", ["-C", dir, ...args]).trim();
export const docker = (...args) =>
  exec("docker", ["--host", "unix:///var/run/docker.sock", ...args]).trim();
export const inspect = (kind, id) => JSON.parse(docker(kind, "inspect", id))[0];
export const privateOccEnv = { PATH: env.PATH, HOME: root, OCC_SERVICE_KEY_FILE: key };
export function imageInputs() {
  const v = json(join(root, "images.json"));
  assert.equal(v.revision, candidate);
  assert.match(v.controller, /^127\.0\.0\.1:[0-9]+\/oce-controller@sha256:[0-9a-f]{64}$/);
  assert.equal(inspect("image", v.controller).Id, v.config);
  assert.equal(v.mirror, v.controller.split("/")[0] + "/oce-runtime@" + child.split("@")[1]);
  assert.equal(inspect("image", v.mirror).Id, v.runtimeConfig);
  assert.equal(runtime, repository + "@" + index);
  return v;
}
export function clusterTarget() {
  return ownedClusterTarget(true);
}
// Used only after the supported keep-on-failure up returns nonzero. The local
// key has not necessarily been issued; do not read its contents in either case.
export function failedStartupTarget() {
  return ownedClusterTarget(false);
}
function ownedClusterTarget(requireKey) {
  assert.equal(fs.realpathSync(state), state);
  const st = fs.lstatSync(state);
  assert.ok(st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o777) === 0o700);
  const files = [".openclaw-development", "state.json", "kubeconfig"];
  if (requireKey || fs.lstatSync(key, { throwIfNoEntry: false }))
    files.push("initial-admin-service-key.json");
  for (const f of files) {
    const p = join(state, f),
      s = fs.lstatSync(p);
    assert.ok(
      s.isFile() &&
        s.uid === process.getuid() &&
        (s.mode & 0o777) === 0o600 &&
        fs.realpathSync(p) === p,
    );
  }
  assert.equal(
    fs.readFileSync(join(state, ".openclaw-development"), "utf8"),
    "openclaw-enterprise-development-v3\n",
  );
  const s = json(join(state, "state.json"));
  assert.ok(
    s.version === 3 &&
      s.repository === "" &&
      s.deploymentMode === "k3d" &&
      s.computeDriver === "kubernetes" &&
      s.sandboxDriver === "openshell" &&
      s.containerEngine === "docker" &&
      s.apiPort === 3000 &&
      s.keyOwned &&
      s.keyPath === key,
  );
  assert.ok(["unix:///run/docker.sock", "unix:///var/run/docker.sock"].includes(s.dockerHost));
  assert.match(s.platformNamespace, /^[a-z0-9][a-z0-9-]*$/);
  assert.match(s.cluster, /^occ-dev-[a-z0-9-]{1,24}$/);
  // Stock CLI validates the requested cluster name; accept only this run's random name.
  assert.equal(s.cluster, json(join(root, "cluster.json")));
  const node = "k3d-" + s.cluster + "-server-0",
    lb = inspect("container", "k3d-" + s.cluster + "-serverlb");
  for (const c of [lb, inspect("container", node)]) {
    assert.ok(c.State.Running);
    assert.equal(c.Config.Labels["k3d.cluster"], s.cluster);
  }
  const ports = lb.NetworkSettings.Ports;
  assert.deepEqual(ports["30080/tcp"], [{ HostIp: "127.0.0.1", HostPort: "3000" }]);
  assert.equal(ports["6443/tcp"].length, 1);
  assert.equal(ports["6443/tcp"][0].HostIp, "127.0.0.1");
  const prefix = [
    "--kubeconfig",
    join(state, "kubeconfig"),
    "--context",
    "k3d-" + s.cluster,
    "--request-timeout=25s",
  ];
  const k = (...args) => exec("kubectl", [...prefix, ...args]);
  assert.equal(
    k("config", "view", "--minify", "-o", "jsonpath={.clusters[0].cluster.server}").trim(),
    "https://127.0.0.1:" + ports["6443/tcp"][0].HostPort,
  );
  assert.equal(k("get", "node", node, "-o", "name").trim(), "node/" + node);
  return { s, node, k, prefix };
}
export function inventoryBinding() {
  const { namespaceId } = json(join(root, "binding.json"));
  assert.match(namespaceId, /^[A-Za-z0-9_-]+$/);
  const inventory = async () =>
    ["agent", "credential-source"].map((resource) => {
      const a = JSON.parse(
        exec(occ, ["--url", url, "--namespace", namespaceId, resource, "list", "-o", "json"], {
          env: privateOccEnv,
        }),
      );
      assert.ok(Array.isArray(a) && a.every((v) => typeof v.id === "string"));
      return a.map((v) => v.id).sort();
    });
  return { namespaceId, inventory };
}
