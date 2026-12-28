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

import { sdkInputs, sdkCase, sdkCleanup } from "./guard-sdk.mjs";
import { prepareIncludes, includesGo, liveIncludes, cleanupIncludes } from "./includes.mjs";
import { commissioningCase } from "./commissioning.mjs";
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
  assert.equal(candidate, "f869f64d82a44e6f2c72f04478e54a8b563c281e");
  assert.equal(env.CANDIDATE_TREE, "27768f40e8d1809454c2ec40b22e4eaf1054daed");
  assert.equal(
    git(checkout, "show", "-s", "--format=%P", "HEAD"),
    "6436eca28b0f891acc96d7b832a88ec3dde95481 e21d4ee9eaf736040018cb2525b86d4b02455e4d " +
      candidate,
  );
  assert.equal(git(src, "rev-parse", "HEAD^"), "bc62168627c28d7c639ca34f8a6573b6c611c8a6");
  assert.equal(git(src, "rev-parse", "HEAD~2"), "b21493bc79bf828220b8ec3e0eaa473d5a7902f8");
  assert.equal(git(src, "rev-parse", "HEAD~3"), "c5abb6b5524ee478789445455477c19c5a706c49");
  for (const [path, id] of Object.entries({
    "apps/controller": "c61aa6fac2c45508dd15413aafa3327dcf9ba778",
    "internal/occcli": "b6d1ed9f760e6e89c4800632d3a8566204ce50eb",
    "deploy/helm/openclaw-enterprise": env.CHART_TREE,
    "apps/controller/src/drivers/compute/kubernetes/gateway-version-create-error.ts":
      "b1085df7699e58f226510b6f0cea293f7663333b",
    "apps/controller/src/drivers/compute/kubernetes/gateway-version.ts":
      "3022db569b922e8c30d2e6a33df385d8d0f1f264",
    "tests/conformance/kubernetes-client.test.ts": "4d9c63f23a886b18bd403e239d4e175242abe01c",
    "apps/controller/src/worker.ts": "f5f1e36b5d599fc3842f467156413a34d1de40e0",
    "apps/controller/src/drivers/compute/kubernetes/index.ts":
      "b446eb4ae1dda2df71fad39a930e621dfd654b5a",
    "apps/controller/src/drivers/compute/gateway-version-commissioning.ts":
      "bf3012adf632493177c5bd58acc2882a9a406a17",
    "tests/helpers/gateway-import-version.ts": env.HELPER_BLOB,
    "tests/integration/dev-up-openshell-k3d-real.test.mjs":
      "7b872b2a8a61d5d9da637ff08cfdf04b81b77bf9",
    "scripts/build-controller.ts": "3323b2b8c07a67ff804a207f9bcc5bf4b6622139",
    "internal/occdev/registry_k3d.go": "de174620c5cca4f672742c36108448d1b69f6322",
    "scripts/ci/k3d-quickstart/loopback-image-registry.ts":
      "746fd7150ad15469a0e90309eb1ae10018a02c91",
    migrations: "eeb63ed19d9ad9afe0b4eec3d93e61679480bacb",
    "migrations/meta/_canonical-history.json": "d1cdf7904e2c573ddb9b147c038c93a430255f57",
  }))
    assert.equal(git(src, "rev-parse", "HEAD:" + path), id);
  assert.equal(env.HELPER_BLOB, "adc251982515c5e7a41a27685c3b2df6d8dc1797");
  assert.equal(json(join(src, "migrations/meta/_canonical-history.json")).entries.length, 166);
  assert.equal(
    fs.realpathSync(env.OCC_DEVELOPMENT_CHART_REF),
    join(src, "deploy/helm/openclaw-enterprise"),
  );
  assert.equal(
    json(join(src, "migrations/meta/_journal.json")).entries.at(-1).tag,
    "0168_gateway_version_continuations",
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
  assert.equal(docker("image", "ls", "-q", "--filter", "reference=" + imageName), "");
  assert.equal(docker("ps", "-aq", "--filter", "name=^/" + regName + "$"), "");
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
  if (env.STOP_SIDE === "candidate")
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
  mark("migration");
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
  assert.equal(workers.length, 1);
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
      assert.equal(docker("volume", "ls", "-q", "--filter", "label=k3d.cluster=" + name), "");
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
      const ports = r.NetworkSettings.Ports["5000/tcp"];
      assert.equal(ports?.length, 1);
      assert.equal(ports[0].HostIp, "127.0.0.1");
      assert.match(ports[0].HostPort, /^[1-9][0-9]{0,4}$/);
      const ep = "127.0.0.1:" + ports[0].HostPort;
      // Remove names belonging to this run's registry, never an image by ID.
      const refs = docker(
        "image",
        "ls",
        "--digests",
        "--format",
        "{{.Repository}} {{.Tag}} {{.Digest}}",
      )
        .split("\n")
        .map((x) => x.split(" "))
        .filter(([repo]) => [ep + "/oce-controller", ep + "/oce-runtime"].includes(repo));
      for (const [repo, tag, dig] of refs) {
        assert(tag === "<none>" || tag === owner);
        assert(dig === "<none>" || /^sha256:[a-f0-9]{64}$/.test(dig));
        if (tag === owner)
          assert.equal(
            inspect("image", repo + ":" + owner).Config.Labels["org.opencontainers.image.revision"],
            repo.endsWith("/oce-runtime") ? release : candidate,
          );
        if (dig !== "<none>")
          assert.equal(
            inspect("image", repo + "@" + dig).Config.Labels["org.opencontainers.image.revision"],
            repo.endsWith("/oce-runtime") ? release : candidate,
          );
      }
      for (const [repo, tag] of refs.filter((x) => x[1] === owner))
        docker("image", "rm", "--no-prune", repo + ":" + tag);
      const remain = docker(
        "image",
        "ls",
        "--digests",
        "--format",
        "{{.Repository}} {{.Tag}} {{.Digest}}",
      )
        .split("\n")
        .map((x) => x.split(" "))
        .filter(([repo]) => [ep + "/oce-controller", ep + "/oce-runtime"].includes(repo));
      for (const [repo, tag, dig] of remain) {
        assert(tag === "<none>" && /^sha256:[a-f0-9]{64}$/.test(dig));
        docker("image", "rm", "--no-prune", repo + "@" + dig);
      }
      assert(
        !docker("image", "ls", "--digests", "--format", "{{.Repository}}")
          .split("\n")
          .some((repo) => [ep + "/oce-controller", ep + "/oce-runtime"].includes(repo)),
      );
      const registry = inspect("container", id),
        vols = registry.Mounts.filter((x) => x.Type === "volume").map((x) => x.Name);
      docker("rm", "-fv", id);
      const names = docker("volume", "ls", "-q").split(/\s+/);
      assert(vols.every((v) => !names.includes(v)));
    }
    assert.equal(
      docker("ps", "-aq", "--filter", "label=openclaw.dev/quickstart-image-owner=" + owner),
      "",
    );
    assert.equal(docker("ps", "-aq", "--filter", "label=oce.version-owner=" + owner), "");
  });
  clean(() => {
    const tags = docker("image", "ls", "-q", "--filter", "reference=" + imageName);
    if (tags) {
      assert.equal(
        inspect("image", imageName).Config.Labels["org.opencontainers.image.revision"],
        candidate,
      );
      docker("image", "rm", "--no-prune", imageName);
    }
    if (fs.existsSync(src)) {
      assert.equal(git(src, "rev-parse", "HEAD"), candidate);
      cleanImageSource(src);
      git(checkout, "worktree", "remove", src);
    }
  });
  clean(cleanupIncludes);
  clean(sdkCleanup);
  clean(() => fs.rmSync(ram, { recursive: true }));
  if (!failed) {
    fs.rmSync(root, { recursive: true });
  } // retain intact state for stock cleanup on failure; VM is ephemeral
  assert.equal(failed, false);
  assert.ok(!fs.existsSync(src) && !fs.existsSync(root) && !fs.existsSync(ram));
  console.log("Commissioning: stack, owned registry, extractors and private state removed");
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
    case "attest":
      attest();
      break;
    case "includes-prepare-4":
    case "includes-prepare-5":
      prepareIncludes(phase.at(-1), mark);
      break;
    case "includes-go-4":
    case "includes-go-5":
      includesGo(phase.at(-1), mark);
      break;
    case "includes-live-4":
    case "includes-live-5":
      await liveIncludes(phase.at(-1), mark);
      break;
    case "sdk-inputs":
      sdkInputs(mark);
      break;
    case "sdk-before":
    case "sdk-after":
      sdkCase(phase, mark);
      break;
    case "commissioning":
      await commissioningCase(mark);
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
