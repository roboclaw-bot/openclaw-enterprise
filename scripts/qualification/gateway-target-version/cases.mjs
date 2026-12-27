import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  env,
  root,
  ram,
  src,
  occ,
  fixture,
  old,
  child,
  privateOccEnv,
  key,
  url,
  json,
  exec,
  docker,
  inspect,
  imageInputs,
  clusterTarget,
  inventoryBinding,
} from "./context.mjs";

const hash = async (p) => {
  const h = createHash("sha256");
  for await (const chunk of fs.createReadStream(p)) h.update(chunk);
  return h.digest("hex");
};
async function olderArchive(file, t, expectedTarget, mark) {
  mark("older-disk");
  const space = fs.statfsSync("/var/lib/docker", { bigint: true });
  assert.ok(
    space.bavail * space.bsize >=
      BigInt(inspect("image", imageInputs().mirror).Size) * 2n + 4n * 1024n ** 3n,
  );
  for (const ref of [old, child]) docker("exec", t.node, "crictl", "pull", ref);
  mark("older-namespace");
  const create = (obj) =>
    JSON.parse(
      exec("kubectl", [...t.prefix, "create", "-f", "-", "-o", "json"], {
        input: JSON.stringify(obj),
      }),
    );
  const ns = create({
    apiVersion: "v1",
    kind: "Namespace",
    metadata: {
      generateName: "gateway-version-archive-",
      labels: { "pod-security.kubernetes.io/enforce": "restricted" },
    },
  }).metadata;
  assert.match(ns.name, /^gateway-version-archive-[a-z0-9]{5}$/);
  assert.ok(ns.uid);
  const nsArgs = [...t.prefix, "-n", ns.name],
    k = (...args) => exec("kubectl", [...nsArgs, ...args]);
  try {
    mark("older-isolation");
    assert.equal(JSON.parse(k("get", "networkpolicy", "-o", "json")).items.length, 0);
    const resources = exec("yq", [
      "eval-all",
      "--no-doc",
      "-o=json",
      "-I=0",
      ".",
      join(fixture, "resources.yaml"),
    ])
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    assert.deepEqual(
      resources.map((x) => x.kind),
      ["NetworkPolicy", "Pod"],
    );
    const [policy, pod] = resources;
    assert.deepEqual(policy.spec.policyTypes, ["Ingress", "Egress"]);
    assert.equal(policy.spec.ingress, undefined);
    assert.equal(policy.spec.egress, undefined);
    assert.equal(pod.spec.automountServiceAccountToken, false);
    assert.equal(pod.spec.initContainers[0].image, old);
    assert.equal(pod.spec.containers[0].image, child);
    assert.ok(
      pod.spec.containers[0].volumeMounts.some((v) => v.name === "handoff" && v.readOnly === true),
    );
    assert.deepEqual(pod.spec.initContainers[0].command, [
      "node",
      "/fixture/fixture.mjs",
      "produce",
    ]);
    assert.deepEqual(pod.spec.containers[0].command, ["node", "/fixture/fixture.mjs", "verify"]);
    // Keep the original verified target alive for a bounded, read-only byte handoff.
    pod.spec.containers[0].command = ["node", "/fixture/receiver.mjs"];
    pod.spec.nodeSelector["kubernetes.io/hostname"] = t.node;
    for (const obj of resources) obj.metadata.namespace = ns.name;
    create(policy);
    k(
      "create",
      "configmap",
      "gateway-older-archive",
      "--from-file=" + join(fixture, "fixture.mjs"),
      "--from-file=" + fileURLToPath(new URL("./receiver.mjs", import.meta.url)),
    );
    mark("older-stock-producer");
    const created = create(pod).metadata;
    const podInfo = () => {
      const p = JSON.parse(k("get", "pod", created.name, "-o", "json"));
      assert.equal(p.metadata.uid, created.uid);
      return p;
    };
    const inside = (...args) => k("exec", created.name, "-c", "target", "--", ...args);
    let receipt;
    for (const end = Date.now() + 360000; Date.now() < end && !receipt;) {
      const p = podInfo();
      assert.ok(!["Failed", "Succeeded"].includes(p.status.phase));
      if (p.status.containerStatuses?.some((x) => x.name === "target" && x.state.running)) {
        try {
          receipt = JSON.parse(inside("cat", "/tmp/verified"));
        } catch {}
      }
      if (!receipt) await delay(1200);
    }
    mark("older-readonly-handoff");
    assert.ok(
      receipt?.archiveVerified === true &&
        receipt.versionRelation === "older" &&
        receipt.imported === false &&
        receipt.productVersionRefusal === "untested" &&
        receipt.sourcePackageVersion === "2026.12.6" &&
        receipt.archiveVersion === receipt.sourcePackageVersion &&
        receipt.targetPackageVersion === expectedTarget,
    );
    assert.match(receipt.archiveSha256, /^[a-f0-9]{64}$/);
    const length = Number(inside("stat", "-c", "%s", "/handoff/older.tar.gz").trim()),
      mem = fs.statfsSync(ram);
    assert.ok(
      Number.isSafeInteger(length) &&
        length > 0 &&
        length <= 256 * 1024 ** 2 &&
        length < mem.bavail * mem.bsize,
    );
    const fd = fs.openSync(file, "wx", 0o600);
    try {
      exec(
        "kubectl",
        [...nsArgs, "exec", created.name, "-c", "target", "--", "cat", "/handoff/older.tar.gz"],
        { stdio: ["ignore", fd, "pipe"] },
      );
    } finally {
      fs.closeSync(fd);
    }
    assert.equal(fs.statSync(file).size, length);
    assert.equal(await hash(file), receipt.archiveSha256);
    inside("touch", "/tmp/received");
    k("wait", "--for=jsonpath={.status.phase}=Succeeded", "pod/" + created.name, "--timeout=35s");
    const status = podInfo().status;
    for (const x of [...status.initContainerStatuses, ...status.containerStatuses])
      assert.equal(x.state.terminated.exitCode, 0);
    return receipt.sourcePackageVersion;
  } finally {
    assert.equal(JSON.parse(t.k("get", "namespace", ns.name, "-o", "json")).metadata.uid, ns.uid);
    t.k("delete", "namespace", ns.name, "--wait=true", "--timeout=75s");
  }
}

// Observe only product-labelled resources, from the resourceVersion captured on
// this installation immediately before the command. No concurrent CI watcher.
function evidence(t) {
  const bases = ["/apis/batch/v1/jobs", "/api/v1/pods"];
  const label = "labelSelector=openclaw.dev%2Fversion-check";
  const get = (p) => t.k("get", "--raw", p);
  const start = bases.map((p) => {
    const a = JSON.parse(get(p + "?" + label));
    assert.deepEqual(a.items, []);
    assert.match(a.metadata.resourceVersion, /^\d+$/);
    return a.metadata.resourceVersion;
  });
  return () => {
    const history = bases.map((p, i) =>
      get(p + "?" + label + "&watch=1&timeoutSeconds=3&resourceVersion=" + start[i])
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    );
    for (const list of history)
      assert.ok(list.every((e) => ["ADDED", "MODIFIED", "DELETED", "BOOKMARK"].includes(e.type)));
    const jobs = history[0].filter((e) => e.type === "ADDED").map((e) => e.object);
    assert.equal(jobs.length, 1);
    const job = jobs[0],
      guarded = "openclaw.dev/version-check";
    assert.match(job.metadata.name, /^version-[a-f0-9]{40}$/);
    assert.equal(job.metadata.labels[guarded], job.metadata.name);
    const tpl = job.spec.template.spec;
    assert.equal(tpl.automountServiceAccountToken, false);
    assert.equal(tpl.containers.length, 1);
    assert.equal(tpl.containers[0].securityContext.readOnlyRootFilesystem, true);
    const pods = history[1]
      .map((e) => e.object)
      .filter(
        (p) =>
          p.kind === "Pod" &&
          p.metadata.ownerReferences?.some(
            (r) => r.kind === "Job" && r.controller && r.uid === job.metadata.uid,
          ),
      );
    assert.equal(new Set(pods.map((p) => p.metadata.uid)).size, 1);
    assert.ok(
      pods.some(
        (p) =>
          !p.spec.nodeName &&
          p.spec.schedulingGates?.some((g) => g.name === "openclaw.dev/version-isolation"),
      ),
    );
    const selected = pods.find(
      (p) =>
        p.status?.phase === "Succeeded" &&
        p.status.containerStatuses?.some(
          (s) => s.name === "measure" && s.state.terminated?.exitCode === 0,
        ),
    );
    assert.ok(selected);
    assert.equal(selected.spec.nodeName, t.node);
    assert.equal(selected.spec.schedulingGates?.length ?? 0, 0);
    assert.equal(
      selected.status.containerStatuses[0].state.terminated.message,
      json(join(root, "binding.json")).targetVersion,
    );
    assert.ok(
      history[0].some((e) => e.type === "DELETED" && e.object.metadata.uid === job.metadata.uid),
    );
    assert.ok(
      history[1].some(
        (e) => e.type === "DELETED" && e.object.metadata.uid === selected.metadata.uid,
      ),
    );
    const spec = selected.spec.containers[0].image;
    assert.equal(spec, tpl.containers[0].image);
    assert.equal(spec, imageInputs().mirror);
    assert.equal(job.spec.backoffLimit, 0);
    assert.equal(selected.status.containerStatuses[0].restartCount, 0);
    const r = JSON.parse(docker("exec", t.node, "crictl", "images", "-o", "json")).images.find(
      (x) => x.id === imageInputs().runtimeConfig && x.repoDigests?.includes(spec),
    );
    assert.ok(r);
    const observed = selected.status.containerStatuses[0].imageID.replace(
      /^(?:containerd|docker|docker-pullable):\/\//,
      "",
    );
    assert.ok(
      [r.id, ...r.repoDigests, ...r.repoDigests.map((x) => x.split("@").at(-1))].includes(observed),
    );
  };
}
export async function runCase(which, mark) {
  const t = clusterTarget(),
    { inventory, namespaceId } = inventoryBinding();
  const before = await inventory();
  const target = json(join(root, "binding.json")).targetVersion;
  assert.equal(target, "2026.12.14");
  const home = fs.mkdtempSync(join(ram, which + "-")),
    file = join(home, "backup.tar.gz");
  const verifierPath = join(root, "bin") + ":" + env.PATH;
  const stock = (...args) =>
    exec(join(root, "bin/openclaw"), args, {
      cwd: home,
      env: { HOME: home, PATH: verifierPath, OPENCLAW_HOME: home },
    });
  try {
    mark(which + "-stock-archive");
    let source;
    if (which === "older") source = await olderArchive(file, t, target, mark);
    else {
      fs.mkdirSync(join(home, "source"), { mode: 0o700 });
      const config = {
        cwd: join(home, "source"),
        env: {
          HOME: join(home, "source"),
          OPENCLAW_HOME: join(home, "source"),
          PATH: verifierPath,
        },
      };
      exec(join(root, "bin/openclaw"), ["setup", "--baseline"], config);
      exec(join(root, "bin/openclaw"), ["backup", "create", "--verify", "--output", file], config);
    }
    fs.chmodSync(file, 0o400);
    const verified = JSON.parse(stock("backup", "verify", file, "--json"));
    assert.ok(
      verified.ok === true && verified.sqliteInventoryVerified === true && verified.assetCount > 0,
    );
    if (which === "older") {
      assert.equal(verified.runtimeVersion, source);
      assert.notEqual(source, target);
    } else {
      source = verified.runtimeVersion;
      assert.equal(source, target);
    }
    if (which === "equal") {
      mark("baseline-feature-absent");
      assert.throws(
        () =>
          exec(
            join(root, "before-occ"),
            [
              "--url",
              url,
              "--namespace",
              namespaceId,
              "agent",
              "import",
              "--check-target-version",
              "--archive",
              file,
            ],
            { env: privateOccEnv },
          ),
        (e) =>
          Number.isInteger(e.status) &&
          e.status > 0 &&
          e.stdout === "" &&
          e.stderr.includes("unknown flag: --check-target-version"),
      );
      assert.deepEqual(await inventory(), before);
    }
    const digest = await hash(file);
    const assertCleanup = async () => {
      const a = JSON.parse(
        t.k("get", "jobs,pods", "-A", "-l", "openclaw.dev/version-check", "-o", "json"),
      );
      assert.deepEqual(a.items, []);
    };
    await assertCleanup();
    const check = evidence(t);
    mark(which + "-shipping-helper");
    const { verifyGatewayTargetVersion } = await import(
      pathToFileURL(join(src, "tests/helpers/gateway-import-version.ts"))
    );
    await verifyGatewayTargetVersion({
      occ,
      root: home,
      archive: file,
      namespaceId,
      url,
      keyPath: key,
      verifierPath,
      sourceVersion: source,
      targetVersion: target,
      inventory,
      assertCleanup,
    });
    mark(which + "-job-identity");
    check();
    await assertCleanup();
    assert.deepEqual(await inventory(), before);
    assert.equal(await hash(file), digest);
    console.log(
      which === "older"
        ? "Target version: 2026.12.6 refused against measured 2026.12.14; matching-image remedy verified"
        : "Target version: baseline unsupported; 2026.12.14 matched measured 2026.12.14",
    );
    console.log(
      "Target version: replay, conflict, extra-field refusal, denied and revoked synthetic caller, isolated measurement, cleanup and unchanged inventories verified",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}
