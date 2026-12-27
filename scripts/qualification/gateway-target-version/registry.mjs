import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { env, git, root, owner, save, src, candidate } from "./context.mjs";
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
save(
  join(root, "controller.json"),
  registry.publish(endpoint, "controller", "oce-version-controller:" + owner, candidate),
);
