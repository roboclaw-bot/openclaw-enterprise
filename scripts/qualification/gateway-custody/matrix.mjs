import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { startPod, cleanup } from "../gateway-catalog/pod.mjs";

const e = process.env,
  src = e.CATALOG_SRC,
  root = e.CATALOG_ROOT;
const base = "169d6af58a90b80eb23f62b03dbdacac6699d905",
  baseTree = "fc2413948cdec4e9bc66e4e8aa842637e034aed5",
  fixedTree = "c9f78d507903af02176c47b90635e833f0fd3ecf",
  fixedBlob = "cbd1399c48c33646fd52d4e38dfbeeeb4da0f46d";
const file = "tests/integration/postgres-migration-compatibility.test.mjs";
const titles = {
  custody:
    "Canonical migration preserves pending SandboxPolicy custody across the published 0076 and 0077 predecessors",
  rollback: "Canonical migration rollback preserves receipts and retries through the other command",
};
const say = (m) => console.log("Custody: " + m);
let stage = "inputs";
const mark = (m) => {
  stage = m;
  say("stage=" + m);
};
function git(args, extra = {}) {
  return execFileSync("git", ["-C", src, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    encoding: "utf8",
    env: { ...e, ...extra },
    maxBuffer: 4 << 20,
  }).trimEnd();
}
function one(s, a, b) {
  assert.equal(s.split(a).length, 2);
  return s.replace(a, b);
}
export function selectedBody(s, which) {
  const i = s.indexOf('test(\n  "' + titles[which] + '",');
  assert.ok(i >= 0);
  const j = s.indexOf("\n);", i);
  assert.ok(j > i);
  return s.slice(i, j + 3);
}
export function pickPrefixes(s, which) {
  const test = selectedBody(s, which),
    i = test.indexOf("coveringNewestPrefix("),
    j = test.indexOf("])) {", i);
  assert.ok(i >= 0 && j > i);
  const rows = [...test.slice(i, j).matchAll(/^\s*\[(\d+), "[a-zA-Z0-9]+"\],$/gm)].map(
    (m) => +m[1],
  );
  assert.ok(
    rows.length === new Set(rows).size &&
      rows.every((n) => Number.isInteger(n) && n >= 0 && n <= 163),
  );
  return rows;
}
// Only the fixture transport changes on the runner. Use the real pg pool and
// test-database roles in the exclusive Pod, not a Docker proxy or a mock. No
// production URL or credential is inherited; FD 3 is private to this child.

async function resolveMigrationHistoryFixture() {
  const { createReadStream } = await import("node:fs");
  const stream = createReadStream(null, { fd: 3, autoClose: true, encoding: "utf8" });
  let text = "";
  for await (const chunk of stream) {
    text += chunk;
    assert.ok(text.length <= 4096);
  }
  const f = JSON.parse(text);
  assert.match(f.serverUid, /^[0-9a-f-]{36}$/);
  for (const [key, user] of [
    ["adminUrl", "postgres"],
    ["migrationUrl", "occ_migrator"],
    ["applicationUrl", "occ_app"],
  ]) {
    const u = new URL(f[key]);
    assert.equal(u.hostname, "127.0.0.1");
    assert.equal(u.port, String(f.port));
    assert.equal(u.username, user);
    assert.equal(u.pathname, "/postgres");
    assert.match(u.password, /^[0-9a-f]{64}$/);
  }
  const admin = new pg.Pool({
    connectionString: f.adminUrl,
    max: 4,
    connectionTimeoutMillis: 5000,
  });
  admin.on("error", () => {});
  try {
    const row = (
      await admin.query(
        "SELECT current_user,session_user,current_setting('cluster_name') owner,current_setting('server_version_num') version",
      )
    ).rows[0];
    assert.deepEqual(row, {
      current_user: "postgres",
      session_user: "postgres",
      owner: f.serverUid,
      version: "180006",
    });
    return {
      ...f,
      admin,
      databasePrefix: "openclaw_custody",
      templateCache: createHistoryTemplateCache(),
    };
  } catch (error) {
    await admin.end();
    throw error;
  }
}
export function adapt(source) {
  const i = source.indexOf("async function resolveMigrationHistoryFixture() {"),
    j = source.indexOf("\n}", i);
  assert.ok(i >= 0 && j > i);
  let out = one(source, source.slice(i, j + 2), resolveMigrationHistoryFixture.toString());
  const start = out.indexOf("async function connectHistoryDatabase("),
    end = out.indexOf("\n}", start);
  const a = out.slice(start, end);
  out = one(
    out,
    a,
    one(
      a,
      'application.password = "occ-app-local";',
      "application.password = new URL(fixture.applicationUrl).password;",
    ),
  );
  // One rollback helper reopens an application connection. Use the Pod's actual
  // app role; the credential source changes, not any database privilege or check.
  const start2 = out.indexOf("async function assertUpgradedRevisionReadable("),
    end2 = out.indexOf("\n}", start2);
  const aa = out.slice(start2, end2);
  out = one(
    out,
    aa,
    one(
      aa,
      'application.password = "occ-app-local";',
      "application.password = new URL(db.applicationUrl).password;",
    ),
  );
  for (const label of Object.keys(titles))
    assert.equal(selectedBody(out, label), selectedBody(source, label));
  return out;
}
function loadRepair() {
  assert.equal(process.versions.node, "24.22.1");
  assert.equal(git(["rev-parse", "HEAD"]), base);
  assert.equal(git(["rev-parse", "HEAD^{tree}"]), baseTree);
  assert.equal(git(["hash-object", file]), "8d9891e4c0927917e6a6157ca2fdd9f48f074e28");
  const patch = fileURLToPath(new URL("./custody.patch", import.meta.url));
  assert.equal(
    createHash("sha256").update(fs.readFileSync(patch)).digest("hex"),
    "2228700e7559283b3a23922ecbd2297a0c09bd85f6825268743b2eb8c547c708",
  );
  const index = join(root, "repair.index");
  const ix = { GIT_INDEX_FILE: index };
  git(["read-tree", base], ix);
  git(["apply", "--unidiff-zero", "--cached", patch], ix);
  assert.equal(git(["diff", "--cached", "--name-only", base], ix), file);
  assert.equal(git(["write-tree"], ix), fixedTree);
  assert.equal(git(["rev-parse", ":" + file], ix), fixedBlob);
  const fixed = execFileSync("git", ["-C", src, "show", ":" + file], {
    encoding: "utf8",
    env: { ...e, ...ix },
    maxBuffer: 4 << 20,
  });
  fs.unlinkSync(index);
  return fixed;
}
function ranges(numbers) {
  const a = [...numbers].sort((x, y) => x - y),
    out = [];
  for (let i = 0; i < a.length;) {
    let j = i;
    while (j + 1 < a.length && a[j + 1] === a[j] + 1) j++;
    out.push(i === j ? String(a[i]) : a[i] + "-" + a[j]);
    i = j + 1;
  }
  return out.join(",") || "none";
}
async function batch(which, selected, testFile, connection, stop) {
  const title = titles[which],
    prefix = which === "custody" ? "populated canonical " : "prefix ",
    suffix = which === "custody" ? "" : " transaction";
  const args = [
    "--test",
    "--experimental-test-isolation=none",
    "--test-reporter=tap",
    "--test-name-pattern=^" + title + "$",
    "--test-skip-pattern=" +
      prefix +
      "(?!(?:" +
      selected.join("|") +
      ")" +
      suffix +
      "$)[0-9]+" +
      suffix +
      "$",
    testFile,
  ];
  const env = {
    PATH: e.PATH,
    HOME: root,
    TMPDIR: join(root, "tmp"),
    CI: "true",
    LANG: "C.UTF-8",
    NO_COLOR: "1",
  };
  const p = spawn(process.execPath, args, {
    cwd: src,
    env,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  p.stdio[3].on("error", () => {});
  p.stdio[3].end(JSON.stringify(connection));
  // The unchanged rollback test for prefix 114 has one more level of TAP:
  // it verifies deletion of the cleaned Namespace. Count its result, not just
  // its parent prefix, and reject unexpected extra assertions or skips.
  const expectDeletion = which === "rollback" && selected.includes(114);
  const expectedTotal = selected.length + 1 + Number(expectDeletion);
  const seen = new Map(),
    totals = new Map(),
    diag = new Set();
  let parentOK = false,
    parentSeen = false,
    bad = false,
    activePrefix,
    deletionPassed = false,
    tail = "",
    discard = false;
  function classify(line) {
    for (const [type, pt] of [
      ["module", /ERR_MODULE_NOT_FOUND|Cannot find package/],
      ["permission", /42501|permission denied/],
      ["connection", /ECONNREFUSED|connection terminated/i],
      ["assertion", /ERR_ASSERTION|deepStrictEqual/],
      ["storage", /no space left on device/i],
      ["timeout", /ETIMEDOUT|timed out/i],
    ])
      if (pt.test(line)) diag.add(type);
  }
  function parse(line) {
    classify(line);
    const prefixHeader = /^    # Subtest: prefix (\d+) transaction$/.exec(line);
    if (prefixHeader) activePrefix = Number(prefixHeader[1]);
    if (/^ {8,}(?:not )?ok \d+ - /.test(line)) {
      if (
        expectDeletion &&
        activePrefix === 114 &&
        !deletionPassed &&
        line === "        ok 1 - The cleaned Namespace accepts deletion"
      )
        deletionPassed = true;
      else bad = true;
    }
    const m =
      /^    (ok|not ok) \d+ - (?:populated canonical (\d+)|prefix (\d+) transaction)(.*)$/.exec(
        line,
      );
    if (m) {
      const n = Number(m[2] ?? m[3]);
      activePrefix = undefined;
      if (m[4].includes("# SKIP") && !selected.includes(n)) return;
      if (
        !selected.includes(n) ||
        seen.has(n) ||
        m[4] !== "" ||
        (which === "custody") !== Boolean(m[2])
      )
        bad = true;
      else {
        seen.set(n, m[1]);
        if (m[1] === "not ok") say(which + " failed-prefix=" + n);
      }
    }
    if (line === "ok 1 - " + title || line === "not ok 1 - " + title) {
      if (parentSeen) bad = true;
      parentSeen = true;
      parentOK = line.startsWith("ok");
    }
    const t = /^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(line);
    if (t) {
      if (totals.has(t[1])) bad = true;
      totals.set(t[1], +t[2]);
    }
  }
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (s) => {
    const a = s.split("\n");
    for (let i = 0; i < a.length; i++) {
      if (!discard) {
        if (tail.length + a[i].length > 8192) {
          discard = true;
          tail = "";
        } else tail += a[i];
      }
      if (i < a.length - 1) {
        if (!discard) parse(tail.trimEnd());
        tail = "";
        discard = false;
      }
    }
  });
  p.stderr.setEncoding("utf8");
  p.stderr.on("data", (s) => classify(s.slice(-16384)));
  const timeout = setTimeout(() => p.kill("SIGTERM"), Math.max(100, stop - Date.now()));
  let status;
  try {
    status = await new Promise((r, j) => {
      p.once("error", j);
      p.once("close", (rc, signal) => r({ rc, signal }));
    });
  } finally {
    clearTimeout(timeout);
  }
  const good = [...seen].filter(([, v]) => v === "ok").map(([n]) => n);
  const ok =
    status.rc === 0 &&
    !status.signal &&
    !bad &&
    parentOK &&
    parentSeen &&
    deletionPassed === expectDeletion &&
    totals.get("tests") === expectedTotal &&
    totals.get("pass") === expectedTotal &&
    selected.every((n) => seen.get(n) === "ok") &&
    ["fail", "cancelled", "skipped", "todo"].every((k) => totals.get(k) === 0);
  say(
    which +
      " selected=" +
      ranges(selected) +
      " passed=" +
      ranges(good) +
      " batch=" +
      (ok ? "pass" : "unqualified"),
  );
  if (expectDeletion)
    say("rollback namespace-deletion=" + (deletionPassed ? "passed" : "not-verified"));
  if (!ok) {
    say(
      "batch-summary expected=" +
        expectedTotal +
        " exit=" +
        (status.rc ?? "none") +
        " signaled=" +
        Boolean(status.signal) +
        " parent-passed=" +
        (parentOK && parentSeen) +
        " invalid-record=" +
        bad +
        " " +
        ["tests", "pass", "fail", "cancelled", "skipped", "todo"]
          .map((key) => key + "=" + (totals.get(key) ?? "absent"))
          .join(" "),
    );
    for (const category of diag) say("category=" + category);
  }
  return { ok, good };
}
async function main() {
  mark("exact-repair");
  const f = loadRepair();
  const selected = pickPrefixes(f, "rollback").filter((n) => n >= 105 && n <= 162);
  assert.deepEqual(
    selected,
    Array.from({ length: 58 }, (_, i) => 105 + i),
  );
  assert.ok(selectedBody(f, "rollback").includes('[114, "preLegacyProxySourceRetirement"]'));
  assert.ok(
    selectedBody(f, "rollback").includes("await assertLegacyProxySourceRetirement(child, db)"),
  );
  assert.equal(f.split('await context.test("The cleaned Namespace accepts deletion"').length, 2);
  const testFile = join(src, "tests/integration/.qualification-custody.test.mjs");
  const adapted = adapt(f);
  fs.writeFileSync(testFile, adapted, { flag: "wx", mode: 0o600 });
  try {
    execFileSync(process.execPath, ["--check", testFile], { stdio: "ignore" });
    const require = createRequire(join(src, "package.json")),
      pg = require("pg");
    assert.equal(typeof pg.Pool, "function");
    if (process.argv[2] === "inputs") {
      say("exact tree and test bodies verified");
      return;
    }
    assert.equal(process.argv[2], "prove");
    const live = await startPod(pg, fs.readFileSync(join(src, "migrations/init-local.sql")), mark);
    try {
      const connection = {
        port: live.port,
        serverUid: live.serverUid,
        adminUrl: live.adminUrl,
        migrationUrl: live.migrationUrl,
        applicationUrl: live.applicationUrl,
      };
      const flags = (
        await live.admin.query(
          "SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls FROM pg_roles WHERE rolname IN ('occ_app','occ_migrator') ORDER BY rolname",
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
      const until = Number(e.CATALOG_START) * 1000 + 1420 * 1000;
      assert.ok(Number.isFinite(until));
      const receipts = new Set();
      for (let i = 0; i < selected.length; i += 16) {
        if (Date.now() + 35000 >= until) break;
        const items = selected.slice(i, i + 16);
        mark("run-rollback");
        const result = await batch("rollback", items, testFile, connection, until);
        if (!result.ok) break;
        for (const n of items) receipts.add(n);
      }
      say(
        "rollback verified=" +
          ranges(receipts) +
          " missing=" +
          ranges(selected.filter((n) => !receipts.has(n))),
      );
      assert.deepEqual([...receipts], selected);
    } finally {
      try {
        await live.admin.end();
      } finally {
        await live.stop();
      }
    }
  } finally {
    fs.unlinkSync(testFile);
  }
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
if (process.env.CUSTODY_LIBRARY_ONLY !== "1")
  (process.argv[2] === "cleanup" ? cleanup(mark) : main()).catch(() => {
    say("failed stage=" + stage);
    process.exitCode = 1;
  });
