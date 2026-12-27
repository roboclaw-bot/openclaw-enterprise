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
const say = (s) => console.log("Queue cases: " + s);
let stage = "input";
const mark = (s) => {
  stage = s;
  say("stage=" + s);
};
const candidate = "0f3db8e7bcbbe54fa62af65eccf16b317e60dcaa";
const testDir = "tests/integration/";
const member = testDir + "postgres-agent-provisioning-member.test.ts";
const entry = testDir + "postgres-agent-provisioning.test.ts";
const defs = testDir + "postgres-agent-provisioning-dependency-cases.ts";
const registry = "scripts/ci/test-suites/postgres-platform.json";
export const groups = [
  {
    id: "member",
    file: member,
    source: member,
    cases: [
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
    ],
  },
  {
    id: "dependency",
    file: entry,
    source: defs,
    cases: [
      [
        "placement",
        "Gateway inspection intent requires one immutable placement receipt and a current lease",
      ],
      [
        "status",
        "Gateway version status projects package refusals and withholds unknown queue codes",
      ],
    ],
  },
];
const pins = {
  [member]: "442cd185a29dbf41c306442fc88ed7bb0be587ad",
  [entry]: "40b2170b719ade225db140d1ab84a234ec1bfa74",
  [defs]: "d9116eb7f65ee2416abe33eccc3053396886449c",
  [registry]: "579a9195a337136951a1b563fa795a70218d5118",
  [testDir + "postgres-agent-provisioning-fixture.ts"]: "9e1352db0f9d94e0e0fd4a2d5387d898a3eb276c",
  [testDir + "postgres-agent-provisioning-setup.ts"]: "6c06ed57b3e509301c2960c0551f5ab001b7bdbc",
  [testDir + "postgres-agent-provisioning-transport-fixture.ts"]:
    "cbc2a70dd4ceb3032a308fb20035ff627058b933",
  "apps/controller/src/worker.ts": "06351d896768a8e368adb58c919a129d2fd6a5e4",
  "packages/occ/src/state/postgres-work-queue.ts": "1d2efe89ac405a89386e62717343d9047234c3c4",
  "migrations/meta/_canonical-history.json": "d1cdf7904e2c573ddb9b147c038c93a430255f57",
  "migrations/meta/_journal.json": "f20faf57c6824a5cd4b567b30ec9ff4f321eeeb0",
  "scripts/migrate-production.ts": "19e52e0df83effda4e6be8f39e8af808e3bed427",
  "migrations/init-local.sql": "9ec4124dffef0fec0d70115cdba766728f3d8b3a",
  "pnpm-lock.yaml": "baa8b43f4e8c44d18b6cd7cc515744c9198e0933",
  "package.json": "b844943df4049807b9eb4f11e2cc287797a44bce",
};
function checkSource() {
  assert.equal(git("rev-parse", "HEAD"), candidate);
  assert.equal(git("rev-parse", "HEAD^{tree}"), "0667cf0a3c3930649919aeec911be4f5b8a4d8e5");
  assert.equal(git("rev-parse", "HEAD:migrations"), "eeb63ed19d9ad9afe0b4eec3d93e61679480bacb");
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  for (const [p, h] of Object.entries(pins)) assert.equal(git("hash-object", p), h);
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const pattern = (g) => "^(?:" + g.cases.map(([, n]) => esc(n)).join("|") + ")$";
export function registration(g, source, registryFiles, entryText) {
  const matches = registryFiles.filter((x) => x.path === g.file);
  assert.equal(matches.length, 1);
  const rx = new RegExp(pattern(g));
  const wanted = g.cases.map(([, n]) => n);
  assert.deepEqual(matches[0].expectedTests.filter((n) => rx.test(n)).sort(), [...wanted].sort());
  for (const name of wanted)
    assert.equal(
      [...source.matchAll(new RegExp('\\btest\\(\\s*"' + esc(name) + '"', "g"))].length,
      1,
    );
  if (g.id === "dependency") {
    assert(entryText.includes('from "./postgres-agent-provisioning-dependency-cases.ts"'));
    assert.equal(entryText.split("registerProvisioningDependencyCases({").length, 2);
  }
}
export function verdict(g, r) {
  const lines = (r.stdout ?? "").split(/\r?\n/);
  const result = lines
    .map((l) => /^( *)(ok|not ok) (\d+) - (.+?)(?: #(SKIP|TODO)(?: .*)?)?$/.exec(l))
    .filter(Boolean);
  const once = (s) => lines.filter((l) => l === s).length === 1;
  const n = g.cases.length;
  const rows = g.cases.map(([id, name], i) => {
    const matches = result.filter((m) => m[1] === "" && m[4] === name);
    const m = matches[0];
    return [
      id,
      !matches.length
        ? "absent"
        : matches.length !== 1 || Number(m[3]) !== i + 1
          ? "fail"
          : m[5]
            ? "skip"
            : m[2] === "ok"
              ? "pass"
              : "fail",
    ];
  });
  const sk = lines.filter((l) => /^# skipped \d{1,2}$/.test(l));
  const ok =
    !r.error &&
    !r.signal &&
    r.status === 0 &&
    result.length === n &&
    rows.every((x) => x[1] === "pass") &&
    [
      "1.." + n,
      "# tests " + n,
      "# suites 0",
      "# pass " + n,
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ].every(once);
  return { ok, rows, skipped: sk.length === 1 ? Number(sk[0].slice(10)) : "unknown" };
}
function details(r) {
  const raw = (r.stdout ?? "") + "\n" + (r.stderr ?? "");
  const labels = [
    ["assertion", /ERR_ASSERTION|AssertionError/],
    ["timeout", /test timed out|Timed out waiting|ETIMEDOUT/i],
    ["connection", /connection (?:refused|terminated)|ECONNREFUSED/i],
    ["permission", /permission denied|42501/i],
    ["module", /ERR_MODULE_NOT_FOUND|Cannot find package/],
    ["migration", /MIGRATION_(?:FAILED|HISTORY_UNSUPPORTED)/],
  ];
  let any = false;
  for (const [k, rx] of labels)
    if (rx.test(raw)) {
      say("category=" + k);
      any = true;
    }
  if (r.error?.code === "ETIMEDOUT") {
    say("category=timeout");
    any = true;
  }
  if (r.error?.code === "ENOBUFS") {
    say("category=output-limit");
    any = true;
  }
  if (!any) say("category=" + (r.status === 0 ? "test-plan" : "unclassified"));
  const allowed = new Set(
    "23514 23505 23503 23502 42501 25P02 40001 40P01 42P01 42703 55000 55006 53300 08006 57P01 57014".split(
      " ",
    ),
  );
  const codes = new Set();
  for (const m of raw.matchAll(/\b(?:code|sqlstate)["']?\s*[:=]\s*["']?([A-Z0-9]{5})\b/gi))
    if (allowed.has(m[1])) codes.add(m[1]);
  for (const code of codes) say("sqlstate=" + code);
  const sites = [
    member,
    entry,
    defs,
    testDir + "postgres-agent-provisioning-fixture.ts",
    testDir + "postgres-agent-provisioning-setup.ts",
    "packages/occ/src/state/postgres-work-queue.ts",
    "apps/controller/src/worker.ts",
    "scripts/migration-history.mjs",
    "scripts/migrate-production.ts",
    "tests/helpers/wait-for.ts",
  ];
  const frames = new Set();
  for (const path of sites)
    for (const m of raw.matchAll(
      new RegExp(esc(src + "/" + path) + ":([1-9][0-9]{0,5}):[0-9]+", "g"),
    ))
      if (frames.size < 12) frames.add(path.split("/").at(-1) + ":" + m[1]);
  for (const frame of frames) say("frame=" + frame);
}
async function main() {
  process.umask(0o077);
  mark("inputs");
  assert.equal(process.versions.node, "24.22.1");
  checkSource();
  const files = JSON.parse(await readFile(join(src, registry), "utf8")).files;
  const entryText = await readFile(join(src, entry), "utf8");
  for (const g of groups)
    registration(g, await readFile(join(src, g.source), "utf8"), files, entryText);
  const manifest = JSON.parse(await readFile(join(src, "migrations/meta/_canonical-history.json")));
  assert.equal(manifest.entries.length, 166);
  assert.equal(manifest.entries.at(-1).tag, "0168_gateway_version_continuations");
  assert.equal(
    manifest.entries.at(-1).sha256,
    "462261b55fd5cae3577937c3fbc0df1e3d338173dab0f742075a3174d489a5a6",
  );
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
    say("six exact registrations verified");
    return;
  }
  assert.equal(process.argv[2], "prove");
  const bootstrap = await readFile(join(src, "migrations/init-local.sql"));
  const f = await startPod(pg, bootstrap, mark);
  const failures = [];
  try {
    const baseDBs = async () =>
      (
        await f.admin.query(
          "SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname",
        )
      ).rows.map((r) => r.datname);
    for (const g of groups) {
      mark("prepare-" + g.id);
      checkSource();
      assert.deepEqual(await baseDBs(), ["openclaw_enterprise", "postgres"]);
      const dbName = "openclaw_queue_cases_" + g.id + "_" + randomBytes(8).toString("hex");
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
        assert.equal(
          (
            await migrator.query(
              "select to_regclass('drizzle.__drizzle_migrations') is null as empty",
            )
          ).rows[0].empty,
          true,
        );
        say("file=" + g.id + " fresh database verified");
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
        if (m.error || m.signal || m.status !== 0) {
          details(m);
          throw Error();
        }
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
          await migrator.query(
            "SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id",
          )
        ).rows;
        assert.deepEqual(
          ledger.map((v) => [v.hash, Number(v.created_at)]),
          manifest.entries.map((v) => [v.sha256, v.when]),
        );
        say("file=" + g.id + " 166 receipts verified role=occ_app");
        mark("registered-" + g.id);
        const r = runNode(
          [
            "--test",
            "--test-concurrency=1",
            "--test-reporter=tap",
            "--test-name-pattern=" + pattern(g),
            g.file,
          ],
          { OCC_TEST_DATABASE_URL: appUrl },
          g.cases.length * 60000 + 35000,
        );
        const v = verdict(g, r);
        for (const [key, result] of v.rows) say("case=" + key + " result=" + result);
        say(
          "file=" +
            g.id +
            " selected=" +
            g.cases.length +
            " passed=" +
            v.rows.filter((x) => x[1] === "pass").length +
            " skipped=" +
            v.skipped +
            " exit=" +
            (Number.isInteger(r.status) && r.status >= 0 && r.status <= 255 ? r.status : "none") +
            " qualified=" +
            v.ok,
        );
        if (!v.ok) {
          details(r);
          failures.push("registered-" + g.id);
        }
      } catch (err) {
        say("failed stage=" + stage);
        throw err;
      } finally {
        mark("database-cleanup");
        try {
          await Promise.all(clients.map((c) => c.end()));
        } finally {
          if (made) {
            await f.admin.query("DROP DATABASE " + dbName);
            assert.equal(
              (await f.admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [dbName]))
                .rowCount,
              0,
            );
            say("file=" + g.id + " database removed");
          }
        }
      }
    }
    assert.deepEqual(await baseDBs(), ["openclaw_enterprise", "postgres"]);
    say("fixture databases absent");
  } finally {
    try {
      await f.admin.end();
    } finally {
      await f.stop();
    }
  }
  checkSource();
  if (failures.length) {
    mark(failures[0]);
    throw Error();
  }
  say("six registered cases passed");
}
if (e.IAM_AUDIT_LIBRARY_ONLY !== "1")
  (process.argv[2] === "cleanup" ? cleanup(mark) : main()).catch(() => {
    say("failed stage=" + stage);
    process.exitCode = 1;
  });
