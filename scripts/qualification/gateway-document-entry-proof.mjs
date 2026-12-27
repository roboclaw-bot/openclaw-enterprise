// Qualification-only. Files, archive members, CLI output and digests are never logged.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
const executeFile = promisify(execFile);
const checksum = (data) => createHash("sha256").update(data).digest("hex");
const archiveHash = async (p) => {
  const info = await lstat(p);
  assert.ok(info.isFile() && info.size > 0 && info.size <= 256 * 1024 * 1024);
  const h = createHash("sha256");
  for await (const chunk of createReadStream(p)) h.update(chunk);
  return h.digest("hex");
};
let stage = "scope";
async function run() {
  const e = process.env,
    t = e.RUNNER_TEMP;
  assert.equal(e.GITHUB_REPOSITORY, "roboclaw-bot/openclaw-enterprise");
  assert.equal(e.GITHUB_REF, "refs/heads/validation/gateway-import-check");
  assert.equal(e.GITHUB_ACTOR, "roboclaw-bot");
  assert.equal(e.GITHUB_EVENT_NAME, "push");
  assert.equal(e.RUNNER_ENVIRONMENT, "github-hosted");
  const key = join(t, "disposable-state", "initial-admin-service-key.json");
  assert.equal(e.OCC_SERVICE_KEY_FILE, key);
  assert.equal(e.OCC_URL, "http://127.0.0.1:3000");
  assert.match(e.OCC_NAMESPACE, /^[a-zA-Z0-9_-]+$/);
  const base = join(t, "private-comparison"),
    verifierPath = join(base, "bin") + ":" + e.PATH;
  const root = await realpath(await mkdtemp(join(base, "review-")));
  assert.deepEqual(await readdir(root), []);
  const cli = (side) => join(t, side + "-occ");
  const inventory = () =>
    Promise.all(
      ["agent", "credential-source"].map(async (kind) => {
        const v = await executeFile(cli("before"), [kind, "list", "-o", "json"], {
          cwd: root,
          env: {
            PATH: verifierPath,
            HOME: root,
            OCC_URL: e.OCC_URL,
            OCC_NAMESPACE: e.OCC_NAMESPACE,
            OCC_SERVICE_KEY_FILE: key,
          },
          timeout: 30000,
          maxBuffer: 2 * 1024 * 1024,
        });
        const rows = JSON.parse(v.stdout);
        assert.ok(Array.isArray(rows) && rows.every((r) => typeof r.id === "string"));
        return rows.map((r) => r.id).sort();
      }),
    );
  stage = "start-inventory";
  const initial = await inventory();
  try {
    const { bind } = await import(pathToFileURL(join(t, "review-workspace.mjs")).href);
    let initialReport,
      numericRed = false,
      dirRed = false,
      numericGreen = false,
      dirGreen = false;
    const runFixture = async (file, args, options) => {
      if (file === "openclaw") {
        stage =
          args[0] === "setup"
            ? "baseline-setup"
            : args[0] === "config"
              ? "custom-layout-setup"
              : "verified-capture";
        return executeFile(file, args, { ...options, timeout: 120000, maxBuffer: 2 * 1024 * 1024 });
      }
      assert.equal(file, cli("after"));
      assert.deepEqual(Object.keys(options.env).sort(), ["HOME", "PATH"]);
      assert.equal(options.env.PATH, verifierPath);
      assert.equal(options.cwd, options.env.HOME);
      const home = await realpath(options.cwd);
      assert.ok(home.startsWith(root + "/review-home-"));
      const archive = args[args.indexOf("--archive") + 1];
      const options2 = { ...options, timeout: 120000, maxBuffer: 2 * 1024 * 1024 };
      const numeric = archive === join(root, "review.tar.gz") && args.at(-1) === "json";
      const directory =
        archive === join(root, "document-directory.tar.gz") && args.at(-1) === "json";
      if (!numeric && !directory) {
        stage =
          args.at(-1) === "table"
            ? "private-table-and-omissions"
            : archive === join(root, "collision.tar.gz")
              ? "collision-refusal"
              : "custom-layout-refusal";
        return executeFile(file, args, options2);
      }
      const which = numeric ? "ordinary" : "directory";
      stage = which + "-archive-verification";
      const hex = await archiveHash(archive);
      const verified = JSON.parse(
        (
          await executeFile("openclaw", ["backup", "verify", archive, "--json"], {
            cwd: home,
            env: { PATH: verifierPath, HOME: home, OPENCLAW_HOME: home },
            timeout: 120000,
            maxBuffer: 2 * 1024 * 1024,
          })
        ).stdout,
      );
      assert.equal(verified.ok, true);
      assert.equal(verified.sqliteInventoryVerified, true);
      assert.equal(verified.symlinkCount, 0);
      assert.equal(verified.runtimeVersion, "2026.12.14");
      assert.match(verified.archiveRoot, /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u);
      const relative = "docs/measurements.txt",
        docDir = "docs/Private notes.md";
      const workspace = join(home, ".openclaw", "workspace"),
        prefix = verified.archiveRoot + "/payload/posix" + workspace + "/";
      const bytes = await readFile(join(workspace, relative));
      const content = bytes.toString("utf8").trim();
      assert.ok(/^[0-9]+(?:\n[0-9]+)+\n$/u.test(bytes.toString("utf8")));
      stage = which + "-member-shape";
      const shape = await executeFile(
        "python3",
        [
          "-I",
          "-c",
          HEADER_SCAN,
          archive,
          prefix + relative,
          prefix + docDir,
          String(bytes.length),
          directory ? "1" : "0",
        ],
        { cwd: home, env: { PATH: verifierPath }, timeout: 30000, maxBuffer: 1024 },
      );
      assert.equal(shape.stdout.trim(), "matched");
      console.log(
        directory
          ? "Directory capture: verified stock archive contains the actual empty document-named directory"
          : "Ordinary capture: verified stock archive contains the numeric regular file and no document-named directory",
      );
      const privateOutput = (s) => {
        assert.ok(
          !s.includes(content) &&
            !s.includes(JSON.stringify(content).slice(1, -1)) &&
            !s.includes(root) &&
            !s.includes(home),
        );
      };
      stage = which + "-baseline";
      let prior;
      try {
        if (numeric) {
          const old = await executeFile(cli("before"), args, options2);
          assert.equal(old.stderr, "");
          privateOutput(old.stdout);
          prior = JSON.parse(old.stdout);
          assert.equal(prior.imported, false);
          assert.ok(Array.isArray(prior.files));
          assert.ok(prior.files.some((r) => r.path === "docs/Release notes/Phase 2.md"));
          assert.ok(!prior.files.some((r) => r.path === relative));
          numericRed = true;
          console.log("Numeric before: exit=0; ordinary control present; numeric row absent");
        } else {
          await assert.rejects(executeFile(cli("before"), args, options2), (err) => {
            assert.ok(Number.isInteger(err.code) && err.code !== 0);
            assert.equal(err.stdout, "");
            privateOutput(err.stderr);
            assert.ok(!err.stderr.includes(docDir) && !err.stderr.includes(archive));
            assert.match(err.stderr, /conflicting archive paths/u);
            console.log(
              "Directory before: exit=" + err.code + "; conflicting archive paths; stdout empty",
            );
            return true;
          });
          dirRed = true;
        }
      } catch {
        console.error("Baseline observation failed: " + which + "; details withheld");
      }
      stage = which + "-candidate";
      const result = await executeFile(file, args, options2);
      assert.equal(result.stderr, "");
      privateOutput(result.stdout);
      const report = JSON.parse(result.stdout);
      assert.equal(report.imported, false);
      assert.ok(Array.isArray(report.files));
      if (numeric) {
        const expected = {
          path: relative,
          bytes: bytes.length,
          sha256: checksum(bytes),
          proposedDestination: "imported/measurements.txt",
          disposition: "document-not-selected",
        };
        assert.deepEqual(
          report.files.filter((r) => r.path === relative),
          [expected],
        );
        initialReport = report;
        numericGreen = true;
        console.log(
          "Numeric after: exit=0; one numeric row, exact bytes and digest, document-not-selected; contents absent",
        );
      } else {
        assert.ok(initialReport);
        assert.deepEqual(report, initialReport);
        dirGreen = true;
        console.log(
          "Directory after: exit=0; complete inventory identical to ordinary capture; imported=false",
        );
      }
      assert.equal(await archiveHash(archive), hex);
      return result;
    };
    await bind({ occ: cli("after"), execute: runFixture })({ root, verifierPath, inventory });
    assert.ok(numericRed && dirRed && numericGreen && dirGreen);
    console.log(
      "Exact fixture passed: private content and hidden-name omissions, JSON/table metadata, real collision and custom-layout refusals",
    );
  } finally {
    const previous = stage;
    stage = "final-inventory";
    assert.deepEqual(await inventory(), initial);
    console.log("Agent and Source inventories unchanged.");
    stage = previous;
  }
}
const HEADER_SCAN = [
  "import sys,tarfile",
  "archive,regular,directory,size,present=sys.argv[1:]",
  "nr=nd=children=0",
  "with tarfile.open(archive,mode='r|gz') as t:",
  " for i,m in enumerate(t):",
  "  assert i<16384",
  "  name=m.name.rstrip('/')",
  "  if name==regular: assert m.isreg() and m.size==int(size); nr+=1",
  "  if name==directory: assert m.isdir() and m.size==0; nd+=1",
  "  if name.startswith(directory+'/'): children+=1",
  "assert nr==1 and nd==int(present) and children==0",
  "print('matched')",
].join("\n");
try {
  await run();
} catch (err) {
  const code =
    Number.isInteger(err?.code) && err.code > 0 && err.code < 256 ? err.code : "unreported";
  console.error(
    "Document proof failed: stage=" +
      stage +
      " category=" +
      (err?.code === "ERR_ASSERTION" ? "assertion" : "execution") +
      " exit=" +
      code,
  );
  process.exitCode = 1;
}
