// Qualification-only: print fixed comparisons, never raw tool output or fixture values.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
const exec = promisify(execFile);
const [mode, side] = process.argv.slice(2);
let stage = "scope",
  classification = "unclassified";
async function main() {
  const e = process.env,
    tmp = e.RUNNER_TEMP;
  assert.equal(e.GITHUB_REPOSITORY, "roboclaw-bot/openclaw-enterprise");
  assert.equal(e.GITHUB_REF, "refs/heads/validation/gateway-import-check");
  assert.equal(e.GITHUB_ACTOR, "roboclaw-bot");
  assert.equal(e.GITHUB_EVENT_NAME, "push");
  assert.equal(e.RUNNER_ENVIRONMENT, "github-hosted");
  const base = join(tmp, "private-comparison"),
    home = join(base, "home"),
    verifierPath = join(base, "bin") + ":" + e.PATH;
  const url = "http://127.0.0.1:3000",
    keyPath = join(tmp, "disposable-state", "initial-admin-service-key.json"),
    ns = e.OCC_NAMESPACE;
  assert.equal(e.OCC_URL, url);
  assert.equal(e.OCC_SERVICE_KEY_FILE, keyPath);
  assert.match(ns, /^[a-zA-Z0-9_-]+$/);
  assert.ok(["paths", "alias", "acp", "workspace", "names", "enroll"].includes(mode));
  const root = await realpath(await mkdtemp(join(base, "case-")));
  assert.deepEqual(await readdir(root), []);
  const local = { PATH: verifierPath, HOME: home, OPENCLAW_HOME: home };
  const opts = { cwd: home, timeout: 120000, maxBuffer: 2 * 1024 * 1024 };
  const occ = (label) => join(tmp, label + "-occ");
  const target = (tag, u, args) =>
    exec(occ(tag), args, {
      ...opts,
      env: { ...local, OCC_URL: u, OCC_NAMESPACE: ns, OCC_SERVICE_KEY_FILE: keyPath },
    });
  const inventory = () =>
    Promise.all(
      ["agent", "credential-source"].map(async (kind) => {
        const rows = JSON.parse(
          (await target("before5", url, [kind, "list", "-o", "json"])).stdout,
        );
        assert.ok(Array.isArray(rows) && rows.every((x) => typeof x.id === "string"));
        return rows.map((x) => x.id).sort();
      }),
    );
  stage = "inventory-before";
  const before = await inventory();
  try {
    if (["paths", "alias", "acp"].includes(mode)) {
      const mark = randomUUID();
      const d = await mkdtemp(join(home, mark + "-default-")),
        w = await mkdtemp(join(home, mark + "-main-")),
        a = await mkdtemp(join(home, mark + "-state-"));
      const sourceConfig = join(root, "openclaw.json"),
        archive = join(root, "fixture.tar.gz"),
        model = "openai/gpt-5.1",
        fallback = "openai/gpt-5.2";
      const mainAgent = {
        verboseDefault: "off",
        model: { fallbacks: [fallback] },
        workspace: w,
        agentDir: a,
      };
      const defaults = { verboseDefault: "full", model, workspace: d };
      if (mode === "alias") {
        defaults.model = "fast";
        defaults.models = { [model]: { alias: "fast" } };
      }
      if (mode === "acp") {
        mainAgent.runtime = { type: "acp" };
        mainAgent.model = fallback;
      }
      const cfg = {
        agents: { defaults, entries: { main: mainAgent } },
        gateway: { mode: "local", bind: "loopback" },
        env: { vars: { IMPORT_MARKER: mark } },
      };
      const auth = (...args) =>
        exec("openclaw", args, { ...opts, env: { ...local, OPENCLAW_CONFIG_PATH: sourceConfig } });
      stage = "author-" + mode;
      await writeFile(sourceConfig, JSON.stringify(cfg), { mode: 0o600, flag: "wx" });
      stage = "validate-" + mode;
      await auth("config", "validate");
      assert.equal(JSON.parse((await auth("config", "file", "--json")).stdout).path, sourceConfig);
      const get = async (k) => JSON.parse((await auth("config", "get", k, "--json")).stdout);
      assert.equal(await get("agents.defaults.model"), defaults.model);
      assert.deepEqual(await get("agents.entries.main.model"), mainAgent.model);
      assert.equal(await get("agents.defaults.workspace"), d);
      assert.equal(await get("agents.entries.main.workspace"), w);
      assert.equal(await get("agents.entries.main.agentDir"), a);
      assert.equal(await get("agents.entries.main.verboseDefault"), "off");
      assert.equal(await get("agents.defaults.verboseDefault"), "full");
      if (mode === "alias") assert.deepEqual(await get("agents.defaults.models"), defaults.models);
      if (mode === "acp") assert.equal(await get("agents.entries.main.runtime.type"), "acp");
      stage = "backup-" + mode;
      await auth("backup", "create", "--verify", "--output", archive);
      const stock = JSON.parse((await auth("backup", "verify", archive, "--json")).stdout);
      assert.equal(stock.ok, true);
      assert.equal(stock.sqliteInventoryVerified, true);
      assert.equal(stock.symlinkCount, 0);
      console.log("Stock " + mode + " config validated/read back; private full backup verified");
      const { observeGatewayDraft, resetStats, getStats } = await import(
        pathToFileURL(join(tmp, "review-observer.mjs")).href
      );
      const safe = (s) => {
        for (const privateValue of [mark, "IMPORT_MARKER", d, w, a, root, archive])
          assert.ok(!s.includes(privateValue));
      };
      for (const tag of ["before4", "after4"]) {
        resetStats();
        stage = tag + "-" + mode;
        const args = [
          "agent",
          "import",
          "--preview-settings",
          "--archive",
          archive,
          "--name",
          "migration-preview",
          "--model",
          model,
          "-o",
          "json",
        ];
        let result, failure;
        try {
          result = await observeGatewayDraft(3000, ns, mark, "off", (u) => target(tag, u, args));
        } catch (err) {
          failure = err;
        }
        const status = getStats();
        if (mode === "acp" && tag === "after4") {
          assert.ok(failure && Number.isInteger(failure.code) && failure.code !== 0);
          assert.equal(failure.stdout, "");
          safe(failure.stderr);
          assert.match(failure.stderr, /ACP main Agent.*native OpenClaw/u);
          assert.equal(status.posts, 0);
          console.log(
            "after4 ACP: native-OpenClaw remedy, zero validation POSTs; empty stdout, no private values",
          );
          continue;
        }
        if (failure) throw failure;
        assert.equal(status.posts, 1);
        assert.equal(status.status, 204);
        assert.equal(result.stderr, "");
        safe(result.stdout);
        const doc = JSON.parse(result.stdout);
        assert.equal(doc.draftValidated, true);
        assert.equal(doc.imported, false);
        assert.equal(doc.sourceAccessChecked, false);
        const m = new Map(doc.settings.map((x) => [x.path, x.disposition]));
        if (mode !== "acp") {
          assert.equal(m.get("agents.entries.main.verboseDefault"), "kept");
          assert.equal(m.get("agents.defaults.verboseDefault"), "replaced");
          assert.equal(m.get("agents.entries.main.model.fallbacks"), "omitted");
        }
        if (mode === "paths") {
          assert.equal(m.get("agents.defaults.model"), "kept");
          assert.equal(m.get("agents.defaults.workspace"), "replaced");
          assert.equal(
            m.get("agents.entries.main.workspace"),
            tag === "before4" ? undefined : "replaced",
          );
          assert.equal(
            m.get("agents.entries.main.agentDir"),
            tag === "before4" ? undefined : "replaced",
          );
          console.log(
            tag +
              ": HTTP 204; " +
              (tag === "before4"
                ? "default workspace replaced; both main paths absent"
                : "default workspace, main workspace and main agentDir replaced") +
              "; verbosity off, inherited model kept, fallbacks omitted; draft/report privacy PASS",
          );
        } else if (mode === "alias") {
          const want = tag === "before4" ? "replaced" : "unresolved";
          assert.equal(m.get("agents.defaults.model"), want);
          console.log(
            tag + ": HTTP 204; bare alias disposition=" + want + "; draft/report privacy PASS",
          );
        } else {
          console.log("before4 ACP: accepted unsaved native preview; HTTP 204; imported=false");
        }
      }
    } else if (mode === "workspace") {
      assert.ok(["before", "after"].includes(side));
      const tag = side === "before" ? "before5" : "after5";
      const { bind } = await import(pathToFileURL(join(tmp, "review-workspace.mjs")).href);
      let expectedFailure;
      const execute = async (file, args, options) => {
        if (file === occ(tag)) {
          assert.deepEqual(Object.keys(options.env).sort(), ["HOME", "PATH"]);
          assert.equal(options.cwd, options.env.HOME);
          const archive = args[args.indexOf("--archive") + 1];
          stage =
            archive === join(root, "collision.tar.gz")
              ? "workspace-collision"
              : archive === join(root, "custom.tar.gz")
                ? "workspace-custom"
                : "workspace-review";
        } else if (file === "openclaw") {
          stage =
            args[0] === "setup"
              ? "workspace-setup"
              : args[0] === "config"
                ? "workspace-config"
                : "workspace-capture";
        } else throw Error("unexpected fixture command");
        try {
          return await exec(file, args, {
            ...options,
            timeout: 120000,
            maxBuffer: 2 * 1024 * 1024,
          });
        } catch (err) {
          if (
            file === occ(tag) &&
            stage === "workspace-review" &&
            err.stdout === "" &&
            /set OCC_NAMESPACE or pass --namespace|set OCC_URL or pass --url|set OCC_SERVICE_KEY_FILE or pass --service-key-file/.test(
              err.stderr ?? "",
            )
          )
            expectedFailure = err;
          throw err;
        }
      };
      try {
        await bind({ occ: occ(tag), execute })({ root, verifierPath, inventory });
        assert.equal(side, "after");
        console.log(
          "Workspace after: no OCC URL, namespace or key; full JSON/table classification, omissions, collision and custom-layout refusal PASS; imported=false",
        );
      } catch (err) {
        if (side === "before" && expectedFailure !== undefined && expectedFailure === err) {
          console.log("Workspace before: destination context required; stdout empty");
        } else throw err;
      }
    } else if (mode === "names") {
      assert.ok(["before", "after"].includes(side));
      const tag = side + "5",
        receipt = join(root, "receipt.jsonl");
      const names = ["one\u2028two", "one\u2029two", "\uFEFFname", "name\uFEFF"];
      for (const [index, val] of names.entries()) {
        let exitStatus;
        stage = "source-name-" + side;
        await assert.rejects(
          target(tag, url, [
            "--namespace",
            ns,
            "--url",
            url,
            "agent",
            "import",
            "--archive",
            join(base, "full.tar.gz"),
            "--enroll-openai",
            val,
            "--enrollment-receipt",
            receipt,
            "-o",
            "json",
          ]),
          (err) => {
            assert.ok(Number.isInteger(err.code) && err.code !== 0);
            exitStatus = err.code;
            assert.equal(err.stdout, "");
            assert.ok(!err.stderr.includes(val));
            assert.ok(!err.stderr.includes(receipt));
            assert.match(
              err.stderr,
              side === "before" ? /interactive terminal/u : /--enroll-openai needs a Source name/u,
            );
            return true;
          },
        );
        assert.deepEqual(await readdir(root), []);
        const label = ["line-separator", "paragraph-separator", "leading-BOM", "trailing-BOM"][
          index
        ];
        console.log(
          "Source " +
            side +
            " " +
            label +
            " exit=" +
            exitStatus +
            " remedy=" +
            (side === "before" ? "interactive-terminal" : "source-name") +
            " stdout=empty receipt=absent",
        );
      }
      assert.deepEqual(await readdir(root), []);
      console.log(
        "Source " +
          side +
          ": 4/4 invalid names reached " +
          (side === "before" ? "the terminal prerequisite" : "the Source-name remedy") +
          "; empty stdout, no receipt",
      );
    } else {
      stage = "authorized-source";
      const { verifyGatewayImportSource } = await import(
        pathToFileURL(join(tmp, "tree-after5/tests/helpers/gateway-import-source.mjs")).href
      );
      await verifyGatewayImportSource({
        occ: occ("after5"),
        root,
        archive: join(base, "full.tar.gz"),
        namespaceId: ns,
        url,
        keyPath,
        verifierPath,
      });
      console.log(
        "Source after: authorized synthetic CLI enrollment, cancellation, SIGTERM/no echo, preflight denial, receipt, replay refusal, Source access-checked draft, preset refusal and cleanup PASS",
      );
    }
  } finally {
    const prior = stage;
    stage = "inventory-after";
    assert.deepEqual(await inventory(), before);
    console.log("Inventories unchanged: " + mode + (side ? " " + side : ""));
    stage = prior;
  }
}
try {
  await main();
} catch (err) {
  if (err?.code === "ERR_ASSERTION") classification = "assertion";
  else if (typeof err?.code === "number") classification = "command";
  const ln =
    String(err?.stack ?? "").match(
      /^\s*at [^\n]*(?:gateway-import-source|review-workspace)\.mjs:(\d{1,4}):\d+\)?$/m,
    )?.[1] ?? "unavailable";
  console.error(
    "Review failed: stage=" + stage + " category=" + classification + " helperLine=" + ln,
  );
  process.exitCode = 1;
}
