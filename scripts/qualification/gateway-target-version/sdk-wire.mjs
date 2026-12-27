import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { env, root, checkout, git, json, exec, quiet } from "./context.mjs";

const testFile = "tests/conformance/kubernetes-client.test.ts";
const label = "Gateway version inspection records non-creation only for definitive Job rejections";
const eight = [
  "forbidden",
  "invalid",
  "unauthorized",
  "ambiguous",
  "wrong reason",
  "wrong status",
  "truncated",
  "oversized",
];
const manifestLabel =
  "Gateway version inspection verifies offline manifest bytes without registry fallback";
const revisions = {
  "sdk-before": [
    "70daada9eb059092abd688e625b751787f77c737",
    "6c337af9a0931cacb065175e84baeb43b60cb3e2",
    "546553d65b4a57c2f3985f97999439facc370d61",
  ],
  "sdk-after": [
    "122fa1eeb31f4273fab016b9b5c4e5bc3049416a",
    "c079fd0cca0de50197fc17a0bec0e888204a9e0f",
    "4cf363faa00c4be1e3ef64298619f9ee6e9c43bd",
  ],
};
const manifestRevs = {
  "manifest-before": [
    "2bcdce527aad57ef8714c278c0e675f4d3e629d0",
    "e2db2350e3f44a61a5ed6ec44fb8422273086862",
    "4cf363faa00c4be1e3ef64298619f9ee6e9c43bd",
  ],
  "manifest-after": [
    "a09d1a85386e8373e11a93bb016aad3713b892fc",
    "4d5c06e86bc42f43b2bbcf132c3b94e3e7f55835",
    "ee3ed3265cee39c2d574f5595a4467b12fcd5031",
  ],
};
Object.assign(revisions, manifestRevs);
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
  for (const kind of ["sdk", "manifest"])
    assert.equal(
      git(checkout, "rev-parse", revisions[kind + "-after"][0] + "^"),
      revisions[kind + "-before"][0],
    );
  const base = revisions["sdk-before"][0];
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
// Parse private TAP into fixed labels only. A failed parent assertion, SDK
// transport failure, skip, or unfinished plan must never count as the known red.
export function verifyTap(side, rc, tap) {
  assert.ok(side === "before" || side === "after");
  const bad = side === "before" ? ["forbidden", "invalid"] : [];
  assert.equal(rc, bad.length ? 1 : 0);
  const rows = [...tap.matchAll(/^    (not ok|ok) (\d+) - ([^\r\n]+)$/gm)];
  assert.equal(rows.length, 8);
  assert.match(tap, /^    1\.\.8\s*$/m);
  for (const [i, m] of rows.entries()) {
    assert.equal(+m[2], i + 1);
    assert.equal(m[3], eight[i]);
    assert.equal(m[1], bad.includes(m[3]) ? "not ok" : "ok");
    if (bad.includes(m[3])) {
      const diag = tap.slice(m.index + m[0].length).split(/^      \.\.\.\s*$/m)[0];
      assert.match(diag, /code:\s*['"]?ERR_ASSERTION\b/);
      assert.match(diag, /operator:\s*['"]?deepStrictEqual\b/);
      assert.match(diag, /\+\s*\[\s*\]/);
      assert.match(diag, /-\s*null\b/);
    }
  }
  assert.ok(
    tap
      .split(/\r?\n/)
      .some((l) =>
        new RegExp("^(?:" + (bad.length ? "not ok" : "ok") + ") [0-9]+ - " + label + "$").test(l),
      ),
  );
  assert.match(tap, /^# tests 9\s*$/m);
  assert.match(tap, /^# skipped 0\s*$/m);
  assert.match(tap, /^# todo 0\s*$/m);
  assert.match(tap, /^# cancelled 0\s*$/m);
  assert.ok(tap.split(/\r?\n/).includes("# fail " + (bad.length ? 3 : 0)));
  for (const name of eight)
    console.log(
      "SDK " +
        side +
        ": " +
        name +
        " " +
        (bad.includes(name) ? "expected receipt absent" : "passed"),
    );
  console.log("SDK " + side + ": exit=" + rc + "; nested=8; skipped=0");
}
export function verifyManifestTap(before, rc, tap) {
  assert.equal(rc, before ? 1 : 0);
  const rows = tap.split(/\r?\n/);
  assert.deepEqual(
    rows.filter((l) => /^(not ok|ok) \d+ - /.test(l)),
    [(before ? "not ok" : "ok") + " 1 - " + manifestLabel],
  );
  for (const line of [
    "1..1",
    "# tests 1",
    "# suites 0",
    "# pass " + (before ? 0 : 1),
    "# fail " + (before ? 1 : 0),
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
  ])
    assert.ok(rows.includes(line));
  if (before) {
    assert.match(tap, /error:\s*['"]?Missing expected rejection\./);
    assert.match(tap, /code:\s*['"]?ERR_ASSERTION\b/);
    assert.match(tap, /operator:\s*['"]?rejects\b/);
    // The exact pinned overlay's first rejects(), after the positive control.
    assert.match(tap, /kubernetes-client\.test\.ts:236:\d+/);
  }
  console.log(
    before
      ? "SDK manifest before: expected rejection missing; exit=1; skipped=0"
      : "SDK manifest after: verified supplied bytes; stale and noncanonical bytes refused; registry requests=0; exit=0; skipped=0",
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
      [
        "--test",
        "--test-reporter=tap",
        "--test-name-pattern=^" + (kind === "sdk" ? label : manifestLabel) + "$",
        testFile,
      ],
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
    if (kind === "sdk") verifyTap(before ? "before" : "after", p.status, p.stdout);
    else verifyManifestTap(before, p.status, p.stdout);
  } finally {
    assertOverlay(phase);
    if (before) git(d, "restore", "--worktree", "--source=HEAD", "--", testFile);
    assert.equal(git(d, "status", "--porcelain", "--untracked-files=all"), "");
  }
}
