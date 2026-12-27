import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync, execFile, spawn } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

const e = process.env,
  root = e.CATALOG_ROOT,
  ns = e.CATALOG_PROJECT,
  name = "catalog-postgres",
  role = "postgres";
const image =
  "docker.io/library/postgres:18.6@sha256:86c951e05bf56c93d95d397747fb8820ac76cc3bedb78f43abd83eedbe3666ae";
const pin = image.split("@")[1],
  tag = "qualification.openclaw.dev/owner",
  uid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const runAsync = promisify(execFile);
function out(bin, args, opts = {}) {
  return execFileSync(bin, args, {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 25000,
    maxBuffer: 2 << 20,
    ...opts,
  }).trim();
}
const labels = { [tag]: ns };
function privateFile(path, dir = false) {
  const st = fs.lstatSync(path);
  assert.ok(
    st.uid === process.getuid() &&
      (st.mode & 511) === (dir ? 448 : 384) &&
      (dir ? st.isDirectory() : st.isFile()) &&
      fs.realpathSync(path) === path,
  );
}
const write = (n, v) =>
  fs.writeFileSync(join(root, n), JSON.stringify(v), { mode: 0o600, flag: "wx" });
const read = (n) => {
  privateFile(join(root, n));
  return JSON.parse(fs.readFileSync(join(root, n), "utf8"));
};
export function cluster() {
  assert.match(ns, /^oce-catalog-[1-9]\d*-[1-9]\d*$/);
  privateFile(root, true);
  assert.equal(fs.readFileSync(join(root, "owner"), "utf8").trim(), ns);
  const dir = e.OCC_DEVELOPMENT_STATE_DIRECTORY;
  privateFile(dir, true);
  for (const f of [".openclaw-development", "state.json", "kubeconfig"]) privateFile(join(dir, f));
  assert.equal(
    fs.readFileSync(join(dir, ".openclaw-development"), "utf8"),
    "openclaw-enterprise-development-v3\n",
  );
  const s = JSON.parse(fs.readFileSync(join(dir, "state.json")));
  assert.ok(
    s.version === 3 &&
      s.repository === e.CATALOG_RELEASE &&
      s.containerEngine === "docker" &&
      s.deploymentMode === "k3d" &&
      s.computeDriver === "kubernetes" &&
      s.sandboxDriver === "openshell" &&
      s.apiPort === 3000,
  );
  assert.ok(["unix:///run/docker.sock", "unix:///var/run/docker.sock"].includes(s.dockerHost));
  assert.match(s.cluster, /^occ-dev-[a-z0-9]{10}$/);
  const ctx = "k3d-" + s.cluster,
    node = ctx + "-server-0",
    lb = ctx + "-serverlb";
  const d = (...args) => out("docker", ["--host", "unix:///var/run/docker.sock", ...args]);
  for (const container of [node, lb])
    assert.equal(
      d(
        "inspect",
        "--format",
        '{{.State.Running}} {{index .Config.Labels "k3d.cluster"}}',
        container,
      ),
      "true " + s.cluster,
    );
  const ports = JSON.parse(d("inspect", "--format", "{{json .NetworkSettings.Ports}}", lb));
  assert.deepEqual(ports["30080/tcp"], [{ HostIp: "127.0.0.1", HostPort: "3000" }]);
  assert.equal(ports["6443/tcp"].length, 1);
  const { HostIp, HostPort } = ports["6443/tcp"][0];
  assert.equal(HostIp, "127.0.0.1");
  assert.match(HostPort, /^[1-9]\d{0,4}$/);
  const prefix = ["--kubeconfig", join(dir, "kubeconfig"), "--context", ctx];
  const k = (args, input) =>
    out("kubectl", [...prefix, "--request-timeout=12s", ...args], { input });
  assert.equal(k(["config", "current-context"]), ctx);
  assert.equal(
    k(["config", "view", "--minify", "-o", "jsonpath={.clusters[0].cluster.server}"]),
    "https://127.0.0.1:" + HostPort,
  );
  const n = JSON.parse(k(["get", "node", node, "-o", "json"]));
  assert.equal(n.metadata.name, node);
  assert.match(n.metadata.uid, uid);
  const identity = { ctx, node, nodeUid: n.metadata.uid };
  if (fs.existsSync(join(root, "cluster.json"))) assert.deepEqual(identity, read("cluster.json"));
  else write("cluster.json", identity);
  return { k, prefix, node, identity };
}
export function resources(run, node) {
  const m = (kind, n) => ({
    apiVersion: kind === "NetworkPolicy" ? "networking.k8s.io/v1" : "v1",
    kind,
    metadata: { name: n, namespace: run, labels: { [tag]: run } },
  });
  const policy = {
    ...m("NetworkPolicy", "deny-all"),
    spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"], ingress: [], egress: [] },
  };
  const dirs = [
    ["data", "/var/lib/postgresql", "5Gi"],
    ["socket", "/var/run/postgresql", "8Mi"],
    ["temp", "/tmp", "256Mi"],
    ["seed", "/seed", "2Mi"],
    ["init", "/docker-entrypoint-initdb.d", "2Mi"],
  ];
  return {
    policy,
    pod: {
      ...m("Pod", name),
      spec: {
        restartPolicy: "Never",
        terminationGracePeriodSeconds: 4,
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        nodeSelector: {
          "kubernetes.io/hostname": node,
          "kubernetes.io/arch": "amd64",
          "kubernetes.io/os": "linux",
        },
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 999,
          runAsGroup: 999,
          fsGroup: 999,
          seccompProfile: { type: "RuntimeDefault" },
        },
        containers: [
          {
            name: role,
            image,
            imagePullPolicy: "IfNotPresent",
            securityContext: {
              allowPrivilegeEscalation: false,
              readOnlyRootFilesystem: true,
              capabilities: { drop: ["ALL"] },
            },
            command: ["bash", "-ec"],
            args: [
              'umask 077; until test -f /seed/ready; do sleep 0.2; done; export POSTGRES_PASSWORD_FILE=/seed/admin; exec docker-entrypoint.sh postgres -c listen_addresses=127.0.0.1 -c cluster_name="$FIXTURE_UID" -c fsync=off -c synchronous_commit=off -c full_page_writes=off',
            ],
            env: [
              { name: "POSTGRES_DB", value: "openclaw_enterprise" },
              { name: "FIXTURE_UID", valueFrom: { fieldRef: { fieldPath: "metadata.uid" } } },
            ],
            resources: {
              requests: { cpu: "250m", memory: "192Mi" },
              limits: { cpu: "2", memory: "2Gi" },
            },
            volumeMounts: dirs.map(([n, p]) => ({ name: n, mountPath: p })),
          },
        ],
        volumes: dirs.map(([n, , sizeLimit]) => ({
          name: n,
          emptyDir: {
            sizeLimit,
            ...(["init", "seed", "socket"].includes(n) ? { medium: "Memory" } : {}),
          },
        })),
      },
    },
  };
}
function obj(k, args) {
  const v = k([...args, "--ignore-not-found", "-o", "json"]);
  return v ? JSON.parse(v) : null;
}
function owned(m, id) {
  assert.ok(m?.metadata.labels[tag] === ns);
  assert.match(m.metadata.uid, uid);
  if (id) assert.equal(m.metadata.uid, id);
  return m;
}
function nsObj(k) {
  return obj(k, ["get", "namespace", ns]);
}
function podObj(k) {
  return obj(k, ["-n", ns, "get", "pod", name]);
}
function policyOk(k) {
  const list = JSON.parse(k(["-n", ns, "get", "networkpolicies", "-o", "json"])).items;
  assert.equal(list.length, 1);
  const o = owned(list[0], read("policy.json"));
  assert.equal(o.metadata.name, "deny-all");
  assert.deepEqual(o.spec.podSelector, {});
  assert.deepEqual(o.spec.ingress ?? [], []);
  assert.deepEqual(o.spec.egress ?? [], []);
  assert.deepEqual(o.spec.policyTypes.toSorted(), ["Egress", "Ingress"]);
}
function peer(k, node) {
  owned(nsObj(k), read("namespace.json"));
  policyOk(k);
  const p = owned(podObj(k), read("pod.json"));
  const s = p.spec,
    c = s.containers[0],
    sc = s.securityContext;
  assert.equal(p.metadata.namespace, ns);
  assert.equal(p.metadata.name, name);
  assert.equal(s.nodeName, node);
  assert.equal(s.containers.length, 1);
  assert.equal(c.name, role);
  assert.equal(c.image, image);
  assert.equal(s.automountServiceAccountToken, false);
  assert.equal(s.enableServiceLinks, false);
  assert.ok(
    !s.hostNetwork &&
      !s.hostPID &&
      !s.hostIPC &&
      !s.initContainers?.length &&
      !s.ephemeralContainers?.length &&
      !c.ports?.length,
  );
  assert.ok(
    sc.runAsNonRoot &&
      sc.runAsUser === 999 &&
      sc.seccompProfile.type === "RuntimeDefault" &&
      !c.securityContext.privileged &&
      !c.securityContext.allowPrivilegeEscalation &&
      c.securityContext.readOnlyRootFilesystem,
  );
  assert.deepEqual(c.securityContext.capabilities.drop, ["ALL"]);
  assert.deepEqual(s.volumes.map((x) => x.name).toSorted(), [
    "data",
    "init",
    "seed",
    "socket",
    "temp",
  ]);
  assert.ok(
    s.volumes.every(
      (v) => Object.keys(v).every((key) => ["name", "emptyDir"].includes(key)) && v.emptyDir,
    ),
  );
  return p;
}
async function forward(prefix) {
  const c = spawn(
    "kubectl",
    [...prefix, "-n", ns, "port-forward", "--address=127.0.0.1", "pod/" + name, ":5432"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  let end;
  const closed = new Promise((r) => {
    end = r;
  });
  c.once("close", end);
  try {
    const port = await new Promise((res, rej) => {
      let tail = "";
      const t = setTimeout(() => rej(Error()), 15000);
      const fail = () => {
        clearTimeout(t);
        rej(Error());
      };
      c.once("error", fail);
      c.once("close", fail);
      c.stdout.setEncoding("utf8");
      c.stdout.on("data", (b) => {
        tail = (tail + b).slice(-1024);
        const m = tail.match(/(?:^|\n)Forwarding from 127\.0\.0\.1:([1-9]\d{0,4}) -> 5432\r?\n/);
        if (m) {
          clearTimeout(t);
          res(Number(m[1]));
        }
      });
    });
    assert.ok(port > 0 && port <= 65535);
    return {
      port,
      stop: async () => {
        c.kill("SIGTERM");
        await closed;
      },
    };
  } catch (err) {
    c.kill("SIGTERM");
    throw err;
  }
}
export async function startPod(pg, bootstrap, mark) {
  mark("cluster-owner");
  const { k, prefix, node } = cluster();
  mark("namespace-create");
  assert.ok(!nsObj(k));
  write("intent.json", { ns });
  const create = (v) => JSON.parse(k(["create", "-f", "-", "-o", "json"], JSON.stringify(v)));
  const n = owned(
    create({
      apiVersion: "v1",
      kind: "Namespace",
      metadata: {
        name: ns,
        labels: { ...labels, "pod-security.kubernetes.io/enforce": "restricted" },
      },
    }),
  );
  write("namespace.json", n.metadata.uid);
  const { policy, pod } = resources(ns, node);
  mark("deny-all");
  write("policy.json", owned(create(policy)).metadata.uid);
  policyOk(k);
  assert.equal(JSON.parse(k(["-n", ns, "get", "services", "-o", "json"])).items.length, 0);
  mark("pod-create");
  write("pod.json", owned(create(pod)).metadata.uid);
  const limit = Date.now() + 95000;
  let p;
  while (Date.now() < limit) {
    p = owned(podObj(k), read("pod.json"));
    if (p.status?.containerStatuses?.[0]?.state?.running) break;
    if (p.status?.phase === "Failed") throw Error();
    await wait(750);
  }
  mark("pod-identity");
  p = peer(k, node);
  const live = p.status?.containerStatuses?.[0];
  assert.ok(live?.state.running && live.restartCount === 0);
  // The kubelet resolves the immutable index. Confirm the running ID against
  // that same node's CRI entry, without reading any container environment.
  mark("image-runtime-id");
  const engineArgs = ["--host", "unix:///var/run/docker.sock", "exec", node];
  function manifestBytes(digest) {
    assert.match(digest, /^sha256:[0-9a-f]{64}$/);
    const raw = execFileSync(
      "docker",
      [...engineArgs, "ctr", "-n", "k8s.io", "content", "get", digest],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 15000, maxBuffer: 2 << 20 },
    );
    assert.ok(Buffer.isBuffer(raw));
    assert.equal("sha256:" + createHash("sha256").update(raw).digest("hex"), digest);
    return JSON.parse(raw.toString("utf8"));
  }
  const top = manifestBytes(pin);
  assert.equal(top.schemaVersion, 2);
  let platform = pin,
    manifest = top;
  if (top.manifests) {
    const rows = top.manifests.filter(
      (x) =>
        x.platform?.os === "linux" && x.platform.architecture === "amd64" && !x.platform.variant,
    );
    assert.equal(rows.length, 1);
    platform = rows[0].digest;
    manifest = manifestBytes(platform);
  }
  assert.equal(manifest.schemaVersion, 2);
  assert.ok(Array.isArray(manifest.layers));
  const config = manifest.config.digest;
  assert.match(config, /^sha256:[0-9a-f]{64}$/);
  const loaded = JSON.parse(
    out("docker", [...engineArgs, "crictl", "images", "-o", "json"]),
  ).images.find((x) => x.id === config);
  assert.ok(loaded);
  const liveId = live.imageID
    .replace(/^(?:docker-pullable|containerd|docker):\/\//, "")
    .split("@")
    .at(-1);
  assert.ok([config, pin, platform].includes(liveId));
  assert.equal(JSON.parse(k(["-n", ns, "get", "services", "-o", "json"])).items.length, 0);
  const execArgs = (a, stdin = false) => [
    ...prefix,
    "-n",
    ns,
    "exec",
    ...(stdin ? ["-i"] : []),
    "pod/" + name,
    "-c",
    role,
    "--",
    ...a,
  ];
  function podExec(a, input) {
    return out("kubectl", execArgs(a, input !== undefined), { input, timeout: 20000 });
  }
  const pass = () => randomBytes(32).toString("hex"),
    adminPass = pass(),
    migPass = pass(),
    appPass = pass();
  mark("stock-bootstrap-seed");
  assert.equal(
    createHash("sha256").update(bootstrap).digest("hex"),
    "0139a88862e746bbac03e0c6bc02507f759c3aa7c7cd320623fe2471204ed24e",
  );
  // All bytes travel on stdin only to the verified new Pod. Its own fixture
  // roles receive fresh login passwords; their grants and the stock SQL stay intact.
  for (const [file, data] of [
    ["/seed/admin", adminPass],
    ["/docker-entrypoint-initdb.d/00-occ-roles.sql", bootstrap],
    [
      "/docker-entrypoint-initdb.d/99-fixture-logins.sql",
      "ALTER ROLE occ_migrator PASSWORD '" +
        migPass +
        "'; ALTER ROLE occ_app PASSWORD '" +
        appPass +
        "';",
    ],
  ]) {
    podExec(["sh", "-ec", 'umask 077; set -C; cat > "$1"', "write", file], data);
  }
  podExec(["sh", "-ec", "umask 077; set -C; : > /seed/ready"]);
  mark("postgres-readiness");
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      podExec(["pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres"]);
      ready = true;
      break;
    } catch {
      await wait(600);
    }
  }
  assert.ok(ready);
  peer(k, node);
  mark("loopback-forward");
  const pf = await forward(prefix);
  const local = (user, password) => {
    const u = new URL("postgresql://127.0.0.1/postgres");
    u.port = String(pf.port);
    u.username = user;
    u.password = password;
    return u.toString();
  };
  const adminUrl = local("postgres", adminPass),
    admin = new pg.Pool({ connectionString: adminUrl, max: 4, connectionTimeoutMillis: 5000 });
  admin.on("error", () => {});
  try {
    mark("database-identity");
    const row = (
      await admin.query(
        "SELECT current_user,session_user,current_setting('cluster_name') owner,current_setting('listen_addresses') listener",
      )
    ).rows[0];
    assert.deepEqual(row, {
      current_user: "postgres",
      session_user: "postgres",
      owner: p.metadata.uid,
      listener: "127.0.0.1",
    });
    assert.equal(
      (await admin.query("SELECT rolsuper FROM pg_roles WHERE rolname=current_user")).rows[0]
        .rolsuper,
      true,
    );
    for (const b of ["pg_dump", "pg_restore"])
      assert.match(podExec([b, "--version"]), /\(PostgreSQL\) 18\.6\b/);
    return {
      admin,
      adminUrl,
      migrationUrl: local("occ_migrator", migPass),
      applicationUrl: local("occ_app", appPass),
      port: pf.port,
      serverUid: p.metadata.uid,
      stop: pf.stop,
      async dump(db) {
        assert.match(db, /^openclaw_catalog_[a-z0-9_]+$/);
        peer(k, node);
        const r = await runAsync("kubectl", execArgs(["pg_dump", "-U", "postgres", "-Fc", db]), {
          encoding: "buffer",
          maxBuffer: 32 << 20,
          timeout: 100000,
        });
        assert.ok(Buffer.isBuffer(r.stdout));
        return r.stdout;
      },
      async restore(db, archive) {
        assert.match(db, /^openclaw_catalog_[a-z0-9_]+$/);
        assert.ok(Buffer.isBuffer(archive) && archive.subarray(0, 5).toString() === "PGDMP");
        peer(k, node);
        const r = runAsync(
          "kubectl",
          execArgs(
            ["pg_restore", "-U", "postgres", "--exit-on-error", "--single-transaction", "-d", db],
            true,
          ),
          { encoding: "buffer", maxBuffer: 4 << 20, timeout: 100000 },
        );
        r.child.stdin.on("error", () => {});
        r.child.stdin.end(archive);
        await r;
      },
    };
  } catch (err) {
    await admin.end();
    await pf.stop();
    throw err;
  }
}
export async function cleanup(mark) {
  if (!fs.existsSync(join(root, "intent.json"))) {
    console.log("Catalog: namespace not claimed");
    return;
  }
  mark("cleanup-cluster");
  const { k } = cluster();
  assert.deepEqual(read("intent.json"), { ns });
  let n = nsObj(k);
  const namespaceId = fs.existsSync(join(root, "namespace.json")) ? read("namespace.json") : null;
  if (!n) {
    assert.ok(!namespaceId);
    console.log("Catalog: namespace absent");
    return;
  }
  assert.ok(namespaceId);
  owned(n, namespaceId);
  function remove(path, id) {
    k(
      ["delete", "--raw", path, "-f", "-"],
      JSON.stringify({
        apiVersion: "v1",
        kind: "DeleteOptions",
        preconditions: { uid: id },
        gracePeriodSeconds: 1,
      }),
    );
  }
  const until = async (fn) => {
    for (let i = 0; i < 45; i++) {
      if (fn()) return true;
      await wait(500);
    }
    return false;
  };
  mark("cleanup-pod");
  const p = podObj(k);
  if (p) {
    const id = read("pod.json");
    owned(p, id);
    try {
      remove("/api/v1/namespaces/" + ns + "/pods/" + name, id);
      assert.ok(await until(() => !podObj(k)));
    } catch {
      console.log("Catalog: stage=pod-delete-incomplete");
    }
  }
  if (!podObj(k)) console.log("Catalog: owned Pod absent");
  mark("cleanup-namespace");
  n = owned(nsObj(k), namespaceId);
  // Never delete a namespace with a replacement or unexpected Pod. A verified
  // namespace deletion also removes its original Pod if its first delete lagged.
  const remaining = JSON.parse(k(["-n", ns, "get", "pods", "-o", "json"])).items;
  for (const candidate of remaining) {
    assert.equal(candidate.metadata.name, name);
    owned(candidate, read("pod.json"));
  }
  remove("/api/v1/namespaces/" + ns, n.metadata.uid);
  assert.ok(await until(() => !nsObj(k)));
  assert.ok(!podObj(k));
  console.log("Catalog: owned Pod absent");
  console.log("Catalog: owned namespace absent");
}
