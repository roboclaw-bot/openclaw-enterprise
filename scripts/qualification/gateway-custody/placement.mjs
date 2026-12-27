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
const candidate = "fe5f0921d429d262ee791b6f470aee2d234898ef",
  tree = "e8548f6aa5db111aed8b7661a503173730778302";
const file = "tests/integration/postgres-migration-compatibility.test.mjs",
  helper = "tests/integration/postgres-gateway-placement-upgrade.ts";
const titles = {
  main: "Canonical migration commands preserve main data and serialize fresh/repeat runners",
  rollback: "Canonical migration rollback preserves receipts and retries through the other command",
  custody:
    "Canonical migration preserves pending SandboxPolicy custody across the published 0076 and 0077 predecessors",
  provider: "Canonical migration completes a Provider lineage after later canonical migrations",
};
const groups = [];
for (const [n, h] of [
  [164, "preGatewayVersionPlacements"],
  [163, "preGatewayVersionChecks"],
]) {
  const rows = [
    ["main", [["canonical-" + n, "populated canonical " + h]]],
    ["rollback", [["rollback-" + n, "prefix " + n + " transaction"]]],
    ["custody", [["custody-" + n, "populated canonical " + n]]],
    ["provider", [["provider-" + n, h]]],
  ];
  if (n === 164)
    rows[0][1].unshift(
      ["fresh-absent", "fresh absent schemas"],
      [
        "placement-upgrade",
        "Gateway placement upgrade preserves 0166 receipts and fences dispatch",
      ],
    );
  for (const [kind, leaves] of rows)
    groups.push({ group: kind + "-" + n, title: titles[kind], leaves, n });
}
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
      } else if (m[1].length === 4 && known.has(m[4]) && !rows.has(m[4]))
        rows.set(m[4], m[2] === "ok");
      else invalid = true;
    }
    if (l === "    1.." + leaves.length) plan++;
  }
  const exact = (s) => lines.filter((l) => l === s).length === 1;
  const expected = leaves.length + 1;
  const clean =
    !invalid &&
    parent === 1 &&
    okParent &&
    plan === 1 &&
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
  const copy = adapt(srcFile);
  for (const t of Object.values(titles)) assert.equal(body(srcFile, t), body(copy, t));
  for (const b of Object.values(titles).map((t) => body(srcFile, t)))
    for (const [n, h] of [
      [163, "preGatewayVersionChecks"],
      [164, "preGatewayVersionPlacements"],
    ])
      assert(b.includes("[" + n + ', "' + h + '"]'));
  const main = body(srcFile, titles.main);
  for (const literal of [
    "Gateway placement upgrade preserves 0166 receipts and fences dispatch",
    "if (!schemas) {\n            await assertLegacyGatewayWriterFenced(db);",
    "await assertGatewayPlacementUpgrade(",
    'await runHistoryCommand(db, "production", "--require-current")',
  ])
    assert(main.includes(literal));
  return copy;
}
async function execute(g, path, connection, until) {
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
    stdio: ["ignore", "pipe", "pipe", "pipe"],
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
    const v = verdict(g, tap, exit, signal);
    for (const [k, s] of v.rows) say("case=" + k + " result=" + s);
    say(
      "group=" +
        g.group +
        " qualified=" +
        (v.ok && !overflow) +
        " exit=" +
        (exit ?? "none") +
        " selected=" +
        g.leaves.length,
    );
    if (!v.ok || overflow) {
      for (const c of v.diagnostic) say("category=" + c);
      if (overflow) say("category=output-limit");
    }
    return v.ok && !overflow;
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
    [file]: "051ce546acddda45587a94835b04ed379498ad10",
    [helper]: "ee605d6df657248ef4666f0dc0519e878dc3d556",
    "migrations/meta/_canonical-history.json": "f9de9a44ed24191b83f045c2e0c81b68de297681",
    "migrations/meta/_journal.json": "59acb10a027ea0799a88d21ac1bdecaac8fd29ac",
    "scripts/migrate-production.ts": "19e52e0df83effda4e6be8f39e8af808e3bed427",
    "scripts/migration-history.mjs": "3a1032f293523ccbd070964097d0d2c6c64a8864",
  }))
    assert.equal(git("hash-object", p), v);
  assert.equal(git("rev-parse", "HEAD:migrations"), "16607c2be7d13e77e459a2f0909454313e08fe19");
  assert.equal(
    createHash("sha256")
      .update(fs.readFileSync(join(src, "migrations/0167_gateway_version_placements.sql")))
      .digest("hex"),
    "a912e46951f57dbcc1472f5d518d3727e2f3967989366578d5d69d47265913e9",
  );
  const test = join(src, "tests/integration/.qualification-placement.test.mjs"),
    f = fs.readFileSync(join(src, file), "utf8");
  fs.writeFileSync(test, tests(f), { flag: "wx", mode: 0o600 });
  try {
    execFileSync(process.execPath, ["--check", test], { stdio: "ignore" });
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
      const done = new Set();
      for (const g of groups) {
        if (Date.now() + 35000 >= end) break;
        mark(g.group);
        if (await execute(g, test, conn, end)) done.add(g.group);
      }
      for (const n of [164, 163]) {
        const gs = groups.filter((g) => g.n === n);
        const total = gs.reduce((a, g) => a + g.leaves.length, 0),
          qualified = gs.reduce((a, g) => a + (done.has(g.group) ? g.leaves.length : 0), 0);
        say("prefix=" + n + " qualified=" + qualified + " requested=" + total);
      }
      assert.equal(done.size, groups.length);
    } finally {
      try {
        await live.admin.end();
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
