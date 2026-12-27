import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const env = process.env,
  src = env.CATALOG_SRC,
  priv = env.CATALOG_ROOT,
  project = env.CATALOG_PROJECT;
const candidate = "ddd32df8452c3747059ebc31fbe03d06de24ced7";
const control = "4a35399b6925a03d331bafa961b395976dd3d764ddde169cd800a8b6164a04d4";
const sqlHash = "c71edbb4b9c0621b01dd48915ccb8c3c5d69720a8bc2f1e4c26bba4dd963a592";
const pgImage =
  "docker.io/library/postgres:18.6@sha256:86c951e05bf56c93d95d397747fb8820ac76cc3bedb78f43abd83eedbe3666ae";
const hex = /^[0-9a-f]{64}$/;
const execFileAsync = promisify(execFile);
function cmd(name, args) {
  return execFileSync(name, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
    maxBuffer: 8 << 20,
  }).trim();
}
const docker = (...args) => cmd("docker", ["--host", "unix:///var/run/docker.sock", ...args]);
const git = (...args) => cmd("git", ["-C", src, ...args]);
const hash = (b) => createHash("sha256").update(b).digest("hex");
const names = [
  "historyAdministrator",
  "historyAdmin",
  "historyDatabaseName",
  "createHistoryTemplateCache",
  "createPrefixTemplateDatabase",
  "buildPrefixTemplate",
  "ensurePrefixTemplate",
  "cleanupHistoryTemplates",
  "historyDatabase",
  "connectHistoryDatabase",
  "installCanonicalPrefix",
  "installProviderCompletedHistory",
  "historyReceipts",
  "dumpHistoryArchive",
  "restoreHistoryArchive",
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
    "export function stock(bind){const {assert,pg,execFileAsync,randomUUID,mkdtemp,mkdir,readFile,writeFile,rm,tmpdir,join,createHash,drizzle,migrate,migrationsDirectory,providerMigrationsDirectory,providerMigrationTags}=bind;\n" +
    text +
    "\nreturn {" +
    names.join(",") +
    "};\n}\n"
  );
}
let stage = "inputs";
const receipt = (key, d) => {
  assert.match(d, hex);
  console.log("Catalog: " + key + " digest=" + d);
};
async function main() {
  assert.equal(process.versions.node, "24.22.1");
  assert.match(project, /^oce-catalog-[0-9]+-[0-9]+$/);
  assert.equal(env.DOCKER_HOST, "unix:///var/run/docker.sock");
  assert.equal(git("rev-parse", "HEAD"), candidate);
  assert.equal(git("rev-parse", "HEAD^{tree}"), "346ef565f28b9eb02c8f6c923174452005093b0e");
  const test = "tests/integration/postgres-migration-compatibility.test.mjs";
  for (const [f, id] of Object.entries({
    [test]: "5087e9dc20ced02e15838dd6f40b64d98b340b67",
    "scripts/migration-catalog.ts": "e9e0f0e2760478d54a9b9a15d211fdcb254f7ac8",
    "migrations/init-local.sql": "9ec4124dffef0fec0d70115cdba766728f3d8b3a",
    "migrations/meta/_canonical-history.json": "cb83eda4ffc08f328388d3dd4a635132443393f1",
    "pnpm-lock.yaml": "baa8b43f4e8c44d18b6cd7cc515744c9198e0933",
  }))
    assert.equal(git("hash-object", f), id);
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  const migrationsDirectory = join(src, "migrations"),
    providerMigrationsDirectory = join(src, "tests/fixtures/migrations/provider-completed");
  const j = JSON.parse(await readFile(join(migrationsDirectory, "meta/_journal.json"))),
    m = JSON.parse(await readFile(join(migrationsDirectory, "meta/_canonical-history.json")));
  assert.equal(j.entries.length, 164);
  assert.equal(m.entries.length, 163);
  assert.equal(m.catalogs.completed, control);
  assert.equal(j.entries.at(-1).tag, "0166_gateway_version_checks");
  assert.equal(m.entries.at(-1).tag, "0165_repository_metadata_reads");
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
  assert.equal(provider.length, 164);
  const source = await readFile(join(src, test), "utf8");
  const setText = source.match(/const providerMigrationTags = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(setText);
  const providerMigrationTags = new Set(
    [...setText[1].matchAll(/"([a-z0-9_]+)"/g)].map((x) => x[1]),
  );
  assert.equal(providerMigrationTags.size, 5);
  const dep = createRequire(join(src, "packages/occ/package.json"));
  const { drizzle } = dep("drizzle-orm/node-postgres"),
    { migrate } = dep("drizzle-orm/node-postgres/migrator"),
    pg = dep("pg");
  const { dirname } = await import("node:path");
  assert.equal(
    JSON.parse(
      await readFile(join(dirname(dep.resolve("drizzle-orm/node-postgres")), "../package.json")),
    ).version,
    "0.45.4",
  );
  assert.equal(dep("pg/package.json").version, "8.23.1");
  const { catalogDigest, migrationCatalog } = await import(
    pathToFileURL(join(src, "scripts/migration-catalog.ts"))
  );
  const lib = join(priv, "stock.mjs");
  await writeFile(lib, stockText(source), { mode: 0o600, flag: "wx" });
  const stock = (await import(pathToFileURL(lib))).stock({
    assert,
    pg,
    execFileAsync,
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
  stage = "fixture-ownership";
  const ids = docker(
    "ps",
    "-q",
    "--no-trunc",
    "--filter",
    "label=com.docker.compose.project=" + project,
    "--filter",
    "label=com.docker.compose.service=postgres",
  ).split("\n");
  assert.equal(ids.length, 1);
  const container = ids[0];
  assert.match(container, hex);
  const [v] = JSON.parse(docker("inspect", container));
  assert.equal(v.Id, container);
  assert.equal(v.Config.Labels["com.docker.compose.project"], project);
  assert.equal(v.Image, docker("image", "inspect", "--format", "{{.Id}}", pgImage));
  assert.deepEqual(Object.keys(v.NetworkSettings.Networks), [project + "_default"]);
  const [net] = JSON.parse(docker("network", "inspect", project + "_default"));
  assert.equal(net.Labels["com.docker.compose.project"], project);
  assert.deepEqual(Object.keys(net.Containers), [container]);
  const portMap = v.NetworkSettings.Ports;
  assert.deepEqual(Object.keys(portMap), ["5432/tcp"]);
  assert.equal(portMap["5432/tcp"].length, 1);
  const { HostPort, HostIp } = portMap["5432/tcp"][0];
  assert.equal(HostIp, "127.0.0.1");
  assert.match(HostPort, /^[1-9]\d{0,4}$/);
  const volumes = v.Mounts.filter((x) => x.Type === "volume");
  assert.equal(volumes.length, 1);
  assert.equal(volumes[0].Name, project + "_occ_postgres_data");
  assert.equal(volumes[0].Destination, "/var/lib/postgresql");
  const init = v.Mounts.find(
    (x) => x.Destination === "/docker-entrypoint-initdb.d/00-occ-roles.sql",
  );
  assert.ok(init && !init.RW && init.Source === join(migrationsDirectory, "init-local.sql"));
  const initSql = await readFile(init.Source, "utf8");
  const migration = new URL("postgresql://127.0.0.1/postgres");
  migration.port = HostPort;
  migration.username = "occ_migrator";
  migration.password = initSql.match(/CREATE ROLE occ_migrator\s+LOGIN PASSWORD '([^']+)'/)[1];
  const fixture = {
    container,
    port: Number(HostPort),
    migrationUrl: migration.toString(),
    databasePrefix: "openclaw_catalog",
    templateCache: stock.createHistoryTemplateCache(),
    ...(await stock.historyAdministrator(container, HostIp, Number(HostPort))),
  };
  const active = new Set(),
    done = new Map();
  let failed = false;
  try {
    stage = "server-control";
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
    for (const tool of ["pg_dump", "pg_restore"])
      assert.match(docker("exec", container, tool, "--version"), /\(PostgreSQL\) 18\.6\b/);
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
      await stock.installCanonicalPrefix(db, 164, { from });
    };
    for (const lineage of ["canonical", "provider"]) {
      const expected = lineage === "canonical" ? canonical : provider;
      await withDBs(async (t) => {
        stage = "native-prefix-" + lineage;
        const db = await stock.historyDatabase(t, fixture, "native", { lineage, prefix: 163 });
        await ledger(db, expected.slice(0, 163));
        const prior = await digest(db);
        assert.equal(prior, control);
        receipt("0165 " + lineage + " count=163", prior);
        stage = "native-completion-" + lineage;
        await append(db, 163);
        const receipts = await ledger(db, expected);
        receipt("0166 native-" + lineage + " count=164", await digest(db));
        stage = "restore-completion-" + lineage;
        const archive = await stock.dumpHistoryArchive(fixture, db);
        assert.equal(archive.subarray(0, 5).toString(), "PGDMP");
        const restored = await stock.restoreHistoryArchive(t, fixture, archive);
        assert.deepEqual(await ledger(restored, expected), receipts);
        receipt("0166 restore-" + lineage + " count=164", await digest(restored));
      });
    }
    const prefixes = [163, 51, ...Array.from({ length: 100 }, (_, i) => 63 + i)];
    assert.equal(new Set(prefixes).size, 102);
    const deadline = Number(env.CATALOG_START) * 1000 + 24.5 * 60000;
    let prev;
    for (const prefix of prefixes) {
      if (failed || Date.now() > deadline) break;
      if (active.size >= 3) await Promise.race(active);
      if (failed || Date.now() > deadline) break;
      stage = "prefix-template";
      const tm = await stock.ensurePrefixTemplate(fixture, "canonical", prefix);
      // Dump the immutable idle template itself before advancing; no suffix is applied to it.
      const archive = await stock.dumpHistoryArchive(fixture, { name: tm });
      assert.equal(archive.subarray(0, 5).toString(), "PGDMP");
      // Keep only the most recent earlier template (and the known control).
      if (prev && prev[0] !== 163) {
        await stock.historyAdmin(fixture, "postgres", "DROP DATABASE " + prev[1]);
        fixture.templateCache.created.delete(prev[1]);
        fixture.templateCache.ready.get("canonical").delete(prev[0]);
        fixture.templateCache.pending.delete("canonical:" + prev[0]);
      }
      prev = [prefix, tm];
      let step = "prefix-restore";
      const task = withDBs(async (t) => {
        const restored = await stock.restoreHistoryArchive(t, fixture, archive);
        await ledger(restored, canonical.slice(0, prefix));
        step = "prefix-suffix";
        await append(restored, prefix);
        await ledger(restored, canonical);
        step = "prefix-digest";
        const d = await digest(restored);
        done.set(prefix, d);
        receipt("0166 prefix=" + prefix + " count=164", d);
      }).catch(() => {
        failed = true;
        console.log("Catalog: failed stage=" + step + " prefix=" + prefix);
      });
      active.add(task);
      task.finally(() => active.delete(task));
    }
    await Promise.all(active);
    stage = "matrix-coverage";
    console.log("Catalog: completed-prefixes=" + done.size + " requested=102");
    assert.ok(!failed && done.size === 102);
  } finally {
    await Promise.allSettled(active);
    try {
      await stock.cleanupHistoryTemplates(fixture);
    } finally {
      await fixture.admin.end();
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
main().catch(() => {
  console.log("Catalog: failed stage=" + stage);
  process.exitCode = 1;
});
