import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
const e = process.env,
  root = e.VR_ROOT,
  owner = e.VR_OWNER,
  releaseDir = e.VR_RELEASE;
const reg = "oce-verifier-cache-" + owner,
  label = "qualification.openclaw.dev/verifier-owner";
const release = "433db8334ceb6f1c23b4d0ababe67899fcb76112",
  core = "8ed97a8df5fed1fa52fe6684302fe71728d0d2fe";
const repo = "ghcr.io/openclaw/openclaw-enterprise-runtime",
  idx = "sha256:cc86cb57551c4ab3a0c9ac18967950f716af84a6700a5f6a867f53c4b5d163b2",
  child = "sha256:aae3146cc19ef16dc153ab5e1a6ede8790ccd0c1460d55047023ae07c4ea6c12";
const controller =
    "ghcr.io/openclaw/openclaw-enterprise-controller@sha256:c1128b5b703869352842d7204c80ce3363079706a512b6af5051a4a7459a907d",
  regImage =
    "docker.io/library/registry@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373";
const stateDir = join(root, "state"),
  socket = "unix:///var/run/docker.sock",
  baseEnv = {
    PATH: e.PATH,
    HOME: e.HOME,
    TMPDIR: e.TMPDIR,
    DOCKER_CONFIG: e.DOCKER_CONFIG,
    DOCKER_HOST: socket,
  };
const releaseCLI = join(releaseDir, "bin/occ"),
  sha = (b) => "sha256:" + createHash("sha256").update(b).digest("hex");
const say = (s) => console.log("Verifier: " + s);
let stage = "inputs";
const at = (s) => {
  stage = s;
};
function output(bin, args, opts = {}) {
  return execFileSync(bin, args, {
    cwd: root,
    env: baseEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120000,
    maxBuffer: 8 << 20,
    ...opts,
  });
}
const docker = (...args) => output("docker", args).trim();
function obj(kind, id) {
  const format =
    kind === "image"
      ? '{"Id":{{json .Id}},"RepoDigests":{{json .RepoDigests}},"Config":{"Labels":{{json .Config.Labels}}}}'
      : '{"Id":{{json .Id}},"Name":{{json .Name}},"State":{"Running":{{json .State.Running}}},"Config":{"Image":{{json .Config.Image}},"Labels":{{json .Config.Labels}}},"NetworkSettings":{"Ports":{{json .NetworkSettings.Ports}},"Networks":{{json .NetworkSettings.Networks}}},"Mounts":{{json .Mounts}}}';
  assert(["image", "container"].includes(kind));
  return JSON.parse(docker(kind, "inspect", "--format", format, id));
}
const save = (k, v) =>
    fs.writeFileSync(join(root, k), JSON.stringify(v), { flag: "wx", mode: 0o600 }),
  read = (k) => JSON.parse(fs.readFileSync(join(root, k)));
function absence(kind, id) {
  const p = spawnSync("docker", [kind, "inspect", "--format", "{{.Id}}", id], {
    env: baseEnv,
    cwd: root,
    encoding: "utf8",
    timeout: 20000,
  });
  if (p.status === 0) return false;
  assert.ok(
    !p.signal &&
      !p.error &&
      [1, 125].includes(p.status) &&
      /no such (?:image|object|container|volume)(?::|\s)|image not known/i.test(p.stderr),
  );
  return true;
}
const lines = (s) => s.split(/\r?\n/).filter(Boolean).sort();
function resourceSnapshot() {
  return {
    containers: lines(docker("ps", "--all", "--quiet", "--no-trunc")),
    tags: lines(docker("image", "ls", "--format", "{{.Repository}}:{{.Tag}}")).filter((t) =>
      t.startsWith("localhost/oce-fixture-verifier:"),
    ),
  };
}
function registry() {
  const r = obj("container", reg);
  assert.equal(r.Config.Labels[label], owner);
  assert.equal(r.Id, read("registry-id"));
  assert.equal(r.Name, "/" + reg);
  assert.equal(r.Config.Image, regImage);
  assert(r.State.Running);
  const bs = Object.entries(r.NetworkSettings.Ports).flatMap(([port, xs]) =>
    (xs ?? []).map((x) => ({ port, ...x })),
  );
  assert.equal(bs.length, 1);
  assert.equal(bs[0].port, "5501/tcp");
  assert.equal(bs[0].HostIp, "127.0.0.1");
  assert.match(bs[0].HostPort, /^[1-9][0-9]{0,4}$/);
  assert(+bs[0].HostPort <= 65535);
  return { r, endpoint: "127.0.0.1:" + bs[0].HostPort };
}
async function seed() {
  at("registry-claim");
  assert(absence("container", reg));
  save("registry-intent", true);
  const id = docker(
    "run",
    "--detach",
    "--name",
    reg,
    "--label",
    label + "=" + owner,
    "--publish",
    "127.0.0.1::5501",
    "--env",
    "REGISTRY_HTTP_ADDR=:5501",
    regImage,
  );
  assert.match(id, /^[0-9a-f]{64}$/);
  save("registry-id", id);
  const { endpoint } = registry();
  const deadline = Date.now() + 35000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      ready = (
        await fetch("http://" + endpoint + "/v2/", {
          redirect: "error",
          signal: AbortSignal.timeout(1200),
        })
      ).ok;
    } catch {}
    if (ready) break;
    await wait(300);
  }
  assert(ready);
  at("immutable-source");
  const anon = {
    ...baseEnv,
    REGISTRY_AUTH_FILE: join(e.DOCKER_CONFIG, "auth.json"),
    XDG_RUNTIME_DIR: e.TMPDIR,
  };
  const raw = (ref, local = false, config = false) =>
    output(
      "skopeo",
      [
        "inspect",
        "--no-creds",
        "--raw",
        ...(config ? ["--config"] : []),
        ...(local ? ["--tls-verify=false"] : []),
        "docker://" + ref,
      ],
      { env: anon, encoding: null },
    );
  const indexBytes = raw(repo + "@" + idx);
  assert.equal(sha(indexBytes), idx);
  const ds = JSON.parse(indexBytes).manifests.filter(
    (x) => x.platform.os === "linux" && x.platform.architecture === "amd64" && !x.platform.variant,
  );
  assert.equal(ds.length, 1);
  assert.equal(ds[0].digest, child);
  const ref = repo + "@" + child,
    mb = raw(ref),
    cb = raw(ref, false, true),
    m = JSON.parse(mb),
    c = JSON.parse(cb);
  assert.equal(sha(mb), child);
  assert.equal(mb.length, ds[0].size);
  assert.equal(m.schemaVersion, 2);
  assert(!m.manifests && m.layers.length > 0);
  assert.equal(sha(cb), m.config.digest);
  assert.equal(cb.length, m.config.size);
  assert.equal(c.os + "/" + c.architecture, "linux/amd64");
  assert.equal(c.config.Labels["org.opencontainers.image.revision"], release);
  assert.equal(c.config.Labels["org.openclaw.image.revision"], core);
  const sum = m.layers.reduce((n, x) => {
    assert.match(x.digest, /^sha256:[0-9a-f]{64}$/);
    assert(Number.isSafeInteger(x.size) && x.size > 0 && !x.urls?.length);
    return n + x.size;
  }, 0);
  for (const path of [root, "/var/lib/docker"]) {
    const space = fs.statfsSync(path, { bigint: true });
    assert(space.bavail * space.bsize > BigInt(sum) * 5n + (3n << 30n), "space");
  }
  const local = endpoint + "/oce-runtime",
    mirror = local + "@" + child;
  at("anonymous-copy");
  output(
    "skopeo",
    [
      "copy",
      "--preserve-digests",
      "--src-no-creds",
      "--dest-no-creds",
      "--dest-tls-verify=false",
      "docker://" + ref,
      "docker://" + local + ":" + owner,
    ],
    { env: anon, timeout: 240000 },
  );
  assert(mb.equals(raw(mirror, true)));
  assert(cb.equals(raw(mirror, true, true)));
  save("runtime", { mirror, config: m.config.digest });
  at("controller");
  const created = absence("image", controller);
  save("controller-intent", created);
  docker("pull", "--quiet", "--platform", "linux/amd64", controller);
  assert.equal(
    obj("image", controller).Config.Labels["org.opencontainers.image.revision"],
    release,
  );
  cold();
  say(
    "published linux-amd64 manifest and config byte-identical at anonymous loopback mirror; release and core verified",
  );
}
function cold() {
  const { mirror, config } = read("runtime");
  docker("info", "--format", "{{.ServerVersion}}");
  assert(absence("image", mirror));
  assert(absence("image", config));
  assert(!lines(docker("image", "ls", "-a", "-q", "--no-trunc")).includes(config));
}
function launchEnv() {
  return {
    ...baseEnv,
    OCC_DEVELOPMENT_STATE_DIRECTORY: stateDir,
    OCC_DEVELOPMENT_CONTROLLER_IMAGE: controller,
    OCC_KUBERNETES_RUNTIME_IMAGE: read("runtime").mirror,
    OCC_DEVELOPMENT_IMAGE_REGISTRY_CONTAINER: reg,
    OCC_DEVELOPMENT_CONTROL_PLANE: "kubernetes",
    OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
    OCC_DEVELOPMENT_SANDBOX_DRIVER: "openshell",
    OCC_DEVELOPMENT_CONTAINER_ENGINE: "docker",
  };
}
function ownedState() {
  const s = JSON.parse(fs.readFileSync(join(stateDir, "state.json")));
  assert.equal(fs.realpathSync(stateDir), stateDir);
  assert.equal(fs.statSync(stateDir).mode & 511, 448);
  for (const file of [
    "state.json",
    ".openclaw-development",
    "kubeconfig",
    "initial-admin-service-key.json",
  ]) {
    const p = join(stateDir, file),
      st = fs.lstatSync(p);
    assert(
      st.isFile() &&
        st.uid === process.getuid() &&
        (st.mode & 511) === 384 &&
        fs.realpathSync(p) === p,
    );
  }
  assert.equal(s.version, 3);
  assert.equal(s.repository, releaseDir);
  assert.equal(s.apiPort, 3000);
  assert.equal(s.deploymentMode, "k3d");
  assert.equal(s.containerEngine, "docker");
  assert.equal(s.computeDriver, "kubernetes");
  assert.equal(s.sandboxDriver, "openshell");
  assert(["unix:///var/run/docker.sock", "unix:///run/docker.sock"].includes(s.dockerHost));
  assert.equal(s.keyOwned, true);
  assert.equal(s.keyPath, join(stateDir, "initial-admin-service-key.json"));
  assert.match(s.cluster, /^occ-dev-[a-z0-9]{10}$/);
  return s;
}
function attest() {
  const s = ownedState(),
    node = "k3d-" + s.cluster + "-server-0",
    lb = obj("container", "k3d-" + s.cluster + "-serverlb"),
    n = obj("container", node);
  for (const x of [n, lb]) {
    assert(x.State.Running && x.Config.Labels["k3d.cluster"] === s.cluster);
  }
  const ports = lb.NetworkSettings.Ports;
  assert.deepEqual(ports["30080/tcp"], [{ HostIp: "127.0.0.1", HostPort: "3000" }]);
  assert.equal(ports["6443/tcp"].length, 1);
  assert.equal(ports["6443/tcp"][0].HostIp, "127.0.0.1");
  const k = (...a) =>
    output("kubectl", [
      "--kubeconfig",
      join(stateDir, "kubeconfig"),
      "--context",
      "k3d-" + s.cluster,
      "--request-timeout=15s",
      ...a,
    ]).trim();
  assert.equal(
    k("config", "view", "--minify", "-o", "jsonpath={.clusters[0].cluster.server}"),
    "https://127.0.0.1:" + ports["6443/tcp"][0].HostPort,
  );
  assert.equal(k("get", "node", node, "-o", "name"), "node/" + node);
  const { r, endpoint } = registry();
  assert(
    !s.imageRegistryContainer &&
      !s.imageRegistryNetwork &&
      !r.NetworkSettings.Networks["k3d-" + s.cluster],
  );
  const { mirror, config } = read("runtime");
  assert.equal(mirror, endpoint + "/oce-runtime@" + child);
  const ctr = ["exec", n.Id, "ctr", "-n", "k8s.io"];
  const rows = docker(...ctr, "images", "list", "name==" + mirror)
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((row) => row[0] === mirror);
  assert.equal(rows.length, 1);
  assert.equal(rows[0][2], child);
  for (const digest of [child, config])
    assert.equal(
      sha(output("docker", [...ctr, "content", "get", digest], { encoding: null })),
      digest,
    );
  const cri = JSON.parse(docker("exec", n.Id, "crictl", "images", "-o", "json"));
  assert(cri.images.some((x) => x.id === config && x.repoDigests?.includes(mirror)));
  return { s, node: n.Id, mirror, config };
}
function extractModules() {
  const hashes = {
    before: "3f8ce916173f2c671a825592f499b93c3c5abb4e895594fee6860ad9501960ff",
    after: "8bb203dcfcfbd5d47e59056a6b62f3ac4b71dd0fffd75d0ee400733fc6c645fe",
  };
  for (const side of Object.keys(hashes)) {
    const repoDir = join(root, side),
      text = fs.readFileSync(
        join(repoDir, "tests/integration/dev-up-openshell-k3d-real.test.mjs"),
        "utf8",
      );
    const extract = (sig, d) => {
      assert.equal(text.split(sig).length, 2);
      const i = text.indexOf(sig),
        j = text.indexOf("\n}", i);
      assert(j > i);
      const fn = text.slice(i, j + 2);
      assert.equal(sha(fn), "sha256:" + d);
      return fn;
    };
    const engine = extract(
      "function developmentEngineEnvironment(environment, state) {",
      "767f0df6e2ad8d47647f771da2ca5da1249edd39c3ce6faa84178859dec6fb3a",
    );
    const verifier = extract(
      "async function gatewayVerifierPath(root, environment, state) {",
      hashes[side],
    );
    const imports =
      'import assert from "node:assert/strict"; import {execFile} from "node:child_process"; import {promisify} from "node:util"; import {access,mkdtemp,readFile,symlink} from "node:fs/promises";import {join} from "node:path";const execute=promisify(execFile);const repository=' +
      JSON.stringify(repoDir) +
      ";\n";
    const helpers =
      side === "after"
        ? "import {inspectVerifierImage,withRegistryVerifierImage} from " +
          JSON.stringify(
            pathToFileURL(join(repoDir, "tests/helpers/gateway-verifier-image.mjs")).href,
          ) +
          ";\n"
        : "";
    fs.writeFileSync(
      join(root, side + ".mjs"),
      imports + helpers + engine + "\nexport " + verifier + "\n",
      { flag: "wx", mode: 0o600 },
    );
  }
}

function trace(t) {
  const done = [],
    ch = channel("child_process");
  const sub = ({ process: p }) => {
    let op;
    p.once("spawn", () => {
      const a = p.spawnargs.slice(1);
      if (p.spawnfile === "docker") {
        if (a[0] === "image" && a[1] === "inspect") {
          if (a.at(-1) === t.mirror) op = "reference-inspect";
          else if (a.at(-1) === t.config) op = "config-inspect";
        } else if (a[0] === "exec" && a[1] === t.node && a[2] === "ctr") {
          if (a.includes("export"))
            op =
              a.includes("--local") &&
              a.includes("--skip-manifest-json") &&
              a.includes("linux/amd64") &&
              a.at(-1) === t.mirror
                ? "local-node-export"
                : "unexpected";
          else if (a.includes("get"))
            op =
              a.at(-1) === child
                ? "node-manifest"
                : a.at(-1) === t.config
                  ? "node-config"
                  : "unexpected";
        } else if (a[0] === "create")
          op =
            a.includes("--pull=never") && a.includes("--network=none") && a.includes(t.config)
              ? "isolated-create"
              : "unexpected";
        else if (a[0] === "cp") op = "package-copy";
        else if (a[0] === "rm") op = "extractor-remove";
        else if (a[0] === "load") op = "private-archive-load";
        else if (a[0] === "image" && a[1] === "rm")
          op =
            a[2] === "--no-prune" && /^localhost\/oce-fixture-verifier:[a-f0-9-]{36}$/.test(a[3])
              ? "private-tag-remove"
              : "unexpected";
        else if (["pull", "push", "run", "network", "rmi"].includes(a[0])) op = "unexpected";
      } else if (p.spawnfile === "skopeo" && a[0] === "copy")
        op =
          a.length === 3 && a[1].startsWith("oci-archive:") && a[2].startsWith("docker-archive:")
            ? "local-archive-conversion"
            : "unexpected";
      if (op) say("operation=" + op + " started");
    });
    p.once("close", (rc, signal) => {
      if (op) {
        const result = signal
          ? "incomplete"
          : rc === 0
            ? "ok"
            : Number.isInteger(rc) && rc >= 1 && rc <= 255
              ? "exit-" + rc
              : "incomplete";
        done.push([op, result]);
        say("operation=" + op + " " + result);
      }
    });
  };
  ch.subscribe(sub);
  return () => {
    ch.unsubscribe(sub);
    return done;
  };
}
function cliEnv(s, home) {
  return {
    PATH: baseEnv.PATH,
    HOME: home,
    OCC_URL: "http://127.0.0.1:3000",
    OCC_SERVICE_KEY_FILE: s.keyPath,
  };
}
function inventories(occ, s, ns) {
  const env = { ...cliEnv(s, e.HOME), OCC_NAMESPACE: ns };
  return ["agent", "credential-source"].map((kind) => {
    const rows = JSON.parse(output(occ, [kind, "list", "-o", "json"], { env }));
    assert(Array.isArray(rows) && rows.every((x) => typeof x.id === "string"));
    return rows.map((x) => x.id).sort();
  });
}
function clusterName() {
  return "occ-dev-" + sha("verifier:" + owner).slice(7, 17);
}
function noStack(name) {
  assert.equal(docker("ps", "-aq", "--filter", "label=k3d.cluster=" + name), "");
  assert.equal(docker("network", "ls", "-q", "--filter", "name=^k3d-" + name + "$"), "");
}
async function up() {
  cold();
  registry();
  const name = clusterName();
  noStack(name);
  save("up-intent", name);
  const env = { ...launchEnv(), OCC_DEVELOPMENT_KUBERNETES_CLUSTER: name };
  at("stock-dev-up");
  output(releaseCLI, ["dev", "up"], { cwd: releaseDir, env, timeout: 530000 });
  at("stock-dev-check");
  output(releaseCLI, ["dev", "check"], { cwd: releaseDir, env, timeout: 75000 });
  say("stock occ dev up and check passed");
  at("node-attestation");
  const t = attest();
  assert.equal(t.s.cluster, name);
  cold();
  save("node-id", t.node);
  const occ = join(root, "occ-after"),
    nsRows = JSON.parse(
      output(occ, ["namespace", "list", "-o", "json"], { env: cliEnv(t.s, e.HOME) }),
    ).filter((x) => x.name === "default" && x.status === "ready");
  assert.equal(nsRows.length, 1);
  const ns = nsRows[0].id;
  assert.match(ns, /^[a-zA-Z0-9_-]+$/);
  save("binding", { ns, inventory: inventories(occ, t.s, ns) });
  const snap = resourceSnapshot();
  assert.deepEqual(snap.tags, []);
  save("before-extract", snap);
  say(
    "node manifest and config verified; registry detached; selected host reference and config absent",
  );
}
function checkOwnership() {
  const t = attest();
  assert.equal(t.node, read("node-id"));
  assert.equal(t.s.cluster, clusterName());
  return t;
}
async function exercise(phase) {
  at("fixture-input");
  const t = checkOwnership();
  const isCold = phase.startsWith("cold-"),
    side = phase.split("-")[1];
  const { ns, inventory } = read("binding"),
    occ = join(root, "occ-" + side);
  const snapshot = read("before-extract");
  assert.deepEqual(resourceSnapshot(), snapshot);
  assert.deepEqual(inventories(occ, t.s, ns), inventory);
  if (isCold) {
    cold();
    say(phase + " host-ref=absent host-config=absent");
  } else {
    const x = obj("image", t.mirror);
    assert.equal(x.Id, t.config);
    assert(x.RepoDigests.includes(t.mirror));
    assert.equal(obj("image", t.config).Id, t.config);
    say(phase + " selected host reference and config verified");
  }
  const dir = fs.mkdtempSync(join(root, "case-"));
  const proved = join(root, "verified-backup.tar.gz");
  let failure, verifier, ops;
  try {
    at("helper-import");
    const { gatewayVerifierPath } = await import(pathToFileURL(join(root, side + ".mjs")));
    at("fixture-helper");
    const finish = trace(t);
    try {
      verifier = await gatewayVerifierPath(dir, launchEnv(), t.s);
    } catch (err) {
      failure = err;
    } finally {
      ops = finish();
    }
    const saw = (k, v = "ok") => ops.some(([n, s]) => n === k && s === v);
    assert(!ops.some(([n]) => n === "unexpected"));
    if (phase === "cold-before") {
      assert.ok(failure && !verifier && [1, 125].includes(failure.code) && !failure.killed);
      assert(
        /no such (?:image|object)(?::|\s)|image not (?:known|found)/i.test(failure.stderr ?? ""),
      );
      assert.equal(ops.length, 1);
      assert(saw("reference-inspect", "exit-" + failure.code));
      cold();
      say("cold-before expected host image-inspect miss; no verifier extracted");
      return;
    }
    if (failure) {
      if (/Failed to export/.test(failure.message)) at("node-export");
      else if (/Failed to convert/.test(failure.message)) at("local-archive-conversion");
      else if (/space for image archives/.test(failure.message)) at("archive-prerequisite");
      else if (/executable OpenClaw/.test(failure.message)) at("package-extraction");
      throw failure;
    }
    for (const x of ["isolated-create", "package-copy", "extractor-remove"]) assert(saw(x));
    if (isCold) {
      assert(saw("reference-inspect", "exit-1") || saw("reference-inspect", "exit-125"));
      assert(saw("config-inspect", "exit-1") || saw("config-inspect", "exit-125"));
      for (const x of [
        "node-manifest",
        "node-config",
        "local-node-export",
        "local-archive-conversion",
        "private-archive-load",
        "private-tag-remove",
      ])
        assert(saw(x));
      say(
        "cold-after verified node bytes, local export and Skopeo conversion; single private tag removed by name",
      );
    } else {
      assert(saw("reference-inspect"));
      assert(
        !ops.some(([n]) =>
          [
            "node-manifest",
            "node-config",
            "local-node-export",
            "local-archive-conversion",
            "private-archive-load",
          ].includes(n),
        ),
      );
      say(phase + " original host-cache extraction verified");
    }
    at("packaged-verifier");
    const bin = verifier.split(":")[0];
    assert.equal(fs.realpathSync(bin), bin);
    assert.equal(join(bin, ".."), dir);
    const cli = join(bin, "openclaw");
    assert.equal(fs.realpathSync(cli), join(bin, "package/openclaw.mjs"));
    const pkg = JSON.parse(fs.readFileSync(join(bin, "package/package.json")));
    assert.equal(pkg.name, "openclaw");
    assert.equal(pkg.version, "2026.12.14");
    assert.equal(pkg.bin.openclaw, "openclaw.mjs");
    const home = fs.mkdtempSync(join(dir, "home-")),
      scratch = fs.mkdtempSync(join(dir, "temp-"));
    const stock = (...args) =>
      output(cli, args, {
        cwd: home,
        env: { HOME: home, OPENCLAW_HOME: home, PATH: verifier, TMPDIR: scratch },
      });
    if (!fs.existsSync(proved)) {
      at("stock-capture");
      stock("setup", "--baseline");
      stock("backup", "create", "--verify", "--output", proved);
      fs.chmodSync(proved, 0o400);
      save("archive-id", sha(fs.readFileSync(proved)));
    }
    at("stock-verification");
    assert.equal(sha(fs.readFileSync(proved)), read("archive-id"));
    const v = JSON.parse(stock("backup", "verify", proved, "--json"));
    assert(
      v.ok === true &&
        v.runtimeVersion === "2026.12.14" &&
        v.sqliteInventoryVerified === true &&
        v.symlinkCount === 0,
    );
    at("shipping-check");
    const out = JSON.parse(
      output(occ, ["agent", "import", "--check", "--archive", proved, "-o", "json"], {
        cwd: home,
        env: { ...cliEnv(t.s, home), PATH: verifier, OCC_NAMESPACE: ns, TMPDIR: scratch },
      }),
    );
    assert.deepEqual(out, {
      namespaceId: ns,
      backupRuntimeVersion: "2026.12.14",
      archiveVerified: true,
      dedicatedOpenClaw: true,
      versionMatch: "unchecked",
      imported: false,
    });
    assert.deepEqual(fs.readdirSync(scratch), []);
    assert.equal(sha(fs.readFileSync(proved)), read("archive-id"));
    say(phase + " stock backup verified; occ --check verified; version=2026.12.14; imported=false");
  } finally {
    try {
      assert.deepEqual(resourceSnapshot(), snapshot);
      assert.deepEqual(inventories(occ, t.s, ns), inventory);
      assert(!fs.readdirSync(dir).some((n) => n.startsWith("verifier-image-")));
      say(phase + " temporary tags and containers absent; inventories unchanged");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
function warm() {
  at("warm-preconditions");
  const t = checkOwnership();
  assert.deepEqual(resourceSnapshot(), read("before-extract"));
  assert(absence("image", t.mirror));
  at("warm-pull");
  save("warm-intent", t.mirror);
  docker("pull", "--quiet", "--platform", "linux/amd64", t.mirror);
  const x = obj("image", t.mirror);
  assert.equal(x.Id, t.config);
  assert(x.RepoDigests.includes(t.mirror));
  assert.equal(x.Config.Labels["org.openclaw.image.revision"], core);
  say("host-present control deliberately loaded only after cold phases");
}
function down() {
  if (!fs.existsSync(join(root, "up-intent"))) {
    say("no cluster claimed");
    return;
  }
  const name = read("up-intent");
  assert.equal(name, clusterName());
  if (fs.existsSync(join(stateDir, "state.json"))) {
    const s = JSON.parse(fs.readFileSync(join(stateDir, "state.json")));
    assert(
      s.cluster === name &&
        s.repository === releaseDir &&
        s.version === 3 &&
        s.deploymentMode === "k3d" &&
        s.containerEngine === "docker" &&
        s.sandboxDriver === "openshell",
    );
    assert.equal(fs.realpathSync(stateDir), stateDir);
    output(releaseCLI, ["dev", "down"], {
      cwd: releaseDir,
      env: { ...launchEnv(), OCC_DEVELOPMENT_KUBERNETES_CLUSTER: name },
      timeout: 130000,
    });
    assert(!fs.existsSync(stateDir));
    say("occ dev down completed");
  }
  noStack(name);
  say("owned k3d containers and network absent");
}
function cleanup() {
  let failed = false;
  const clean = (fn) => {
    try {
      fn();
    } catch {
      failed = true;
    }
  };
  clean(() => {
    if (!fs.existsSync(join(root, "warm-intent"))) return;
    const { mirror, config } = read("runtime");
    assert.equal(read("warm-intent"), mirror);
    if (!absence("image", mirror)) {
      assert.equal(obj("image", mirror).Id, config);
      docker("image", "rm", "--no-prune", mirror);
      assert(absence("image", mirror));
    }
  });
  clean(() => {
    if (!fs.existsSync(join(root, "registry-intent"))) return;
    if (absence("container", reg)) return;
    const r = obj("container", reg);
    assert.equal(r.Name, "/" + reg);
    assert.equal(r.Config.Labels[label], owner);
    assert.equal(r.Config.Image, regImage);
    if (fs.existsSync(join(root, "registry-id"))) assert.equal(r.Id, read("registry-id"));
    const vols = r.Mounts.filter((x) => x.Type === "volume").map((x) => x.Name);
    docker("rm", "-fv", r.Id);
    assert(absence("container", reg));
    const left = lines(docker("volume", "ls", "-q"));
    assert(vols.every((v) => !left.includes(v)));
  });
  clean(() => {
    if (
      fs.existsSync(join(root, "controller-intent")) &&
      read("controller-intent") &&
      !absence("image", controller)
    ) {
      assert.equal(
        obj("image", controller).Config.Labels["org.opencontainers.image.revision"],
        release,
      );
      docker("image", "rm", "--no-prune", controller);
      assert(absence("image", controller));
    }
  });
  clean(() => {
    if (fs.existsSync(join(root, "before-extract"))) {
      assert.deepEqual(resourceSnapshot().tags, read("before-extract").tags);
    }
  });
  if (fs.existsSync(join(root, "up-intent"))) clean(() => noStack(clusterName()));
  assert(!failed);
  say("owned registry and volumes removed; temporary references cleared");
  for (const side of ["before", "after"]) {
    const dir = join(root, side);
    if (fs.existsSync(join(dir, ".git"))) {
      const expected =
        side === "before"
          ? "9a9241a586b934800c1797d14797c330368573de"
          : "d8c9ea755b4e46cad1ecf48365f48dac8dbbf463";
      assert.equal(output("git", ["-C", dir, "rev-parse", "HEAD"]).trim(), expected);
      assert.equal(
        output("git", ["-C", dir, "status", "--porcelain", "--untracked-files=all"]).trim(),
        "",
      );
      output("git", ["-C", e.VR_VALIDATION, "worktree", "remove", dir], { cwd: root });
    }
  }
  fs.rmSync(root, { recursive: true });
  assert(!fs.existsSync(root));
  say("private verifier files removed");
}
process.umask(0o077);
async function main() {
  const phase = process.argv[2];
  at(phase);
  assert.match(owner, /^[1-9][0-9]*-1$/);
  assert.equal(process.versions.node, "24.22.1");
  if (phase === "prepare") {
    fs.writeFileSync(join(e.DOCKER_CONFIG, "auth.json"), '{"auths":{}}', {
      flag: "wx",
      mode: 0o600,
    });
    extractModules();
    say("exact helper extracts and CLI stamps verified");
  } else if (phase === "seed") await seed();
  else if (phase === "up") await up();
  else if (["cold-before", "cold-after", "warm-before", "warm-after"].includes(phase))
    await exercise(phase);
  else if (phase === "warm-load") warm();
  else if (phase === "down") down();
  else if (phase === "cleanup") cleanup();
  else throw Error();
}
main().catch(() => {
  say("failure=" + stage);
  process.exitCode = 1;
});
