// Standalone archive integrity experiment, not a restore or an OCC version gate.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const release = {
  produce: {
    version: "2026.12.6",
    enterprise: "e4d5307a3d03d59ebeac680ba98fb74241112a3c",
    core: "779f305ee1e9edfaad4152e807ba914631960df9",
    archiveHash: "12c4fd474fbc32abb7d20e9e4e9326941b04eb34135bee51d91d6e251b29087f",
  },
  verify: {
    version: "2026.12.14",
    enterprise: "433db8334ceb6f1c23b4d0ababe67899fcb76112",
    core: "8ed97a8df5fed1fa52fe6684302fe71728d0d2fe",
    archiveHash: "35b09d235fbe077d0018f6dd3816458b6d8aa82060ccbda8f457b2159b2ca03d",
  },
};
const archive = "/handoff/older.tar.gz";
const receipt = "/handoff/producer.json";
const state = "/work/state";
const cli = "/app/node_modules/openclaw/openclaw.mjs";
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, value) =>
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600, flag: "wx" });
const env = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/work/home",
  OPENCLAW_HOME: "/work/home",
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: state + "/openclaw.json",
  TMPDIR: "/work/tmp",
  OPENCLAW_NO_RESPAWN: "1",
};
let stage = "environment";
let detail;

function measure(pin) {
  const pkg = read("/app/node_modules/openclaw/package.json");
  assert.equal(pkg.name, "openclaw");
  assert.match(pkg.version, /^\d{4}\.\d{1,2}\.\d{1,2}$/);
  assert.equal(pkg.version, pin.version);
  assert.equal(read("/opt/oce/runtime/build.json").commit, pin.enterprise);
  const provenance = read("/opt/oce/runtime/provenance.json");
  assert.equal(provenance.commit, pin.core);
  assert.equal(provenance.sourceArchiveSha256, pin.archiveHash);
  detail = "cli-entrypoint";
  assert.equal(pkg.bin.openclaw, "openclaw.mjs");
  assert.ok(fs.statSync(cli).isFile());
  detail = undefined;
  return pkg.version;
}

// The overlay contains only fixture-owned leaves, never archive or host input.
function authorSettings(file, settings) {
  const config = read(file);
  function apply(target, fields) {
    assert.ok(target && typeof target === "object" && !Array.isArray(target));
    for (const [key, value] of Object.entries(fields)) {
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        apply((target[key] ??= {}), value);
      } else {
        target[key] = value;
      }
    }
  }
  apply(config, settings);
  const pending = file + ".fixture-tmp";
  write(pending, config);
  fs.renameSync(pending, file);
}

function invoke(args, { timeout = 90000 } = {}) {
  return execFileSync(process.execPath, [cli, ...args], {
    cwd: env.HOME,
    env,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
    timeout,
    killSignal: "SIGKILL",
  });
}

function validateConfig(file, phase) {
  detail = phase + "-validate-command";
  const output = invoke(["config", "validate", "--json"]);
  detail = phase + "-validate-json";
  const validation = JSON.parse(output);
  detail = phase + "-validate-valid";
  assert.equal(validation.valid, true);
  detail = phase + "-validate-path";
  assert.equal(validation.path, file);
}

async function startAndStopSource() {
  const child = spawn(process.execPath, [cli, "gateway", "run"], {
    cwd: env.HOME,
    env,
    stdio: "ignore",
  });
  const ended = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  try {
    const deadline = Date.now() + 90000;
    while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
      try {
        const health = JSON.parse(
          invoke(["gateway", "call", "health", "--json", "--timeout", "2000"], { timeout: 20000 }),
        );
        if (health.ok === true) {
          return;
        }
      } catch {
        // The listener can come up before the Gateway accepts authenticated RPCs.
      }
      await delay(500);
    }
    throw new Error("source did not become healthy");
  } finally {
    child.kill("SIGTERM");
    const hardStop = setTimeout(() => child.kill("SIGKILL"), 20000);
    try {
      const { code, signal } = await ended;
      assert.ok(code === 0 || signal === "SIGTERM");
    } finally {
      clearTimeout(hardStop);
    }
  }
}

async function archiveDigest() {
  const info = fs.lstatSync(archive);
  assert.ok(info.isFile() && info.size > 0 && info.size <= 256 * 1024 * 1024);
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(archive)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function verifyArchive(version) {
  const report = JSON.parse(invoke(["backup", "verify", archive, "--json"]));
  assert.equal(report.ok, true);
  assert.equal(report.profile, undefined);
  assert.equal(report.sqliteInventoryVerified, true);
  assert.equal(report.symlinkCount, 0);
  assert.ok(Number.isSafeInteger(report.assetCount) && report.assetCount > 0);
  assert.ok(Number.isSafeInteger(report.entryCount) && report.entryCount > 0);
  assert.equal(report.runtimeVersion, version);
  return report.runtimeVersion;
}

async function main() {
  process.umask(0o077);
  const [action] = process.argv.slice(2);
  assert.equal(process.argv.length, 3);
  assert.ok(action === "produce" || action === "verify");
  assert.equal(process.env.FIXTURE_POD, "gateway-older-archive");
  assert.equal(process.arch, "x64");
  assert.equal(process.getuid(), 1000);
  assert.equal(fs.existsSync("/var/run/secrets/kubernetes.io/serviceaccount/token"), false);
  for (const p of ["/work", "/handoff"]) {
    assert.equal(fs.statfsSync(p).type, 0x01021994); // tmpfs
  }
  assert.deepEqual(fs.readdirSync("/work"), []);
  for (const p of [state, env.HOME, env.TMPDIR]) {
    fs.mkdirSync(p, { mode: 0o700 });
  }
  stage = "runtime-provenance";
  const installed = measure(release[action]);
  if (action === "produce") {
    assert.deepEqual(fs.readdirSync("/handoff"), []);
    stage = "source-gateway";
    detail = "source-baseline";
    assert.deepEqual(fs.readdirSync(state), []);
    const workspace = state + "/workspace";
    const output = invoke([
      "setup",
      "--baseline",
      "--workspace",
      workspace,
      "--skip-bootstrap",
      "--json",
    ]);
    detail = "source-baseline-result";
    const result = JSON.parse(output);
    assert.equal(result.ok, true);
    assert.equal(result.configStatus, "created");
    assert.equal(result.starterFiles, "skipped");
    assert.equal(result.configPath, env.OPENCLAW_CONFIG_PATH);
    assert.equal(result.workspaceDir, workspace);
    assert.equal(result.sessionsDir, state + "/agents/main/sessions");
    for (const dir of [result.workspaceDir, result.sessionsDir]) {
      assert.ok(fs.statSync(dir).isDirectory());
    }
    validateConfig(result.configPath, "source-baseline");
    detail = "source-settings";
    const settings = {
      gateway: {
        mode: "local",
        bind: "loopback",
        port: 19769,
        auth: { mode: "token", token: randomBytes(32).toString("hex") },
      },
      plugins: { enabled: false },
      cron: { enabled: false },
    };
    // The pinned releases retire agents.defaults.heartbeat; cron.enabled
    // disables scheduled work without introducing that invalid legacy key.
    authorSettings(result.configPath, settings);
    validateConfig(result.configPath, "source-settings");
    detail = "source-settings-readback";
    assert.equal(JSON.parse(invoke(["config", "get", "gateway.bind", "--json"])), "loopback");
    assert.equal(
      JSON.parse(invoke(["config", "get", "gateway.port", "--json"])),
      settings.gateway.port,
    );
    detail = undefined;
    await startAndStopSource();
    assert.ok(fs.statSync(state + "/state/openclaw.sqlite").size > 0);
    stage = "source-backup";
    invoke(["backup", "create", "--verify", "--output", archive]);
    detail = "source-verification";
    const manifestVersion = verifyArchive(installed);
    stage = "archive-handoff";
    detail = undefined;
    write(receipt, { packageVersion: installed, manifestVersion, sha256: await archiveDigest() });
    return;
  }

  stage = "archive-handoff";
  assert.deepEqual(fs.readdirSync("/handoff").sort(), ["older.tar.gz", "producer.json"]);
  const producer = read(receipt);
  assert.equal(producer.packageVersion, release.produce.version);
  assert.equal(producer.manifestVersion, producer.packageVersion);
  assert.equal(producer.sha256, await archiveDigest());
  const a = producer.packageVersion.split(".").map(Number);
  const b = installed.split(".").map(Number);
  const firstDifference = a.findIndex((n, i) => n !== b[i]);
  assert.ok(firstDifference >= 0 && a[firstDifference] < b[firstDifference]);
  stage = "target-verification";
  const manifestVersion = verifyArchive(producer.packageVersion);
  assert.equal(producer.sha256, await archiveDigest());
  console.log(
    JSON.stringify({
      archiveVerified: true,
      archiveSha256: producer.sha256,
      archiveVersion: manifestVersion,
      sourcePackageVersion: producer.packageVersion,
      targetPackageVersion: installed,
      versionRelation: "older",
      productVersionRefusal: "untested",
      imported: false,
    }),
  );
}

try {
  await main();
} catch {
  // Keep the existing runner's coarse marker. Both lines contain fixed names only.
  console.error("Older Gateway archive fixture failed at " + stage);
  if (detail) {
    console.error("Older Gateway archive fixture failed at " + detail);
  }
  process.exitCode = 1;
}
