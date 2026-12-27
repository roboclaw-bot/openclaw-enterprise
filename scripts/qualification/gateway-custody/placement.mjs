import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { startPod, cleanup } from "../gateway-catalog/pod.mjs";
import { adapt } from "./matrix.mjs";

const e = process.env,
  src = e.CATALOG_SRC,
  root = e.CATALOG_ROOT;
const candidate = "0f3db8e7bcbbe54fa62af65eccf16b317e60dcaa",
  tree = "0667cf0a3c3930649919aeec911be4f5b8a4d8e5";
const file = "tests/integration/postgres-migration-compatibility.test.mjs",
  helper = "tests/integration/postgres-gateway-placement-upgrade.ts";
const titles = {
  main: "Canonical migration commands preserve main data and serialize fresh/repeat runners",
  rollback: "Canonical migration rollback preserves receipts and retries through the other command",
  custody:
    "Canonical migration preserves pending SandboxPolicy custody across the published 0076 and 0077 predecessors",
  provider: "Canonical migration completes a Provider lineage after later canonical migrations",
};
const direct =
  "Gateway continuation upgrade preserves completed and active 0167 placement receipts";
const restoreTitle = "Restored published prefixes upgrade to a reviewed completed catalog";
const groups = [
  ["direct", 165, direct, "continuation-upgrade", direct],
  ["rollback", 165, titles.rollback, "rollback-165", "prefix 165 transaction"],
  ["restore", 165, restoreTitle, "restore-165", "restored prefix 165 upgrades to completed"],
  ["provider", 165, titles.provider, "provider-165", "preGatewayVersionContinuations"],
  ["main", 165, titles.main, "canonical-165", "populated canonical preGatewayVersionContinuations"],
  ["custody", 165, titles.custody, "custody-165", "populated canonical 165"],
  ["rollback", 164, titles.rollback, "rollback-164", "prefix 164 transaction"],
].map(([kind, n, title, key, name]) => ({
  group: kind + "-" + n,
  n,
  title,
  leaves: [[key, name]],
}));
const say = (s) => console.log("Placement: " + s);
let stage = "inputs";
const mark = (s) => {
  stage = s;
  say("stage=" + s);
};
const git = (...args) =>
  execFileSync("git", ["-C", src, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function siblings(source, group) {
  const title = group.title,
    kind = group.group.split("-")[0];
  const section = source.split('test(\n  "' + title + '",')[1].split("\n);")[0];
  if (kind === "restore") {
    assert(section.includes("const latestPrefix = entries.length - 1;"));
    assert(section.includes("const name = prefix === 88 ? history : `predecessor ${prefix}`;"));
    assert(section.includes('[88, "preStaticConnectionTemplates"]'));
    assert(section.includes('[165, "preGatewayVersionContinuations"]'));
    assert(
      section.includes("const prefixes = [51];") &&
        section.includes("for (let prefix = 63; prefix < entries.length; prefix += 1)"),
    );
    assert(section.includes("`restored prefix ${prefix} upgrades to completed`"));
    assert.equal((section.match(/\bcontext\.test\(/g) ?? []).length, 2);
    return [
      "preStaticConnectionTemplates",
      "predecessor 165",
      ...[51, ...Array.from({ length: 103 }, (_, i) => 63 + i)].map(
        (n) => "restored prefix " + n + " upgrades to completed",
      ),
    ];
  }
  const i = section.indexOf("coveringNewestPrefix(");
  const stop = section.indexOf("\n    ]", i);
  assert(i >= 0 && stop > i);
  const pairs = [...section.slice(i, stop).matchAll(/^\s*\[(\d+), "([A-Za-z0-9]+)"\],$/gm)];
  const fixed = [...section.matchAll(/\bcontext\.test\(\s*"([^"\n]+)"/g)].map((m) => m[1]);
  const names = pairs.map(([, n, h]) =>
    kind === "main"
      ? "populated canonical " + h
      : kind === "provider"
        ? h
        : kind === "custody"
          ? "populated canonical " + n
          : "prefix " + n + " transaction",
  );
  if (kind === "main") names.push("fresh absent schemas", "fresh owner-only schemas");
  names.push(...fixed);
  assert.equal(new Set(names).size, names.length);
  assert.equal(
    (section.match(/\bcontext\.test\(/g) ?? []).length,
    fixed.length + (kind === "main" ? 2 : 1),
  );
  for (const [, leaf] of group.leaves) assert(names.includes(leaf));
  return names;
}
export function argumentsFor(group, path, source) {
  const { title, leaves } = group;
  const wanted = new Set(leaves.map(([, n]) => n));
  if (group.title === direct)
    return [
      "--test",
      "--experimental-test-isolation=none",
      "--test-reporter=tap",
      "--test-name-pattern=^" + esc(direct) + "$",
      path,
    ];
  const names = siblings(source, group).filter((n) => !wanted.has(n));
  return [
    "--test",
    "--experimental-test-isolation=none",
    "--test-reporter=tap",
    "--test-name-pattern=^" + esc(title) + "$",
    "--test-skip-pattern=(?:^| )(?:" + names.map(esc).join("|") + ")$",
    "" + path,
  ];
}
export function verdict({ group, title, leaves }, tap, exit, signal) {
  const lines = tap.split(/\r?\n/),
    known = new Map(leaves.map(([k, n]) => [n, k])),
    rows = new Map();
  const top = title === direct;
  let invalid = false,
    parent = 0,
    okParent = false,
    plan = 0;
  for (const l of lines) {
    const m = /^( *)(ok|not ok) (\d+) - (.*)$/.exec(l);
    if (m) {
      if (m[1].length === 0 && m[4] === title && m[3] === "1") {
        parent++;
        okParent = m[2] === "ok";
        if (top) rows.set(title, okParent);
      } else if (m[1].length === 4 && known.has(m[4]) && !rows.has(m[4]))
        rows.set(m[4], m[2] === "ok");
      else invalid = true;
    }
    if (l === "    1.." + leaves.length) plan++;
  }
  const exact = (s) => lines.filter((l) => l === s).length === 1;
  const expected = leaves.length + Number(!top);
  const clean =
    !invalid &&
    parent === 1 &&
    okParent &&
    plan === Number(!top) &&
    exact("1..1") &&
    [
      "# tests " + expected,
      "# suites 0",
      "# pass " + expected,
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ].every(exact);
  const ok = exit === 0 && !signal && clean && leaves.every(([, name]) => rows.get(name) === true);
  const diagnostic = [];
  for (const [category, rx] of [
    ["assertion", /ERR_ASSERTION|deepStrictEqual/],
    ["history-unsupported", /MIGRATION_HISTORY_UNSUPPORTED/],
    ["placement-pending", /MIGRATION_GATEWAY_INSPECTION_PENDING/],
    ["dependency", /ERR_MODULE_NOT_FOUND|Cannot find package/],
    ["connection", /ECONNREFUSED|connection terminated/i],
    ["permission", /42501|permission denied/i],
    ["deadline", /ETIMEDOUT|timed out/i],
  ])
    if (!ok && rx.test(tap)) diagnostic.push(category);
  return {
    ok,
    rows: leaves.map(([key, name]) => [
      key,
      rows.has(name) ? (rows.get(name) ? "pass" : "fail") : "absent",
    ]),
    diagnostic,
  };
}
function tests(srcFile) {
  const body = (s, title) => {
    const key = 'test(\n  "' + title + '",';
    assert.equal(s.split(key).length, 2);
    const i = s.indexOf(key),
      j = s.indexOf("\n);", i);
    assert(j > i);
    return s.slice(i, j + 3);
  };
  // Preserve every registered body; replace only fixture discovery/connection and the
  // two stock Docker exec transports with the same PG tools in the attested Pod.
  let copy = adapt(srcFile);
  function one(from, to) {
    assert.equal(copy.split(from).length, 2);
    copy = copy.replace(from, () => to);
  }
  one('databasePrefix: "openclaw_custody",', 'databasePrefix: "openclaw_catalog_cont",');
  function archiveRPC(op, name, bytes) {
    return new Promise((resolve, reject) => {
      if (typeof process.send !== "function") return reject(Error("Archive transport unavailable"));
      const onReply = (r) =>
        r?.ok === true ? resolve(r.data) : reject(Error("Archive transport failed"));
      process.once("message", onReply);
      process.send({ op, name, bytes }, (err) => {
        if (err) {
          process.removeListener("message", onReply);
          reject(Error("Archive transport failed"));
        }
      });
    });
  }
  const fn = (name) => {
    const sig = "async function " + name + "(",
      i = copy.indexOf(sig),
      j = copy.indexOf("\n}", i);
    assert(i >= 0 && j > i);
    return copy.slice(i, j + 2);
  };
  const dump = fn("dumpHistoryArchive"),
    restore = fn("restoreHistoryArchive");
  assert(
    dump.includes('["exec", fixture.container, "pg_dump", "-U", "postgres", "-Fc", database.name]'),
  );
  assert(
    restore.includes('["exec", "-i", fixture.container, "pg_restore", "-U", "postgres"]') &&
      restore.includes(
        '[...command, "--exit-on-error", "--single-transaction", "-d", restored.name]',
      ) &&
      restore.includes("restore.child.stdin.end(archive);"),
  );
  one(
    dump,
    archiveRPC.toString() +
      "\nasync function dumpHistoryArchive(fixture,database){return archiveRPC('dump',database.name);}",
  );
  one(
    restore,
    "async function restoreHistoryArchive(context, fixture, archive){ const restored=await historyDatabase(context,fixture,'restore',{schemas:false}); await archiveRPC('restore',restored.name,archive); return restored; }",
  );
  for (const t of [...Object.values(titles), restoreTitle])
    assert.equal(body(srcFile, t), body(copy, t));
  assert(srcFile.includes("registerPostgresMigrationTransactionCommandCases({"));
  for (const t of Object.values(titles))
    assert(body(srcFile, t).includes('[165, "preGatewayVersionContinuations"]'));
  return copy;
}
async function execute(g, path, connection, until, live, original) {
  const archiveCase = g.group === "restore-165";
  const p = spawn(process.execPath, argumentsFor(g, path, fs.readFileSync(path, "utf8")), {
    cwd: src,
    env: {
      PATH: e.PATH,
      HOME: root,
      TMPDIR: join(root, "tmp"),
      CI: "true",
      LANG: "C.UTF-8",
      NO_COLOR: "1",
    },
    serialization: "advanced",
    stdio: ["ignore", "pipe", "pipe", "pipe", ...(archiveCase ? ["ipc"] : [])],
  });
  let transport = "none",
    issued,
    task;
  if (archiveCase)
    p.on("message", (msg) => {
      if (task) {
        transport = "failed";
        p.kill("SIGTERM");
        return;
      }
      task = (async () => {
        try {
          if (msg?.op === "dump" && transport === "none") {
            assert(
              /^openclaw_catalog_cont_previous_[a-f0-9]{8}$/.test(msg.name) &&
                msg.bytes === undefined,
            );
            issued = await live.dump(msg.name);
            assert(
              Buffer.isBuffer(issued) &&
                issued.length <= 32 << 20 &&
                issued.subarray(0, 5).toString() === "PGDMP",
            );
            transport = "dumped";
            p.send({ ok: true, data: issued });
          } else {
            assert(
              msg?.op === "restore" &&
                transport === "dumped" &&
                /^openclaw_catalog_cont_restore_[a-f0-9]{8}$/.test(msg.name),
            );
            assert(Buffer.isBuffer(msg.bytes) && msg.bytes.equals(issued));
            await live.restore(msg.name, msg.bytes);
            transport = "restored";
            issued = undefined;
            p.send({ ok: true });
          }
        } catch {
          transport = "failed";
          if (p.connected) p.send({ ok: false });
        }
      })().finally(() => {
        task = undefined;
      });
    });
  p.stdio[3].on("error", () => {});
  p.stdio[3].end(JSON.stringify(connection));
  let tap = "",
    err = "",
    overflow = false;
  const collect = (x, stderr) => {
    if (overflow) return;
    if (tap.length + err.length + x.length > 8 << 20) {
      overflow = true;
      p.kill("SIGTERM");
      return;
    }
    if (stderr) err += x;
    else tap += x;
  };
  p.stdout.setEncoding("utf8");
  p.stderr.setEncoding("utf8");
  p.stdout.on("data", (s) => collect(s, false));
  p.stderr.on("data", (s) => collect(s, true));
  const tm = setTimeout(() => p.kill("SIGTERM"), Math.max(1, until - Date.now()));
  try {
    const [exit, signal] = await new Promise((ok, bad) => {
      p.once("error", bad);
      p.once("close", (rc, s) => ok([rc, s]));
    });
    if (task) await task;
    if (archiveCase && transport === "restored")
      say("private archive bytes dumped and restored in the owned Pod");
    const binaryOK = !archiveCase || transport === "restored";
    const v = verdict(g, tap, exit, signal);
    const skips = [...tap.matchAll(/^# skipped (\d{1,2})$/gm)];
    const skipped = skips.length === 1 ? skips[0][1] : "unknown";
    for (const [k, s] of v.rows) say("case=" + k + " result=" + s);
    say(
      "group=" +
        g.group +
        " qualified=" +
        (v.ok && !overflow && binaryOK) +
        " exit=" +
        (exit ?? "none") +
        " selected=" +
        g.leaves.length +
        " skipped=" +
        skipped,
    );
    if (!v.ok || overflow || !binaryOK) {
      if (!binaryOK) say("category=archive-transport");
      if (!v.diagnostic.length && !overflow && !archiveCase) say("category=unclassified");
      const adapted = fs.readFileSync(path, "utf8").split("\n"),
        orig = original.split("\n");
      const frames = new Set();
      for (const m of (tap + "\n" + err).matchAll(
        /(?:^|[/( ])(\.qualification-placement\.test\.mjs|postgres-migration-transaction-command-cases\.ts|postgres-gateway-continuation-upgrade\.ts|postgres-gateway-placement-upgrade\.ts|migration-history\.mjs):([1-9]\d{0,5}):\d+/gm,
      )) {
        let name = m[1],
          n = Number(m[2]);
        if (name.startsWith(".")) {
          // Resolve an unchanged source window only when unique in the pinned original.
          if (n < 2 || n >= adapted.length) continue;
          const chunk = adapted.slice(n - 2, n + 1).join("\n"),
            full = orig.join("\n"),
            i = full.indexOf(chunk);
          if (!chunk || i < 0 || full.lastIndexOf(chunk) !== i) continue;
          n = full.slice(0, i).split("\n").length + 1;
          name = "postgres-migration-compatibility.test.mjs";
        }
        if (frames.size < 10) frames.add(name + ":" + n);
      }
      for (const f of frames) say("frame=" + f);
      for (const c of v.diagnostic) say("category=" + c);
      if (overflow) say("category=output-limit");
    }
    return v.ok && !overflow && binaryOK;
  } finally {
    clearTimeout(tm);
  }
}
async function main() {
  mark("immutable-inputs");
  assert.equal(process.versions.node, "24.22.1");
  assert.equal(git("rev-parse", "HEAD"), candidate);
  assert.equal(git("rev-parse", "HEAD^{tree}"), tree);
  for (const [p, v] of Object.entries({
    [file]: "be1d08824dc6c19932326aa75258b414c8a1c336",
    "tests/integration/postgres-gateway-continuation-upgrade.ts":
      "bd48937b4b8db1feff15e61a2e16247866403586",
    "tests/integration/postgres-migration-transaction-command-cases.ts":
      "83d4d3b4266309a40755edbbdc2c28c13a3d762e",
    [helper]: "ee605d6df657248ef4666f0dc0519e878dc3d556",
    "migrations/meta/_canonical-history.json": "d1cdf7904e2c573ddb9b147c038c93a430255f57",
    "migrations/meta/_journal.json": "f20faf57c6824a5cd4b567b30ec9ff4f321eeeb0",
    "scripts/migrate-production.ts": "19e52e0df83effda4e6be8f39e8af808e3bed427",
    "scripts/migration-history.mjs": "582be0cbbdcb58f67e4c3173a8c25f5517f40b79",
  }))
    assert.equal(git("hash-object", p), v);
  assert.equal(git("rev-parse", "HEAD:migrations"), "eeb63ed19d9ad9afe0b4eec3d93e61679480bacb");
  assert.equal(
    createHash("sha256")
      .update(fs.readFileSync(join(src, "migrations/0168_gateway_version_continuations.sql")))
      .digest("hex"),
    "462261b55fd5cae3577937c3fbc0df1e3d338173dab0f742075a3174d489a5a6",
  );
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  const manifest = JSON.parse(
    fs.readFileSync(join(src, "migrations/meta/_canonical-history.json")),
  );
  assert.equal(manifest.entries.length, 166);
  assert.equal(
    manifest.catalogs.preGatewayVersionContinuations,
    "07d02aa18c2bb2d36c07ead1351c17ad60b650d07e381fa125e29fd554cb5cb0",
  );
  assert.equal(
    manifest.catalogs.completed,
    "97adfbf897e4727c763ff66115037567bfd0e1c65d66ffb1bb39402653c19cdd",
  );
  assert.equal(manifest.logicalRestoreCatalogs[manifest.catalogs.completed].length, 10);
  const cmds = fs.readFileSync(
    join(src, "tests/integration/postgres-migration-transaction-command-cases.ts"),
    "utf8",
  );
  assert.equal(cmds.split('"' + direct + '"').length, 2);
  const test = join(src, "tests/integration/.qualification-placement.test.mjs"),
    f = fs.readFileSync(join(src, file), "utf8");
  fs.writeFileSync(test, tests(f), { flag: "wx", mode: 0o600 });
  try {
    execFileSync(process.execPath, ["--check", test], { stdio: "ignore" });
    for (const g of groups) argumentsFor(g, test, f);
    const require = createRequire(join(src, "package.json")),
      pg = require("pg");
    assert.equal(typeof pg.Pool, "function");
    if (process.argv[2] === "inputs") {
      say("source and selectors verified");
      return;
    }
    assert.equal(process.argv[2], "prove");
    const live = await startPod(pg, fs.readFileSync(join(src, "migrations/init-local.sql")), mark);
    try {
      const conn = Object.fromEntries(
        ["port", "serverUid", "adminUrl", "migrationUrl", "applicationUrl"].map((k) => [
          k,
          live[k],
        ]),
      );
      const roles = (
        await live.admin.query(
          "SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls FROM pg_roles WHERE rolname IN ('occ_app','occ_migrator') ORDER BY rolname",
        )
      ).rows;
      assert.deepEqual(
        roles.map((x) => x.rolname),
        ["occ_app", "occ_migrator"],
      );
      assert(
        roles.every(
          (x) =>
            x.rolcanlogin && !x.rolsuper && !x.rolcreatedb && !x.rolcreaterole && !x.rolbypassrls,
        ),
      );
      assert.equal(
        (await live.admin.query("SHOW server_version_num")).rows[0].server_version_num,
        "180006",
      );
      say("postgres-18-6 stock-roles verified");
      const end = Number(e.CATALOG_START) * 1000 + 1420000;
      assert(Number.isFinite(end));
      const dbs = async () =>
        (
          await live.admin.query(
            "select datname from pg_database where not datistemplate order by datname",
          )
        ).rows.map((r) => r.datname);
      assert.deepEqual(await dbs(), ["openclaw_enterprise", "postgres"]);
      const done = new Set();
      for (const g of groups) {
        if (Date.now() + 35000 >= end) break;
        mark(g.group);
        if (await execute(g, test, conn, end, live, f)) done.add(g.group);
        assert.deepEqual(await dbs(), ["openclaw_enterprise", "postgres"]);
      }
      for (const n of [165, 164]) {
        const gs = groups.filter((g) => g.n === n);
        const total = gs.reduce((a, g) => a + g.leaves.length, 0),
          qualified = gs.reduce((a, g) => a + (done.has(g.group) ? g.leaves.length : 0), 0);
        say("prefix=" + n + " qualified=" + qualified + " requested=" + total);
      }
      assert.equal(done.size, groups.length);
    } finally {
      try {
        // Stock node:test after hooks normally remove every fixture DB and template.
        // On interruption only the generated DBs in this exclusive Pod may be removed.
        try {
          const list = async () =>
            (
              await live.admin.query(
                "SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname",
              )
            ).rows.map((r) => r.datname);
          for (const name of await list()) {
            if (["openclaw_enterprise", "postgres"].includes(name)) continue;
            assert(
              /^openclaw_catalog_cont_[a-z0-9_]+_[a-f0-9]{8}$/.test(name) && name.length <= 63,
            );
            await live.admin.query("DROP DATABASE " + name + " WITH (FORCE)");
          }
          assert.deepEqual(await list(), ["openclaw_enterprise", "postgres"]);
          say("fixture databases and templates absent");
        } finally {
          await live.admin.end();
        }
      } finally {
        await live.stop();
      }
    }
  } finally {
    fs.unlinkSync(test);
  }
}
export { groups, tests };
process.umask(0o077);
if (e.PLACEMENT_LIBRARY_ONLY !== "1")
  (process.argv[2] === "cleanup" ? cleanup(mark) : main()).catch(() => {
    say("failed stage=" + stage);
    process.exitCode = 1;
  });
