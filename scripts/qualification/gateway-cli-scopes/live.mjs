import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile),
  e = process.env,
  mode = process.argv[2],
  url = "http://127.0.0.1:3000",
  model = "openai/gpt-5.1";
let stage = "scope";
const say = (m) => console.log("CLI live " + mode + ": " + m);
const hash = async (f) =>
  createHash("sha256")
    .update(await readFile(f))
    .digest("hex");
async function main() {
  process.umask(0o077);
  assert(["workspace", "tmpdir", "main", "defaults", "both", "neutral"].includes(mode));
  assert.equal(e.GITHUB_REPOSITORY, "roboclaw-bot/openclaw-enterprise");
  assert.equal(e.GITHUB_ACTOR, "roboclaw-bot");
  assert.equal(e.GITHUB_REF, "refs/heads/validation/gateway-import-check");
  assert.equal(e.GITHUB_EVENT_NAME, "push");
  assert.equal(e.RUNNER_ENVIRONMENT, "github-hosted");
  const tmp = e.RUNNER_TEMP,
    base = join(tmp, "private-comparison"),
    ns = (await readFile(join(base, "namespace"), "utf8")).trim();
  assert.match(ns, /^[a-zA-Z0-9_-]+$/);
  process.env.OCC_NAMESPACE = ns; // Used only by the pinned observer's HTTP status counter.
  const key = join(tmp, "disposable-state", "initial-admin-service-key.json");
  assert.equal(await realpath(key), key);
  const stockPkg = join(base, "openclaw-package"),
    stockBin = join(base, "bin", "openclaw");
  const pkg = JSON.parse(await readFile(join(stockPkg, "package.json"), "utf8"));
  assert.equal(pkg.version, "2026.12.14");
  assert.equal(pkg.name, "openclaw");
  assert.equal(await realpath(stockBin), join(stockPkg, "openclaw.mjs"));
  const root = await mkdtemp(join(base, "case-")),
    home = join(root, "home"),
    scratch = join(root, "scratch");
  await mkdir(home, { mode: 0o700 });
  await mkdir(scratch, { mode: 0o700 });
  const local = { HOME: home, OPENCLAW_HOME: home, PATH: join(base, "bin") + ":" + e.PATH },
    mark = randomUUID();
  const opts = { cwd: root, timeout: 120000, maxBuffer: 4 << 20, encoding: "utf8" };
  const stock = (args, more = {}) => exec(stockBin, args, { ...opts, env: { ...local, ...more } });
  const occ = (side, args, target = url, tm = scratch) =>
    exec(join(tmp, side + "-occ"), args, {
      ...opts,
      env: { ...local, OCC_URL: target, OCC_NAMESPACE: ns, OCC_SERVICE_KEY_FILE: key, TMPDIR: tm },
    });
  const inventory = () =>
    Promise.all(
      ["agent", "credential-source"].map(async (k) => {
        const xs = JSON.parse((await occ("before5", [k, "list", "-o", "json"])).stdout);
        assert(Array.isArray(xs) && xs.every((x) => typeof x.id === "string"));
        return xs.map((x) => x.id).sort();
      }),
    );
  const before = await inventory();
  const safe = (s, secrets) => {
    for (const v of [root, mark, "IMPORT_MARKER", ...secrets]) assert(!s.includes(v));
  };
  const capture = async (f, more = {}) => {
    await stock(["backup", "create", "--verify", "--output", f], more);
    const rep = JSON.parse((await stock(["backup", "verify", f, "--json"], more)).stdout);
    assert(
      rep.ok === true &&
        rep.sqliteInventoryVerified === true &&
        rep.symlinkCount === 0 &&
        rep.runtimeVersion === pkg.version,
    );
    return hash(f);
  };
  try {
    stage = "source-baseline";
    await stock(["setup", "--baseline"]);
    const file = join(root, "full.tar.gz");
    if (mode === "tmpdir") {
      stage = "stock-backup";
      const digest = await capture(file);
      say("stock full backup verified; version=2026.12.14");
      const check = (tag, f, tm) =>
        occ(tag, ["agent", "import", "--check", "--archive", f, "-o", "json"], url, tm);
      for (const tag of ["before5", "after5"])
        for (const relative of [false, true]) {
          stage = tag + (relative ? "-relative" : "-absolute");
          const tm = relative ? basename(scratch) : scratch;
          assert.deepEqual(await readdir(scratch), []);
          let res, err;
          try {
            res = await check(tag, file, tm);
          } catch (x) {
            err = x;
          }
          if (relative && tag === "before5") {
            assert.equal(err?.code, 1);
            assert.equal(err.stdout, "");
            assert.match(
              err.stderr,
              /OpenClaw could not verify the backup; inspect it locally with openclaw backup verify/u,
            );
            safe(err.stderr, [basename(file)]);
            say(tag + " relative generic-verifier-refusal exit=1");
          } else {
            if (err) throw err;
            assert.equal(res.stderr, "");
            safe(res.stdout, []);
            assert.deepEqual(JSON.parse(res.stdout), {
              namespaceId: ns,
              archiveVerified: true,
              backupRuntimeVersion: pkg.version,
              dedicatedOpenClaw: true,
              versionMatch: "unchecked",
              imported: false,
            });
            say(
              tag +
                (relative ? " relative" : " absolute") +
                " backup-verified exit=0 imported=false",
            );
          }
          assert.deepEqual(await readdir(scratch), []);
          assert.equal(await hash(file), digest);
        }
      say("absolute and relative scratch empty");
    } else if (mode === "workspace") {
      stage = "workspace-author";
      const docs = join(home, ".openclaw", "workspace", "docs");
      await mkdir(docs, { recursive: true, mode: 0o700 });
      const contents = "Synthetic review note: " + mark + "\n";
      await writeFile(join(docs, "notes.md"), contents, { flag: "wx", mode: 0o600 });
      const digest = await capture(file);
      say("stock workspace backup verified");
      let reference;
      for (const tag of ["before5", "after5"])
        for (const relative of [false, true]) {
          const temp = relative ? "relative" : "absolute";
          stage = tag + "-" + temp;
          assert.deepEqual(await readdir(scratch), []);
          let res, err;
          try {
            res = await exec(
              join(tmp, tag + "-occ"),
              ["agent", "import", "--review-workspace", "--archive", file, "-o", "json"],
              {
                ...opts,
                env: {
                  HOME: home,
                  PATH: local.PATH,
                  TMPDIR: relative ? basename(scratch) : scratch,
                },
              },
            );
          } catch (x) {
            err = x;
          }
          if (tag === "before5" && relative) {
            assert.equal(err?.code, 1);
            assert.equal(err.stdout, "");
            assert.match(
              err.stderr,
              /OpenClaw could not verify the backup; inspect it locally with openclaw backup verify/u,
            );
            safe(err.stderr, [basename(file)]);
          } else {
            if (err) throw err;
            assert.equal(res.stderr, "");
            safe(res.stdout, [contents]);
            const v = JSON.parse(res.stdout);
            assert.equal(v.imported, false);
            assert(Array.isArray(v.files));
            const matched = v.files.filter((x) => x.path === "docs/notes.md");
            assert.deepEqual(matched, [
              {
                path: "docs/notes.md",
                bytes: Buffer.byteLength(contents),
                sha256: createHash("sha256").update(contents).digest("hex"),
                proposedDestination: "imported/notes.md",
                disposition: "document-not-selected",
              },
            ]);
            if (reference) assert.deepEqual(v, reference);
            else reference = v;
          }
          assert.equal(await hash(file), digest);
          assert.deepEqual(await readdir(scratch), []);
          say(
            tag +
              " " +
              temp +
              (tag === "before5" && relative
                ? " offline verifier-refusal exit=1; scratch empty"
                : " offline metadata verified; no contents; imported=false; scratch empty"),
          );
        }
    } else {
      const config = join(root, "openclaw.json"),
        workspace = await mkdtemp(join(home, mark + "-main-")),
        defW = await mkdtemp(join(home, mark + "-default-")),
        agentDir = await mkdtemp(join(home, mark + "-state-"));
      const mainOn = ["main", "both"].includes(mode),
        defOn = ["defaults", "both"].includes(mode);
      const routes = () => ({ [model]: { agentRuntime: { id: "codex" } } });
      const defaults = {
        model,
        workspace: defW,
        verboseDefault: "full",
        ...(defOn
          ? { models: routes() }
          : mode === "neutral"
            ? { models: { [model]: { alias: "fast" } } }
            : {}),
      };
      const main = {
        workspace,
        agentDir,
        verboseDefault: "off",
        model: { fallbacks: ["openai/gpt-5.2"] },
        ...(mainOn ? { models: routes() } : {}),
      };
      const cfg = {
        agents: { defaults, entries: { main } },
        gateway: { mode: "local", bind: "loopback" },
        env: { vars: { IMPORT_MARKER: mark } },
      };
      stage = "stock-config";
      const more = { OPENCLAW_CONFIG_PATH: config };
      await writeFile(config, JSON.stringify(cfg), { mode: 0o600, flag: "wx" });
      await stock(["config", "validate"], more);
      assert.equal(
        JSON.parse((await stock(["config", "file", "--json"], more)).stdout).path,
        config,
      );
      const get = async (p) =>
        JSON.parse((await stock(["config", "get", p, "--json"], more)).stdout);
      const a = await get("agents.defaults"),
        m = await get("agents.entries.main");
      assert.equal(a.model, model);
      assert.deepEqual(m.model, main.model);
      assert.equal(a.workspace, defW);
      assert.equal(m.workspace, workspace);
      assert.equal(m.agentDir, agentDir);
      assert.equal(a.models?.[model]?.agentRuntime?.id, defOn ? "codex" : undefined);
      assert.equal(m.models?.[model]?.agentRuntime?.id, mainOn ? "codex" : undefined);
      if (mode === "neutral") assert.equal(a.models[model].alias, "fast");
      stage = "stock-backup";
      const digest = await capture(file, more);
      say("stock config validated and full backup verified");
      const { observeGatewayDraft, resetStats, getStats } = await import(
        pathToFileURL(join(tmp, "review-observer.mjs")).href
      );
      const defPath = "agents.defaults.models.*.agentRuntime.id",
        mainPath = "agents.entries.main.models.*.agentRuntime.id";
      for (const tag of ["before5", "after5"])
        for (const relative of [false, true]) {
          const temp = relative ? "relative" : "absolute";
          stage = tag + "-preview-" + temp;
          assert.deepEqual(await readdir(scratch), []);
          resetStats();
          let res, failure;
          try {
            res = await observeGatewayDraft(3000, ns, mark, "off", (u) =>
              occ(
                tag,
                [
                  "agent",
                  "import",
                  "--preview-settings",
                  "--archive",
                  file,
                  "--name",
                  "migration-preview",
                  "--model",
                  model,
                  "-o",
                  "json",
                ],
                u,
                relative ? basename(scratch) : scratch,
              ),
            );
          } catch (error) {
            failure = error;
          }
          assert.deepEqual(await readdir(scratch), []);
          assert.equal(await hash(file), digest);
          if (tag === "before5" && relative) {
            assert.equal(failure?.code, 1);
            assert.equal(failure.stdout, "");
            assert.match(
              failure.stderr,
              /OpenClaw could not verify the backup; inspect it locally with openclaw backup verify/u,
            );
            safe(failure.stderr, [basename(file), "codex", workspace, agentDir, defW]);
            assert.deepEqual(getStats(), { posts: 0, status: 0 });
            say("before5 relative verifier-refusal exit=1; zero validation POSTs; scratch empty");
            continue;
          }
          if (failure) throw failure;
          assert.deepEqual(getStats(), { posts: 1, status: 204 });
          assert.equal(res.stderr, "");
          safe(res.stdout, ["codex", workspace, agentDir, defW]);
          const doc = JSON.parse(res.stdout);
          assert.equal(doc.draftValidated, true);
          assert.equal(doc.imported, false);
          assert.equal(doc.sourceAccessChecked, false);
          const m = new Map(doc.settings.map((x) => [x.path, x.disposition]));
          assert.equal(m.get("agents.defaults.model"), "kept");
          assert.equal(m.get("agents.defaults.verboseDefault"), "replaced");
          assert.equal(m.get("agents.entries.main.verboseDefault"), "kept");
          assert.equal(m.get("agents.entries.main.model.fallbacks"), "omitted");
          for (const p of [
            "agents.defaults.workspace",
            "agents.entries.main.workspace",
            "agents.entries.main.agentDir",
            "gateway.bind",
          ])
            assert.equal(m.get(p), "replaced");
          assert.equal(m.get("env"), "omitted");
          const paths = doc.settings.filter((x) => x.path.endsWith("agentRuntime.id"));
          const wanted =
            tag === "before5"
              ? [defPath]
              : [
                  ...(defOn ? [defPath] : []),
                  ...(mainOn ? [mainPath] : []),
                  ...(!mainOn && !defOn ? ["agentRuntime.id"] : []),
                ];
          assert.deepEqual(
            paths.map((x) => x.path),
            wanted,
          );
          assert(paths.every((x) => x.disposition === "replaced"));
          assert.deepEqual(await readdir(scratch), []);
          assert.equal(await hash(file), digest);
          const label = wanted
            .map((p) => (p === defPath ? "defaults" : p === mainPath ? "main" : "neutral"))
            .join("+");
          say(
            tag +
              " " +
              temp +
              " rows=" +
              label +
              "; native draft HTTP=204; marker absent; imported=false; scratch empty",
          );
        }
    }
  } finally {
    try {
      assert.deepEqual(await inventory(), before);
      say("inventories unchanged");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}
main().catch(() => {
  console.log("CLI live " + mode + ": failed stage=" + stage);
  process.exitCode = 1;
});
