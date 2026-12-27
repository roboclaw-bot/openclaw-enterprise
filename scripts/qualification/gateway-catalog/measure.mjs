import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startPod, cleanup } from "./pod.mjs";

const env = process.env,
  src = env.CATALOG_SRC,
  priv = env.CATALOG_ROOT,
  project = env.CATALOG_PROJECT;
const candidate = "3100ff98875273f6e2105f2b8bb6f6fcc7946e8d";
const control = "07d02aa18c2bb2d36c07ead1351c17ad60b650d07e381fa125e29fd554cb5cb0";
const restoreControl = "c314e6b01c1bbeec82ed76489fd7adb2f302234e8a201072369dcf372e6b4203";
const sqlHash = "462261b55fd5cae3577937c3fbc0df1e3d338173dab0f742075a3174d489a5a6";
const hex = /^[0-9a-f]{64}$/;
function cmd(name, args) {
  return execFileSync(name, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
    maxBuffer: 8 << 20,
  }).trim();
}
const git = (...args) => cmd("git", ["-C", src, ...args]);
const hash = (b) => createHash("sha256").update(b).digest("hex");
const names = [
  "historyAdmin",
  "historyDatabaseName",
  "createHistoryTemplateCache",
  "createPrefixTemplateDatabase",
  "buildPrefixTemplate",
  "ensurePrefixTemplate",
  "cleanupHistoryTemplates",
  "historyDatabase",
  "installCanonicalPrefix",
  "installProviderCompletedHistory",
  "historyReceipts",
];
function stockText(file) {
  const text = names
    .map((n) => {
      const matches = [...file.matchAll(new RegExp("^(?:async )?function " + n + "\\(", "gm"))];
      assert.equal(matches.length, 1);
      const a = matches[0].index,
        b = file.indexOf("\n}", a);
      assert.ok(b > a);
      return file.slice(a, b + 2);
    })
    .join("\n\n");
  return (
    "export function stock(bind){const {assert,pg,connectHistoryDatabase,randomUUID,mkdtemp,mkdir,readFile,writeFile,rm,tmpdir,join,createHash,drizzle,migrate,migrationsDirectory,providerMigrationsDirectory,providerMigrationTags}=bind;\n" +
    text +
    "\nreturn {" +
    names.join(",") +
    "};\n}\n"
  );
}
let stage = "inputs";
const mark = (fixed) => {
  stage = fixed;
  console.log("Catalog: stage=" + fixed);
};

const receipt = (key, d) => {
  assert.match(d, hex);
  console.log("Catalog: " + key + " digest=" + d);
};
async function main() {
  assert.equal(process.versions.node, "24.22.1");
  assert.match(project, /^oce-catalog-[0-9]+-[0-9]+$/);
  mark("git-pins");
  assert.equal(git("rev-parse", "HEAD"), candidate);
  assert.equal(git("rev-parse", "HEAD^{tree}"), "6cceebb201d7b2cb689a5cb0bf248d9efee9e363");
  const test = "tests/integration/postgres-migration-compatibility.test.mjs";
  for (const [f, id] of Object.entries({
    "migrations/meta/_journal.json": "f20faf57c6824a5cd4b567b30ec9ff4f321eeeb0",
    "migrations/0168_gateway_version_continuations.sql": "6994af6e141ba7096164c1afb56162215179b7e7",
    "migrations/0167_gateway_version_placements.sql": "134a91746c31007c3aae206e2d78f1fb3f548d87",
    "scripts/migration-history.mjs": "3a1032f293523ccbd070964097d0d2c6c64a8864",
    [test]: "051ce546acddda45587a94835b04ed379498ad10",
    "scripts/migration-catalog.ts": "e9e0f0e2760478d54a9b9a15d211fdcb254f7ac8",
    "migrations/init-local.sql": "9ec4124dffef0fec0d70115cdba766728f3d8b3a",
    "migrations/meta/_canonical-history.json": "f9de9a44ed24191b83f045c2e0c81b68de297681",
    "pnpm-lock.yaml": "baa8b43f4e8c44d18b6cd7cc515744c9198e0933",
  }))
    assert.equal(git("hash-object", f), id);
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  mark("migration-inputs");
  const migrationsDirectory = join(src, "migrations"),
    providerMigrationsDirectory = join(src, "tests/fixtures/migrations/provider-completed");
  const j = JSON.parse(await readFile(join(migrationsDirectory, "meta/_journal.json"))),
    m = JSON.parse(await readFile(join(migrationsDirectory, "meta/_canonical-history.json")));
  assert.equal(j.entries.length, 166);
  assert.equal(m.entries.length, 165);
  assert.equal(m.catalogs.completed, control);
  assert.equal(m.logicalRestoreCatalogs[control].length, 9);
  assert(m.logicalRestoreCatalogs[control].includes(restoreControl));
  assert.equal(
    m.catalogs.preGatewayVersionPlacements,
    "95d0ec0384b7c752fb2819608125f453453cd2a98758044bb3b114214c5cfe3f",
  );
  assert.equal(j.entries.at(-1).tag, "0168_gateway_version_continuations");
  assert.equal(m.entries.at(-1).tag, "0167_gateway_version_placements");
  assert.deepEqual(
    j.entries.slice(0, -1),
    m.entries.map(({ sha256, ...rest }) => rest),
  );
  for (const e of m.entries)
    assert.equal(hash(await readFile(join(migrationsDirectory, e.tag + ".sql"))), e.sha256);
  assert.equal(
    hash(await readFile(join(migrationsDirectory, j.entries.at(-1).tag + ".sql"))),
    sqlHash,
  );
  const canonical = [...m.entries, { ...j.entries.at(-1), sha256: sqlHash }];
  const provider = [...m.compatibleLineages.providerCompleted.entries, ...canonical.slice(31)];
  assert.equal(provider.length, 166);
  const source = await readFile(join(src, test), "utf8");
  // Take the historical lower bounds from the pinned restore test, using the
  // effective journal length including the migration under measurement.
  const restoreTest = source
    .split('"Restored published prefixes upgrade to a reviewed completed catalog",')[1]
    ?.split("\n);")[0];
  assert.ok(restoreTest);
  const selector =
    /const prefixes = \[(\d+)\];\s*for \(let prefix = (\d+); prefix < entries\.length; prefix \+= 1\) \{\s*prefixes\.push\(prefix\);\s*\}/.exec(
      restoreTest,
    );
  assert.ok(selector);
  assert.ok(restoreTest.includes('[164, "preGatewayVersionPlacements"]'));
  const restorePrefixes = [
    Number(selector[1]),
    ...Array.from(
      { length: canonical.length - Number(selector[2]) },
      (_, i) => Number(selector[2]) + i,
    ),
  ];
  assert.deepEqual(restorePrefixes, [51, ...Array.from({ length: 103 }, (_, i) => 63 + i)]);
  // Classify only the already-published 0167 prefixes, never the unregistered suffix.
  const historySource = await readFile(join(src, "scripts/migration-history.mjs"), "utf8");
  const cs = historySource.indexOf("function catalogAtMigrationCount("),
    ce = historySource.indexOf("\n}", cs);
  assert(cs >= 0 && ce > cs);
  const { catalogAtMigrationCount: oldName } = await import(
    "data:text/javascript;base64," +
      Buffer.from("export " + historySource.slice(cs, ce + 2)).toString("base64")
  );
  assert.equal(oldName(164, 165), "preGatewayVersionPlacements");
  assert.equal(oldName(165, 165), "completed");
  assert(restorePrefixes.every((n) => hex.test(m.catalogs[oldName(n, 165)])));
  const setText = source.match(/const providerMigrationTags = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(setText);
  const providerMigrationTags = new Set(
    [...setText[1].matchAll(/"([a-z0-9_]+)"/g)].map((x) => x[1]),
  );
  assert.equal(providerMigrationTags.size, 5);
  mark("dependency-versions");
  const dep = createRequire(join(src, "packages/occ/package.json"));
  const { drizzle } = dep("drizzle-orm/node-postgres"),
    { migrate } = dep("drizzle-orm/node-postgres/migrator"),
    pg = dep("pg");
  const { dirname } = await import("node:path");
  async function version(spec, name) {
    let dir = dirname(dep.resolve(spec));
    for (let i = 0; i < 8; i++) {
      try {
        const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
        if (pkg.name === name) return pkg.version;
      } catch {}
      dir = dirname(dir);
    }
    throw Error();
  }
  assert.equal(await version("drizzle-orm/node-postgres", "drizzle-orm"), "0.45.4");
  assert.equal(await version("pg", "pg"), "8.23.1");
  assert.ok(
    typeof pg.Client === "function" &&
      typeof pg.Pool === "function" &&
      typeof drizzle === "function" &&
      typeof migrate === "function",
  );
  mark("catalog-exports");
  const { catalogDigest, migrationCatalog } = await import(
    pathToFileURL(join(src, "scripts/migration-catalog.ts"))
  );
  assert.ok(typeof catalogDigest === "function" && typeof migrationCatalog === "function");
  mark("stock-helper-bindings");
  async function connectHistoryDatabase(fixture, name, clients) {
    const m = new URL(fixture.migrationUrl),
      a = new URL(fixture.applicationUrl);
    m.pathname = a.pathname = "/" + name;
    const migrator = new pg.Client({ connectionString: m.toString() }),
      app = new pg.Client({ connectionString: a.toString() });
    clients.push(migrator, app);
    await migrator.connect();
    await app.connect();
    for (const [client, role] of [
      [migrator, "occ_migrator"],
      [app, "occ_app"],
    ]) {
      const r = await client.query(
        "select current_user,session_user,current_database() db,current_setting('cluster_name') owner",
      );
      assert.deepEqual(r.rows, [
        { current_user: role, session_user: role, db: name, owner: fixture.serverUid },
      ]);
    }
    return {
      ...fixture,
      name,
      migrationUrl: m.toString(),
      applicationUrl: a.toString(),
      migrator,
      app,
    };
  }
  const lib = (
    await import("data:text/javascript;base64," + Buffer.from(stockText(source)).toString("base64"))
  ).stock;
  const stock = lib({
    assert,
    pg,
    connectHistoryDatabase,
    randomUUID,
    mkdtemp,
    mkdir,
    readFile,
    writeFile,
    rm,
    tmpdir,
    join,
    createHash,
    drizzle,
    migrate,
    migrationsDirectory,
    providerMigrationsDirectory,
    providerMigrationTags,
  });
  assert.deepEqual(Object.keys(stock), names);
  for (const n of names) assert.ok(source.includes(stock[n].toString()));
  if (process.argv[2] === "inputs") {
    console.log("Catalog: immutable input types and dependencies verified");
    return;
  }
  assert.equal(process.argv[2], "measure");
  const live = await startPod(
    pg,
    await readFile(join(migrationsDirectory, "init-local.sql")),
    mark,
  );
  const fixture = {
    ...live,
    databasePrefix: "openclaw_catalog",
    templateCache: stock.createHistoryTemplateCache(),
  };
  async function restore(ctx, archive) {
    assert.ok(Buffer.isBuffer(archive) && archive.subarray(0, 5).toString() === "PGDMP");
    const db = await stock.historyDatabase(ctx, fixture, "restore", { schemas: false });
    await fixture.restore(db.name, archive);
    return db;
  }
  const active = new Set(),
    done = new Map();
  let failed = false;
  try {
    mark("server-control");
    assert.equal(
      (await fixture.admin.query("SHOW server_version_num")).rows[0].server_version_num,
      "180006",
    );
    assert.deepEqual(
      (
        await fixture.admin.query(
          "SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname",
        )
      ).rows.map((x) => x.datname),
      ["openclaw_enterprise", "postgres"],
    );
    const flags = (
      await fixture.admin.query(
        "SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolbypassrls FROM pg_roles WHERE rolname IN ('occ_migrator','occ_app') ORDER BY rolname",
      )
    ).rows;
    assert.deepEqual(
      flags.map((x) => x.rolname),
      ["occ_app", "occ_migrator"],
    );
    assert.ok(
      flags.every(
        (x) =>
          x.rolcanlogin && !x.rolsuper && !x.rolcreatedb && !x.rolcreaterole && !x.rolbypassrls,
      ),
    );
    console.log(
      "Catalog: PostgreSQL=18.6 Drizzle=0.45.4 bootstrap=stock roles=verified loopback=verified",
    );
    const withDBs = async (fn) => {
      const clean = [];
      try {
        return await fn({ after: (f) => clean.push(f) });
      } finally {
        for (const f of clean.reverse()) await f();
      }
    };
    const ledger = async (db, entries) => {
      const rows = await stock.historyReceipts(db.migrator);
      assert.equal(rows.length, entries.length);
      const ids = rows.map((r) => Number(r.id));
      assert.ok(
        ids.every((id, i) => Number.isSafeInteger(id) && id > 0 && (i === 0 || ids[i - 1] < id)),
      );
      assert.deepEqual(
        rows.map((x) => [x.hash, Number(x.created_at)]),
        entries.map((x) => [x.sha256, x.when]),
      );
      return rows;
    };
    const digest = async (db) => {
      const d = catalogDigest(await migrationCatalog(db.migrator));
      assert.match(d, hex);
      return d;
    };
    const append = async (db, from) => {
      await stock.installCanonicalPrefix(db, 166, { from });
    };
    let freshDigest, restoredFreshDigest;
    const restoredUpgrade = new Map();
    await withDBs(async (t) => {
      const native = new Map(),
        restoredPrior = new Map();
      for (const lineage of ["canonical", "provider"]) {
        const expected = lineage === "canonical" ? canonical : provider;
        mark("native-prefix-" + lineage);
        const db = await stock.historyDatabase(t, fixture, "native", { lineage, prefix: 165 });
        const prior = await ledger(db, expected.slice(0, 165));
        assert.equal(await digest(db), control);
        receipt("0167 native-" + lineage + " count=165", control);
        native.set(lineage, { db, expected, prior });
        mark("restored-prefix-" + lineage);
        const copy = await restore(t, await fixture.dump(db.name));
        assert.deepEqual(await ledger(copy, expected.slice(0, 165)), prior);
        assert.equal(await digest(copy), restoreControl);
        receipt("0167 restore-" + lineage + " count=165", restoreControl);
        restoredPrior.set(lineage, copy);
      }
      mark("fresh-full-journal");
      const fresh = await stock.historyDatabase(t, fixture, "fresh");
      assert.deepEqual(await stock.historyReceipts(fresh.migrator), []);
      assert.equal(
        (
          await fresh.migrator.query(
            "SELECT to_regclass('drizzle.__drizzle_migrations') IS NULL AS empty",
          )
        ).rows[0].empty,
        true,
      );
      await migrate(drizzle(fresh.migrator), { migrationsFolder: migrationsDirectory });
      const freshRows = await ledger(fresh, canonical);
      freshDigest = await digest(fresh);
      receipt("0168 fresh count=166", freshDigest);
      mark("fresh-logical-restore");
      const copy = await restore(t, await fixture.dump(fresh.name));
      assert.deepEqual(await ledger(copy, canonical), freshRows);
      restoredFreshDigest = await digest(copy);
      receipt("0168 restore-fresh count=166", restoredFreshDigest);

      // A private migrator-owned name collision at a late statement in the exact suffix.
      // The sentinel is never attached to a trigger, invoked, or granted to the application.
      mark("rollback-0168");
      const rb = await stock.historyDatabase(t, fixture, "rollback", { prefix: 165 });
      const rbRows = await ledger(rb, canonical.slice(0, 165));
      assert.equal(await digest(rb), control);
      await rb.migrator.query(
        "CREATE FUNCTION occ.require_gateway_version_defer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$; REVOKE ALL ON FUNCTION occ.require_gateway_version_defer() FROM PUBLIC",
      );
      const before = await migrationCatalog(rb.migrator);
      let collided = false;
      try {
        await append(rb, 165);
      } catch (err) {
        for (let e = err, i = 0; e && i < 8; i++, e = e.cause) {
          if (e.code === "42723" && /require_gateway_version_defer/.test(e.message ?? ""))
            collided = true;
        }
      }
      assert.equal(collided, true);
      assert.deepEqual(await ledger(rb, canonical.slice(0, 165)), rbRows);
      assert.deepEqual(await migrationCatalog(rb.migrator), before);
      assert.equal(
        (
          await rb.migrator.query(
            "SELECT to_regclass('occ.gateway_version_continuations') IS NULL AS absent",
          )
        ).rows[0].absent,
        true,
      );
      await rb.migrator.query("DROP FUNCTION occ.require_gateway_version_defer()");
      assert.equal(await digest(rb), control);
      console.log(
        "Catalog: rollback=verified sqlstate=42723 predecessor-receipts=165 catalog=unchanged",
      );

      for (const [lineage, { db, expected, prior }] of native) {
        mark("native-completion-" + lineage);
        await append(db, 165);
        const receipts = await ledger(db, expected);
        assert.deepEqual(receipts.slice(0, 165), prior);
        const d = await digest(db);
        receipt("0168 native-" + lineage + " count=166", d);
        assert.equal(d, freshDigest);
        mark("restore-completion-" + lineage);
        const restored = await restore(t, await fixture.dump(db.name));
        assert.deepEqual(await ledger(restored, expected), receipts);
        const rd = await digest(restored);
        receipt("0168 restore-" + lineage + " count=166", rd);
        assert.equal(rd, restoredFreshDigest);
        mark("upgrade-restored-" + lineage);
        const from = restoredPrior.get(lineage);
        await append(from, 165);
        assert.deepEqual((await ledger(from, expected)).slice(0, 165), prior);
        const ud = await digest(from);
        receipt("0168 upgrade-restored-" + lineage + " count=166", ud);
        restoredUpgrade.set(lineage, ud);
      }
    });
    const prefixes = [
      canonical.length - 1,
      ...restorePrefixes.filter((n) => n !== canonical.length - 1),
    ];
    assert.equal(new Set(prefixes).size, 104);
    const deadline = Number(env.CATALOG_START) * 1000 + 22.75 * 60000;
    let prev;
    for (const prefix of prefixes) {
      if (failed || Date.now() > deadline) break;
      if (active.size >= 3) await Promise.race(active);
      if (failed || Date.now() > deadline) break;
      stage = "prefix-template";
      const tm = await stock.ensurePrefixTemplate(fixture, "canonical", prefix);
      // Dump the immutable idle template itself before advancing; no suffix is applied to it.
      const archive = await fixture.dump(tm);
      assert.equal(archive.subarray(0, 5).toString(), "PGDMP");
      // Keep only the most recent earlier template (and the known control).
      if (prev && prev[0] !== 165) {
        await stock.historyAdmin(fixture, "postgres", "DROP DATABASE " + prev[1]);
        fixture.templateCache.created.delete(prev[1]);
        fixture.templateCache.ready.get("canonical").delete(prev[0]);
        fixture.templateCache.pending.delete("canonical:" + prev[0]);
      }
      prev = [prefix, tm];
      let step = "prefix-restore";
      const task = withDBs(async (t) => {
        const restored = await restore(t, archive);
        const predecessor = await ledger(restored, canonical.slice(0, prefix));
        step = "restored-prefix-control";
        const published = m.catalogs[oldName(prefix, 165)];
        const actual = await digest(restored);
        assert(
          actual === published || (m.logicalRestoreCatalogs[published] ?? []).includes(actual),
        );
        step = "prefix-suffix";
        await append(restored, prefix);
        const complete = await ledger(restored, canonical);
        assert.deepEqual(complete.slice(0, prefix), predecessor);
        step = "prefix-digest";
        const d = await digest(restored);
        if (prefix === 165) assert.equal(d, restoredUpgrade.get("canonical"));
        done.set(prefix, d);
        receipt("0168 prefix=" + prefix + " count=166", d);
      }).catch(() => {
        failed = true;
        console.log("Catalog: failed stage=" + step + " prefix=" + prefix);
      });
      active.add(task);
      task.finally(() => active.delete(task));
    }
    await Promise.all(active);
    stage = "matrix-coverage";
    console.log("Catalog: completed-prefixes=" + done.size + " requested=" + prefixes.length);
    assert.ok(!failed && done.size === prefixes.length);
  } finally {
    await Promise.allSettled(active);
    try {
      await stock.cleanupHistoryTemplates(fixture);
      assert.deepEqual(
        (
          await fixture.admin.query(
            "SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname",
          )
        ).rows.map((r) => r.datname),
        ["openclaw_enterprise", "postgres"],
      );
      console.log("Catalog: databases-and-templates-removed");
    } finally {
      try {
        await fixture.admin.end();
      } finally {
        await fixture.stop();
      }
    }
  }
}
process.umask(0o077);
process.on("uncaughtException", () => {
  console.log("Catalog: failed stage=" + stage);
  process.exit(1);
});
process.on("unhandledRejection", () => {
  console.log("Catalog: failed stage=" + stage);
  process.exit(1);
});
(process.argv[2] === "cleanup" ? cleanup(mark) : main()).catch(() => {
  console.log("Catalog: failed stage=" + stage);
  process.exitCode = 1;
});
