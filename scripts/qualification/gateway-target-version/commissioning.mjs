import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  env,
  checkout,
  root,
  ram,
  src,
  occ,
  key,
  url,
  git,
  exec,
  json,
  clusterTarget,
  inventoryBinding,
  imageInputs,
} from "./context.mjs";

const say = (m) => console.log("Commissioning: " + m);
const rv = (v) => {
  assert(typeof v === "string" && /^[1-9][0-9]{0,25}$/.test(v));
  return BigInt(v);
};
const uid = (v) => {
  assert(typeof v === "string" && /^[a-f0-9-]{36}$/.test(v));
  return v;
};

// Both watches are unfiltered and scoped to the attested, exclusively owned tenant.
// Start no admission until both initial-state end bookmarks are received. No relist/resume
// after disconnect. An after-settlement consistent list fences each stream individually.
function tenantWatch(t, tenant, kind) {
  assert(["jobs", "pods"].includes(kind));
  assert(/^[a-z0-9-]{1,63}$/.test(tenant));
  const api =
    (kind === "jobs" ? "/apis/batch/v1" : "/api/v1") + "/namespaces/" + tenant + "/" + kind;
  const list = () => {
    const l = JSON.parse(t.k("get", "--raw", api));
    assert.equal(l.kind, kind === "jobs" ? "JobList" : "PodList");
    assert(Array.isArray(l.items) && !l.metadata.continue);
    const ids = l.items
      .map((x) => {
        assert.equal(x.metadata.namespace, tenant);
        assert(!Object.hasOwn(x.metadata.labels ?? {}, "openclaw.dev/version-check"));
        return uid(x.metadata.uid);
      })
      .sort();
    assert.equal(new Set(ids).size, ids.length);
    return { ids, rv: rv(l.metadata.resourceVersion) };
  };
  const initial = list(),
    seeded = new Set();
  let high = 0n,
    ready = false,
    stopped = false,
    ended = false,
    broken = false,
    added = 0,
    tail = "",
    fault = "watch-timeout";
  const path =
    api +
    "?watch=true&sendInitialEvents=true&resourceVersionMatch=NotOlderThan&allowWatchBookmarks=true&timeoutSeconds=360&resourceVersion=" +
    initial.rv;
  const prefix = t.prefix.map((x) =>
    x.startsWith("--request-timeout=") ? "--request-timeout=370s" : x,
  );
  const p = spawn("kubectl", [...prefix, "get", "--raw", path], {
    env: { PATH: env.PATH, HOME: root },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const closing = new Promise((resolve) => {
    p.once("error", () => {
      fault = "watch-start";
      broken = true;
      ended = true;
      resolve();
    });
    p.once("close", () => {
      ended = true;
      if (!stopped) {
        fault = "watch-closed";
        broken = true;
      }
      resolve();
    });
  });
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (chunk) => {
    try {
      if (broken) return;
      tail += chunk;
      assert(tail.length <= 2 << 20);
      const lines = tail.split("\n");
      tail = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const x = JSON.parse(line);
        if (x.type === "ERROR") {
          fault = x.object?.code === 410 ? "watch-compacted" : "watch-api-error";
          throw Error();
        }
        assert(["BOOKMARK", "ADDED", "MODIFIED", "DELETED"].includes(x.type));
        const md = x.object.metadata,
          version = rv(md.resourceVersion);
        if (x.type === "BOOKMARK") {
          if (!ready) {
            assert.equal(md.annotations?.["k8s.io/initial-events-end"], "true");
            assert.deepEqual([...seeded].sort(), initial.ids);
            assert(version >= initial.rv);
            ready = true;
          }
          assert(version >= high);
          high = version;
          continue;
        }
        assert.equal(md.namespace, tenant);
        const id = uid(md.uid);
        assert(!Object.hasOwn(md.labels ?? {}, "openclaw.dev/version-check"));
        if (!ready) {
          assert.equal(x.type, "ADDED");
          assert(!seeded.has(id));
          seeded.add(id);
          continue;
        }
        assert(version >= high);
        high = version;
        if (x.type === "ADDED") {
          added++;
          fault = "new-resource";
        }
        assert(x.type === "MODIFIED" && seeded.has(id)); // fail even on unexpected unlabelled churn
      }
    } catch {
      broken = true;
    }
  });
  const until = async (pred, ms) => {
    const end = Date.now() + ms;
    while (!pred()) {
      assert(!broken && !ended && Date.now() < end);
      await delay(100);
    }
    assert(!broken && !ended);
  };
  return {
    async arm() {
      try {
        await until(() => ready, 45000);
      } catch {
        say(kind + " watch failure=" + fault);
        throw Error();
      }
      say(kind + " watch armed before admission");
    },
    async fence() {
      const end = list();
      assert.deepEqual(end.ids, initial.ids);
      try {
        await until(() => high >= end.rv, 130000);
      } catch {
        say(kind + " watch failure=" + fault);
        throw Error();
      }
      assert.equal(added, 0);
      say(kind + " watch continuous through settlement; new objects=0");
    },
    async close() {
      stopped = true;
      if (!ended) p.kill("SIGTERM");
      await closing;
    },
  };
}
function workerAndPolicy(t, b, tenant) {
  const ns = t.s.platformNamespace,
    k = (...a) => JSON.parse(t.k(...a, "-o", "json"));
  const d = k("-n", ns, "get", "deployment", "openclaw-enterprise-worker");
  assert.equal(b.workers.length, 1);
  const pin = b.workers[0];
  assert.equal(d.metadata.uid, pin.deploymentUid);
  assert.equal(d.spec.replicas, 1);
  assert.equal(d.status.readyReplicas, 1);
  assert.equal(d.status.observedGeneration, d.metadata.generation);
  const pod = k("-n", ns, "get", "pod", pin.pod);
  assert.equal(pod.metadata.uid, pin.podUid);
  assert.equal(pod.spec.nodeName, t.node);
  assert(pod.metadata.ownerReferences.some((o) => o.controller && o.uid === pin.rsUid));
  const st = pod.status.containerStatuses.find((s) => s.name === "worker");
  assert(
    st.ready &&
      st.state.running &&
      st.containerID === pin.containerId &&
      st.imageID === pin.imageId,
  );
  assert.equal(
    pod.spec.containers.find((x) => x.name === "worker").image,
    imageInputs().controller,
  );
  return k("-n", tenant, "get", "networkpolicy")
    .items.map((x) => [x.metadata.uid, x.metadata.generation, x.metadata.labels ?? {}, x.spec])
    .sort((a, b) => a[0].localeCompare(b[0]));
}
function helperTrace(t, ns) {
  const data = {
    cli: [],
    ids: new Set(),
    post: [],
    get: [],
    checks: new Set(),
    sql: false,
    invalid: false,
  };
  const net = channel("undici:request:headers"),
    children = channel("child_process"),
    base = "/namespaces/" + ns + "/agents/import-version-checks";
  const http = ({ request: r, response }) => {
    if (String(r.origin) !== url) {
      data.invalid = true;
      return;
    }
    const n = response.statusCode;
    if (r.path === base && r.method === "POST") data.post.push(n);
    else if (
      r.method === "GET" &&
      r.path.startsWith(base + "/") &&
      /^ivc_[a-f0-9]{64}$/.test(r.path.slice(base.length + 1))
    ) {
      data.get.push(n);
      data.checks.add(r.path.slice(base.length + 1));
    } else data.invalid = true;
  };
  const child = ({ process: p }) =>
    p.once("spawn", () => {
      const a = p.spawnargs.slice(1);
      if (p.spawnfile === occ) {
        const id = a.at(-1);
        if (
          !/^req_[a-f0-9-]{36}$/.test(id) ||
          !a.includes("--check-target-version") ||
          !a.includes(ns) ||
          !a.includes(url)
        ) {
          data.invalid = true;
          return;
        }
        data.ids.add(id);
        p.once("close", (rc, sig) => data.cli.push(!sig && Number.isInteger(rc) && rc > 0));
      } else if (p.spawnfile === "kubectl" && t.prefix.every((v, i) => a[i] === v)) {
        const args = a.slice(t.prefix.length);
        if (args[0] === "exec") {
          if (
            args.length !== 14 ||
            args[1] !== "-n" ||
            args[2] !== t.s.platformNamespace ||
            args[3] !== "deployment/openclaw-enterprise-worker" ||
            args[5] !== "worker" ||
            !args[10]?.includes("GATEWAY_VERSION_COMMISSIONING_REQUIRED") ||
            args[11] !== ns ||
            new Set(args.slice(12)).size !== 2 ||
            !args.slice(12).every((x) => data.checks.has(x))
          ) {
            data.invalid = true;
            return;
          }
          let out = "";
          p.stdout.on("data", (b) => {
            if (out.length < 32) out = (out + b.toString()).slice(0, 32);
          });
          p.once("close", (rc, sig) => {
            data.sql = rc === 0 && !sig && out === "not-dispatched";
          });
        } else if (args[0] !== "get" && !(args[0] === "-n" && args[2] === "get"))
          data.invalid = true;
      } else data.invalid = true;
    });
  net.subscribe(http);
  children.subscribe(child);
  return {
    data,
    close() {
      children.unsubscribe(child);
      net.unsubscribe(http);
    },
  };
}
export async function commissioningCase(mark) {
  const t = clusterTarget(),
    b = json(join(root, "binding.json")),
    { namespaceId, inventory } = inventoryBinding();
  assert.equal(b.namespaceId, namespaceId);
  assert.equal(b.targetVersion, "2026.12.14");
  const tenant = JSON.parse(
    t.k("get", "namespace", "-l", "openclaw.dev/namespace=" + namespaceId, "-o", "json"),
  ).items;
  assert.equal(tenant.length, 1);
  const meta = tenant[0].metadata;
  uid(meta.uid);
  assert.equal(meta.labels["openclaw.dev/namespace"], namespaceId);
  const before = await inventory(),
    policy = workerAndPolicy(t, b, meta.name);
  const assertCleanup = async () =>
    assert.deepEqual(
      JSON.parse(t.k("get", "jobs,pods", "-A", "-l", "openclaw.dev/version-check", "-o", "json"))
        .items,
      [],
    );
  const home = fs.mkdtempSync(join(ram, "commissioning-")),
    scratch = fs.mkdtempSync(join(home, "occ-tmp-")),
    stock = fs.mkdtempSync(join(home, "stock-")),
    archive = join(home, "backup.tar.gz");
  const vp = join(root, "bin") + ":" + env.PATH,
    verifier = join(root, "bin/openclaw");
  const hash = () => createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  const watches = [];
  let trace, hashBefore;
  try {
    mark("verified-backup");
    assert.equal(git(src, "rev-parse", "HEAD"), env.CANDIDATE);
    assert.equal(
      git(src, "hash-object", "tests/helpers/gateway-import-version.ts"),
      env.HELPER_BLOB,
    );
    assert.equal(fs.realpathSync(verifier), join(root, "package/openclaw.mjs"));
    assert(exec("go", ["version", "-m", occ]).includes("vcs.revision=" + env.CANDIDATE));
    const run = (...a) =>
      exec(verifier, a, { cwd: stock, env: { HOME: stock, OPENCLAW_HOME: stock, PATH: vp } });
    run("setup", "--baseline");
    run("backup", "create", "--verify", "--output", archive);
    fs.chmodSync(archive, 0o400);
    const verified = JSON.parse(run("backup", "verify", archive, "--json"));
    assert(
      verified.ok &&
        verified.sqliteInventoryVerified &&
        verified.assetCount > 0 &&
        verified.runtimeVersion === b.targetVersion,
    );
    hashBefore = hash();
    say("stock full backup and shipping CLI verified");
    mark("ordinary-check");
    const report = spawnSync(
      occ,
      [
        "--namespace",
        namespaceId,
        "--url",
        url,
        "agent",
        "import",
        "--check",
        "--archive",
        archive,
        "-o",
        "json",
      ],
      {
        cwd: home,
        env: { PATH: vp, HOME: home, OCC_SERVICE_KEY_FILE: key, TMPDIR: basename(scratch) },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 75000,
        maxBuffer: 1 << 20,
      },
    );
    assert(!report.error && !report.signal && report.status === 0 && report.stderr === "");
    assert.deepEqual(JSON.parse(report.stdout), {
      namespaceId,
      backupRuntimeVersion: b.targetVersion,
      archiveVerified: true,
      dedicatedOpenClaw: true,
      versionMatch: "unchecked",
      imported: false,
    });
    assert.deepEqual(fs.readdirSync(scratch), []);
    say("ordinary check archiveVerified=true versionMatch=unchecked imported=false");
    mark("bind-watches");
    for (const kind of ["jobs", "pods"]) watches.push(tenantWatch(t, meta.name, kind));
    await Promise.all(watches.map((w) => w.arm()));
    mark("candidate-refusal");
    const { verifyUncommissionedGatewayVersion } = await import(
      pathToFileURL(join(src, "tests/helpers/gateway-import-version.ts"))
    );
    assert.equal(typeof verifyUncommissionedGatewayVersion, "function");
    trace = helperTrace(t, namespaceId);
    try {
      await verifyUncommissionedGatewayVersion({
        occ,
        root: home,
        relativeTmpdir: basename(scratch),
        archive,
        namespaceId,
        url,
        keyPath: key,
        verifierPath: vp,
        sourceVersion: verified.runtimeVersion,
        targetVersion: b.targetVersion,
        inventory,
        assertCleanup,
        kubectl: t.prefix,
        environment: { PATH: env.PATH, HOME: home },
        tenantNamespace: meta.name,
        platformNamespace: t.s.platformNamespace,
      });
    } catch (error) {
      const frame = /gateway-import-version\.ts:([1-9]\d{0,3}):\d+/.exec(String(error.stack ?? ""));
      if (frame) say("helper-line=" + Number(frame[1]));
      throw error;
    } finally {
      trace.close();
    }
    const v = trace.data;
    assert(!v.invalid && v.sql && v.ids.size === 2 && v.checks.size === 2);
    assert.deepEqual(v.cli, [true, true]);
    assert.deepEqual(v.post, [202, 202]);
    assert.deepEqual(v.get, [200, 200]);
    say(
      "two distinct requests refused for commissioning; exact POST replays=202 GETs=200; second slot not busy",
    );
    say(
      "restricted SQL: both permanent refusals, non-creation resolved; no start, placement, UID, continuation or measured version",
    );
    mark("watch-end-fence");
    await Promise.all(watches.map((w) => w.fence()));
  } finally {
    await Promise.all(watches.map((w) => w.close()));
    try {
      assert.equal(
        JSON.parse(t.k("get", "namespace", meta.name, "-o", "json")).metadata.uid,
        meta.uid,
      );
      assert.deepEqual(workerAndPolicy(t, b, meta.name), policy);
      assert.deepEqual(await inventory(), before);
      await assertCleanup();
      if (hashBefore) assert.equal(hash(), hashBefore);
      assert.deepEqual(fs.readdirSync(scratch), []);
      say(
        "worker and tenant identities, policies and inventories unchanged; labelled resources absent",
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
}
export function offlineRemedies(mark) {
  const parent = "f338a9dec1bb5337578d6000b2323a3f646e53a7",
    base = join(root, "remedy-parent"),
    path = "internal/occcli/agent_import_test.go";
  const args = [
    "test",
    "./internal/occcli",
    "-run",
    "^TestGatewayVersionTerminalRemedies$",
    "-count=1",
  ];
  mark("offline-remedy-input");
  assert.equal(git(src, "rev-parse", "HEAD^"), parent);
  assert.equal(git(src, "hash-object", path), "c1db8a7c5ec404cd40c55d0f8e9b939616c19856");
  git(checkout, "worktree", "add", "--quiet", "--detach", base, parent);
  try {
    git(base, "restore", "--source", env.CANDIDATE, "--worktree", "--", path);
    assert.equal(git(base, "diff", "--name-only"), path);
    assert.equal(git(base, "hash-object", path), git(src, "hash-object", path));
    for (const [dir, old] of [
      [base, true],
      [src, false],
    ]) {
      mark(old ? "offline-remedy-parent" : "offline-remedy-candidate");
      const r = spawnSync("go", args, {
        cwd: dir,
        env: {
          PATH: env.PATH,
          HOME: env.HOME,
          GOCACHE: env.GOCACHE ?? exec("go", ["env", "GOCACHE"]).trim(),
          GOMODCACHE: exec("go", ["env", "GOMODCACHE"]).trim(),
          GOPROXY: "off",
          GOTOOLCHAIN: "local",
          GOFLAGS: "-v -mod=readonly",
        },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 90000,
        maxBuffer: 4 << 20,
      });
      const lines = (r.stdout ?? "").split(/\r?\n/),
        n = "TestGatewayVersionTerminalRemedies";
      assert(!r.error && !r.signal && r.status === Number(old));
      assert.equal(lines.filter((l) => l === "=== RUN   " + n).length, 1);
      assert.equal(lines.filter((l) => /^=== RUN|--- (?:PASS|FAIL|SKIP):/.test(l)).length, 2);
      assert(lines.some((l) => l.startsWith("--- " + (old ? "FAIL" : "PASS") + ": " + n + " (")));
      const bad = lines.filter((l) => l.includes("unexpected terminal remedy for"));
      assert.equal(bad.length, Number(old));
      if (old)
        assert(
          bad[0].includes('unexpected terminal remedy for "commissioning":') &&
            bad[0].includes("Inspect the worker's version-check outcome"),
        );
      say(
        old
          ? "offline parent wrong commissioning remedy only; exit=1 skipped=0"
          : "offline candidate all four terminal remedies passed; exit=0 skipped=0",
      );
    }
  } finally {
    git(base, "restore", "--worktree", "--", path);
    git(checkout, "worktree", "remove", base);
  }
}
