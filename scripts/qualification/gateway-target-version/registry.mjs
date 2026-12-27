import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { env, git, root, owner, save, src, candidate, exec, quiet, inspect } from "./context.mjs";
assert.ok(
  env.GITHUB_ACTIONS === "true" &&
    env.RUNNER_ENVIRONMENT === "github-hosted" &&
    process.cwd() === root,
);
assert.equal(git(src, "rev-parse", "HEAD"), candidate);
const { loopbackImageRegistry } = await import(
  pathToFileURL(join(src, "scripts/ci/k3d-quickstart/loopback-image-registry.ts"))
);
const registry = loopbackImageRegistry(owner, Date.now() + 598000);
const endpoint = await registry.start();
const localImage = "oce-version-controller:" + owner;
const pushed = registry.publish(endpoint, "controller", localImage, candidate);
assert.match(endpoint, /^127\.0\.0\.1:[1-9][0-9]{0,4}$/);
const repo = endpoint + "/oce-controller";
assert.equal(pushed.split("@")[0], repo);
const tmp = fs.mkdtempSync(join(root, "controller-inspection-"));
const isolated = {
  PATH: env.PATH,
  HOME: tmp,
  DOCKER_CONFIG: tmp,
  REGISTRY_AUTH_FILE: join(tmp, "auth.json"),
  XDG_RUNTIME_DIR: tmp,
};
fs.writeFileSync(isolated.REGISTRY_AUTH_FILE, '{"auths":{}}', { flag: "wx", mode: 0o600 });
const hash = (data) => "sha256:" + createHash("sha256").update(data).digest("hex");
const inspectBytes = (digest, config = false) => {
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  return exec(
    "skopeo",
    [
      "inspect",
      "--no-creds",
      "--raw",
      "--tls-verify=false",
      ...(config ? ["--config"] : []),
      "docker://" + repo + "@" + digest,
    ],
    { encoding: null, env: isolated },
  );
};
let digest = pushed.split("@")[1],
  raw = inspectBytes(digest);
assert.equal(hash(raw), digest);
let manifest = JSON.parse(raw);
if (Array.isArray(manifest.manifests)) {
  assert.ok(
    [
      "application/vnd.oci.image.index.v1+json",
      "application/vnd.docker.distribution.manifest.list.v2+json",
    ].includes(manifest.mediaType),
  );
  const rows = manifest.manifests.filter(
    (x) => x.platform?.os === "linux" && x.platform.architecture === "amd64" && !x.platform.variant,
  );
  assert.equal(rows.length, 1);
  digest = rows[0].digest;
  raw = inspectBytes(digest);
  assert.equal(hash(raw), digest);
  assert.equal(raw.length, rows[0].size);
  manifest = JSON.parse(raw);
}
assert.equal(manifest.schemaVersion, 2);
assert.ok(!manifest.manifests && Array.isArray(manifest.layers));
assert.ok(
  [
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ].includes(manifest.mediaType),
);
const cfg = inspectBytes(digest, true),
  local = inspect("image", localImage);
assert.equal(hash(cfg), manifest.config.digest);
assert.equal(cfg.length, manifest.config.size);
assert.equal(manifest.config.digest, local.Id);
const metadata = JSON.parse(cfg);
assert.equal(metadata.os + "/" + metadata.architecture, "linux/amd64");
assert.equal(metadata.config.Labels["org.opencontainers.image.revision"], candidate);
const selected = repo + "@" + digest;
if (selected !== pushed)
  quiet(
    "docker",
    ["--host", "unix:///var/run/docker.sock", "pull", "--platform", "linux/amd64", selected],
    { env: isolated },
  );
assert.equal(inspect("image", selected).Id, local.Id);
save(join(root, "controller.json"), selected);
