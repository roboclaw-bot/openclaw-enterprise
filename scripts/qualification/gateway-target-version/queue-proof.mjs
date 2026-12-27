import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID, randomBytes } from "node:crypto";
import { readFile, writeFile, mkdtemp, mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startPod, cleanup } from "../gateway-catalog/pod.mjs";

const prior = "002ce9c5c047b2162553dc1421469d49095c2b54",
  candidate = "169d6af58a90b80eb23f62b03dbdacac6699d905";
const src = process.env.CATALOG_SRC,
  queueFile = "packages/occ/src/state/postgres-work-queue.ts",
  test = "tests/integration/postgres-migration-compatibility.test.mjs";
let stage = "entry";
const mark = (s) => {
    stage = s;
    console.log("Queue: stage=" + s);
  },
  say = (s) => console.log("Queue: " + s);
const git = (...args) =>
  execFileSync("git", ["-C", src, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const hash = (b) => createHash("sha256").update(b).digest("hex");
const readJson = async (f) => JSON.parse(await readFile(f, "utf8"));
const methods = [
  "enqueue",
  "claim",
  "complete",
  "findWork",
  "startGatewayVersion",
  "recordGatewayVersionCreation",
  "retry",
];
async function pinnedQueue(rev, tree, blob) {
  assert.equal(git("rev-parse", "HEAD"), rev);
  assert.equal(git("rev-parse", "HEAD^{tree}"), tree);
  assert.equal(git("hash-object", queueFile), blob);
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  const u = pathToFileURL(join(src, queueFile));
  u.searchParams.set("qualified-revision", rev);
  const { PostgresWorkQueue: Q } = await import(u);
  assert.equal(typeof Q, "function");
  for (const name of methods) assert.equal(typeof Q.prototype[name], "function");
  return Q;
}
export function stockModule(file) {
  const names = [
    "installCanonicalPrefix",
    "historyReceipts",
    "canonicalData",
    "upgradedCanonicalData",
  ];
  const body = names
    .map((name) => {
      const matches = [...file.matchAll(new RegExp("^(?:async )?function " + name + "\\(", "gm"))];
      assert.equal(matches.length, 1);
      const a = matches[0].index,
        b = file.indexOf("\n}", a);
      assert.ok(b > a);
      return file.slice(a, b + 2);
    })
    .join("\n\n");
  return (
    "export function stock({assert,readFile,writeFile,mkdtemp,mkdir,rm,tmpdir,join,drizzle,migrate,migrationsDirectory}){\n" +
    body +
    "\nreturn {" +
    names.join(",") +
    "};\n}"
  );
}
const defaults = {
  backup_version: null,
  gateway_image_digest: null,
  gateway_package_version: null,
  gateway_version_started: false,
  gateway_creation_resolved: false,
  gateway_creation_receipt: null,
};
async function main() {
  mark("inputs");
  assert.equal(process.versions.node, "24.22.1");
  assert.equal(git("rev-parse", candidate + "^"), "8d4508c4f6e0070db3e3755907009df54e537d4f");
  assert.equal(git("rev-parse", candidate + "^^"), prior);
  assert.deepEqual(
    git("diff", "--name-only", prior, candidate).split("\n").sort(),
    ["docs/flows/gateway-import.md", queueFile, test].sort(),
  );
  const dep = createRequire(join(src, "packages/occ/package.json"));
  const pg = dep("pg"),
    { drizzle } = dep("drizzle-orm/node-postgres"),
    { migrate } = dep("drizzle-orm/node-postgres/migrator");
  assert.equal(git("hash-object", "pnpm-lock.yaml"), "baa8b43f4e8c44d18b6cd7cc515744c9198e0933");
  mark("baseline-module");
  const Before = await pinnedQueue(
    prior,
    "8696f1381dbe90e90f7a5074b2844f91e1f2d716",
    "557cc97732ebfa038044425786d2a29b5e315541",
  );
  git("switch", "--quiet", "--detach", candidate);
  mark("candidate-module");
  const After = await pinnedQueue(
    candidate,
    "fc2413948cdec4e9bc66e4e8aa842637e034aed5",
    "5f2c99ed231b2f7beff5795f6ccbc37890599a7d",
  );
  assert.notEqual(Before, After);
  assert.equal(git("hash-object", test), "8d9891e4c0927917e6a6157ca2fdd9f48f074e28");
  assert.equal(git("rev-parse", "HEAD:migrations"), "c1f7d47476f50fdfcaca6fbb3db159aa3910a35f");
  const file = await readFile(join(src, test), "utf8"),
    migrationsDirectory = join(src, "migrations");
  const j = await readJson(join(migrationsDirectory, "meta/_journal.json")),
    manifest = await readJson(join(migrationsDirectory, "meta/_canonical-history.json"));
  assert.equal(j.entries.length, 164);
  assert.equal(j.entries[162].tag, "0165_repository_metadata_reads");
  assert.equal(j.entries[163].tag, "0166_gateway_version_checks");
  assert.deepEqual(
    j.entries,
    manifest.entries.map(({ sha256, ...rest }) => rest),
  );
  for (const e of manifest.entries)
    assert.equal(hash(await readFile(join(migrationsDirectory, e.tag + ".sql"))), e.sha256);
  const stock = (
    await import("data:text/javascript;base64," + Buffer.from(stockModule(file)).toString("base64"))
  ).stock({
    assert,
    readFile,
    writeFile,
    mkdtemp,
    mkdir,
    rm,
    tmpdir,
    join,
    drizzle,
    migrate,
    migrationsDirectory,
  });
  for (const f of Object.values(stock)) assert.ok(file.includes(f.toString()));
  const { migrationCatalog, catalogDigest } = await import(
    pathToFileURL(join(src, "scripts/migration-catalog.ts"))
  );
  const f = await startPod(pg, await readFile(join(migrationsDirectory, "init-local.sql")), mark);
  const dbName = "openclaw_queue_" + randomBytes(8).toString("hex"),
    clients = [];
  async function client(address, role) {
    const u = new URL(address);
    assert.equal(u.hostname, "127.0.0.1");
    assert.equal(u.port, String(f.port));
    u.pathname = "/" + dbName;
    assert.equal(u.username, role);
    const c = new pg.Client({ connectionString: u.toString(), connectionTimeoutMillis: 5000 });
    await c.connect();
    clients.push(c);
    assert.deepEqual(
      (
        await c.query(
          "select current_user,session_user,current_database() db,current_setting('cluster_name') owner",
        )
      ).rows,
      [{ current_user: role, session_user: role, db: dbName, owner: f.serverUid }],
    );
    return c;
  }
  const failures = [];
  let made = false;
  try {
    mark("fixture-database");
    assert.equal(
      (await f.admin.query("SHOW server_version_num")).rows[0].server_version_num,
      "180006",
    );
    const flags = (
      await f.admin.query(
        "SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls FROM pg_roles WHERE rolname IN ('occ_migrator','occ_app') ORDER BY rolname",
      )
    ).rows;
    assert.deepEqual(
      flags.map((r) => r.rolname),
      ["occ_app", "occ_migrator"],
    );
    assert.ok(
      flags.every(
        (r) =>
          r.rolcanlogin && !r.rolsuper && !r.rolcreatedb && !r.rolcreaterole && !r.rolbypassrls,
      ),
    );
    await f.admin.query("CREATE DATABASE " + dbName);
    made = true;
    const admin = await client(f.adminUrl, "postgres");
    await admin.query(
      "GRANT CREATE ON DATABASE " +
        dbName +
        " TO occ_migrator; REVOKE CREATE ON SCHEMA public FROM PUBLIC; CREATE SCHEMA occ AUTHORIZATION occ_migrator; CREATE SCHEMA drizzle AUTHORIZATION occ_migrator;",
    );
    const db = {
      migrator: await client(f.migrationUrl, "occ_migrator"),
      app: await client(f.applicationUrl, "occ_app"),
    };
    const ledger = async (length) =>
      assert.deepEqual(
        (await stock.historyReceipts(db.migrator)).map((r) => [r.hash, Number(r.created_at)]),
        manifest.entries.slice(0, length).map((r) => [r.sha256, r.when]),
      );
    mark("drizzle-prefix");
    await stock.installCanonicalPrefix(db, 163);
    await ledger(163);
    assert.equal(
      catalogDigest(await migrationCatalog(db.migrator)),
      manifest.catalogs.preGatewayVersionChecks,
    );
    say("PostgreSQL 18.6; isolated bootstrap roles and 163 canonical receipts verified");
    const ns = "ns_" + randomUUID(),
      actor = "migration-fixture";
    await db.app.query(
      "INSERT INTO occ.installation(id,name,created_at) VALUES($1,'Migration fixture',now())",
      ["ins_" + randomUUID()],
    );
    await db.app.query(
      "INSERT INTO occ.namespaces(id,name,status,created_at) VALUES($1,$2,'ready',now())",
      [ns, "migration-" + randomUUID()],
    );
    const input = {
      idempotencyKey: "namespace:" + ns + ":ensure:ready",
      actorId: actor,
      namespaceId: ns,
      namespaceTarget: "ready",
    };
    const row = async () => {
      const r = (
        await db.app.query(
          "SELECT to_jsonb(w) AS value FROM occ.controller_work w WHERE idempotency_key=$1",
          [input.idempotencyKey],
        )
      ).rows;
      assert.equal(r.length, 1);
      return r[0].value;
    };
    mark("baseline-enqueue");
    await db.app.query("BEGIN");
    try {
      await assert.rejects(
        new Before(db.app).enqueue(input),
        (e) =>
          e?.code === "42703" &&
          (e.column === "backup_version" ||
            /\bcolumn "backup_version" (?:of relation "controller_work" )?does not exist\b/.test(
              e.message,
            )),
      );
      say("baseline enqueue refused missing backup_version; SQLSTATE=42703");
    } catch {
      failures.push("baseline-enqueue");
      say("baseline expected refusal not verified");
    } finally {
      await db.app.query("ROLLBACK");
    }
    assert.equal(
      (await db.app.query("SELECT count(*)::int n FROM occ.controller_work")).rows[0].n,
      0,
    );
    mark("ordinary-enqueue");
    const queue = new After(db.app, { maxAttempts: 1 });
    const newRow = await queue.enqueue(input);
    assert.equal(newRow.state, "queued");
    assert.equal(newRow.attemptCount, 0);
    assert.equal(newRow.namespaceId, ns);
    const queued = await row();
    const duplicate = await queue.enqueue(input);
    assert.deepEqual(duplicate, newRow);
    assert.deepEqual(await row(), queued);
    const found = await queue.findWork(input.idempotencyKey);
    assert.equal(found.idempotencyKey, newRow.idempotencyKey);
    assert.equal(found.state, "queued");
    mark("ordinary-claim-complete");
    const claim = await queue.claim();
    assert.equal(claim.idempotencyKey, input.idempotencyKey);
    assert.equal(claim.attemptCount, 1);
    assert.equal(claim.kind, "lifecycle");
    await queue.complete(claim, { code: "NAMESPACE_READY" });
    const settled = await queue.findWork(input.idempotencyKey);
    assert.equal(settled.state, "succeeded");
    assert.equal(settled.reasonCode, "NAMESPACE_READY");
    assert.equal(settled.attemptCount, 1);
    assert.equal(
      (await db.app.query("SELECT count(*)::int n FROM occ.controller_work")).rows[0].n,
      1,
    );
    say("candidate 0165 enqueue, idempotent duplicate, lookup, claim and completion passed");
    const old = await row(),
      snap = await stock.canonicalData(db);
    for (const col of Object.keys(defaults)) assert.ok(!Object.hasOwn(old, col));
    assert.equal(snap.controller_work.length, 1);
    mark("drizzle-0166");
    await stock.installCanonicalPrefix(db, 164, { from: 163 });
    await ledger(164);
    mark("row-preservation");
    const migrated = await row();
    assert.deepEqual(migrated, { ...old, ...defaults });
    assert.deepEqual(await stock.canonicalData(db), stock.upgradedCanonicalData(snap));
    say(
      "0166 applied; 164 receipts; every prior work field preserved; four null and two false defaults verified",
    );
    mark("version-queue");
    const key = "ivc_" + hash(JSON.stringify([ns, actor, randomUUID()]));
    const v = await queue.enqueue({
      kind: "gateway_version",
      namespaceId: ns,
      actorId: actor,
      idempotencyKey: key,
      backupVersion: "2026.12.14",
      gatewayImageDigest: "sha256:aae3146cc19ef16dc153ab5e1a6ede8790ccd0c1460d55047023ae07c4ea6c12",
    });
    assert.equal(v.state, "queued");
    assert.equal(v.gatewayVersionStarted, false);
    const first = await queue.claim();
    assert.equal(first.kind, "gateway_version");
    assert.equal(first.idempotencyKey, key);
    assert.equal(first.attemptCount, 1);
    await queue.startGatewayVersion(first);
    const retry = async (previous, receipt) => {
      await queue.retry(previous, { code: "GATEWAY_VERSION_CLEANUP_PENDING" });
      const reread = await queue.findWork(key);
      assert.equal(reread.state, "queued");
      assert.equal(reread.attemptCount, 1);
      assert.equal(reread.gatewayVersionStarted, true);
      assert.equal(reread.gatewayVersionCreation, receipt);
      let next;
      for (const end = Date.now() + 10000; Date.now() < end && !next;) {
        next = await queue.claim();
        if (!next) await delay(100);
      }
      assert.equal(next?.idempotencyKey, key);
      assert.equal(next.attemptCount, 1);
      assert.notEqual(next.claimToken, previous.claimToken);
      assert.equal(next.gatewayVersionStarted, true);
      assert.equal(next.gatewayVersionCreation, receipt);
      return next;
    };
    mark("unresolved-cleanup-retry");
    const second = await retry(first, undefined);
    say("maxAttempts=1; started unresolved cleanup requeued and reclaimed at attempt 1");
    // Opaque per-fixture Kubernetes UID, testing queue persistence only. This
    // fixture does not create, delete, or impersonate a production measurement Job.
    mark("receipt-cleanup-retry");
    await queue.recordGatewayVersionCreation(second, f.serverUid);
    const third = await retry(second, f.serverUid);
    say("maxAttempts=1; recorded receipt preserved across cleanup retry and reclaim at attempt 1");
    await queue.fail(third, { code: "GATEWAY_VERSION_CHECK_FAILED" });
    assert.equal((await queue.findWork(key)).state, "failed_permanent");
  } finally {
    try {
      const close = await Promise.allSettled(clients.map((c) => c.end()));
      assert.ok(close.every((x) => x.status === "fulfilled"));
      if (made) await f.admin.query("DROP DATABASE " + dbName + " WITH (FORCE)");
    } finally {
      try {
        await f.admin.end();
      } finally {
        await f.stop();
      }
    }
  }
  assert.equal(failures.length, 0);
  say("focused queue qualification passed");
}
process.umask(0o077);
process.on("uncaughtException", () => {
  say("failed stage=" + stage);
  process.exit(1);
});
process.on("unhandledRejection", () => {
  say("failed stage=" + stage);
  process.exit(1);
});
(process.argv[2] === "cleanup" ? cleanup(mark) : main()).catch((e) => {
  const known = {
    42703: "missing-column",
    23503: "foreign-key",
    23514: "constraint",
    42501: "permission",
    ERR_ASSERTION: "assertion",
    ERR_MODULE_NOT_FOUND: "module-not-found",
  };
  say(
    "failed stage=" + stage + (Object.hasOwn(known, e?.code) ? " category=" + known[e.code] : ""),
  );
  process.exitCode = 1;
});
