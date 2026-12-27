import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { env, root, checkout, git, json, exec, quiet } from "./context.mjs";

const testFile = "tests/conformance/kubernetes-client.test.ts";
const label = "Gateway version inspection reads manifests from uppercase and IPv6 registries";
const revisions = {
  "registry-before": [
    "a083e2e3cbf7b300836c547e224871902bd30438",
    "c9f78d507903af02176c47b90635e833f0fd3ecf",
    "ee3ed3265cee39c2d574f5595a4467b12fcd5031",
  ],
  "registry-after": [
    "b4bdfc4e142d2e650505988dc6e7c13657746fd8",
    "1ed149dee02c8768cb22262612d7de6144fc5303",
    "2ab0522208d67402edf6dc6ccaf347ca8b7c8d12",
  ],
};
const isBefore = (phase) => phase.endsWith("-before");
const pair = (phase) => phase.split("-")[0];
const graphInputs = [
  "package.json",
  ":(glob)**/package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".npmrc",
  ".pnpmfile.cjs",
  "patches",
];
const pnpmPin =
  "pnpm@11.15.1+sha512.81350b07e53c9538a02f1f2303b4290fa2d7be04e56e2a970c4cc4b417dc761de196edabd49d55c7dc9580db81007c44143e4e3d7e462b3000d23c255122d065";
const dir = () => join(root, "sdk-graph");
const tools = () => join(root, "wire-tools");
const scopedEnv = () => ({
  PATH: tools() + "/bin:" + env.PATH,
  HOME: tools(),
  CI: "true",
  NO_COLOR: "1",
});
function assertOverlay(side) {
  const d = dir(side),
    [rev, tree] = revisions[side];
  assert.equal(git(d, "rev-parse", "HEAD"), rev);
  assert.equal(git(d, "rev-parse", "HEAD^{tree}"), tree);
  assert.equal(git(d, "hash-object", testFile), revisions[pair(side) + "-after"][2]);
  assert.equal(git(d, "diff", "--name-only", "HEAD"), isBefore(side) ? testFile : "");
  assert.equal(git(d, "diff", "--cached", "--name-only"), "");
  assert.equal(
    git(d, "rev-parse", "HEAD:pnpm-lock.yaml"),
    "baa8b43f4e8c44d18b6cd7cc515744c9198e0933",
  );
  assert.equal(json(join(d, "package.json")).packageManager, pnpmPin);
}
export function sdkInputs(mark) {
  mark("wire-revisions");
  assert.equal(process.versions.node, "24.22.1");
  for (const kind of ["registry"])
    assert.equal(
      git(checkout, "rev-parse", revisions[kind + "-after"][0] + "^"),
      revisions[kind + "-before"][0],
    );
  const base = revisions["registry-before"][0];
  for (const [rev, tree, original] of Object.values(revisions)) {
    git(checkout, "merge-base", "--is-ancestor", rev, env.GITHUB_SHA);
    assert.equal(git(checkout, "rev-parse", rev + "^{tree}"), tree);
    assert.equal(git(checkout, "rev-parse", rev + ":" + testFile), original);
    assert.equal(git(checkout, "diff", "--name-only", base, rev, "--", ...graphInputs), "");
  }
  assert.ok(!fs.existsSync(dir()));
  git(checkout, "worktree", "add", "--quiet", "--detach", dir(), base);
  assert.equal(git(dir(), "status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(json(join(dir(), "package.json")).packageManager, pnpmPin);
  mark("wire-pinned-pnpm");
  const t = tools(),
    tar = join(t, "pnpm.tgz");
  fs.mkdirSync(t, { mode: 0o700 });
  fs.mkdirSync(join(t, "bin"), { mode: 0o700 });
  quiet(
    "curl",
    [
      "--disable",
      "--proto",
      "=https",
      "--tlsv1.2",
      "--fail",
      "--silent",
      "--max-time",
      "65",
      "--output",
      tar,
      "https://registry.npmjs.org/pnpm/-/pnpm-11.15.1.tgz",
    ],
    { env: scopedEnv() },
  );
  assert.equal(
    createHash("sha512").update(fs.readFileSync(tar)).digest("hex"),
    pnpmPin.split("sha512.")[1],
  );
  quiet("tar", ["-xzf", tar, "--no-same-owner", "-C", t]);
  const rel = json(join(t, "package/package.json")).bin.pnpm;
  assert.match(rel, /^(?:\.\/)?bin\/pnpm\.[a-z]+$/);
  fs.symlinkSync(join(t, "package", rel), join(t, "bin/pnpm"));
  assert.equal(exec("pnpm", ["--version"], { env: scopedEnv() }).trim(), "11.15.1");
  mark("sdk-frozen-dependencies");
  quiet(
    "pnpm",
    [
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--store-dir",
      join(tools(), "store"),
      "--reporter=append-only",
    ],
    { cwd: dir(), env: scopedEnv() },
  );
  assert.equal(git(dir(), "status", "--porcelain", "--untracked-files=all"), "");
}
// Only the exact baseline pin/parse rejection counts; TLS setup or I/O is not a product red.
export function verifyRegistryTap(before, rc, tap) {
  const lines = tap.split(/\r?\n/);
  assert.equal(rc, before ? 1 : 0);
  const rows = [...tap.matchAll(/^    (not ok|ok) (\d+) - ([^\r\n]+)$/gm)];
  assert.equal(rows.length, 2);
  for (const [i, m] of rows.entries()) {
    assert.equal(m[3], ["LOCALHOST", "[::1]"][i]);
    assert.equal(+m[2], i + 1);
    assert.equal(m[1], before ? "not ok" : "ok");
    if (before) {
      const diag = tap.slice(m.index + m[0].length).split(/^      \.\.\.\s*$/m)[0];
      assert.ok(
        diag.includes(
          "Gateway version inspection requires a verified platform manifest for the configured image.",
        ),
      );
      assert.match(diag, /gateway-version-image\.ts:55:\d+/);
    }
  }
  assert.deepEqual(
    lines.filter((l) => /^(?:not )?ok \d+ - /.test(l)),
    [(before ? "not ok" : "ok") + " 1 - " + label],
  );
  for (const summary of [
    "    1..2",
    "1..1",
    "# tests 3",
    "# suites 0",
    "# pass " + (before ? 0 : 3),
    "# fail " + (before ? 3 : 0),
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
  ])
    assert.ok(lines.includes(summary));
  console.log(
    before
      ? "Registry before: uppercase and IPv6 rejected by platform-reference parser; nested=2; exit=1; skipped=0"
      : "Registry after: uppercase and IPv6 loopback TLS manifests verified; nested=2; exit=0; skipped=0",
  );
}
export function sdkRun(phase, mark) {
  assert.ok(Object.hasOwn(revisions, phase));
  const before = isBefore(phase),
    kind = pair(phase),
    d = dir(),
    [rev, tree, original] = revisions[phase];
  mark("sdk-checkout-" + phase);
  assert.equal(git(d, "status", "--porcelain", "--untracked-files=all"), "");
  git(d, "switch", "--quiet", "--detach", rev);
  assert.equal(git(d, "rev-parse", "HEAD^{tree}"), tree);
  assert.equal(git(d, "hash-object", testFile), original);
  if (before) {
    // Overlay exactly one blob in this private test worktree, never in the product/build checkout.
    const data = exec("git", ["-C", checkout, "cat-file", "blob", revisions[kind + "-after"][2]], {
      encoding: null,
    });
    fs.writeFileSync(join(d, testFile), data, { flag: "w" });
  }
  try {
    assertOverlay(phase);
    mark("sdk-test-" + phase);
    const p = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=tap", "--test-name-pattern=^" + label + "$", testFile],
      {
        cwd: d,
        env: scopedEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        maxBuffer: 4 << 20,
        timeout: 120000,
      },
    );
    assert.ok(!p.error && !p.signal);
    mark("sdk-verdict-" + phase);
    verifyRegistryTap(before, p.status, p.stdout);
  } finally {
    assertOverlay(phase);
    if (before) git(d, "restore", "--worktree", "--source=HEAD", "--", testFile);
    assert.equal(git(d, "status", "--porcelain", "--untracked-files=all"), "");
  }
}
