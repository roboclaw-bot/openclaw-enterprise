import { resolutionControl } from "./module-control.mjs";
import assert from "node:assert/strict";
import { assertionLocation, helperDiagnostics, lifecycle } from "./shipping-diagnostics.mjs";
import { caseObjects, observedPredicates, workerWindow } from "./worker-evidence.mjs";
import { observe, failureKind } from "./refusal-observer.mjs";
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
  git,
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
  for (const [ref, label] of [
    [old, "older-pull-producer"],
    [child, "older-pull-target"],
  ]) {
    mark(label);
    docker("exec", t.node, "crictl", "pull", ref);
  }
  mark("older-namespace");
  const create = (obj) =>
    JSON.parse(
      exec("kubectl", [...t.prefix, "create", "-f", "-", "-o", "json"], {
        stdio: ["pipe", "pipe", "pipe"],
        input: JSON.stringify(obj),
      }),
    );
  const ns = create({
    apiVersion: "v1",
    kind: "Namespace",
    metadata: {
      generateName: "gateway-version-archive-",
      labels: {
        "pod-security.kubernetes.io/enforce": "restricted",
        "qualification.openclaw.dev/owner": env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT,
      },
    },
  }).metadata;
  assert.match(ns.name, /^gateway-version-archive-[a-z0-9]{5}$/);
  assert.match(ns.uid, /^[0-9a-f-]{36}$/);
  assert.equal(
    ns.labels["qualification.openclaw.dev/owner"],
    env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT,
  );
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
    mark("older-selector");
    assert.equal(pod.metadata.name, "gateway-older-archive");
    assert.equal(pod.spec.initContainers.length, 1);
    assert.equal(pod.spec.containers.length, 1);
    assert.deepEqual(pod.spec.nodeSelector, {
      "kubernetes.io/arch": "amd64",
      "kubernetes.io/os": "linux",
    });
    pod.spec.nodeSelector = { ...pod.spec.nodeSelector, "kubernetes.io/hostname": t.node };
    for (const obj of resources) obj.metadata.namespace = ns.name;
    mark("older-network-policy");
    const appliedPolicy = create(policy);
    assert.equal(appliedPolicy.metadata.namespace, ns.name);
    assert.deepEqual(appliedPolicy.spec.podSelector, policy.spec.podSelector);
    assert.deepEqual(appliedPolicy.spec.ingress ?? [], []);
    assert.deepEqual(appliedPolicy.spec.egress ?? [], []);
    assert.deepEqual(appliedPolicy.spec.policyTypes.toSorted(), ["Egress", "Ingress"]);
    mark("older-configmap");
    k(
      "create",
      "configmap",
      "gateway-older-archive",
      "--from-file=" + join(fixture, "fixture.mjs"),
      "--from-file=" + fileURLToPath(new URL("./receiver.mjs", import.meta.url)),
    );
    mark("older-stock-producer");
    const created = create(pod).metadata;
    assert.equal(created.namespace, ns.name);
    assert.equal(created.name, pod.metadata.name);
    assert.match(created.uid, /^[0-9a-f-]{36}$/);
    const podInfo = () => {
      const p = JSON.parse(k("get", "pod", created.name, "-o", "json"));
      assert.equal(p.metadata.uid, created.uid);
      assert.equal(p.metadata.namespace, ns.name);
      assert.equal(p.spec.automountServiceAccountToken, false);
      assert.equal(p.spec.nodeSelector["kubernetes.io/hostname"], t.node);
      if (p.spec.nodeName) assert.equal(p.spec.nodeName, t.node);
      assert.deepEqual(p.spec.initContainers[0].command, [
        "node",
        "/fixture/fixture.mjs",
        "produce",
      ]);
      assert.deepEqual(p.spec.containers[0].command, ["node", "/fixture/receiver.mjs"]);
      assert.equal(p.spec.initContainers[0].image, old);
      assert.equal(p.spec.containers[0].image, child);
      assert.ok(
        p.spec.containers[0].volumeMounts.some(
          (v) => v.name === "handoff" && v.mountPath === "/handoff" && v.readOnly === true,
        ),
      );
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
    mark("older-binary-copy");
    const fd = fs.openSync(file, "wx", 0o600);
    try {
      exec(
        "kubectl",
        [...nsArgs, "exec", created.name, "-c", "target", "--", "cat", "/handoff/older.tar.gz"],
        { encoding: null, stdio: ["ignore", fd, "pipe"] },
      );
    } finally {
      fs.closeSync(fd);
    }
    const info = fs.lstatSync(file);
    assert.ok(
      info.isFile() &&
        info.uid === process.getuid() &&
        (info.mode & 0o777) === 0o600 &&
        fs.realpathSync(file) === file,
    );
    assert.equal(info.size, length);
    assert.equal(await hash(file), receipt.archiveSha256);
    console.log("Target version: older stock archive and byte handoff verified");
    mark("older-receiver-termination");
    inside("touch", "/tmp/received");
    k("wait", "--for=jsonpath={.status.phase}=Succeeded", "pod/" + created.name, "--timeout=35s");
    const status = podInfo().status;
    for (const x of [...status.initContainerStatuses, ...status.containerStatuses])
      assert.equal(x.state.terminated.exitCode, 0);
    return receipt.sourcePackageVersion;
  } finally {
    assert.equal(JSON.parse(t.k("get", "namespace", ns.name, "-o", "json")).metadata.uid, ns.uid);
    t.k("delete", "namespace", ns.name, "--wait=true", "--timeout=75s");
    assert.equal(
      t.k("get", "namespace", ns.name, "--ignore-not-found=true", "-o", "name").trim(),
      "",
    );
    console.log("Target version: older archive namespace removed");
  }
}

// Observe only product-labelled resources, from the resourceVersion captured on
// this installation immediately before the command. No concurrent CI watcher.
function evidence(t, which) {
  const bases = ["/apis/batch/v1/jobs", "/api/v1/pods"];
  const label = "labelSelector=openclaw.dev%2Fversion-check";
  const get = (p) => t.k("get", "--raw", p);
  const start = bases.map((p) => {
    const a = JSON.parse(get(p + "?" + label));
    assert.deepEqual(a.items, []);
    assert.match(a.metadata.resourceVersion, /^\d+$/);
    return a.metadata.resourceVersion;
  });
  const binding = json(join(root, "binding.json")),
    images = imageInputs();
  const worker = workerWindow(t, binding, which);
  function capture() {
    const history = bases.map((p, i) =>
      get(p + "?" + label + "&watch=1&timeoutSeconds=3&resourceVersion=" + start[i])
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    );
    for (const list of history)
      assert.ok(list.every((e) => ["ADDED", "MODIFIED", "DELETED", "BOOKMARK"].includes(e.type)));
    return history;
  }
  function strict(history) {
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
  }
  return () => {
    const say = (m) => console.log("Shipping " + which + ": " + m);
    const site = (error) => {
      const loc = assertionLocation(error, join(src, "tests/helpers/gateway-import-version.ts"));
      if (loc) say(loc);
    };
    let h,
      objects,
      strictOK = false,
      workerOK = false,
      details = false;
    try {
      h = capture();
    } catch (error) {
      site(error);
      say("resource-history=unavailable");
    }
    if (h) {
      try {
        for (const marker of lifecycle(h, t.node)) say(marker);
      } catch (error) {
        site(error);
        say("lifecycle=unavailable");
      }
      try {
        objects = caseObjects(h, binding.namespaceId);
        for (const marker of observedPredicates(
          objects,
          binding.targetVersion,
          images.mirror.split("@").at(-1),
          images.runtimeConfig,
        ))
          say(marker);
        details = true;
      } catch (error) {
        site(error);
        say("terminal-predicates=unverified");
      }
      try {
        strict(h);
        strictOK = true;
        say("strict-job-and-pod-evidence=verified");
      } catch (error) {
        site(error);
        say("strict-job-and-pod-evidence=not-verified");
      }
    }
    try {
      // An ambiguous Job identity is not a license to attribute a log by time.
      assert.ok(objects);
      const events = worker(objects.id);
      workerOK = events.some((v) => v === "code=GATEWAY_VERSION_CHECKED; outcome=success");
    } catch (error) {
      site(error);
      say("worker-completion=unattributed");
    }
    return { strictOK, workerOK, details };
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
    mark(which + "-command-inputs");
    assert.equal(git(src, "rev-parse", "HEAD"), env.CANDIDATE);
    assert.equal(
      git(src, "hash-object", "tests/helpers/gateway-import-version.ts"),
      env.HELPER_BLOB,
    );
    assert.equal(fs.realpathSync(occ), occ);
    fs.accessSync(occ, fs.constants.X_OK);
    assert.ok(exec("go", ["version", "-m", occ]).includes("vcs.revision=" + env.CANDIDATE));
    const packageDir = join(root, "package"),
      pkg = json(join(packageDir, "package.json"));
    assert.equal(pkg.name, "openclaw");
    assert.equal(pkg.version, target);
    assert.equal(pkg.bin.openclaw, "openclaw.mjs");
    const selected = join(verifierPath.split(":")[0], "openclaw");
    assert.equal(fs.realpathSync(selected), join(packageDir, pkg.bin.openclaw));
    fs.accessSync(selected, fs.constants.X_OK);
    assert.equal(fs.realpathSync(file), file);
    console.log(
      "Shipping " + which + ": stock archive verified; candidate and verifier paths verified",
    );
    const digest = await hash(file);
    const assertCleanup = async () => {
      const a = JSON.parse(
        t.k("get", "jobs,pods", "-A", "-l", "openclaw.dev/version-check", "-o", "json"),
      );
      assert.deepEqual(a.items, []);
    };
    await assertCleanup();
    if (which === "refusals") {
      mark("refusal-owned-namespace");
      const label = "openclaw.dev/namespace=" + namespaceId;
      const listed = JSON.parse(t.k("get", "namespaces", "-l", label, "-o", "json")).items;
      assert.equal(listed.length, 1);
      const tenant = listed[0].metadata;
      assert.equal(tenant.labels["openclaw.dev/namespace"], namespaceId);
      assert.match(tenant.uid, /^[a-f0-9-]{36}$/);
      const ns = t.s.platformNamespace;
      const worker = () =>
        JSON.parse(t.k("get", "deployment", "openclaw-enterprise-worker", "-n", ns, "-o", "json"));
      const saved = worker();
      assert.match(saved.metadata.uid, /^[a-f0-9-]{36}$/);
      const helper = join(src, "tests/helpers/gateway-import-version.ts");
      const { verifyGatewayVersionRefusals } = await import(pathToFileURL(helper));
      assert.equal(typeof verifyGatewayVersionRefusals, "function");
      const policies = () =>
        JSON.parse(t.k("get", "networkpolicies", "-n", tenant.name, "-o", "json"))
          .items.map((p) => p.metadata.uid)
          .sort();
      const priorPolicies = policies();
      mark("shipping-refusals");
      const attestedWorkers = json(join(root, "binding.json")).workers;
      assert.equal(attestedWorkers.length, 1);
      const moduleControl = resolutionControl(t, attestedWorkers[0], worker);
      const finishTrace = observe(occ, t.prefix, (marker) => {
        console.log("Refusal diagnostic: " + marker);
        moduleControl.observe(marker);
      });
      let trace;
      try {
        await verifyGatewayVersionRefusals({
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
          kubectl: t.prefix,
          environment: { PATH: env.PATH, HOME: home },
          tenantNamespace: tenant.name,
          platformNamespace: ns,
        });
      } catch (e) {
        console.log("Refusal diagnostic: failure-kind=" + failureKind(e));
        throw e;
      } finally {
        trace = finishTrace();
        moduleControl.report();
        assert.equal(
          JSON.parse(t.k("get", "namespace", tenant.name, "-o", "json")).metadata.uid,
          tenant.uid,
        );
        const current = worker();
        assert.equal(current.metadata.uid, saved.metadata.uid);
        assert.equal(current.spec.replicas, 1);
        assert.equal(current.status.readyReplicas, 1);
        assert.deepEqual(policies(), priorPolicies);
        assert.deepEqual(await inventory(), before);
        await assertCleanup();
        assert.equal(await hash(file), digest);
        console.log(
          "Shipping refusals: worker restored; policy and inventories unchanged; measurement resources absent",
        );
      }
      // A successful helper run must also have the specific observations;
      // the negative CLI is expected to exit nonzero, not to succeed.
      for (const label of [
        "kubectl-worker-ready",
        "occ-original-completion",
        "kubectl-durable-readback",
        "kubectl-policy-delete",
        "kubectl-policy-wait",
      ])
        assert.equal(trace.get(label), "ok");
      assert.match(trace.get("occ-isolation-refusal") ?? "", /^exit-[1-9][0-9]{0,2}$/);
      console.log(
        "Shipping refusals: competing request refused without disclosing active identity; original request completed; isolation remedy and durable non-creation verified",
      );
      return;
    }
    mark(which + "-observation-start");
    const check = evidence(t, which);
    const helper = join(src, "tests/helpers/gateway-import-version.ts");
    try {
      mark(which + "-helper-import");
      const { verifyGatewayTargetVersion } = await import(pathToFileURL(helper));
      assert.equal(typeof verifyGatewayTargetVersion, "function");
      mark(which + "-helper-execute");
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
    } catch (error) {
      for (const marker of helperDiagnostics(error, helper))
        console.log("Shipping " + which + ": " + marker);
      check(); // Same strict evidence, even when the shipping CLI fails.
      try {
        assert.deepEqual(await inventory(), before);
        console.log("Shipping " + which + ": inventories=unchanged");
      } catch {
        console.log("Shipping " + which + ": inventories=unverified");
      }
      try {
        await assertCleanup();
        console.log("Shipping " + which + ": labelled-resources=absent-at-readback");
      } catch {
        console.log("Shipping " + which + ": cleanup=unverified");
      }
      throw error;
    }
    console.log("Shipping " + which + ": unchanged helper returned success");
    mark(which + "-job-identity");
    const observed = check();
    assert.ok(observed.details && observed.strictOK);
    mark(which + "-worker-receipt");
    assert.ok(observed.workerOK);
    await assertCleanup();
    assert.deepEqual(await inventory(), before);
    assert.equal(await hash(file), digest);
    console.log(
      which === "older"
        ? "Target version: 2026.12.6 refused against measured 2026.12.14; matching-image remedy verified"
        : "Target version: 2026.12.14 matched measured 2026.12.14",
    );
    console.log(
      "Target version: replay, conflict, extra-field refusal, denied and revoked synthetic caller, isolated measurement, cleanup and unchanged inventories verified",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}
