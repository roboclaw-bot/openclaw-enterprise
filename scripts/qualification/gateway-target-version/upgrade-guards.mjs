import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { checkout, candidate, env, root, exec, git } from "./context.mjs";

const previous = "a09d1a85386e8373e11a93bb016aad3713b892fc",
  next = "605eecef23f0bc878805a1beadb522f21e2e65b7";
const changed = "7c0c1e79b3b6ba40f2e0f92f1352f0608cc91585";
const previousTree = "4d5c06e86bc42f43b2bbcf132c3b94e3e7f55835",
  nextTree = "671bbf1c9250a7cf579f9e963a6e3bfd26214766";
const blobs = {
  "tests/fixtures/gateway-platform-manifest.ts": "ca69d3d7baae3e26cbac49d432feb15606b1d174",
  "tests/integration/production-upgrade-command.test.ts":
    "bade046089037a4b7e28e049ab6c299d00582f32",
  "tests/integration/production-image-upgrade.test.ts": "227f692397c4da1fbf3fad5a5650247e9b8e8c28",
};
const cases = {
  plan: [
    "tests/integration/production-upgrade-command.test.ts",
    "runtime upgrades cannot carry a Gateway manifest to another digest",
  ],
  image: [
    "tests/integration/production-image-upgrade.test.ts",
    "production image upgrades preserve controller/runtime ownership and wait for ready Pods",
  ],
};
const nested = [
  "current Helm status pending-upgrade refuses before further reads",
  "current Helm status failed refuses before further reads",
  "malformed deploy response leaves the dispatch pending",
  "multiple deploy response leaves the dispatch pending",
  "Helm drift guard ignores live resources changed by quiescence",
  "a refused Helm drift check leaves the Installation Secret unswitched",
];
export function guardVerdict(kind, before, rc, tap) {
  assert.ok(Object.hasOwn(cases, kind));
  const rows = tap.split(/\r?\n/);
  const subs = kind === "image" && !before ? nested : [];
  assert.deepEqual(
    rows.filter((l) => /^    (?:not )?ok \d+ - /.test(l)),
    subs.map((n, i) => "    ok " + (i + 1) + " - " + n),
  );
  assert.deepEqual(
    rows.filter((l) => /^(?:not )?ok \d+ - /.test(l)),
    [(before ? "not ok" : "ok") + " 1 - " + cases[kind][1]],
  );
  assert.equal(rc, before ? 1 : 0);
  for (const l of [
    "1..1",
    "# tests " + (1 + subs.length),
    "# fail " + (before ? 1 : 0),
    "# pass " + (before ? 0 : 1 + subs.length),
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
  ])
    assert.ok(rows.includes(l));
  if (!before) return;
  assert.match(tap, /code:\s*['"]?ERR_ASSERTION\b/);
  if (kind === "plan") {
    assert.match(tap, /production-upgrade-command\.test\.ts:1858:\d+/);
    assert.match(tap, /\bactual:\s*0\b/);
    assert.match(tap, /\bexpected:\s*2\b/);
    assert.match(tap, /operator:\s*['"]?strictEqual\b/);
  } else {
    assert.match(tap, /production-image-upgrade\.test\.ts:673:\d+/);
    // The old helper can finish or fail later for another reason. Both are
    // missing the precise early refusal at this assertion, not setup failures.
    assert.ok(
      /Missing expected rejection/.test(tap) ||
        (/did not match the regular expression/.test(tap) &&
          /stale Gateway manifest/.test(tap) &&
          /gatewayManifestBase64/.test(tap)),
    );
  }
}
export function upgradeGuard(phase, mark) {
  const [, kind, side] = phase.split("-");
  assert.ok(Object.hasOwn(cases, kind));
  assert.ok(["before", "after"].includes(side));
  const before = side === "before",
    rev = before ? previous : next,
    tree = before ? previousTree : nextTree;
  const dir = join(root, phase + "-tree"),
    home = join(root, phase + "-home"),
    tmp = join(home, "tmp");
  mark("guard-inputs");
  assert.equal(candidate, next);
  assert.equal(git(checkout, "rev-parse", next + "^"), "ddd32df8452c3747059ebc31fbe03d06de24ced7");
  assert.equal(git(checkout, "rev-parse", next + "^1^1"), changed);
  assert.equal(git(checkout, "rev-parse", changed + "^"), previous);
  git(checkout, "merge-base", "--is-ancestor", rev, env.GITHUB_SHA);
  for (const p of [
    ...Object.keys(blobs),
    "scripts/upgrade-production",
    "scripts/upgrade-production-images",
  ]) {
    assert.equal(
      git(checkout, "rev-parse", next + ":" + p),
      git(checkout, "rev-parse", changed + ":" + p),
    );
  }
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(tmp, { mode: 0o700 });
  const privateEnv = {
    PATH: env.PATH,
    HOME: home,
    TMPDIR: tmp,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_COLOR: "1",
    KUBECONFIG: join(home, "unused-kubeconfig"),
  };
  mark("guard-real-tools");
  assert.match(exec("jq", ["--version"], { env: privateEnv }).trim(), /^jq-1\.\d+/);
  assert.match(
    exec("yq", ["--version"], { env: privateEnv }).trim(),
    /mikefarah\/yq\/.* version v4\.48\.1$/,
  );
  git(checkout, "worktree", "add", "--quiet", "--detach", dir, rev);
  assert.equal(git(dir, "rev-parse", "HEAD^{tree}"), tree);
  assert.equal(git(dir, "status", "--porcelain", "--untracked-files=all"), "");
  for (const [p, blob] of Object.entries(blobs)) {
    assert.equal(git(checkout, "rev-parse", next + ":" + p), blob);
    if (before)
      fs.writeFileSync(
        join(dir, p),
        exec("git", ["-C", checkout, "cat-file", "blob", blob], { encoding: null }),
      );
    assert.equal(git(dir, "hash-object", p), blob);
  }
  function verifyTree() {
    assert.equal(git(dir, "rev-parse", "HEAD"), rev);
    assert.equal(git(dir, "rev-parse", "HEAD^{tree}"), tree);
    assert.equal(git(dir, "diff", "--cached", "--name-only"), "");
    assert.deepEqual(
      git(dir, "diff", "--name-only", "HEAD").split("\n").filter(Boolean).sort(),
      before ? Object.keys(blobs).slice(1).sort() : [],
    );
    assert.equal(
      git(dir, "ls-files", "--others", "--exclude-standard"),
      before ? Object.keys(blobs)[0] : "",
    );
    for (const [p, b] of Object.entries(blobs)) assert.equal(git(dir, "hash-object", p), b);
  }
  verifyTree();
  mark("guard-test-" + kind);
  // Test code supplies its own temporary profile and command fixtures. No
  // development state, key or real upgrade arguments are handed to the child.
  const [file, label] = cases[kind];
  const t = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", "--test-name-pattern=^" + label + "$", file],
    {
      cwd: dir,
      env: privateEnv,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 4 << 20,
      timeout: 170000,
      encoding: "utf8",
    },
  );
  assert.ok(!t.error && !t.signal);
  mark("guard-verdict-" + kind);
  guardVerdict(kind, before, t.status, t.stdout);
  verifyTree();
  console.log(
    "Upgrade guard " +
      kind +
      " " +
      side +
      ": " +
      (before
        ? kind === "plan"
          ? "stale plan permitted"
          : "stale-manifest refusal absent"
        : "passed") +
      "; exit=" +
      t.status +
      "; skipped=0",
  );
}
