import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join, basename } from "node:path";
import { pathToFileURL } from "node:url";
import {
  env,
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
  imageInputs,
  inventoryBinding,
} from "./context.mjs";

const side = env.STOP_SIDE;
const say = (s) => console.log("Stop " + side + ": " + s);
const selector =
  "app.kubernetes.io/name=openclaw-enterprise,app.kubernetes.io/instance=openclaw-enterprise,app.kubernetes.io/component=worker";
const uuid = /^[a-f0-9-]{36}$/;
const agentId = /^agt_[a-zA-Z0-9_-]+$/,
  cfgId = /^cfg_[a-zA-Z0-9_-]+$/;
const versionId = /^ivc_[a-f0-9]{64}$/,
  reqId = /^req_[a-f0-9-]{36}$/;
const digest = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");

function readyWorker(t, binding) {
  const ns = t.s.platformNamespace,
    k = (...args) => JSON.parse(t.k("-n", ns, ...args, "-o", "json"));
  assert.equal(binding.workers.length, 1);
  const pin = binding.workers[0],
    d = k("get", "deployment", "openclaw-enterprise-worker");
  assert.equal(d.metadata.uid, pin.deploymentUid);
  assert.equal(d.metadata.labels["app.kubernetes.io/managed-by"], "Helm");
  assert.equal(d.metadata.annotations["meta.helm.sh/release-namespace"], ns);
  assert.equal(d.spec.replicas, 1);
  assert.equal(d.status.readyReplicas, 1);
  assert.equal(d.status.observedGeneration, d.metadata.generation);
  assert.equal(d.spec.template.spec.serviceAccountName, "openclaw-enterprise-worker");
  const rs = k("get", "rs", "-l", selector).items.filter((r) =>
    r.metadata.ownerReferences?.some((o) => o.controller && o.uid === d.metadata.uid),
  );
  const pods = k("get", "pods", "-l", selector).items.filter((p) => !p.metadata.deletionTimestamp);
  assert.equal(pods.length, 1);
  const p = pods[0],
    live = p.status.containerStatuses.find((x) => x.name === "worker");
  assert(
    rs.some((r) =>
      p.metadata.ownerReferences?.some(
        (o) => o.controller && o.kind === "ReplicaSet" && o.uid === r.metadata.uid,
      ),
    ),
  );
  assert.equal(p.spec.nodeName, t.node);
  assert(uuid.test(p.metadata.uid));
  assert(
    live.ready &&
      live.state.running &&
      p.spec.containers.find((x) => x.name === "worker").image === imageInputs().controller,
  );
  assert.equal(live.imageID, pin.imageId);
  return p.metadata.name;
}

// No credentials, keys, row identifiers or timestamps are returned. Require a unique completed
// pair for the helper's three precise bindings; compare PostgreSQL timestamps inside PostgreSQL.
const evidenceSQL = `WITH v AS (SELECT idempotency_key,namespace_id,state,created_at,completed_at,gateway_package_version
 FROM occ.controller_work WHERE namespace_id=$1 AND idempotency_key=$2 AND work_kind='gateway_version'),
 s AS (SELECT state,created_at,completed_at FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$3 AND work_kind='lifecycle' AND agent_target='stopped'),
 a AS (SELECT occurred_at FROM occ.audit_events WHERE namespace_id=$1 AND kind='mutation' AND action='reconcile' AND outcome='success' AND details->>'workId'=$2 AND details->>'reasonCode'='GATEWAY_VERSION_OBSERVATION_DEFERRED')
 SELECT (SELECT count(*)=1 FROM v) AND (SELECT count(*)=1 FROM s) AS unique_pair,
 EXISTS(SELECT FROM v,s WHERE v.state='succeeded' AND v.gateway_package_version=$4 AND s.state='succeeded' AND v.created_at<=s.created_at AND s.created_at<=s.completed_at AND s.created_at<=v.completed_at) AS completed,
 EXISTS(SELECT FROM a) AS deferred, EXISTS(SELECT FROM v,s WHERE v.completed_at<s.completed_at) AS version_first,
 EXISTS(SELECT FROM a,v,s WHERE a.occurred_at<=s.completed_at AND s.completed_at<v.completed_at) AS stop_between`;
function evidence(t, binding, ns, check, agent, target) {
  assert.equal(ns, binding.namespaceId);
  assert(versionId.test(check) && agentId.test(agent));
  assert.equal(target, "2026.12.14");
  const pod = readyWorker(t, binding);
  const code = `import{createRequire}from"node:module";import{resolve}from"node:path";let c;
try{const pg=createRequire(resolve("apps/controller/package.json"))("pg");c=new pg.Client({connectionString:process.env.OCC_DATABASE_URL,connectionTimeoutMillis:4000,statement_timeout:3000,query_timeout:5000});await c.connect();await c.query("BEGIN READ ONLY");const r=await c.query(${JSON.stringify(evidenceSQL)},process.argv.slice(1));await c.query("ROLLBACK");if(r.rowCount!==1)throw Error();process.stdout.write(JSON.stringify(r.rows[0]));}catch{process.exitCode=1}finally{await c?.end().catch(()=>{process.exitCode=1})}`;
  const row = JSON.parse(
    t.k(
      "-n",
      t.s.platformNamespace,
      "exec",
      "pod/" + pod,
      "-c",
      "worker",
      "--",
      "node",
      "--input-type=module",
      "-e",
      code,
      ns,
      check,
      agent,
      target,
    ),
  );
  assert.deepEqual(Object.keys(row).sort(), [
    "completed",
    "deferred",
    "stop_between",
    "unique_pair",
    "version_first",
  ]);
  assert(Object.values(row).every((x) => typeof x === "boolean"));
  return row;
}
export function orderOK(row, old) {
  return (
    row?.unique_pair === true &&
    row.completed === true &&
    (old
      ? row.version_first === true && !row.deferred && !row.stop_between
      : row.stop_between === true && row.deferred && !row.version_first)
  );
}
function httpStatus(n) {
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : "unknown";
}
export async function stopCase(mark) {
  const t = clusterTarget(),
    b = json(join(root, "binding.json")),
    { namespaceId: ns, inventory } = inventoryBinding(),
    target = b.targetVersion;
  assert.equal(ns, b.namespaceId);
  assert.equal(target, "2026.12.14");
  readyWorker(t, b);
  const original = await inventory(),
    label = "openclaw.dev/namespace=" + ns;
  const tenants = JSON.parse(t.k("get", "namespace", "-l", label, "-o", "json")).items;
  assert.equal(tenants.length, 1);
  const tenant = tenants[0].metadata;
  assert(uuid.test(tenant.uid) && tenant.labels["openclaw.dev/namespace"] === ns);
  const policies = () =>
    JSON.parse(t.k("-n", tenant.name, "get", "networkpolicies", "-o", "json"))
      .items.map((x) => x.metadata.uid)
      .sort();
  const policy = policies();
  const empty = () =>
    assert.deepEqual(
      JSON.parse(t.k("get", "jobs,pods", "-A", "-l", "openclaw.dev/version-check", "-o", "json"))
        .items,
      [],
    );
  empty();
  const home = fs.mkdtempSync(join(ram, "stop-")),
    scratch = fs.mkdtempSync(join(home, "scratch-")),
    source = fs.mkdtempSync(join(home, "stock-")),
    archive = join(home, "verified.tar.gz"),
    verifierPath = join(root, "bin") + ":" + env.PATH,
    stockPath = join(root, "bin/openclaw"),
    hp = join(root, "stop-helper.mts");
  let err;
  try {
    mark("stop-inputs");
    assert.equal(git(src, "rev-parse", "HEAD"), env.CANDIDATE);
    assert(exec("go", ["version", "-m", occ]).includes("vcs.revision=" + env.CANDIDATE));
    assert.equal(git(src, "hash-object", hp), env.HELPER_BLOB);
    assert.equal(fs.realpathSync(stockPath), join(root, "package/openclaw.mjs"));
    mark("stock-full-backup");
    const stock = (...a) =>
      exec(stockPath, a, {
        cwd: source,
        env: { HOME: source, OPENCLAW_HOME: source, PATH: verifierPath },
      });
    stock("setup", "--baseline");
    stock("backup", "create", "--verify", "--output", archive);
    fs.chmodSync(archive, 0o400);
    const v = JSON.parse(stock("backup", "verify", archive, "--json"));
    assert(v.ok && v.sqliteInventoryVerified && v.assetCount > 0 && v.runtimeVersion === target);
    const archiveHash = digest(archive);
    say("stock backup and shipping CLI verified");
    const { verifyGatewayVersionStopProgress } = await import(pathToFileURL(hp));
    assert.equal(typeof verifyGatewayVersionStopProgress, "function");
    let agent,
      config,
      check,
      request,
      cliOK = false,
      sqlRc,
      sqlToken,
      ev,
      invalid = false;
    const statuses = [],
      ops = [],
      base = "/namespaces/" + ns,
      http = channel("undici:request:headers"),
      ch = channel("child_process");
    function headers({ request: r, response }) {
      if (String(r.origin) !== url) return;
      const path = r.path,
        method = r.method;
      if (!path?.startsWith(base + "/")) return;
      const part = path.slice(base.length);
      let op;
      const m = /^\/agents\/(agt_[A-Za-z0-9_-]+)(\/stop)?$/.exec(part),
        n = /^\/configurations\/(cfg_[A-Za-z0-9_-]+)$/.exec(part);
      if (part === "/configurations" && method === "POST") op = "configuration-create";
      else if (part === "/agents" && method === "POST") op = "agent-create";
      else if (part === "/agents/import-version-checks" && method === "POST")
        op = "version-admission";
      else if (m && m[2] === "/stop" && method === "POST") {
        op = "stop-admission";
        if (agent && agent !== m[1]) invalid = true;
        agent = m[1];
      } else if (m && !m[2] && ["DELETE", "GET"].includes(method)) {
        op = method === "DELETE" ? "agent-delete" : "agent-cleanup";
        if (agent && agent !== m[1]) invalid = true;
        agent = m[1];
      } else if (n && method === "DELETE") {
        op = "configuration-delete";
        if (config && config !== n[1]) invalid = true;
        config = n[1];
      } else {
        invalid = true;
        return;
      }
      const status = httpStatus(response.statusCode);
      statuses.push([op, status]);
      if (statuses.length > 512) invalid = true;
      if (op !== "agent-cleanup" || status !== 200) say("http=" + op + " status=" + status);
    }
    function child({ process: p }) {
      p.once("spawn", () => {
        const a = p.spawnargs.slice(1);
        if (p.spawnfile === occ && a.includes("--check-target-version")) {
          const id = a.at(-1);
          if (!reqId.test(id) || request) {
            invalid = true;
            return;
          }
          request = id;
          const expected = [
            "--namespace",
            ns,
            "--url",
            url,
            "--timeout-seconds",
            "240",
            "-o",
            "json",
            "agent",
            "import",
            "--check-target-version",
            "--archive",
            archive,
            "--version-request-id",
            id,
          ];
          if (a.length !== expected.length || !a.every((x, i) => x === expected[i])) {
            invalid = true;
            return;
          }
          let bytes = "",
            stderr = "",
            over = false;
          p.stderr?.on("data", (part) => {
            if (stderr.length < 8192) stderr = (stderr + part.toString()).slice(0, 8192);
          });
          p.stdout?.on("data", (part) => {
            if (!over) {
              bytes += part.toString();
              if (bytes.length > 8192) {
                over = true;
                bytes = "";
              }
            }
          });
          p.once("close", (rc, sig) => {
            try {
              if (sig || rc !== 0 || over) throw Error();
              const payload = JSON.parse(bytes);
              assert(versionId.test(payload.checkId));
              check = payload.checkId;
              assert.deepEqual(payload, {
                checkId: check,
                requestId: id,
                namespaceId: ns,
                backupRuntimeVersion: target,
                targetRuntimeVersion: target,
                versionMatch: true,
                archiveVerified: true,
                imported: false,
              });
              cliOK = true;
              say("shipping CLI matched request, check, namespace, versions and imported=false");
            } catch {
              const category = /the worker could not verify/.test(stderr)
                ? "worker-terminal"
                : /could not verify the backup/.test(stderr)
                  ? "archive-verifier"
                  : /version check wait ended/.test(stderr)
                    ? "wait-timeout"
                    : /invalid or expired/.test(stderr)
                      ? "request-expired"
                      : rc === 0
                        ? "report-shape"
                        : "unclassified";
              say("cli-payload=unverified category=" + category);
            } finally {
              bytes = "";
              stderr = "";
            }
          });
        }
        if (p.spawnfile !== "kubectl" || !t.prefix.every((x, i) => a[i] === x)) return;
        const k = a.slice(t.prefix.length),
          nsArg = t.s.platformNamespace;
        const op =
          k[0] === "patch"
            ? ops.includes("pause")
              ? "resume"
              : "pause"
            : k[0] === "rollout"
              ? "ready"
              : undefined;
        if (op)
          p.once("close", (rc, sig) => {
            if (!sig && rc === 0) ops.push(op);
          });
        if (k[0] !== "exec") return;
        const exact = [
          "exec",
          "-n",
          nsArg,
          "deployment/openclaw-enterprise-worker",
          "-c",
          "worker",
          "--",
          "node",
          "--input-type=module",
          "-e",
        ];
        if (
          !exact.every((x, i) => k[i] === x) ||
          k.length !== 14 ||
          !k[10].includes("a.occurred_at<=s.completed_at AND s.completed_at<v.completed_at") ||
          k[11] !== ns ||
          k[12] !== check ||
          k[13] !== agent
        ) {
          invalid = true;
          return;
        }
        let response = "";
        p.stdout?.on("data", (part) => {
          if (response.length < 16) response = (response + part.toString()).slice(0, 16);
        });
        p.once("close", (rc, sig) => {
          sqlRc = sig ? "signal" : rc;
          sqlToken = response === "progress";
          say(
            "helper-order-query=" +
              (sqlRc === 0 && sqlToken
                ? "progress"
                : sqlRc === 2 && !response
                  ? "not-observed"
                  : "unverified"),
          );
          // Read before the helper deletes its owned draft. This is not a substitute for the
          // helper's candidate assertion, nor is the baseline's exit code proof of an order.
          try {
            ev = evidence(t, b, ns, check, agent, target);
            say(
              "db unique-pair=" +
                ev.unique_pair +
                " both-completed=" +
                ev.completed +
                " observation-deferred=" +
                ev.deferred +
                " version-before-stop=" +
                ev.version_first +
                " defer-stop-settlement=" +
                ev.stop_between,
            );
          } catch {
            say("db-order=unverified");
          }
        });
      });
    }
    mark("unchanged-stop-helper");
    http.subscribe(headers);
    ch.subscribe(child);
    try {
      await verifyGatewayVersionStopProgress({
        occ,
        root: home,
        relativeTmpdir: basename(scratch),
        archive,
        namespaceId: ns,
        url,
        keyPath: key,
        verifierPath,
        sourceVersion: v.runtimeVersion,
        targetVersion: target,
        inventory,
        assertCleanup: async () => empty(),
        kubectl: t.prefix,
        environment: { HOME: home, PATH: env.PATH },
        tenantNamespace: tenant.name,
        platformNamespace: t.s.platformNamespace,
      });
    } catch (e) {
      err = e;
      const frame = /stop-helper\.mts:(\d{1,4}):\d+/.exec(String(e.stack ?? ""));
      if (frame) say("helper-line=" + Number(frame[1]));
      const kind =
        e.code === "ERR_ASSERTION"
          ? "assertion"
          : e.killed
            ? "timeout"
            : Number.isInteger(e.code)
              ? "child-exit"
              : "unclassified";
      say("helper-failure=" + kind);
    } finally {
      ch.unsubscribe(child);
      http.unsubscribe(headers);
    }
    mark("stop-cleanup-readback");
    assert.equal(
      JSON.parse(t.k("get", "namespace", tenant.name, "-o", "json")).metadata.uid,
      tenant.uid,
    );
    readyWorker(t, b);
    assert.deepEqual(policies(), policy);
    assert.deepEqual(await inventory(), original);
    empty();
    assert.equal(digest(archive), archiveHash);
    assert.deepEqual(fs.readdirSync(scratch), []);
    const status = (name, code) => statuses.some(([op, s]) => op === name && s === code);
    const ownKey = json(key).data.key;
    for (const [id, path, format] of [
      [agent, "agents", agentId],
      [config, "configurations", cfgId],
    ]) {
      if (id) {
        assert(format.test(id));
        const response = await fetch(url + base + "/" + path + "/" + id, {
          headers: { "x-api-key": ownKey },
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        });
        await response.body?.cancel();
        assert.equal(response.status, 404);
      }
    }
    say(
      "one attested worker restored; policies and inventories unchanged; measurement resources absent",
    );
    mark("stop-admission-verdict");
    assert(!invalid && agent && config && cliOK && ops.join(",") === "pause,resume,ready");
    assert(
      status("configuration-create", 201) &&
        status("agent-create", 201) &&
        status("stop-admission", 202) &&
        status("version-admission", 202) &&
        status("version-admission", 409) &&
        status("agent-delete", 202) &&
        status("agent-cleanup", 404) &&
        status("configuration-delete", 204),
    );
    say("ordinary Stop admitted and owned draft Agent and Configuration absent");
    mark("durable-order-verdict");
    const old = side === "baseline";
    assert(orderOK(ev, old));
    if (old) {
      assert(err && err.code === 2 && !err.killed && !err.signal && sqlRc === 2 && !sqlToken);
      say("baseline version settlement before Stop; no observation defer");
    } else {
      assert(!err && sqlRc === 0 && sqlToken);
      say("candidate observation defer <= Stop completion < version settlement");
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}
