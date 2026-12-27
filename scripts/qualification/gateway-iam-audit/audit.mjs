import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startPod, cleanup } from "../gateway-catalog/pod.mjs";

const e = process.env,
  src = e.CATALOG_SRC;
const git = (...args) =>
  execFileSync("git", ["-C", src, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const say = (s) => console.log("IAM audit: " + s);
let stage = "input";
const mark = (s) => {
  stage = s;
  say("stage=" + s);
};
const file = "tests/integration/postgres-agent-provisioning-member.test.ts";
const title = "a queued Gateway version check audits the exact Namespace create denial";
export function verdict(tap, rc, signal) {
  const lines = tap.split(/\r?\n/);
  const exactly = (s) => lines.filter((l) => l === s).length === 1;
  return (
    rc === 0 &&
    !signal &&
    lines.filter((l) => /^ *(?:not )?ok \d+ - /.test(l)).length === 1 &&
    [
      "ok 1 - " + title,
      "1..1",
      "# tests 1",
      "# suites 0",
      "# pass 1",
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ].every(exactly)
  );
}
async function main() {
  process.umask(0o077);
  mark("inputs");
  assert.equal(process.versions.node, "24.22.1");
  assert.equal(git("rev-parse", "HEAD"), "700054b3775da2305509e9dd0aa0dbe5c5a418be");
  assert.equal(git("rev-parse", "HEAD^{tree}"), "e526a9d9003d49c87a92ced9e98c732f4494a320");
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(git("rev-parse", "HEAD:migrations"), "c1f7d47476f50fdfcaca6fbb3db159aa3910a35f");
  for (const [p, h] of Object.entries({
    [file]: "0974ecbdbddf19ae422c18e42628b389723b18b9",
    "tests/integration/postgres-agent-provisioning-dependency-cases.ts":
      "3413c1cd305f4c0291edcfedbb3514656a31500e",
    "tests/integration/postgres-agent-provisioning-transport-fixture.ts":
      "cbc2a70dd4ceb3032a308fb20035ff627058b933",
    "apps/controller/src/worker.ts": "fe2419ce8b475c802b0256970656c9d27e71495d",
    "migrations/meta/_canonical-history.json": "b9197b7e1634579a25aecca4a2224043b060719d",
    "migrations/init-local.sql": "9ec4124dffef0fec0d70115cdba766728f3d8b3a",
    "pnpm-lock.yaml": "baa8b43f4e8c44d18b6cd7cc515744c9198e0933",
  }))
    assert.equal(git("hash-object", p), h);
  assert.equal((await readFile(join(src, file), "utf8")).split('"' + title + '"').length, 2);
  const manifest = JSON.parse(await readFile(join(src, "migrations/meta/_canonical-history.json")));
  assert.equal(manifest.entries.length, 164);
  assert.equal(manifest.entries.at(-1).tag, "0166_gateway_version_checks");
  const require = createRequire(join(src, "package.json")),
    pg = require("pg");
  const stepEnv = {
    HOME: e.HOME,
    PATH: e.PATH,
    TMPDIR: e.TMPDIR,
    CI: "true",
    LANG: "C.UTF-8",
    NO_COLOR: "1",
  };
  const runNode = (args, extra, maxTime) =>
    spawnSync(process.execPath, args, {
      cwd: src,
      env: { ...stepEnv, ...extra },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: maxTime,
      maxBuffer: 8 << 20,
    });
  assert.equal(typeof pg.Pool, "function");
  if (process.argv[2] === "inputs") {
    say("exact candidate and registered case verified");
    return;
  }
  assert.equal(process.argv[2], "prove");
  const bootstrap = await readFile(join(src, "migrations/init-local.sql"));
  const f = await startPod(pg, bootstrap, mark);
  const dbName = "openclaw_iam_audit_" + randomBytes(8).toString("hex");
  const clients = [];
  let made = false;
  async function connect(addr, role) {
    const u = new URL(addr);
    assert.equal(u.protocol, "postgresql:");
    assert.equal(u.hostname, "127.0.0.1");
    assert.equal(u.port, String(f.port));
    assert.equal(u.username, role);
    u.pathname = "/" + dbName;
    const client = new pg.Client({ connectionString: u.href, connectionTimeoutMillis: 5000 });
    await client.connect();
    clients.push(client);
    assert.deepEqual(
      (
        await client.query(
          "select current_user,session_user,current_database() db,current_setting('cluster_name') owner",
        )
      ).rows,
      [{ current_user: role, session_user: role, db: dbName, owner: f.serverUid }],
    );
    return [client, u.href];
  }
  try {
    mark("isolated-server");
    assert.equal(
      (await f.admin.query("SHOW server_version_num")).rows[0].server_version_num,
      "180006",
    );
    const roles = (
      await f.admin.query(
        "SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls FROM pg_roles WHERE rolname IN ('occ_app','occ_migrator') ORDER BY rolname",
      )
    ).rows;
    assert.deepEqual(
      roles.map((x) => x.rolname),
      ["occ_app", "occ_migrator"],
    );
    assert.ok(
      roles.every(
        (x) =>
          x.rolcanlogin && !x.rolsuper && !x.rolcreatedb && !x.rolcreaterole && !x.rolbypassrls,
      ),
    );
    await f.admin.query("CREATE DATABASE " + dbName);
    made = true;
    const [admin] = await connect(f.adminUrl, "postgres");
    await admin.query(
      "GRANT CREATE ON DATABASE " +
        dbName +
        " TO occ_migrator; REVOKE CREATE ON SCHEMA public FROM PUBLIC; CREATE SCHEMA occ AUTHORIZATION occ_migrator; CREATE SCHEMA drizzle AUTHORIZATION occ_migrator;",
    );
    const [migrator, migUrl] = await connect(f.migrationUrl, "occ_migrator");
    const [, appUrl] = await connect(f.applicationUrl, "occ_app");
    mark("stock-production-migrate");
    const pkg = require(join(src, "package.json"));
    assert.equal(
      pkg.scripts["db:migrate:production"],
      "NODE_ENV=production node scripts/migrate-production.ts",
    );
    const m = runNode(
      ["scripts/migrate-production.ts"],
      { NODE_ENV: "production", OCC_MIGRATION_DATABASE_URL: migUrl },
      140000,
    );
    assert.ok(!m.error && !m.signal && m.status === 0);
    assert.ok(
      m.stdout.split(/\r?\n/).some((l) => {
        try {
          return JSON.parse(l).event === "migration.completed";
        } catch {
          return false;
        }
      }),
    );
    const ledger = (
      await migrator.query("SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id")
    ).rows;
    assert.deepEqual(
      ledger.map((v) => [v.hash, Number(v.created_at)]),
      manifest.entries.map((v) => [v.sha256, v.when]),
    );
    say("isolated PostgreSQL 18.6 app and migrator roles; 164 receipts verified");
    mark("registered-audit");
    assert(process.allowedNodeEnvironmentFlags.has("--test-reporter"));
    const r = runNode(
      ["--test", "--test-name-pattern=^" + title + "$", file],
      { OCC_TEST_DATABASE_URL: appUrl, NODE_OPTIONS: "--test-reporter=tap" },
      160000,
    );
    const tap = r.stdout ?? "",
      ok = !r.error && verdict(tap, r.status, r.signal);
    say(
      "selected=1 passed=" +
        Number(ok) +
        " exit=" +
        (r.status ?? "none") +
        " skipped=" +
        (tap.split(/\r?\n/).includes("# skipped 0") ? "0" : "unverified"),
    );
    if (!ok) {
      const priv = tap + "\n" + (r.stderr ?? "");
      const category =
        r.error?.code === "ETIMEDOUT"
          ? "timeout"
          : /ERR_MODULE_NOT_FOUND|Cannot find package/.test(priv)
            ? "dependency"
            : /ECONNREFUSED|connection terminated/i.test(priv)
              ? "connection"
              : /42501|permission denied/i.test(priv)
                ? "permission"
                : /ERR_ASSERTION/.test(priv)
                  ? "assertion"
                  : "unclassified";
      say("category=" + category);
      throw Error();
    }
    say("agent and configuration create denials verified; no measurement; public status redacted");
  } finally {
    try {
      for (const c of clients.reverse()) await c.end();
      if (made) {
        await f.admin.query("DROP DATABASE " + dbName + " WITH (FORCE)");
        assert.equal(
          (await f.admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [dbName])).rowCount,
          0,
        );
        say("fixture database removed");
      }
    } finally {
      try {
        await f.admin.end();
      } finally {
        await f.stop();
      }
    }
  }
}
if (e.IAM_AUDIT_LIBRARY_ONLY !== "1")
  (process.argv[2] === "cleanup" ? cleanup(mark) : main()).catch(() => {
    say("failed stage=" + stage);
    process.exitCode = 1;
  });
