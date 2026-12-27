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
const outage =
  "a queued Gateway version check reports an unavailable IAM read without auditing a denial";
const baseline = "2b3149127eb1c704e292f8397b12097525bd0610";
const candidate = "04a3e7735aff52a0a32d617bdab7c46d32bb21e2";
const overlays = {
  [file]: "8d7206d3df3acc2beba6bc16bbbaaedd5c91076c",
  "tests/integration/postgres-agent-provisioning-fixture.ts":
    "9e1352db0f9d94e0e0fd4a2d5387d898a3eb276c",
  "internal/occcli/agent_import_test.go": "d05a09ac85d3345b014335417ad068f8f36720fb",
};
function checkSource(side) {
  const old = side === "before";
  assert.equal(git("rev-parse", "HEAD"), old ? baseline : candidate);
  assert.equal(
    git("rev-parse", "HEAD^{tree}"),
    old ? "afc472f49a2aaa96b2e00975d46e47efc0c4cdd3" : "0145bbf94364eafe28555e848e567d4e9fee1316",
  );
  assert.equal(git("diff", "--cached", "--name-only"), "");
  assert.equal(git("ls-files", "--others", "--exclude-standard"), "");
  assert.deepEqual(
    git("diff", "--name-only").split("\n").filter(Boolean).sort(),
    old ? Object.keys(overlays).sort() : [],
  );
  assert.equal(git("rev-parse", "HEAD:migrations"), "c1f7d47476f50fdfcaca6fbb3db159aa3910a35f");
  for (const [p, h] of Object.entries({
    ...overlays,
    "apps/controller/src/worker.ts": old
      ? "fe2419ce8b475c802b0256970656c9d27e71495d"
      : "bb15156ae104097e02ed8dbd2512331a0e0f0350",
    "internal/occcli/agent_import_version.go": old
      ? "24f86a99cd2c3d681dcc47d0b28b879c3bddbfe0"
      : "cfaa9202751298198318db5277b07105d8637a12",
    "go.mod": "1f95cdd7dbe01719ce09126a1f1d5aea5233abf9",
    "go.sum": "5bc6a09262df951e6b59859fc66817269383770f",
    "migrations/meta/_canonical-history.json": "b9197b7e1634579a25aecca4a2224043b060719d",
    "migrations/init-local.sql": "9ec4124dffef0fec0d70115cdba766728f3d8b3a",
    "pnpm-lock.yaml": "baa8b43f4e8c44d18b6cd7cc515744c9198e0933",
    "package.json": "b844943df4049807b9eb4f11e2cc287797a44bce",
    "tests/integration/postgres-agent-provisioning-dependency-cases.ts":
      "3413c1cd305f4c0291edcfedbb3514656a31500e",
    "tests/integration/postgres-agent-provisioning-transport-fixture.ts":
      "cbc2a70dd4ceb3032a308fb20035ff627058b933",
  }))
    assert.equal(git("hash-object", p), h);
}
function nodeVerdict(tap, side, rc) {
  const old = side === "before",
    ls = tap.split(/\r?\n/);
  const once = (s) => ls.filter((x) => x === s).length === 1;
  if (
    rc !== Number(old) ||
    ![
      "1..2",
      "# tests 2",
      "# suites 0",
      "# pass " + (old ? 1 : 2),
      "# fail " + Number(old),
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
      "ok 1 - " + title,
      (old ? "not ok" : "ok") + " 2 - " + outage,
    ].every(once) ||
    ls.filter((x) => /^ *(?:not )?ok \d+ - /.test(x)).length !== 2
  )
    return false;
  if (!old) return true;
  // Require the assertion on the persisted terminal row, with direction and unchanged fields.
  const section = (name) => {
    const i = ls.findIndex((l) => l.trim() === name + ":");
    if (i < 0) return {};
    const n = ls[i].length - ls[i].trimStart().length;
    const o = {};
    for (const l of ls.slice(i + 1)) {
      if (l.trim() && l.length - l.trimStart().length <= n) break;
      const m = /^\s+([a-z_]+):\s+(\S+)\s*$/.exec(l);
      if (m && !Object.hasOwn(o, m[1])) o[m[1]] = m[2];
      else return {};
    }
    return o;
  };
  if (
    !tap.includes("ERR_ASSERTION") ||
    !tap.includes("postgres-agent-provisioning-member.test.ts:578:")
  )
    return false;
  const terminal = {
    state: "'failed_permanent'",
    attempt_count: "1",
    gateway_version_started: "false",
    gateway_creation_resolved: "false",
    gateway_creation_receipt: "~",
    gateway_package_version: "~",
  };
  return ["expected", "actual"].every((key, i) => {
    const o = section(key),
      want = {
        ...terminal,
        reason_code: i
          ? "'GATEWAY_VERSION_DISPATCH_AUTHORIZATION'"
          : "'GATEWAY_VERSION_DEPENDENCY_UNAVAILABLE'",
      };
    return (
      Object.keys(o).length === Object.keys(want).length &&
      Object.entries(want).every(([k, v]) => o[k] === v)
    );
  });
}
function goVerdict(r, side) {
  const old = side === "before",
    text = r.stdout ?? "";
  if (r.error || r.signal || r.status !== Number(old)) return false;
  const ls = text.split(/\r?\n/);
  if (
    ls.filter((x) => x === "=== RUN   TestGatewayVersionTerminalRemedies").length !== 1 ||
    ls.filter((x) => /^=== RUN|--- (PASS|SKIP|FAIL):/.test(x)).length !== 2 ||
    !ls.some((x) =>
      x.startsWith("--- " + (old ? "FAIL" : "PASS") + ": TestGatewayVersionTerminalRemedies ("),
    )
  )
    return false;
  const errors = ls.filter((x) => x.includes("unexpected terminal remedy for"));
  return old
    ? errors.length === 1 &&
        errors[0].includes('unexpected terminal remedy for "dependency":') &&
        errors[0].includes(
          "Inspect the worker's version-check outcome and Job readiness before trying again.",
        )
    : errors.length === 0;
}
async function main() {
  process.umask(0o077);
  mark("inputs");
  assert.equal(process.versions.node, "24.22.1");
  checkSource("after");
  const bodies = await readFile(join(src, file), "utf8");
  for (const t of [title, outage]) assert.equal(bodies.split('"' + t + '"').length, 2);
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
    say("exact inputs verified");
    return;
  }
  assert.equal(process.argv[2], "prove");
  const bootstrap = await readFile(join(src, "migrations/init-local.sql"));
  const f = await startPod(pg, bootstrap, mark);
  const failures = [];
  try {
    for (const side of ["before", "after"]) {
      mark("revision");
      if (side === "before") {
        git("switch", "--detach", baseline);
        git("restore", "--source", candidate, "--worktree", "--", ...Object.keys(overlays));
      } else {
        checkSource("before");
        git("restore", "--worktree", "--", ...Object.keys(overlays));
        git("switch", "--detach", candidate);
      }
      checkSource(side);
      say("side=" + side + " source and test blobs verified");
      mark("cli-remedy");
      const go = spawnSync(
        "go",
        ["test", "./internal/occcli", "-run", "^TestGatewayVersionTerminalRemedies$", "-count=1"],
        {
          cwd: src,
          env: {
            ...stepEnv,
            GOFLAGS: "-mod=readonly -v",
            GOMODCACHE: e.GOMODCACHE,
            GOCACHE: e.GOCACHE,
            GOPROXY: "off",
            GOTOOLCHAIN: "local",
          },
          stdio: ["ignore", "pipe", "pipe"],
          encoding: "utf8",
          timeout: 210000,
          maxBuffer: 8 << 20,
        },
      );
      if (goVerdict(go, side)) {
        say("side=" + side + " go-exit=" + go.status + " selected=1 skipped=0");
        say(
          "side=" +
            side +
            " cli=" +
            (side === "before"
              ? "baseline-wrong-dependency-remedy-only"
              : "all-three-remedies-pass"),
        );
      } else {
        say("category=" + (go.error?.code === "ETIMEDOUT" ? "timeout" : "go-verdict"));
        failures.push("cli-remedy");
      }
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
          await migrator.query(
            "SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id",
          )
        ).rows;
        assert.deepEqual(
          ledger.map((v) => [v.hash, Number(v.created_at)]),
          manifest.entries.map((v) => [v.sha256, v.when]),
        );
        say("side=" + side + " isolated role and 164 receipts verified");
        mark("registered-audit");
        assert(process.allowedNodeEnvironmentFlags.has("--test-reporter"));
        const r = runNode(
          [
            "--test",
            "--test-concurrency=1",
            "--test-name-pattern=^a queued Gateway version check",
            file,
          ],
          { OCC_TEST_DATABASE_URL: appUrl, NODE_OPTIONS: "--test-reporter=tap" },
          160000,
        );
        const tap = r.stdout ?? "";
        if (tap.split(/\r?\n/).filter((l) => l === "ok 1 - " + title).length === 1)
          say("side=" + side + " denial-control=pass");
        if (!r.error && !r.signal && nodeVerdict(tap, side, r.status)) {
          say("side=" + side + " node-exit=" + r.status + " selected=2 skipped=0");
          say(
            "side=" +
              side +
              " outage=" +
              (side === "before"
                ? "baseline-wrong-authorization"
                : "dependency-no-dispatch-no-denial-get-replay"),
          );
        } else {
          const text = tap + "\n" + (r.stderr ?? "");
          say(
            "category=" +
              (r.error?.code === "ETIMEDOUT"
                ? "timeout"
                : /ERR_MODULE_NOT_FOUND|Cannot find package/.test(text)
                  ? "dependency"
                  : /42501|permission denied/i.test(text)
                    ? "permission"
                    : /ECONNREFUSED/i.test(text)
                      ? "connection"
                      : /ERR_ASSERTION/.test(text)
                        ? "assertion"
                        : "tap-verdict"),
          );
          failures.push("registered-audit");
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
            say("side=" + side + " fixture database removed");
          }
        }
      }
    }
  } finally {
    try {
      await f.admin.end();
    } finally {
      await f.stop();
    }
  }
  checkSource("after");
  if (failures.length) {
    mark(failures[0]);
    throw Error();
  }
  say("both comparisons qualified");
}
if (e.IAM_AUDIT_LIBRARY_ONLY !== "1")
  (process.argv[2] === "cleanup" ? cleanup(mark) : main()).catch(() => {
    say("failed stage=" + stage);
    process.exitCode = 1;
  });
