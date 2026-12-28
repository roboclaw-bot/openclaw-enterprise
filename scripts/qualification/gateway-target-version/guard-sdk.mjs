import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { env, root, checkout, git, json, exec, quiet } from "./context.mjs";

const testFile = "tests/conformance/kubernetes-client.test.ts";
const heads = {
  "sdk-before": [
    "c5abb6b5524ee478789445455477c19c5a706c49",
    "2029588109e3ec36443a90717a1bef5afd93dcae",
    "2ab0522208d67402edf6dc6ccaf347ca8b7c8d12",
  ],
  "sdk-after": [
    "bc62168627c28d7c639ca34f8a6573b6c611c8a6",
    "d46bf124b538a9bf951a314f694144867a354d73",
    "4d9c63f23a886b18bd403e239d4e175242abe01c",
  ],
};
const registry = "Gateway version inspection reads manifests from uppercase and IPv6 registries",
  offline = "Gateway version inspection verifies offline manifest bytes without registry fallback",
  wire = "Gateway version inspection records non-creation only for definitive Job rejections",
  guard = "uncommissioned entry refuses before any request or callback";
const statusCases = [
  ["forbidden", 403, true],
  ["invalid", 422, true],
  ["unauthorized", 401, true],
  ["ambiguous", 500, false],
  ["wrong reason", 422, false],
  ["wrong status", 403, false],
  ["truncated", 403, false],
  ["oversized", 403, false],
];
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
function check(side) {
  const [rev, tree, blob] = heads[side],
    d = dir();
  assert.equal(git(d, "rev-parse", "HEAD"), rev);
  assert.equal(git(d, "rev-parse", "HEAD^{tree}"), tree);
  assert.equal(git(d, "hash-object", testFile), blob);
  assert.equal(
    git(d, "hash-object", "tests/conformance/kubernetes-client-fixture.ts"),
    "6ee036841a00490b673ca3e033bf7d38dced03a8",
  );
  assert.equal(
    git(d, "hash-object", "tests/helpers/listen.ts"),
    "ec047a3789d8a3a28391e267d02ff29d76495dd0",
  );
  assert.equal(
    git(d, "hash-object", "apps/controller/src/drivers/compute/gateway-version-commissioning.ts"),
    "bf3012adf632493177c5bd58acc2882a9a406a17",
  );
  assert.equal(git(d, "status", "--porcelain", "--untracked-files=all"), "");
}
export function sdkInputs(mark) {
  mark("sdk-revisions");
  assert.equal(process.versions.node, "24.22.1");
  assert.equal(git(checkout, "rev-parse", heads["sdk-after"][0] + "~2"), heads["sdk-before"][0]);
  const base = heads["sdk-before"][0];
  for (const [rev, tree, original] of Object.values(heads)) {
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

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function knownRed(block, status) {
  if (
    !block.includes("ERR_ASSERTION") ||
    !block.includes("kubernetes-client.test.ts:337:") ||
    !/^\s+operator:\s*['"]?rejects['"]?\s*$/m.test(block)
  )
    return false;
  const actual = "GATEWAY_VERSION_COMMISSIONING_REQUIRED";
  // Accept either native TAP's structured assertion values or its directionally
  // explicit diff. An otherwise-nonzero test, TLS failure or missing module is not a red.
  const parts = /^\s+expected:\s*\n([\s\S]*?)^\s+actual:\s*\n([\s\S]*?)(?=^\s+operator:)/m.exec(
    block,
  );
  const typed =
    parts &&
    new RegExp("^\\s+code:\\s*" + status + "\\s*$", "m").test(parts[1]) &&
    new RegExp("^\\s+code:\\s*['\"]" + actual + "['\"]\\s*$", "m").test(parts[2]);
  const diff =
    new RegExp("^\\s*\\+\\s+code:\\s*['\"]" + actual + "['\"],?\\s*$", "m").test(block) &&
    new RegExp("^\\s*-\\s+code:\\s*" + status + ",?\\s*$", "m").test(block);
  return Boolean(typed || diff);
}
export function verdict(before, rc, tap, signal) {
  const cases = before ? statusCases.map((x) => x[0]) : [guard, ...statusCases.map((x) => x[0])];
  const lines = tap.split(/\r?\n/);
  const results = [...tap.matchAll(/^( *)(ok|not ok) (\d+) - ([^\r\n]+)$/gm)];
  const top = results.filter((m) => !m[1]);
  const inner = results.filter((m) => m[1] === "    ");
  const hosts = ["LOCALHOST", "[::1]"];
  const fail = before ? 9 : 0,
    total = before ? 13 : 14;
  assert(!signal);
  assert.equal(rc, before ? 1 : 0);
  assert.equal(results.length, total);
  assert.deepEqual(
    top.map((m) => [m[2], Number(m[3]), m[4]]),
    [
      ["ok", 1, registry],
      ["ok", 2, offline],
      [before ? "not ok" : "ok", 3, wire],
    ],
  );
  assert.deepEqual(
    inner.map((m) => m[4]),
    [...hosts, ...cases],
  );
  for (const [i, m] of inner.entries()) {
    const host = i < 2;
    assert.equal(Number(m[3]), host ? i + 1 : i - 1);
    assert.equal(m[2], before && !host ? "not ok" : "ok");
    if (before && !host) {
      const section = tap.slice(m.index + m[0].length).split(/^      \.\.\.\s*$/m)[0];
      assert(knownRed(section, statusCases[i - 2][1]));
    }
  }
  const once = (s) => lines.filter((l) => l === s).length === 1;
  assert(
    [
      "    1..2",
      "    1.." + cases.length,
      "1..3",
      "# tests " + total,
      "# suites 0",
      "# pass " + (total - fail),
      "# fail " + fail,
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ].every(once),
  );
}
export function sdkCase(side, mark) {
  assert(Object.hasOwn(heads, side));
  const before = side === "sdk-before",
    d = dir(),
    word = before ? "before" : "after",
    say = (s) => console.log("SDK " + word + ": " + s);
  mark("sdk-clean-checkout-" + word);
  assert.equal(git(d, "status", "--porcelain", "--untracked-files=all"), "");
  git(d, "switch", "--quiet", "--detach", heads[side][0]);
  check(side);
  const home = fs.mkdtempSync(join(tools(), "home-")),
    tmp = fs.mkdtempSync(join(home, "tmp-"));
  try {
    mark("sdk-execution-" + word);
    // Deliberately omit credentials, proxies, cluster selectors and inherited Node/TLS options.
    const r = spawnSync(
      process.execPath,
      ["--test", "--test-name-pattern=^Gateway version inspection", testFile],
      {
        cwd: d,
        env: {
          PATH: env.PATH,
          HOME: home,
          TMPDIR: tmp,
          CI: "true",
          NO_COLOR: "1",
          NODE_OPTIONS: "--test-reporter=tap",
        },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 120000,
        maxBuffer: 8 << 20,
      },
    );
    const tap = r.stdout ?? "";
    mark("sdk-verdict-" + word);
    try {
      assert(!r.error);
      verdict(before, r.status, tap, r.signal);
    } catch (err) {
      const priv = tap + "\n" + (r.stderr ?? "");
      const reason =
        r.error?.code === "ETIMEDOUT"
          ? "timeout"
          : /ERR_MODULE_NOT_FOUND|Cannot find package/.test(priv)
            ? "module"
            : /ECONNREFUSED|EADDRNOTAVAIL|CERT_HAS_EXPIRED/.test(priv)
              ? "loopback-setup"
              : /ERR_ASSERTION/.test(priv)
                ? "assertion"
                : "test-plan";
      say("unqualified=" + reason);
      throw err;
    }
    say(
      "uppercase and IPv6 TLS manifests passed; offline bytes verified with zero registry fallback",
    );
    if (!before)
      say("uncommissioned entry refused with zero recorder requests, CREATEs and callbacks");
    for (const [name, status, receipt] of statusCases)
      say(
        before
          ? name + ": commissioning guard instead of expected " + status
          : name + ": TLS recorder " + status + "; null receipt=" + receipt,
      );
    say(
      before
        ? "three top-level; eight exact guard mismatches; exit=1 skipped=0"
        : "three top-level passed; all eleven subtests passed; exit=0 skipped=0",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    check(side);
  }
}
export function sdkCleanup() {
  const d = dir();
  if (fs.existsSync(d)) {
    assert.equal(fs.realpathSync(d), d);
    const rev = git(d, "rev-parse", "HEAD"),
      side = Object.keys(heads).find((k) => heads[k][0] === rev);
    assert(side);
    check(side);
    git(checkout, "worktree", "remove", d);
    assert(!fs.existsSync(d));
    console.log("SDK: detached test checkout removed");
  }
}
