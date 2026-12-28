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
const file = "tests/integration/postgres-agent-provisioning-member.test.ts";
export const pattern =
  "^(uncommissioned Gateway checks|a bounded pre-gate admission wait|gate release rechecks preserve|a queued Gateway version check|released Gateway handoffs|revocation at released-version observation)";
export const cases = [
  ["denial", "a queued Gateway version check audits the exact Namespace create denial"],
  [
    "outage",
    "a queued Gateway version check reports an unavailable IAM read without auditing a denial",
  ],
  [
    "recovery",
    "released Gateway handoffs are private and single-use across PostgreSQL claim recovery",
  ],
  [
    "revocation",
    "revocation at released-version observation retains a genuine denial privately until cleanup",
  ],
  [
    "bounded-wait",
    "a bounded pre-gate admission wait yields known Job custody to an unrelated Agent Stop",
  ],
  [
    "gate-recheck",
    "gate release rechecks preserve the observed identity and real refusal across cleanup retry",
  ],
  [
    "uncommissioned",
    "uncommissioned Gateway checks fail before dispatch and preserve legacy cleanup custody",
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
    rows.length === 7 &&
    !lines.some((l) => /^ +(?:not )?ok \d+ - /.test(l)) &&
    results.every((x) => x[1] === "pass") &&
    [
      "1..7",
      "# tests 7",
      "# suites 0",
      "# pass 7",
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
  assert.equal(git("rev-parse", "HEAD"), "c5abb6b5524ee478789445455477c19c5a706c49");
  assert.equal(git("rev-parse", "HEAD^{tree}"), "2029588109e3ec36443a90717a1bef5afd93dcae");
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(git("hash-object", file), "d5eb95a9eb344cca6f856068a379617c74d77bdc");
  const dep = "tests/integration/postgres-agent-provisioning-dependency-cases.ts";
  assert.equal(git("hash-object", dep), "d9116eb7f65ee2416abe33eccc3053396886449c");
  assert.equal(
    git("hash-object", "tests/integration/postgres-agent-provisioning-fixture.ts"),
    "b6cdd7e512e4113a4415398ae6ff58e68a16e964",
  );
  assert.equal(
    git("hash-object", "scripts/ci/test-suites/postgres-platform.json"),
    "ed9b0cbfd50d6436db1eb437a0f0bcd8d249af54",
  );
  const registered = JSON.parse(
    await readFile(join(src, "scripts/ci/test-suites/postgres-platform.json")),
  ).files.filter((x) => x.path === file);
  assert.equal(registered.length, 1);
  assert.deepEqual(
    registered[0].expectedTests.filter((n) => new RegExp(pattern).test(n)).sort(),
    cases.map((x) => x[1]).sort(),
  );
  const body = await readFile(join(src, file), "utf8");
  for (const [, name] of cases) assert.equal(body.split('"' + name + '"').length, 2);
  const manifest = JSON.parse(await readFile(join(src, "migrations/meta/_canonical-history.json")));
  assert.equal(
    git("hash-object", "migrations/meta/_canonical-history.json"),
    "d1cdf7904e2c573ddb9b147c038c93a430255f57",
  );
  assert.equal(manifest.entries.length, 166);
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
    say("isolated roles and 166 receipts verified");
    mark("registered-cases");
    const r = runNode(
      [
        "--test",
        "--test-concurrency=1",
        "--test-reporter=tap",
        "--test-name-pattern=" + pattern,
        file,
      ],
      { OCC_TEST_DATABASE_URL: appUrl },
      350000,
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
      const frames = new Set();
      for (const m of priv.matchAll(
        /\/(postgres-agent-provisioning-member\.test\.ts|postgres-agent-provisioning-fixture\.ts|worker\.ts|postgres-work-queue\.ts|gateway-version-gate\.ts|wait-for\.ts):([1-9][0-9]{0,5}):[0-9]+/g,
      )) {
        if (frames.size < 8) frames.add(m[1] + ":" + m[2]);
      }
      for (const f of frames) say("frame=" + f);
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
