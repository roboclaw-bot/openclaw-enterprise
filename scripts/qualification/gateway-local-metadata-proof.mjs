// Fork-only comparison driver. No CLI streams, paths, file digests or data are logged.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
const exec = promisify(execFile);
let stage = "scope";
async function run() {
  const e = process.env,
    t = e.RUNNER_TEMP,
    mode = process.argv[2];
  assert.equal(e.GITHUB_REPOSITORY, "roboclaw-bot/openclaw-enterprise");
  assert.equal(e.GITHUB_ACTOR, "roboclaw-bot");
  assert.equal(e.GITHUB_EVENT_NAME, "push");
  assert.equal(e.GITHUB_REF, "refs/heads/validation/gateway-import-check");
  assert.equal(e.RUNNER_ENVIRONMENT, "github-hosted");
  assert.ok(mode === "harness" || mode === "workspace");
  const url = "http://127.0.0.1:3000",
    ns = e.OCC_NAMESPACE,
    key = join(t, "disposable-state", "initial-admin-service-key.json");
  assert.equal(e.OCC_URL, url);
  assert.equal(e.OCC_SERVICE_KEY_FILE, key);
  assert.match(ns, /^[a-zA-Z0-9_-]+$/);
  const base = join(t, "private-comparison"),
    home = join(base, "home"),
    verifierPath = join(base, "bin") + ":" + e.PATH;
  const local = { HOME: home, OPENCLAW_HOME: home, PATH: verifierPath };
  const opts = { cwd: home, timeout: 120000, maxBuffer: 2 * 1024 * 1024 };
  const occ = (tag) => join(t, tag + "-occ");
  const call = (tag, u, args) =>
    exec(occ(tag), args, {
      ...opts,
      env: { ...local, OCC_NAMESPACE: ns, OCC_SERVICE_KEY_FILE: key, OCC_URL: u },
    });
  const inventory = () =>
    Promise.all(
      ["agent", "credential-source"].map(async (kind) => {
        const a = JSON.parse((await call("before5", url, [kind, "list", "-o", "json"])).stdout);
        assert.ok(Array.isArray(a) && a.every((x) => typeof x.id === "string"));
        return a.map((x) => x.id).sort();
      }),
    );
  stage = "inventory-before";
  const before = await inventory();
  const root = await realpath(await mkdtemp(join(base, mode + "-")));
  assert.deepEqual(await readdir(root), []);
  try {
    if (mode === "harness") {
      const marker = randomUUID(),
        model = "openai/gpt-5.1",
        mainModel = { fallbacks: ["openai/gpt-5.2"] };
      const d = await mkdtemp(join(home, marker + "-default-")),
        w = await mkdtemp(join(home, marker + "-main-")),
        a = await mkdtemp(join(home, marker + "-state-"));
      const file = join(root, "openclaw.json"),
        archive = join(root, "capture.tar.gz");
      const config = {
        agents: {
          defaults: {
            verboseDefault: "full",
            model,
            workspace: d,
            models: { [model]: { agentRuntime: { id: "codex" } } },
          },
          entries: { main: { verboseDefault: "off", model: mainModel, workspace: w, agentDir: a } },
        },
        gateway: { mode: "local", bind: "loopback" },
        env: { vars: { IMPORT_MARKER: marker } },
      };
      stage = "author-Harness";
      await writeFile(file, JSON.stringify(config), { flag: "wx", mode: 0o600 });
      const core = (...args) =>
        exec("openclaw", args, { ...opts, env: { ...local, OPENCLAW_CONFIG_PATH: file } });
      stage = "validate-Harness";
      assert.equal(JSON.parse((await core("config", "file", "--json")).stdout).path, file);
      assert.equal(JSON.parse((await core("config", "file", "--json")).stdout).path, file);
      await core("config", "validate");
      const get = async (k) => JSON.parse((await core("config", "get", k, "--json")).stdout);
      assert.equal(await get("agents.defaults.model"), model);
      assert.equal((await get("agents.defaults.models"))[model].agentRuntime.id, "codex");
      assert.equal(await get("agents.defaults.verboseDefault"), "full");
      assert.equal(await get("agents.entries.main.verboseDefault"), "off");
      assert.deepEqual(await get("agents.entries.main.model"), mainModel);
      assert.equal(await get("agents.defaults.workspace"), d);
      assert.equal(await get("agents.entries.main.workspace"), w);
      assert.equal(await get("agents.entries.main.agentDir"), a);
      stage = "capture-Harness";
      await core("backup", "create", "--verify", "--output", archive);
      const verified = JSON.parse((await core("backup", "verify", archive, "--json")).stdout);
      assert.equal(verified.ok, true);
      assert.equal(verified.sqliteInventoryVerified, true);
      assert.equal(verified.symlinkCount, 0);
      console.log(
        "Harness: stock validation and readback confirmed source Codex Harness; shared full archive verified",
      );
      const { observeGatewayDraft, resetStats, getStats } = await import(
        pathToFileURL(join(t, "review-observer.mjs")).href
      );
      let harnessPassed = 0;
      for (const tag of ["before4", "after4"]) {
        try {
          stage = tag + "-preview";
          resetStats();
          const out = await observeGatewayDraft(3000, ns, marker, "off", (u) =>
            call(tag, u, [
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
            ]),
          );
          const stats = getStats();
          assert.equal(stats.posts, 1);
          assert.equal(stats.status, 204);
          assert.equal(out.stderr, "");
          for (const x of [marker, "IMPORT_MARKER", d, w, a, root, archive])
            assert.ok(!out.stdout.includes(x));
          const report = JSON.parse(out.stdout),
            m = new Map(report.settings.map((s) => [s.path, s.disposition]));
          assert.equal(report.imported, false);
          assert.equal(report.draftValidated, true);
          assert.equal(report.sourceAccessChecked, false);
          for (const [k, v] of Object.entries({
            "agents.defaults.model": "kept",
            "agents.entries.main.verboseDefault": "kept",
            "agents.defaults.verboseDefault": "replaced",
            "agents.entries.main.model.fallbacks": "omitted",
            "agents.defaults.workspace": "replaced",
            "agents.entries.main.workspace": "replaced",
            "agents.entries.main.agentDir": "replaced",
          }))
            assert.equal(m.get(k), v);
          const route = "agents.defaults.models.*.agentRuntime.id";
          if (tag === "before4") assert.equal(m.has(route), false);
          else assert.equal(m.get(route), "replaced");
          console.log(
            tag +
              ": HTTP 204; kept model; submitted Harness=openclaw; routing disposition=" +
              (tag === "before4" ? "missing" : "replaced") +
              "; verbosity, fallback and privacy PASS",
          );
          harnessPassed++;
        } catch {
          console.error(tag + ": Harness comparison failed; details withheld");
        }
      }
      assert.equal(harnessPassed, 2);
    } else {
      const { bind } = await import(pathToFileURL(join(t, "review-workspace.mjs")).href);
      let baselineCompared = false;
      const execute = async (file, args, options) => {
        if (file === "openclaw") {
          stage =
            args[0] === "setup"
              ? "workspace-setup"
              : args[0] === "config"
                ? "workspace-config"
                : "workspace-backup";
          return exec(file, args, { ...options, timeout: 120000, maxBuffer: 2 * 1024 * 1024 });
        }
        assert.equal(file, occ("after5"));
        assert.deepEqual(Object.keys(options.env).sort(), ["HOME", "PATH"]);
        assert.equal(options.cwd, options.env.HOME);
        const cwd = await realpath(options.cwd);
        assert.ok(cwd.startsWith(root + "/review-home-"));
        const capture = args[args.indexOf("--archive") + 1];
        stage =
          capture === join(root, "collision.tar.gz")
            ? "workspace-collision"
            : capture === join(root, "custom.tar.gz")
              ? "workspace-custom"
              : "workspace-classification";
        const opt = { ...options, timeout: 120000, maxBuffer: 2 * 1024 * 1024 };
        if (capture === join(root, "review.tar.gz") && args.at(-1) === "json") {
          assert.equal(baselineCompared, false);
          const names = await readdir(join(cwd, ".openclaw", "workspace", "docs"));
          const uuid = names.filter((n) =>
            /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.md$/u.test(n),
          );
          assert.equal(uuid.length, 1);
          const ordinary = "Private cloud setup.md";
          assert.ok(names.includes(ordinary));
          const targets = [ordinary, uuid[0]].map((n) => "docs/" + n);
          stage = "workspace-baseline-observation";
          let old;
          try {
            const baseline = await exec(occ("before5"), args, opt);
            assert.equal(baseline.stderr, "");
            old = JSON.parse(baseline.stdout);
            assert.equal(old.imported, false);
            assert.ok(Number.isSafeInteger(old.omittedFiles) && old.omittedFiles >= 6);
            assert.ok(
              Array.isArray(old.files) &&
                old.files.some((f) => f.path === "docs/Release notes/Phase 2.md"),
            );
            for (const k of targets) {
              assert.ok(!old.files.some((f) => f.path === k));
              assert.ok(!baseline.stdout.includes(k));
            }
          } catch {
            old = undefined;
            console.error(
              "Workspace before: independent metadata observation failed; details withheld",
            );
          }
          stage = "workspace-candidate-observation";
          const candidate = await exec(file, args, opt);
          assert.equal(candidate.stderr, "");
          const next = JSON.parse(candidate.stdout);
          assert.equal(next.imported, false);
          for (const k of targets) {
            assert.equal(
              next.files.filter((f) => f.path === k && f.disposition === "document-not-selected")
                .length,
              1,
            );
          }
          // The baseline exposed no additional JSON metadata. The exact fixture
          // checks the candidate's original content and hidden-name omissions.
          if (old) {
            try {
              assert.deepEqual(Object.keys(old).sort(), ["files", "imported", "omittedFiles"]);
              for (const row of old.files)
                assert.deepEqual(
                  next.files.find((n) => n.path === row.path),
                  row,
                );
              baselineCompared = true;
              console.log(
                "Workspace before: successful offline review, ordinary control present; both designated synthetic document rows absent (0/2)",
              );
            } catch {
              baselineCompared = false;
              console.error("Workspace before: record comparison failed; details withheld");
            }
          }
          console.log(
            "Workspace after: both designated synthetic document rows present and not selected (2/2)",
          );
          return candidate;
        }
        return exec(file, args, opt);
      };
      await bind({ occ: occ("after5"), execute })({ root, verifierPath, inventory });
      assert.equal(baselineCompared, true);
      console.log(
        "Workspace after: exact JSON/table metadata, content and hidden-name omissions, collision and custom layout checks PASS; imported=false",
      );
    }
  } finally {
    const prior = stage;
    stage = "inventory-after";
    assert.deepEqual(await inventory(), before);
    console.log("Inventories unchanged: " + mode);
    stage = prior;
  }
}
try {
  await run();
} catch (error) {
  const code =
    Number.isInteger(error?.code) && error.code > 0 && error.code < 256 ? error.code : "unreported";
  console.error(
    "Metadata proof failed: stage=" +
      stage +
      " category=" +
      (error?.code === "ERR_ASSERTION" ? "assertion" : "execution") +
      " exit=" +
      code,
  );
  process.exitCode = 1;
}
