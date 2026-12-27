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
const say = (s) => console.log("Placement DB: " + s);
let stage = "input";
const mark = (s) => {
  stage = s;
  say("stage=" + s);
};
const file = "tests/integration/postgres-agent-provisioning.test.ts";
const cases = [
  [
    "immutable-placement-and-lease",
    "Gateway inspection intent requires one immutable placement receipt and a current lease",
  ],
  [
    "status-refusal-projection",
    "Gateway version status projects package refusals and withholds unknown queue codes",
  ],
];
export function selected(tap, rc, signaled) {
  const lines = tap.split(/\r?\n/),
    rows = lines.filter((l) => /^(?:not )?ok \d+ - /.test(l)),
    exact = (s) => lines.filter((l) => l === s).length === 1;
  const results = cases.map(([label, name], i) => [
    label,
    exact("ok " + (i + 1) + " - " + name)
      ? "pass"
      : exact("not ok " + (i + 1) + " - " + name)
        ? "fail"
        : "absent",
  ]);
  const ok =
    rc === 0 &&
    !signaled &&
    rows.length === 2 &&
    !lines.some((l) => /^ +(?:not )?ok \d+ - /.test(l)) &&
    results.every((x) => x[1] === "pass") &&
    [
      "1..2",
      "# tests 2",
      "# suites 0",
      "# pass 2",
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ].every(exact);
  return { results, ok, skips: exact("# skipped 0") ? "0" : "nonzero-or-unknown" };
}
async function main() {
  process.umask(0o077);
  mark("inputs");
  assert.equal(process.versions.node, "24.22.1");
  assert.equal(git("rev-parse", "HEAD"), "fe5f0921d429d262ee791b6f470aee2d234898ef");
  assert.equal(git("rev-parse", "HEAD^{tree}"), "e8548f6aa5db111aed8b7661a503173730778302");
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(git("hash-object", file), "40b2170b719ade225db140d1ab84a234ec1bfa74");
  const dep = "tests/integration/postgres-agent-provisioning-dependency-cases.ts";
  assert.equal(git("hash-object", dep), "13d223c9443e230ee8dbeced895d8451caf7958d");
  const body = await readFile(join(src, dep), "utf8");
  for (const [, name] of cases) assert.equal(body.split('"' + name + '"').length, 2);
  const manifest = JSON.parse(await readFile(join(src, "migrations/meta/_canonical-history.json")));
  assert.equal(
    git("hash-object", "migrations/meta/_canonical-history.json"),
    "f9de9a44ed24191b83f045c2e0c81b68de297681",
  );
  assert.equal(manifest.entries.length, 165);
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
  const bootstrap = await readFile(join(src, "migrations/init-local.sql"));
  const f = await startPod(pg, bootstrap, mark);
  const dbName = "openclaw_placement_" + randomBytes(8).toString("hex");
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
    say("isolated roles and 165 receipts verified");
    mark("registered-cases");
    const r = runNode(
      [
        "--test",
        "--test-reporter=tap",
        "--test-name-pattern=^(?:" + cases.map((x) => x[1]).join("|") + ")$",
        file,
      ],
      { OCC_TEST_DATABASE_URL: appUrl },
      180000,
    );
    const tap = r.stdout ?? "",
      v = selected(tap, r.status, r.signal);
    for (const [k, s] of v.results) say("case=" + k + " result=" + s);
    say(
      "tests qualified=" +
        (v.ok && !r.error) +
        " exit=" +
        (r.status ?? "none") +
        " skipped=" +
        v.skips,
    );
    if (!v.ok || r.error) {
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
if (e.PLACEMENT_DB_LIBRARY_ONLY !== "1")
  (process.argv[2] === "cleanup" ? cleanup(mark) : main()).catch(() => {
    say("failed stage=" + stage);
    process.exitCode = 1;
  });
