import assert from "node:assert/strict";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import {
  env,
  root,
  ram,
  src,
  candidate,
  checkout,
  owner,
  state,
  release,
  core,
  sourceHash,
  occ,
  url,
  privateOccEnv,
  json,
  save,
  exec,
  quiet,
  git,
  docker,
  inspect,
  imageInputs,
  clusterTarget,
} from "./context.mjs";
import { stageRuntime, attestRegistryDetach, attestMountedRuntime } from "./runtime-manifest.mjs";
import { sdkInputs, sdkRun } from "./registry-pair.mjs";
import { runCase } from "./cases.mjs";
import { assertionLocation } from "./shipping-diagnostics.mjs";
import { launch } from "./launch-diagnostics.mjs";
import { inspectFailedInitialization } from "./failed-startup.mjs";

process.umask(0o077);
let stage = "entry";
const origin = env.GITHUB_REPOSITORY,
  phase = process.argv[2];
const mark = (s) => {
  stage = s;
};
const imageName = "oce-version-controller:" + owner;
const regName = "oce-quickstart-images-" + owner;
function cleanImageSource(dir) {
  assert.equal(git(dir, "status", "--porcelain", "--untracked-files=all"), "");
}
function inputs() {
  mark("checkout");
  for (const [dir, rev, tree] of [[src, candidate, env.CANDIDATE_TREE]]) {
    assert.match(rev, /^[a-f0-9]{40}$/);
    assert.match(tree, /^[a-f0-9]{40}$/);
    assert.ok(!fs.existsSync(dir));
    git(checkout, "merge-base", "--is-ancestor", rev, env.GITHUB_SHA);
    git(checkout, "worktree", "add", "--quiet", "--detach", dir, rev);
    assert.equal(git(dir, "rev-parse", "HEAD"), rev);
    assert.equal(git(dir, "rev-parse", "HEAD^{tree}"), tree);
    cleanImageSource(dir);
  }
  const parents = [
    "c60b3f9eee4025eedf506d0ae1fd0d01e091152f",
    "b2c55992daa92d9791942fb89aeefaec7ca7d704",
    "dc491fb34802ded10d1af8b59ecbd73c3af76b3c",
    "1031dab014d81ec78bd03015267956f68a7984eb",
    "d99f6c1327d6f0f69ff1e94d6180d64d7e30a276",
    "6dffd6490cf30b8a27c1ffc2adce4631026dcc12",
    "eea0d82962ec6c51c0974369538a6edc81d733e1",
    "b4bdfc4e142d2e650505988dc6e7c13657746fd8",
    "a083e2e3cbf7b300836c547e224871902bd30438",
    "169d6af58a90b80eb23f62b03dbdacac6699d905",
    "8d4508c4f6e0070db3e3755907009df54e537d4f",
    "002ce9c5c047b2162553dc1421469d49095c2b54",
    "cc682270357b34fa1374b0417ba3c86fcdaa990f",
    "9fc973d7de46cd0adf8c01cd3366ee5e69ac580c",
    "605eecef23f0bc878805a1beadb522f21e2e65b7",
    "ddd32df8452c3747059ebc31fbe03d06de24ced7",
    "7c0c1e79b3b6ba40f2e0f92f1352f0608cc91585",
    "a09d1a85386e8373e11a93bb016aad3713b892fc",
  ];
  for (const [i, parent] of parents.entries())
    assert.equal(git(src, "rev-parse", "HEAD~" + (i + 1)), parent);
  assert.equal(
    git(src, "rev-parse", "ddd32df8452c3747059ebc31fbe03d06de24ced7^2"),
    "364126c3dab8bb2e9c6ee19877822ae1df2e0722",
  );
  assert.equal(
    git(src, "diff", "--name-only", "HEAD^", "HEAD"),
    "migrations/meta/_canonical-history.json",
  );
  for (const [path, blob] of Object.entries({
    "apps/controller/src/worker.ts": "629b21aaa8e3deaefa2358ffadeea34260dad779",
    "apps/controller/src/drivers/compute/ownership-failure.ts":
      "f3c02f25c1c990d9ffeea79cdde3884352a8b16c",
    "apps/controller/src/drivers/compute/kubernetes/gateway-version.ts":
      "dec5a29289abc9e371545ec116307db4aa80ab03",
    "apps/controller/src/drivers/compute/kubernetes/gateway-version-image.ts":
      "18ba69d42943f1f4fd8f1fd7a79a60f4b9c7ae90",
    "scripts/ci/k3d-quickstart/loopback-image-registry.ts":
      "746fd7150ad15469a0e90309eb1ae10018a02c91",
    "internal/occdev/registry_k3d.go": "de174620c5cca4f672742c36108448d1b69f6322",
    "tests/helpers/gateway-import-version.ts": env.HELPER_BLOB,
    "deploy/helm/openclaw-enterprise": env.CHART_TREE,
    "packages/occ/src/state/postgres-work-queue.ts": "dfc23efb6522ef2bc07fbc788b64446c275e44d0",
    "tests/integration/postgres-migration-compatibility.test.mjs":
      "051ce546acddda45587a94835b04ed379498ad10",
    migrations: "16607c2be7d13e77e459a2f0909454313e08fe19",
    "migrations/meta/_canonical-history.json": "f9de9a44ed24191b83f045c2e0c81b68de297681",
    "scripts/migration-history.mjs": "3a1032f293523ccbd070964097d0d2c6c64a8864",
    "migrations/0166_gateway_version_checks.sql": "15366291522c614773a3ec79a87a6482beda72f3",
    "migrations/meta/_journal.json": "59acb10a027ea0799a88d21ac1bdecaac8fd29ac",
    "tests/conformance/kubernetes-client.test.ts": "2ab0522208d67402edf6dc6ccaf347ca8b7c8d12",
    "tests/integration/dev-up-openshell-k3d-real.test.mjs":
      "c5ebde88a814999078028050011dc8a0e63b0d17",
    "migrations/0167_gateway_version_placements.sql": "134a91746c31007c3aae206e2d78f1fb3f548d87",
    "tests/integration/postgres-agent-provisioning.test.ts":
      "40b2170b719ade225db140d1ab84a234ec1bfa74",
    "tests/integration/postgres-agent-provisioning-dependency-cases.ts":
      "13d223c9443e230ee8dbeced895d8451caf7958d",
    "apps/controller/src/drivers/compute/kubernetes/index.ts":
      "b50fc6db861ef39d0e801a92e3da2eb5c12a8768",
    "packages/occ/src/state/postgres-state.ts": "0e4744a769418e7c6f1cf2116604a2fa5e3f54bf",
  })) {
    assert.match(blob, /^[0-9a-f]{40}$/);
    assert.equal(git(src, "rev-parse", "HEAD:" + path), blob);
  }
  assert.equal(
    git(checkout, "rev-parse", "HEAD:scripts/qualification/gateway-older-archive"),
    "9c0de081da14c02cb5ffd155ea3813caf094154c",
  );
  assert.equal(
    fs.realpathSync(env.OCC_DEVELOPMENT_CHART_REF),
    join(src, "deploy/helm/openclaw-enterprise"),
  );
  assert.equal(
    json(join(src, "migrations/meta/_journal.json")).entries.at(-1).tag,
    "0167_gateway_version_placements",
  );
  mark("tools");
  quiet("bash", ["scripts/ci/setup-tools.sh", "k3d"], { cwd: src });
}
async function images() {
  for (const [dir, file, rev] of [[src, occ, candidate]]) {
    mark("build-cli");
    quiet("go", ["build", "-buildvcs=true", "-trimpath", "-o", file, "./cmd/occ"], { cwd: dir });
    const stamp = exec("go", ["version", "-m", file]);
    assert.ok(stamp.includes("vcs.revision=" + rev) && stamp.includes("vcs.modified=false"));
  }
  mark("build-controller");
  cleanImageSource(src);
  const base = json(join(src, "scripts/ci/test-suites/images-packaging.json")).prepare.defaultEnv
    .NODE_BASE_IMAGE;
  assert.equal(
    base,
    "docker.io/library/node:24.22.1-bookworm@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a",
  );
  quiet(
    process.execPath,
    [
      "scripts/build-controller.ts",
      "docker",
      "--platform",
      "linux/amd64",
      "--target",
      "runtime",
      "--build-arg",
      "NODE_BASE_IMAGE=" + base,
      "--tag",
      imageName,
    ],
    { cwd: src },
  );
  mark("controller-digest");
  // Registry helper uses inherited stdio; keep its output off the public log.
  quiet(process.execPath, [new URL("./registry.mjs", import.meta.url).pathname], { cwd: root });
  const controller = json(join(root, "controller.json")),
    built = inspect("image", controller);
  assert.equal(built.Id, inspect("image", imageName).Id);
  assert.equal(built.Config.Labels["org.opencontainers.image.revision"], candidate);
  assert.equal(built.Os + "/" + built.Architecture, "linux/amd64");
  mark("runtime-digest");
  const { mirror, config: runtimeConfig } = await stageRuntime(controller);
  const pin = json(join(src, "deploy/runtime/openclaw-source.json"));
  assert.equal(pin.commit, core);
  assert.equal(pin.sourceArchiveSha256, sourceHash);
  save(join(root, "images.json"), {
    revision: candidate,
    controller,
    config: built.Id,
    mirror,
    runtimeConfig,
  });
}
function launchEnv() {
  return {
    ...env,
    OCC_DEVELOPMENT_CONTROLLER_IMAGE: imageInputs().controller,
    OCC_KUBERNETES_RUNTIME_IMAGE: imageInputs().mirror,
    OCC_DEVELOPMENT_IMAGE_REGISTRY_CONTAINER: regName,
    OCC_DEVELOPMENT_KUBERNETES_CLUSTER: json(join(root, "cluster.json")),
  };
}
async function up() {
  const step = (s) => {
    mark(s);
    console.log("Target version: stage " + s);
  };
  step("state-preflight");
  const name = "occ-dev-" + randomBytes(5).toString("hex");
  assert.equal(fs.realpathSync(root), root);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.equal(fs.statSync(root).uid, process.getuid());
  assert.ok(!fs.existsSync(state));
  step("docker-preflight");
  assert.equal(docker("info", "--format", "{{.OSType}}"), "linux");
  assert.equal(docker("ps", "-aq", "--filter", "label=k3d.cluster=" + name), "");
  assert.equal(docker("network", "ls", "-q", "--filter", "name=^k3d-" + name + "$"), "");
  step("registry-inputs");
  const images = imageInputs(),
    reg = inspect("container", regName);
  assert.equal(reg.Config.Labels["openclaw.dev/quickstart-image-owner"], owner);
  assert.ok(reg.State.Running);
  save(join(root, "cluster.json"), name);
  step("modprobe");
  quiet("sudo", [
    "modprobe",
    "--all",
    "iptable_nat",
    "iptable_filter",
    "iptable_mangle",
    "br_netfilter",
  ]);
  step("launch-environment");
  const e = launchEnv();
  assert.equal(e.OCC_DEVELOPMENT_CONTROLLER_IMAGE, images.controller);
  assert.equal(e.OCC_KUBERNETES_RUNTIME_IMAGE, images.mirror);
  assert.equal(e.OCC_DEVELOPMENT_IMAGE_REGISTRY_CONTAINER, regName);
  assert.equal(e.OCC_DEVELOPMENT_KUBERNETES_CLUSTER, name);
  assert.equal(e.OCC_DEVELOPMENT_STATE_DIRECTORY, state);
  assert.equal(
    fs.realpathSync(e.OCC_DEVELOPMENT_CHART_REF),
    join(src, "deploy/helm/openclaw-enterprise"),
  );
  assert.ok(!e.OCC_DEVELOPMENT_KEEP_ON_FAILURE && !e.KUBECONFIG && !e.DOCKER_HOST);
  step("occ-dev-up");
  try {
    // Only this child receives the documented inspection mode. The check,
    // tests, diagnostic reads, and always-run teardown do not inherit it.
    await launch(occ, "up", { ...e, OCC_DEVELOPMENT_KEEP_ON_FAILURE: "1" });
  } catch (error) {
    inspectFailedInitialization(); // Fail-closed reads report only a fixed incomplete stage.
    throw error;
  }
  step("dev-check");
  await launch(occ, "check", e);
}
function attest() {
  const t = clusterTarget(),
    { s, k, node } = t,
    v = imageInputs();
  mark("owned-registry-detached");
  attestRegistryDetach(t, regName);
  const ids = JSON.parse(docker("exec", node, "crictl", "images", "-o", "json")).images;
  function pinned(spec, live, want) {
    assert.match(spec, /@sha256:[0-9a-f]{64}$/);
    const item = ids.find((x) => x.id === want && x.repoDigests?.includes(spec));
    assert.ok(item);
    const short = live.replace(/^(?:docker-pullable|containerd|docker):\/\//, "");
    assert.ok(
      [item.id, ...item.repoDigests, ...item.repoDigests.map((x) => x.split("@").at(-1))].includes(
        short,
      ),
    );
  }
  const workers = [];
  for (const role of ["api", "worker"]) {
    mark("live-" + role);
    const ns = s.platformNamespace;
    const d = JSON.parse(
      k("-n", ns, "get", "deployment", "openclaw-enterprise-" + role, "-o", "json"),
    );
    assert.equal(d.status.observedGeneration, d.metadata.generation);
    assert.ok(d.status.readyReplicas >= 1);
    const selector = Object.entries(d.spec.selector.matchLabels)
      .map(([a, b]) => a + "=" + b)
      .join(",");
    const rs = JSON.parse(k("-n", ns, "get", "rs", "-l", selector, "-o", "json")).items.filter(
      (x) => x.metadata.ownerReferences?.some((r) => r.controller && r.uid === d.metadata.uid),
    );
    const pods = JSON.parse(k("-n", ns, "get", "pods", "-l", selector, "-o", "json")).items.filter(
      (p) => !p.metadata.deletionTimestamp,
    );
    assert.equal(pods.length, d.status.readyReplicas);
    for (const p of pods) {
      assert.ok(
        rs.some((x) =>
          p.metadata.ownerReferences?.some((r) => r.controller && r.uid === x.metadata.uid),
        ),
      );
      const status = [
        ...(p.status.initContainerStatuses ?? []),
        ...p.status.containerStatuses,
      ].find((x) => x.name === role);
      const pick = (x) =>
        [...(x.initContainers ?? []), ...x.containers].find((t) => t.name === role).image;
      assert.ok(status?.ready && status.state.running);
      assert.equal(p.spec.nodeName, node);
      assert.equal(pick(d.spec.template.spec), pick(p.spec));
      assert.equal(pick(p.spec), v.controller);
      pinned(pick(p.spec), status.imageID, v.config);
      mark("mounted-runtime-" + role);
      attestMountedRuntime(t, p.metadata.name, role);
      if (role === "worker") {
        const owner = rs.find((x) =>
          p.metadata.ownerReferences?.some(
            (r) => r.kind === "ReplicaSet" && r.controller && r.uid === x.metadata.uid,
          ),
        );
        assert.ok(owner && status.containerID && status.imageID && p.metadata.uid);
        workers.push({
          deploymentUid: d.metadata.uid,
          rs: owner.metadata.name,
          rsUid: owner.metadata.uid,
          pod: p.metadata.name,
          podUid: p.metadata.uid,
          containerId: status.containerID,
          imageId: status.imageID,
          restarts: status.restartCount,
          image: v.controller,
        });
      }
    }
  }
  mark("migration-0167");
  const ns = s.platformNamespace;
  const job = JSON.parse(
    k("-n", ns, "get", "job", "openclaw-enterprise-initialization", "-o", "json"),
  );
  assert.ok(job.status.conditions.some((x) => x.type === "Complete" && x.status === "True"));
  const mig = JSON.parse(
    k("-n", ns, "get", "pods", "-l", "job-name=" + job.metadata.name, "-o", "json"),
  ).items;
  assert.equal(mig.length, 1);
  assert.ok(
    mig[0].metadata.ownerReferences.some((x) => x.controller && x.uid === job.metadata.uid),
  );
  const ms = mig[0].status.initContainerStatuses.find((x) => x.name === "migration");
  assert.equal(ms.state.terminated.exitCode, 0);
  pinned(
    mig[0].spec.initContainers.find((x) => x.name === "migration").image,
    ms.imageID,
    v.config,
  );
  const logs = k("-n", ns, "logs", mig[0].metadata.name, "-c", "migration");
  assert.ok(
    logs.split("\n").some((l) => {
      try {
        const v = JSON.parse(l);
        return v.event === "migration.completed" && typeof v.history === "string";
      } catch {
        return false;
      }
    }),
  );
  mark("stock-verifier");
  const cid = docker(
    "create",
    "--network",
    "none",
    "--label",
    "oce.version-owner=" + owner,
    v.mirror,
    "node",
    "--version",
  );
  assert.match(cid, /^[0-9a-f]{64}$/);
  const pkg = join(root, "package");
  try {
    docker("cp", cid + ":/app/node_modules/openclaw", pkg);
    for (const name of ["build", "provenance"])
      docker("cp", cid + ":/opt/oce/runtime/" + name + ".json", join(root, name + ".json"));
  } finally {
    docker("rm", "-v", cid);
  }
  const p = json(join(pkg, "package.json"));
  assert.equal(p.name, "openclaw");
  assert.equal(p.version, "2026.12.14");
  assert.equal(p.bin.openclaw, "openclaw.mjs");
  assert.equal(json(join(root, "build.json")).commit, release);
  const provenance = json(join(root, "provenance.json"));
  assert.equal(provenance.commit, core);
  assert.equal(provenance.sourceArchiveSha256, sourceHash);
  fs.mkdirSync(join(root, "bin"));
  fs.symlinkSync(join(pkg, "openclaw.mjs"), join(root, "bin/openclaw"));
  mark("target");
  const cli = (...args) =>
    JSON.parse(exec(occ, ["--url", url, ...args, "-o", "json"], { env: privateOccEnv }));
  const caps = cli("installation", "get").capabilities;
  for (const key of ["agentProvisioning", "openclaw"])
    assert.ok(caps[key].executionModes.includes("dedicated"));
  const rows = cli("namespace", "list").filter((x) => x.name === "default" && x.status === "ready");
  assert.equal(rows.length, 1);
  assert.match(rows[0].id, /^[A-Za-z0-9_-]+$/);
  assert.ok(workers.length > 0 && workers.length <= 8);
  save(join(root, "binding.json"), { namespaceId: rows[0].id, targetVersion: p.version, workers });
  console.log(
    "Target version: API and worker image IDs verified; candidate migration completed; installed target 2026.12.14",
  );
}
function down() {
  let failed = false;
  function clean(fn) {
    try {
      fn();
    } catch {
      failed = true;
    }
  }
  if (fs.existsSync(join(root, "cluster.json")))
    clean(() => {
      const name = json(join(root, "cluster.json"));
      assert.match(name, /^occ-dev-[a-f0-9]{10}$/);
      if (fs.existsSync(join(state, "state.json"))) {
        const recorded = json(join(state, "state.json"));
        assert.ok(
          recorded.cluster === name &&
            recorded.repository === "" &&
            recorded.deploymentMode === "k3d",
        );
        const downEnv = launchEnv();
        assert.ok(!downEnv.OCC_DEVELOPMENT_KEEP_ON_FAILURE);
        quiet(occ, ["dev", "down"], { env: downEnv, timeout: 125000 });
        assert.ok(!fs.existsSync(state));
        console.log("Target version: occ dev down completed");
      }
      assert.equal(docker("ps", "-aq", "--filter", "label=k3d.cluster=" + name), "");
      assert.equal(docker("network", "ls", "-q", "--filter", "name=^k3d-" + name + "$"), "");
    });
  clean(() => {
    for (const id of docker("ps", "-aq", "--filter", "label=oce.version-owner=" + owner)
      .split(/\s+/)
      .filter(Boolean)) {
      assert.equal(inspect("container", id).Config.Labels["oce.version-owner"], owner);
      docker("rm", "-fv", id);
    }
    const ids = docker(
      "ps",
      "-aq",
      "--filter",
      "label=openclaw.dev/quickstart-image-owner=" + owner,
    )
      .split(/\s+/)
      .filter(Boolean);
    for (const id of ids) {
      const r = inspect("container", id);
      assert.equal(r.Name, "/" + regName);
      assert.equal(r.Config.Labels["openclaw.dev/quickstart-image-owner"], owner);
      docker("rm", "-fv", id);
    }
  });
  clean(() => fs.rmSync(ram, { recursive: true }));
  if (!failed) {
    fs.rmSync(root, { recursive: true });
  } // retain intact state for stock cleanup on failure; VM is ephemeral
  assert.equal(failed, false);
}
try {
  assert.equal(origin, "roboclaw-bot/openclaw-enterprise");
  assert.equal(env.GITHUB_ACTIONS, "true");
  assert.equal(env.RUNNER_ENVIRONMENT, "github-hosted");
  assert.ok(/^[1-9][0-9]*-[1-9][0-9]*$/.test(owner));
  assert.equal(process.cwd(), root);
  switch (phase) {
    case "inputs":
      inputs();
      break;
    case "images":
      await images();
      break;
    case "up":
      await up();
      break;
    case "registry-inputs":
      await sdkInputs(mark);
      break;
    case "registry-before":
    case "registry-after":
      sdkRun(phase, mark);
      break;
    case "attest":
      attest();
      break;
    case "refusals":
    case "equal":
    case "older":
      await runCase(phase, mark);
      break;
    case "down":
      down();
      break;
    default:
      throw Error();
  }
} catch (error) {
  const site = assertionLocation(error, join(src, "tests/helpers/gateway-import-version.ts"));
  if (site) console.log("Target version: " + site);
  console.log("Target version: failed at " + stage);
  process.exitCode =
    Number.isInteger(error?.exitCode) && error.exitCode > 0 && error.exitCode <= 255
      ? error.exitCode
      : 1;
}
