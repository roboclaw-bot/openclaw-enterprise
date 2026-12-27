// Run only in the disposable k3d probe Pod. No archived configuration is executed.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

class Unqualified extends Error {}
const sdkReasons = ["sdk", "session-inventory", "raw-inventory", "topology", "non-text", "branch"];
const base = "/proof";
const launcher = "/app/node_modules/openclaw/openclaw.mjs";
const helper = path.join(import.meta.dirname, "history.mjs");
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (file, value) =>
  fs.writeFileSync(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });
const nonce = () => randomBytes(32).toString("hex");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const remove = (file) => fs.rmSync(file, { recursive: true });
const phase = (name) => process.stdout.write(`gateway-history: ${name}\n`);

let failedAt = "environment";
function profile(name, port, sourceSetting) {
  const root = path.join(base, name);
  fs.mkdirSync(root);
  for (const sub of ["state", "home", "tmp"]) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  const state = path.join(root, "state");
  const config = path.join(state, "openclaw.json");
  const token = nonce();
  const settings = {
    gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token } },
    agents: {
      defaults: {
        workspace: path.join(state, "workspace"),
        skipBootstrap: true,
      },
    },
    cron: { enabled: false },
    plugins: { enabled: false },
    ...(sourceSetting ? { messages: { responsePrefix: sourceSetting } } : {}),
  };
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  return {
    root,
    state,
    config,
    port,
    token,
    settings,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      OPENCLAW_HOME: home,
      OPENCLAW_STATE_DIR: state,
      OPENCLAW_CONFIG_PATH: config,
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_STATE_HOME: path.join(home, "state"),
      OPENCLAW_NO_RESPAWN: "1",
    },
  };
}

// The overlay contains only fixture-owned leaves, never archive or host input.
function authorSettings(file, settings) {
  const config = json(file);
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
  save(pending, config);
  fs.renameSync(pending, file);
}

function node(who, args) {
  try {
    return execFileSync(process.execPath, args, {
      cwd: who.env.HOME,
      env: who.env,
      timeout: 90000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 2 << 20,
      encoding: "utf8",
    });
  } catch (error) {
    const reason = args[0] === helper && sdkReasons[error.status - 20];
    if (reason) {
      throw new Unqualified(reason);
    }
    throw error;
  }
}
const cli = (who, ...args) => node(who, [launcher, ...args]);

function validateConfig(who, phase) {
  failedAt = phase + "-validate-command";
  const output = cli(who, "config", "validate", "--json");
  failedAt = phase + "-validate-json";
  const validation = JSON.parse(output);
  failedAt = phase + "-validate-valid";
  assert.equal(validation.valid, true);
  failedAt = phase + "-validate-path";
  assert.equal(validation.path, who.config);
}

function setupGateway(who, role) {
  // Existing configs skip first-agent creation. Bootstrap only at the final
  // source or destination path, never against the staged archive.
  failedAt = role + "-baseline";
  assert.deepEqual(fs.readdirSync(who.state), []);
  const workspace = who.settings.agents.defaults.workspace;
  const output = cli(
    who,
    "setup",
    "--baseline",
    "--workspace",
    workspace,
    "--skip-bootstrap",
    "--json",
  );
  failedAt = role + "-baseline-result";
  const result = JSON.parse(output);
  assert.equal(result.ok, true);
  assert.equal(result.configStatus, "created");
  assert.equal(result.starterFiles, "skipped");
  assert.equal(result.configPath, who.config);
  assert.equal(result.workspaceDir, workspace);
  assert.equal(result.sessionsDir, path.join(who.state, "agents/main/sessions"));
  for (const dir of [result.workspaceDir, result.sessionsDir]) {
    assert.ok(fs.statSync(dir).isDirectory());
  }
  validateConfig(who, role + "-baseline");
  failedAt = role + "-settings";
  // Both pinned releases have retired agents.defaults.heartbeat. Keep the
  // generated roster and disable scheduled work with cron.enabled instead.
  authorSettings(who.config, who.settings);
  validateConfig(who, role + "-settings");
  failedAt = role + "-settings-readback";
  assert.equal(JSON.parse(cli(who, "config", "get", "gateway.bind", "--json")), "loopback");
  assert.equal(JSON.parse(cli(who, "config", "get", "gateway.port", "--json")), who.port);
}

const rpc = (who, method, params = {}) =>
  JSON.parse(
    cli(
      who,
      "gateway",
      "call",
      method,
      "--params",
      JSON.stringify(params),
      "--json",
      "--timeout",
      "10000",
    ),
  );

function pairedDevices(who) {
  failedAt = "device-inventory";
  return rpc(who, "device.pair.list")
    .paired.map(({ deviceId }) => digest(deviceId))
    .sort();
}

function establishPair(who, role) {
  failedAt = role + "-device-connect";
  node(who, [helper, "pair", who.state]);
  const identity = localIdentity(who);
  const paired = pairedDevices(who);
  failedAt = role + "-device-membership";
  if (!paired.includes(identity)) {
    throw new Unqualified("authority");
  }
  return identity;
}

function disabledJobs(who, name) {
  failedAt = "cron-list";
  const result = rpc(who, "cron.list", { includeDisabled: true, query: name });
  assert.equal(result.hasMore, false);
  return result.jobs.filter((job) => job.name === name && !job.enabled).map((job) => job.id);
}

function checkNoArtifacts(who, sessionKey) {
  try {
    assert.deepEqual(rpc(who, "artifacts.list", { sessionKey }).artifacts, []);
  } catch {
    throw new Unqualified("artifacts");
  }
}

const launches = new WeakMap();
async function gateway(who, visit) {
  launches.set(who, (launches.get(who) ?? 0) + 1);
  const child = spawn(process.execPath, [launcher, "gateway", "run"], {
    cwd: who.env.HOME,
    env: who.env,
    stdio: "ignore",
  });
  const ended = new Promise((resolve, reject) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", reject);
  });
  try {
    const expires = Date.now() + 90000;
    for (;;) {
      assert.ok(child.exitCode === null && child.signalCode === null && Date.now() < expires);
      try {
        assert.equal(rpc(who, "health").ok, true);
        break;
      } catch {
        await delay(700);
      }
    }
    return await visit();
  } finally {
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    try {
      const { code, signal } = await ended;
      assert.ok(code === 0 || signal === "SIGTERM");
    } finally {
      clearTimeout(timer);
    }
  }
}

// Inspect the stock completed binding; never open a missing database for write.
function inspectBoundClient(who, read) {
  const shared = path.join(who.state, "state/openclaw.sqlite");
  failedAt = "identity-store";
  const current = fs.statSync(shared, { bigint: true });
  const db = new DatabaseSync(path.join(who.state, "client/credentials.sqlite"), {
    readOnly: true,
  });
  try {
    failedAt = "identity-migration";
    const row = db
      .prepare("SELECT phase, source_store FROM client_credential_migration WHERE version = 1")
      .get();
    assert.equal(row.phase, "complete");
    failedAt = "identity-binding";
    const bound = JSON.parse(row.source_store).sharedFile;
    assert.equal(path.resolve(who.state, bound.path), fs.realpathSync(shared));
    assert.equal(bound.ino, String(current.ino));
    assert.equal(bound.dev, String(current.dev));
    return read?.(db);
  } finally {
    db.close();
  }
}

// Pairing and the primary device are live-client assertions, not offline prerequisites.
function localIdentity(who) {
  return inspectBoundClient(who, (db) => {
    failedAt = "identity-primary";
    const identity = db
      .prepare("SELECT device_id FROM device_identities WHERE identity_key = 'primary'")
      .get();
    assert.ok(identity?.device_id);
    return digest(identity.device_id);
  });
}

function destinationFiles(who) {
  failedAt = "destination-store-files";
  return [
    "state/openclaw.sqlite",
    "client/credentials.sqlite",
    "agents/main/agent/openclaw-agent.sqlite",
  ].map((rel) => {
    const file = path.join(who.state, rel);
    assert.equal(fs.realpathSync(file), file);
    const stat = fs.statSync(file, { bigint: true });
    assert.ok(stat.isFile() && stat.size > 0n);
    return [stat.dev, stat.ino];
  });
}

async function scenario() {
  process.umask(0o077);
  assert.deepEqual(process.argv.slice(2), []);
  assert.equal(process.getuid(), 1000);
  assert.equal(fs.statfsSync(base).type, 0x01021994); // tmpfs
  assert.deepEqual(fs.readdirSync(base), []);
  assert.match(
    fs.readFileSync("/run/gateway-history-scope/namespace", "utf8"),
    /^gateway-history-[a-z0-9]{5}$/,
  );
  assert.equal(fs.existsSync("/var/run/secrets/kubernetes.io/serviceaccount/token"), false);
  assert.equal(
    json("/opt/oce/runtime/provenance.json").commit,
    "8ed97a8df5fed1fa52fe6684302fe71728d0d2fe",
  );
  assert.equal(
    json("/opt/oce/runtime/build.json").commit,
    "433db8334ceb6f1c23b4d0ababe67899fcb76112",
  );
  failedAt = "cli-entrypoint";
  const pkg = json("/app/node_modules/openclaw/package.json");
  assert.equal(pkg.bin.openclaw, "openclaw.mjs");
  assert.ok(fs.statSync(launcher).isFile());
  const version = pkg.version;
  const setting = randomUUID();
  const marker = Buffer.from(nonce());
  phase("source");
  failedAt = "source-profile";
  const source = profile("source", 18791, setting);
  setupGateway(source, "source");
  failedAt = "source-document";
  fs.writeFileSync(path.join(source.state, "workspace/marker.txt"), marker, { flag: "wx" });
  const jobName = `qualification-${randomUUID()}`;
  failedAt = "source-gateway-health";
  const sourceResult = await gateway(source, () => {
    const sessions = [];
    for (const [i, count] of [2, 3].entries()) {
      failedAt = "source-session-create";
      const created = rpc(source, "sessions.create", {
        agentId: "main",
        label: `history-probe-${i}`,
      });
      failedAt = "source-session-response";
      assert.ok(
        created.ok && typeof created.key === "string" && typeof created.sessionId === "string",
      );
      // Only the opaque, local dashboard namespace is admitted. Channel, room,
      // thread and user-supplied keys cannot enter this fixture.
      failedAt = "source-session-key";
      assert.match(
        created.key,
        /^agent:main:dashboard:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/,
      );
      const session = { key: created.key, id: created.sessionId, messages: [] };
      for (let j = 0; j < count; j++) {
        const text = randomUUID();
        failedAt = "source-chat-inject";
        const response = rpc(source, "chat.inject", { sessionKey: created.key, message: text });
        failedAt = "source-chat-response";
        assert.ok(
          response.ok && typeof response.messageId === "string" && response.messageId.length > 0,
        );
        session.messages.push({ text, id: response.messageId });
      }
      failedAt = "source-artifacts";
      checkNoArtifacts(source, session.key);
      sessions.push(session);
    }
    failedAt = "branch-create";
    const created = rpc(source, "sessions.create", {
      agentId: "main",
      label: "history-probe-branch",
    });
    assert.equal(created.ok, true);
    assert.match(created.key, /^agent:main:dashboard:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
    assert.ok(typeof created.sessionId === "string" && created.sessionId.length > 0);
    checkNoArtifacts(source, created.key);
    const epoch = Date.now() - 10000;
    const branch = {
      key: created.key,
      id: created.sessionId,
      messages: [1, 2, 3].map((i) => ({
        id: randomUUID(),
        text: randomUUID(),
        now: epoch + 10 * i,
        timestamp: epoch + i,
      })),
    };
    failedAt = "source-cron-add";
    rpc(source, "cron.add", {
      name: jobName,
      enabled: false,
      schedule: { kind: "at", at: new Date(Date.now() + 3600000).toISOString() },
      sessionTarget: "main",
      wakeMode: "next-heartbeat",
      payload: { kind: "systemEvent", text: jobName },
    });
    if (disabledJobs(source, jobName).length !== 1) {
      throw new Unqualified("authority");
    }
    const identity = establishPair(source, "source");
    failedAt = "source-shutdown";
    return { sessions, identity, branch };
  });
  const { sessions: expected, identity: originalIdentity, branch } = sourceResult;
  failedAt = "source-counts";
  assert.equal(new Set(expected.map((s) => s.id)).size, 2);
  assert.equal(new Set(expected.flatMap((s) => s.messages.map((m) => m.id))).size, 5);
  failedAt = "source-expectations";
  save(path.join(base, "expectations.json"), expected);
  assert.equal(new Set([...expected, branch].map((s) => s.id)).size, 3);
  assert.equal(new Set([...expected, branch].flatMap((s) => s.messages.map((m) => m.id))).size, 8);
  save(path.join(base, "branch-fixture.json"), branch);
  failedAt = "branch-seed";
  node(source, [helper, "seed-branch", source.state]);
  failedAt = "branch-source-graph";
  node(source, [helper, "source-graph", source.state]);
  assert.equal(localIdentity(source), originalIdentity);

  phase("archive");
  const archive = path.join(base, "capture.tar.gz");
  failedAt = "archive-create";
  cli(source, "backup", "create", "--verify", "--output", archive);
  remove(source.root); // Neither SDK resolution nor readback can use the live source.
  failedAt = "archive-reader";
  const reader = profile("reader", 18792);
  fs.mkdirSync(reader.settings.agents.defaults.workspace);
  save(reader.config, reader.settings);
  failedAt = "archive-verify";
  const report = JSON.parse(cli(reader, "backup", "verify", archive, "--json"));
  assert.ok(
    report.ok && report.sqliteInventoryVerified && report.symlinkCount === 0 && !report.profile,
  );
  assert.equal(report.runtimeVersion, version);
  assert.match(report.archiveRoot, /^[A-Za-z0-9][A-Za-z0-9._+-]*$/);
  failedAt = "archive-manifest";
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOzf", archive, "--", report.archiveRoot + "/manifest.json"], {
      cwd: reader.env.HOME,
      env: reader.env,
      timeout: 30000,
      maxBuffer: 1 << 20,
      stdio: ["ignore", "pipe", "ignore"],
    }),
  );
  assert.equal(manifest.paths.stateDir, source.state);
  assert.ok(!manifest.postgresSnapshots?.length && !manifest.postgresAnchors?.length);
  assert.deepEqual(
    manifest.sqliteSnapshots
      .filter((s) => s.role === "agent")
      .map((s) => [s.agentId, s.sourcePath]),
    [["main", path.join(source.state, "agents/main/agent/openclaw-agent.sqlite")]],
  );
  assert.deepEqual(
    manifest.sqliteSnapshots.filter((s) => s.role === "global").map((s) => s.sourcePath),
    [path.join(source.state, "state/openclaw.sqlite")],
  );
  const stage = path.join(base, "stage");
  // The only possible input is the local SQLite fixture just created. Do not
  // accept a user archive or invoke the archived configuration in staging.
  failedAt = "archive-restore";
  cli(reader, "backup", "restore", archive, "--target", stage, "--json");
  const archived = path.join(stage, report.archiveRoot, "payload/posix/proof/source/state");
  assert.equal(fs.realpathSync(archived), archived);
  assert.deepEqual(json(path.join(stage, report.archiveRoot, "manifest.json")), manifest);
  failedAt = "archive-data";
  const settings = json(path.join(archived, "openclaw.json")); // data only
  assert.equal(settings.messages.responsePrefix, setting);
  assert.equal(settings.gateway.auth.token, source.token);
  const archivedMarker = fs.readFileSync(path.join(archived, "workspace/marker.txt"));
  assert.equal(digest(archivedMarker), digest(marker));

  phase("projection");
  failedAt = "sdk-stage";
  node(reader, [helper, "stage", archived]);
  remove(stage);
  fs.unlinkSync(archive);
  remove(reader.root);

  failedAt = "branch-batch-control";
  const batch = profile("batch-control", 18794);
  setupGateway(batch, "batch-control");
  failedAt = "branch-batch-control";
  node(batch, [helper, "batch-write", batch.state]);
  node(batch, [helper, "batch-read", batch.state]);
  assert.equal(launches.get(batch) ?? 0, 0);
  remove(batch.root);
  phase("batch-linearized");

  phase("destination");
  failedAt = "destination-profile";
  const destination = profile("destination", 18793);
  setupGateway(destination, "destination");
  failedAt = "sdk-write";
  node(destination, [helper, "write", destination.state]);
  // A selected ordinary file is separate from transcript conversion, not an
  // OpenShell workspace handoff. Never activate archived bootstrap documents.
  failedAt = "destination-document";
  const documents = path.join(destination.state, "workspace/imported");
  fs.mkdirSync(documents);
  const document = path.join(documents, "marker.txt");
  fs.writeFileSync(document, archivedMarker, { flag: "wx", mode: 0o600 });

  failedAt = "offline-readback";
  node(destination, [helper, "readback", destination.state]);
  const files = destinationFiles(destination);
  // A binding is required offline; a primary device need not exist until the
  // stock client connects. Check path, device and inode without creating one.
  inspectBoundClient(destination);
  failedAt = "offline-order";
  assert.equal(launches.get(destination) ?? 0, 0);
  phase("offline-verified");

  function verifyServing(freshIdentity) {
    const devices = pairedDevices(destination);
    failedAt = "destination-authority";
    if (devices.includes(originalIdentity) || !devices.includes(freshIdentity)) {
      throw new Unqualified("authority");
    }
    const jobs = rpc(destination, "cron.list", { includeDisabled: true, query: jobName });
    assert.equal(jobs.hasMore, false);
    if (jobs.jobs.some((job) => job.name === jobName)) {
      throw new Unqualified("authority");
    }
    for (const session of expected) {
      failedAt = "destination-history";
      const result = rpc(destination, "chat.history", { sessionKey: session.key, limit: 10 });
      failedAt = "destination-session";
      assert.equal(result.sessionId, session.id);
      failedAt = "destination-artifacts";
      checkNoArtifacts(destination, session.key);
      failedAt = "destination-messages";
      assert.deepEqual(
        result.messages.map((m) => [m.role, m.content.map((b) => [b.type, b.text])]),
        session.messages.map((m) => ["assistant", [["text", m.text]]]),
      );
    }
    failedAt = "branch-serving";
    const result = rpc(destination, "chat.history", { sessionKey: branch.key, limit: 10 });
    assert.equal(result.sessionId, branch.id);
    assert.deepEqual(
      result.messages.map((m) => [m.role, m.content, m.timestamp]),
      [branch.messages[0], branch.messages[2]].map((m) => [
        "assistant",
        [{ type: "text", text: m.text }],
        m.timestamp,
      ]),
    );
    checkNoArtifacts(destination, branch.key);
  }

  failedAt = "first-start-health";
  const freshIdentity = await gateway(destination, () => {
    const identity = establishPair(destination, "destination");
    assert.notEqual(identity, originalIdentity);
    verifyServing(identity);
    return identity;
  });
  assert.equal(launches.get(destination), 1);
  assert.equal(localIdentity(destination), freshIdentity);
  assert.deepEqual(destinationFiles(destination), files);
  failedAt = "branch-first-readback";
  node(destination, [helper, "readback", destination.state]);
  phase("first-start-verified");

  failedAt = "second-start-health";
  await gateway(destination, () => verifyServing(freshIdentity));
  assert.equal(launches.get(destination), 2);
  assert.equal(localIdentity(destination), freshIdentity);
  assert.deepEqual(destinationFiles(destination), files);
  failedAt = "restart-sdk-readback";
  node(destination, [helper, "readback", destination.state]);
  phase("second-start-verified");
  phase("branch-preserved");
  failedAt = "destination-config";
  const finalConfig = json(destination.config);
  assert.equal(finalConfig.gateway.auth.token, destination.token);
  assert.notEqual(destination.token, source.token);
  assert.equal(finalConfig.messages?.responsePrefix, undefined);
  assert.equal(finalConfig.cron.enabled, false);
  assert.equal(digest(fs.readFileSync(document)), digest(marker));
  for (const gap of [
    "unindexed-generations",
    "cold-history",
    "attachments",
    "unseeded-authority",
    "oce-provisioning",
    "oce-apply",
  ]) {
    phase("not-tested=" + gap);
  }
  phase("verified");
}

try {
  await scenario();
} catch (error) {
  phase("failed-at=" + failedAt);
  if (error instanceof Unqualified) {
    phase("unqualified=" + error.message);
  }
  process.exitCode = 1;
}
