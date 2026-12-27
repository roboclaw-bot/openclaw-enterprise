import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import {
  owner,
  root,
  runtime,
  repository,
  index,
  child,
  old,
  release,
  core,
  exec,
  quiet,
  docker,
  inspect,
  imageInputs,
} from "./context.mjs";

const digest = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const platformDigest = child.split("@")[1];
const manifestTypes = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];
function platform(bytes) {
  assert.equal(digest(bytes), platformDigest);
  const m = JSON.parse(bytes);
  assert.ok(
    m.schemaVersion === 2 && manifestTypes.includes(m.mediaType) && m.manifests === undefined,
  );
  assert.match(m.config.digest, /^sha256:[a-f0-9]{64}$/);
  assert.ok(m.layers.length > 0 && m.layers.every((x) => /^sha256:[a-f0-9]{64}$/.test(x.digest)));
  return m;
}
function ownedEndpoint(controller) {
  const endpoint = controller.split("/")[0];
  const c = inspect("container", "oce-quickstart-images-" + owner);
  assert.ok(c.State.Running && c.Config.Labels["openclaw.dev/quickstart-image-owner"] === owner);
  const ports = c.NetworkSettings.Ports;
  assert.deepEqual(Object.keys(ports), ["5000/tcp"]);
  assert.equal(ports["5000/tcp"].length, 1);
  const { HostIp, HostPort } = ports["5000/tcp"][0];
  assert.equal(HostIp, "127.0.0.1");
  assert.match(HostPort, /^[1-9][0-9]{0,4}$/);
  assert.ok(+HostPort <= 65535);
  assert.equal(endpoint, HostIp + ":" + HostPort);
  return endpoint;
}
export function stageRuntime(controller) {
  const endpoint = ownedEndpoint(controller);
  const local = endpoint + "/oce-runtime";
  const mirror = local + "@" + platformDigest;
  // Explicit anonymous transports; do not inherit stored registry identities.
  const home = fs.mkdtempSync(join(root, "anonymous-"));
  const clean = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_RUNTIME_DIR: home,
    DOCKER_CONFIG: home,
    REGISTRY_AUTH_FILE: join(home, "auth.json"),
  };
  fs.writeFileSync(clean.REGISTRY_AUTH_FILE, '{"auths":{}}', { mode: 0o600, flag: "wx" });
  const raw = (ref, localOnly = false, config = false) =>
    exec(
      "skopeo",
      [
        "inspect",
        "--no-creds",
        "--raw",
        ...(config ? ["--config"] : []),
        ...(localOnly ? ["--tls-verify=false"] : []),
        "docker://" + ref,
      ],
      { encoding: null, env: clean },
    );
  assert.equal(runtime, repository + "@" + index);
  function publishedChild(top, expected) {
    const idx = raw(repository + "@" + top);
    assert.equal(digest(idx), top);
    const found = JSON.parse(idx).manifests.filter(
      (x) =>
        x.platform?.os === "linux" && x.platform.architecture === "amd64" && !x.platform.variant,
    );
    assert.equal(found.length, 1);
    assert.equal(repository + "@" + found[0].digest, expected);
    return found[0];
  }
  const desc = publishedChild(index, child);
  publishedChild("sha256:0de8b9edaae5e38b3231bc9cd47746fae5b14772711e221201e0f5bc3269f691", old);
  const from = raw(child);
  const m = platform(from);
  assert.equal(from.length, desc.size);
  const cfg = raw(child, false, true);
  assert.equal(digest(cfg), m.config.digest);
  assert.equal(cfg.length, m.config.size);
  const meta = JSON.parse(cfg);
  assert.equal(meta.os + "/" + meta.architecture, "linux/amd64");
  assert.equal(meta.config.Labels["org.opencontainers.image.revision"], release);
  assert.equal(meta.config.Labels["org.openclaw.image.revision"], core);
  // Only the owned loopback destination is plain HTTP. Copy the published platform, not its index.
  quiet(
    "skopeo",
    [
      "copy",
      "--preserve-digests",
      "--src-no-creds",
      "--dest-no-creds",
      "--dest-tls-verify=false",
      "docker://" + child,
      "docker://" + local + ":" + owner,
    ],
    { env: clean },
  );
  const copied = raw(mirror, true),
    copiedConfig = raw(mirror, true, true);
  assert.ok(from.equals(copied) && cfg.equals(copiedConfig));
  assert.equal(platform(copied).config.digest, digest(copiedConfig));
  // Docker verifies every referenced layer. Use the same local digest to extract the stock verifier.
  quiet(
    "docker",
    [
      "--host",
      "unix:///var/run/docker.sock",
      "pull",
      "--quiet",
      "--platform",
      "linux/amd64",
      mirror,
    ],
    { env: clean },
  );
  const loaded = inspect("image", mirror);
  assert.equal(loaded.Id, m.config.digest);
  assert.ok(loaded.RepoDigests.includes(mirror));
  console.log(
    "Target version: anonymous platform copy verified; source and mirror manifest/config bytes identical",
  );
  return { mirror, config: m.config.digest };
}
export function attestRegistryDetach({ s, node }, name) {
  const v = imageInputs();
  ownedEndpoint(v.controller);
  assert.equal(name, "oce-quickstart-images-" + owner);
  assert.ok(!s.imageRegistryContainer && !s.imageRegistryNetwork);
  assert.ok(
    !Object.hasOwn(inspect("container", name).NetworkSettings.Networks, "k3d-" + s.cluster),
  );
  const server = inspect("container", node);
  assert.equal(server.Config.Labels["k3d.cluster"], s.cluster);
  const lines = docker("exec", node, "ctr", "-n", "k8s.io", "images", "list")
    .split("\n")
    .map((l) => l.trim().split(/\s+/));
  for (const ref of [v.controller, v.mirror]) {
    const hits = lines.filter((fields) => fields[0] === ref);
    assert.equal(hits.length, 1);
    assert.equal(hits[0][2], ref.split("@")[1]);
  }
  // Do not trim, decode as text, or print the upstream manifest before hashing.
  const bytes = exec(
    "docker",
    [
      "--host",
      "unix:///var/run/docker.sock",
      "exec",
      node,
      "ctr",
      "-n",
      "k8s.io",
      "content",
      "get",
      platformDigest,
    ],
    { encoding: null },
  );
  assert.equal(platform(bytes).config.digest, v.runtimeConfig);
  const config = exec(
    "docker",
    [
      "--host",
      "unix:///var/run/docker.sock",
      "exec",
      node,
      "ctr",
      "-n",
      "k8s.io",
      "content",
      "get",
      v.runtimeConfig,
    ],
    { encoding: null },
  );
  assert.equal(digest(config), v.runtimeConfig);
}
export function attestMountedRuntime(t, pod, role) {
  assert.ok(role === "api" || role === "worker");
  const v = imageInputs();
  // Read-only in the actual running container. Never echo the inline manifest, config or reference.
  const probe = `
    import {readFileSync} from "node:fs";
    import {createRequire} from "node:module";
    import {createHash} from "node:crypto";
    try{
      const yaml=createRequire("/app/apps/controller/package.json")("yaml");
      const {images}=yaml.parse(readFileSync(process.env.OCC_CONFIG_PATH,"utf8")).drivers.compute.configuration;
      if(images.requireImmutableDigest!==true || images.gateway!==process.argv[1] || images.agent!==images.gateway)throw Error();
      const b64=images.gatewayManifestBase64;
      if(typeof b64!=="string"||!b64.length||b64.length>6*1024*1024)throw Error();
      const raw=Buffer.from(b64,"base64");
      if(raw.toString("base64")!==b64 || "sha256:"+createHash("sha256").update(raw).digest("hex")!==images.gateway.split("@")[1])throw Error();
      if(JSON.parse(raw).config.digest!==process.argv[2])throw Error();
      process.stdout.write("verified");
    }catch{process.exitCode=1;}
  `;
  assert.equal(
    t.k(
      "-n",
      t.s.platformNamespace,
      "exec",
      pod,
      "-c",
      role,
      "--",
      "node",
      "--input-type=module",
      "-e",
      probe,
      v.mirror,
      v.runtimeConfig,
    ),
    "verified",
  );
}
