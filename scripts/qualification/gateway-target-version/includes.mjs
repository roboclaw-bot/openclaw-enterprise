import assert from "node:assert/strict";
import fs from "node:fs";
import { join, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  root,
  ram,
  src,
  checkout,
  env,
  key,
  url,
  occ,
  git,
  exec,
  quiet,
  clusterTarget,
  inventoryBinding,
} from "./context.mjs";
const run = promisify(execFile);
const fixture = "tests/helpers/gateway-import-includes.mjs";
const integration = "tests/integration/dev-up-openshell-k3d-real.test.mjs";
const inputs = {
  4: [
    "c871a103a73e751767d726fc2a46ef61d4a47137",
    "227a2e857fb7ded09f7406fb82c2e67e466f6011",
    "e21d4ee9eaf736040018cb2525b86d4b02455e4d",
    "a217c10666bf914f1e0659bf173f6f70cc0a4740",
    "0c3d91be5d119515ad83dc3d1d027a83ad198c5e",
    "07d93df3e0c5dc415c034340a15229d96e4b0a25",
    "1f8aeeb086de045b5350bbd6dc241093b56e0981",
  ],
  5: [
    "bc62168627c28d7c639ca34f8a6573b6c611c8a6",
    "d46bf124b538a9bf951a314f694144867a354d73",
    "f869f64d82a44e6f2c72f04478e54a8b563c281e",
    "27768f40e8d1809454c2ec40b22e4eaf1054daed",
    "b6d1ed9f760e6e89c4800632d3a8566204ce50eb",
    "6c7ac9c834c4ae9d064f6227797e169f5490856e",
    "7b872b2a8a61d5d9da637ff08cfdf04b81b77bf9",
  ],
};
const digest = (data) => createHash("sha256").update(data).digest("hex");
const output = (n, msg) => console.log("Includes #" + (9060 + Number(n)) + ": " + msg);
function tree(n, side) {
  return n === "5" && side === 1 ? src : join(root, "include-src-" + n + "-" + side);
}
function binary(n, side) {
  return n === "5" && side === 1 ? occ : join(root, "include-occ-" + n + "-" + side);
}
function verify(n, side) {
  const [base, bt, head, ht, cli, helper, test] = inputs[n],
    d = tree(n, side);
  assert.equal(git(d, "rev-parse", "HEAD"), side ? head : base);
  assert.equal(git(d, "rev-parse", "HEAD^{tree}"), side ? ht : bt);
  assert.equal(git(d, "status", "--porcelain", "--untracked-files=all"), "");
  if (side)
    for (const [p, id] of [
      ["internal/occcli", cli],
      [fixture, helper],
      [integration, test],
    ])
      assert.equal(git(d, "rev-parse", "HEAD:" + p), id);
}
export function prepareIncludes(n, mark) {
  const [base, , head] = inputs[n];
  mark("include-inputs-" + n);
  git(checkout, "merge-base", "--is-ancestor", base, head);
  git(checkout, "merge-base", "--is-ancestor", head, env.GITHUB_SHA);
  for (const [side, rev] of [base, head].entries()) {
    const d = tree(n, side),
      b = binary(n, side);
    if (d !== src) {
      assert(!fs.existsSync(d));
      git(checkout, "worktree", "add", "--quiet", "--detach", d, rev);
    }
    verify(n, side);
    if (b !== occ)
      quiet("go", ["build", "-trimpath", "-buildvcs=true", "-o", b, "./cmd/occ"], { cwd: d });
    const stamp = exec("go", ["version", "-m", b]);
    assert(stamp.includes("vcs.revision=" + rev) && stamp.includes("vcs.modified=false"));
  }
  output(n, "both clean CLI source revisions verified");
}
export function includesGo(n, mark) {
  mark("include-go-" + n);
  verify(n, 1);
  const v = exec(
    "go",
    ["test", "./internal/occcli", "-run", "^TestGatewayArchivedConfig", "-count=1", "-json"],
    { cwd: tree(n, 1) },
  );
  const events = v
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s))
    .filter((x) => x.Test);
  const want = ["Merge", "Ownership", "Refusals", "RegularMembers"].map(
    (x) => "TestGatewayArchivedConfig" + x,
  );
  const names = (event) =>
    events
      .filter((x) => x.Action === event)
      .map((x) => x.Test)
      .sort();
  assert.deepEqual(names("skip"), []);
  assert.deepEqual(names("fail"), []);
  assert.deepEqual(names("run"), names("pass"));
  assert.deepEqual(
    names("pass").filter((x) => !x.includes("/")),
    want,
  );
  output(
    n,
    "Go selected=4 passed=4 skipped=0 nested=" +
      names("pass").filter((x) => x.includes("/")).length,
  );
}
export function cleanupIncludes() {
  for (const n of ["4", "5"])
    for (const side of [0, 1]) {
      const d = tree(n, side);
      if (d !== src && fs.existsSync(d)) {
        verify(n, side);
        git(checkout, "worktree", "remove", d);
        assert(!fs.existsSync(d));
      }
    }
}
export async function liveIncludes(n, mark) {
  clusterTarget();
  for (const side of [0, 1]) verify(n, side);
  const { namespaceId, inventory } = inventoryBinding(),
    before = await inventory();
  const scope = fs.mkdtempSync(join(ram, "include-")),
    home = join(scope, "home"),
    scratch = join(scope, "scratch"),
    stockScratch = join(scope, "stock-scratch");
  const marker = randomUUID(),
    stockBin = join(root, "bin/openclaw"),
    path = join(root, "bin") + ":" + env.PATH;
  assert.equal(fs.realpathSync(stockBin), join(root, "package/openclaw.mjs"));
  const empty = () => assert.deepEqual(fs.readdirSync(scratch), []);
  for (const d of [home, scratch, stockScratch]) fs.mkdirSync(d, { mode: 0o700 });
  const opts = { cwd: scope, encoding: "utf8", timeout: 120000, maxBuffer: 8 << 20 };
  const local = { PATH: path, HOME: home, OPENCLAW_HOME: home, TMPDIR: stockScratch };
  const stock = (config, ...args) =>
    run(stockBin, args, {
      ...opts,
      env: { ...local, ...(config ? { OPENCLAW_CONFIG_PATH: config } : {}) },
    });
  const archiveHash = (file) => digest(fs.readFileSync(file));
  const variant =
    n === "4"
      ? "settings preview requires one JSON object without includes"
      : "use one JSON configuration object without includes";
  const call = async (side, file, target, review = false) => {
    empty();
    try {
      const args = review
        ? ["--review-workspace"]
        : ["--preview-settings", "--model", "openai/gpt-5.1", "--name", "migration-preview"];
      return await run(
        binary(n, side),
        ["agent", "import", ...args, "--archive", file, "-o", "json"],
        {
          ...opts,
          env: {
            HOME: home,
            PATH: path,
            TMPDIR: basename(scratch),
            ...(review
              ? {}
              : { OCC_URL: target, OCC_NAMESPACE: namespaceId, OCC_SERVICE_KEY_FILE: key }),
          },
        },
      );
    } finally {
      empty();
    }
  };
  try {
    mark("stock-setup-" + n);
    await stock(null, "setup", "--baseline");
    const primary = JSON.parse((await stock(null, "config", "file", "--json")).stdout).path;
    assert(primary.startsWith(home + "/"));
    const archivedOK = async (file, config) => {
      const v = JSON.parse((await stock(config, "backup", "verify", file, "--json")).stdout);
      assert(
        v.ok === true &&
          v.sqliteInventoryVerified === true &&
          v.assetCount > 0 &&
          v.runtimeVersion === "2026.12.14",
      );
    };
    const d = tree(n, 1),
      integ = fs.readFileSync(join(d, integration), "utf8");
    const m = integ.match(/^async function observeGatewayDraft\([^\n]+\) \{[\s\S]*?^\}\n/gm);
    assert.equal(m?.length, 1);
    assert.equal(digest(m[0]), "1eb61120c264d0d3d863ccdd948bcf79b577533f11018be3999c72be51ccf591");
    const mod = join(scope, "observer.mjs");
    fs.writeFileSync(
      mod,
      [
        'import assert from "node:assert/strict"; import {once} from "node:events"; import {createServer,request} from "node:http";',
        "let results=[];export function statuses(){const v=results;results=[];return v;}",
        'function httpRequest(o,...args){const t=request(o,...args);if(o.method==="POST")t.once("response",r=>results.push(r.statusCode));return t;}',
        "export " + m[0],
      ].join("\n"),
      { mode: 0o600, flag: "wx" },
    );
    const { observeGatewayDraft, statuses } = await import(pathToFileURL(mod));
    const observeReal = async (side, file) => {
      assert.deepEqual(statuses(), []);
      const res = await observeGatewayDraft(
        3000,
        namespaceId,
        marker,
        "full",
        (u) => call(side, file, u),
        "high",
      );
      assert.deepEqual(statuses(), [204]);
      assert.equal(res.stderr, "");
      assert(![marker, "IMPORT_MARKER", home].some((x) => res.stdout.includes(x)));
      const v = JSON.parse(res.stdout);
      assert.equal(v.draftValidated, true);
      assert.equal(v.imported, false);
      assert.equal(v.sourceAccessChecked, false);
      return res;
    };
    mark("plain-control-" + n);
    await stock(null, "config", "set", "agents.defaults.verboseDefault", "full");
    await stock(null, "config", "set", "agents.defaults.thinkingDefault", "high");
    await stock(null, "config", "set", "env.vars.IMPORT_MARKER", marker);
    const plain = join(scope, "plain.tar.gz");
    await stock(null, "backup", "create", "--verify", "--output", plain);
    await archivedOK(plain, null);
    const ph = archiveHash(plain);
    for (const side of [0, 1]) await observeReal(side, plain);
    assert.equal(archiveHash(plain), ph);
    output(n, "plain JSON verified on both CLIs; draft HTTP=204 imported=false");
    const { verifyArchivedIncludes } = await import(pathToFileURL(join(d, fixture)));
    let visits = 0,
      archive,
      fingerprint;
    mark("nested-capture-" + n);
    await verifyArchivedIncludes({
      root: scope,
      home,
      marker,
      sourceConfig: primary,
      stock,
      observe: async (file) => {
        ++visits;
        if (visits === 1) {
          archive = file;
          fingerprint = archiveHash(file);
          mark("nested-baseline-" + n);
          await archivedOK(file, join(home, "include-preview.json"));
          await assert.rejects(
            call(0, file, url),
            (e) =>
              e.code === 1 &&
              e.stdout === "" &&
              e.stderr.includes(variant + "; consolidate the configuration before capture") &&
              ![marker, scope].some((v) => e.stderr.includes(v)),
          );
          output(n, "old CLI refused archived includes for the expected reason");
        } else {
          assert.equal(visits, 2);
          assert.equal(file, archive);
          assert.equal(archiveHash(file), fingerprint);
        }
        mark((visits === 1 ? "nested-draft-" : "removed-source-replay-") + n);
        const res = await observeReal(1, file);
        assert.equal(archiveHash(file), fingerprint);
        return res;
      },
      preview: (file) => {
        mark("json5-refusal-" + n);
        return call(1, file, url);
      },
      ...(n === "5"
        ? {
            review: (file) => {
              mark("workspace-refusal-5");
              return call(1, file, url, true);
            },
          }
        : {}),
    });
    assert.equal(visits, 2);
    output(
      n,
      "nested stock settings accepted by OCC; same archive after source removal; redaction and JSON5 refusal verified",
    );
    if (n === "5") output(n, "combined workspace review refused");
  } finally {
    try {
      empty();
      assert.deepEqual(await inventory(), before);
      output(n, "scratch empty; Agent and Source inventories unchanged");
    } finally {
      fs.rmSync(scope, { recursive: true, force: true });
      assert(!fs.existsSync(scope));
    }
  }
}
