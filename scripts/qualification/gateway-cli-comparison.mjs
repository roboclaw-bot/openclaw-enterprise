// Fork-only stock-backup and unsaved-draft comparison. Never print CLI streams.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
let stage = "scope";
async function main() {
  const e = process.env;
  assert.equal(e.GITHUB_REPOSITORY, "roboclaw-bot/openclaw-enterprise");
  assert.equal(e.GITHUB_REF, "refs/heads/validation/gateway-import-check");
  assert.equal(e.GITHUB_EVENT_NAME, "push");
  assert.equal(e.GITHUB_ACTOR, "roboclaw-bot");
  assert.equal(e.RUNNER_ENVIRONMENT, "github-hosted");
  assert.equal(e.OCC_URL, "http://127.0.0.1:3000");
  assert.equal(
    e.OCC_SERVICE_KEY_FILE,
    join(e.RUNNER_TEMP, "disposable-state", "initial-admin-service-key.json"),
  );
  const root = join(e.RUNNER_TEMP, "private-comparison");
  const marker = (await readFile(join(root, "marker"), "utf8")).trim();
  assert.ok(marker.length >= 20);
  const archive = join(root, "full.tar.gz");
  const cfg = join(root, "config-only.tar.gz");
  const broken = join(root, "damaged.tar.gz");
  const overridden = join(root, "main-preferences.tar.gz");
  const env = { PATH: e.PATH, HOME: join(root, "home"), OPENCLAW_HOME: join(root, "home") };
  const options = { cwd: env.HOME, timeout: 120000, maxBuffer: 2 * 1024 * 1024 };
  const core = (...args) => exec("openclaw", args, { ...options, env });
  const cli = (label, url, args) =>
    exec(join(e.RUNNER_TEMP, label + "-occ"), args, {
      ...options,
      env: {
        ...env,
        OCC_NAMESPACE: e.OCC_NAMESPACE,
        OCC_URL: url,
        OCC_SERVICE_KEY_FILE: e.OCC_SERVICE_KEY_FILE,
      },
    });
  const run = (label, args) => cli(label, e.OCC_URL, args);
  const inventory = () =>
    Promise.all(
      ["agent", "credential-source"].map(async (kind) => {
        const rows = JSON.parse((await run("after3", [kind, "list", "-o", "json"])).stdout);
        assert.ok(Array.isArray(rows) && rows.every((x) => typeof x.id === "string"));
        return rows.map((x) => x.id).sort();
      }),
    );
  const noPrivate = (s, file) => {
    for (const x of [marker, "IMPORT_MARKER", root, file?.split("/").pop()].filter(Boolean))
      assert.ok(!s.includes(x));
  };
  stage = "inventory-before";
  const before = await inventory();
  try {
    if (process.argv[2] === "archives") {
      const check = (tag, file) =>
        run(tag, ["agent", "import", "--check", "--archive", file, "-o", "json"]);
      const valid = JSON.parse((await core("backup", "verify", archive, "--json")).stdout);
      const configValid = JSON.parse((await core("backup", "verify", cfg, "--json")).stdout);
      assert.equal(valid.ok, true);
      assert.equal(configValid.ok, true);
      assert.equal(valid.sqliteInventoryVerified, true);
      console.log(
        "Stock full and config-only backups both passed OpenClaw integrity verification.",
      );
      for (const tag of ["before3", "after3", "combined"]) {
        stage = tag + "-full";
        const full = await check(tag, archive);
        const doc = JSON.parse(full.stdout);
        assert.equal(full.stderr, "");
        noPrivate(full.stdout, archive);
        assert.equal(doc.archiveVerified, true);
        assert.equal(doc.imported, false);
        assert.equal(doc.dedicatedOpenClaw, true);
        assert.equal(doc.versionMatch, "unchecked");
        assert.equal(doc.backupRuntimeVersion, valid.runtimeVersion);
        console.log(tag + ": full backup eligibility PASS");
        stage = tag + "-config-only";
        let accepted, rejection;
        try {
          accepted = await check(tag, cfg);
        } catch (err) {
          rejection = err;
        }
        if (rejection) {
          assert.ok(Number.isInteger(rejection.code) && rejection.code !== 0);
          assert.equal(rejection.stdout, "");
          noPrivate(rejection.stderr, cfg);
          assert.match(rejection.stderr, /full OpenClaw backup/u);
          console.log(
            tag +
              ": config-only must be refused: PASS; remedy present, stdout empty, filename absent",
          );
        } else {
          assert.equal(accepted.stderr, "");
          noPrivate(accepted.stdout, cfg);
          assert.equal(JSON.parse(accepted.stdout).archiveVerified, true);
          console.log(tag + ": config-only must be refused: FAIL; CLI exit 0");
          assert.fail("config-only capture is not eligible");
        }
      }
      stage = "damaged-backup";
      await writeFile(broken, (await readFile(archive)).subarray(0, 32), {
        mode: 0o600,
        flag: "wx",
      });
      const emptyPath = join(root, "empty-path");
      await mkdir(emptyPath, { mode: 0o700 });
      for (const tag of ["before3", "after3", "before5", "combined"]) {
        stage = tag + "-damaged-normal";
        await assert.rejects(check(tag, broken), (err) => {
          assert.equal(err.stdout, "");
          noPrivate(err.stderr, broken);
          assert.match(err.stderr, /OpenClaw could not verify the backup/u);
          return true;
        });
        stage = tag + "-rejection-order";
        await assert.rejects(
          exec(
            join(e.RUNNER_TEMP, tag + "-occ"),
            ["agent", "import", "--check", "--archive", broken, "-o", "json"],
            {
              ...options,
              env: {
                ...env,
                PATH: emptyPath,
                OCC_NAMESPACE: e.OCC_NAMESPACE,
                OCC_URL: e.OCC_URL,
                OCC_SERVICE_KEY_FILE: e.OCC_SERVICE_KEY_FILE,
              },
            },
          ),
          (err) => {
            assert.equal(err.stdout, "");
            noPrivate(err.stderr, broken);
            const old = tag === "before3" || tag === "before5";
            assert.match(
              err.stderr,
              old ? /install the OpenClaw CLI/u : /local archive check failed/u,
            );
            console.log(
              tag +
                ": damaged stock archive refused; " +
                (old ? "looked for verifier first" : "local check preceded verifier lookup"),
            );
            return true;
          },
        );
      }
    } else {
      assert.equal(process.argv[2], "settings");
      // A standalone Gateway supports an explicitly authored JSON config. Keep the
      // real baseline state, but never open or replace its generated configuration.
      stage = "author-settings-config";
      const sourceDir = join(root, "authored");
      await mkdir(sourceDir, { mode: 0o700 });
      const config = join(sourceDir, "openclaw.json");
      const defaultModel = "openai/gpt-5.1";
      const mainModel = { fallbacks: ["openai/gpt-5.2"] };
      await writeFile(
        config,
        JSON.stringify({
          agents: {
            defaults: { verboseDefault: "full", model: defaultModel },
            entries: { main: { verboseDefault: "off", model: mainModel } },
          },
          gateway: { mode: "local", bind: "loopback" },
          env: { vars: { IMPORT_MARKER: marker } },
        }),
        { mode: 0o600, flag: "wx" },
      );
      const authored = (...args) =>
        exec("openclaw", args, {
          ...options,
          env: { ...env, OPENCLAW_CONFIG_PATH: config },
        });
      stage = "validate-authored-config";
      assert.equal(JSON.parse((await authored("config", "file", "--json")).stdout).path, config);
      await authored("config", "validate");
      stage = "readback-authored-settings";
      const setting = async (name) =>
        JSON.parse((await authored("config", "get", name, "--json")).stdout);
      assert.equal(await setting("agents.defaults.verboseDefault"), "full");
      assert.equal(await setting("agents.defaults.model"), defaultModel);
      assert.equal(await setting("agents.entries.main.verboseDefault"), "off");
      assert.deepEqual(await setting("agents.entries.main.model"), mainModel);
      console.log(
        "Standalone schema and readback verified the main override and nonempty fallback",
      );
      stage = "create-main-backup";
      await authored("backup", "create", "--verify", "--output", overridden);
      const receipt = JSON.parse((await authored("backup", "verify", overridden, "--json")).stdout);
      assert.equal(receipt.ok, true);
      assert.equal(receipt.sqliteInventoryVerified, true);
      assert.equal(receipt.symlinkCount, 0);
      const { observeGatewayDraft, resetObservation, installationReadAttempted } = await import(
        pathToFileURL(join(e.RUNNER_TEMP, "pinned-observer.mjs")).href
      );
      const preview = (tag, url, ...extra) =>
        cli(tag, url, [
          "agent",
          "import",
          "--preview-settings",
          "--archive",
          overridden,
          "--name",
          "migration-preview",
          "--model",
          "openai/gpt-5.1",
          ...extra,
          "-o",
          "json",
        ]);
      for (const tag of ["before4", "after4", "combined"]) {
        resetObservation();
        stage = tag + "-preview";
        let reply;
        let expectedOff;
        try {
          await observeGatewayDraft(3000, e.OCC_NAMESPACE, marker, "off", async (url) => {
            reply = await preview(tag, url);
            return reply;
          });
          expectedOff = true;
        } catch (err) {
          if (tag !== "before4" || reply || !installationReadAttempted()) throw err;
          console.log(
            "before4: attempted Installation read; Namespace-only observer refused the route, no validation claimed",
          );
          continue;
        }
        assert.equal(installationReadAttempted(), false);
        assert.equal(expectedOff, true);
        assert.equal(reply.stderr, "");
        noPrivate(reply.stdout, overridden);
        const d = JSON.parse(reply.stdout);
        assert.equal(d.draftValidated, true);
        assert.equal(d.imported, false);
        // Both pinned clients reject anything other than an empty HTTP 204.
        console.log(
          tag +
            ": validator HTTP 204; submitted effective draft expectation " +
            (expectedOff ? "PASS" : "FAIL"),
        );
        const m = new Map(d.settings.map(({ path, disposition }) => [path, disposition]));
        const fullMatch =
          m.get("agents.entries.main.verboseDefault") === "kept" &&
          m.get("agents.defaults.verboseDefault") === "replaced" &&
          m.get("agents.defaults.model") === "kept" &&
          m.get("agents.entries.main.model.fallbacks") === "omitted";
        console.log(
          tag + ": four effective main/default dispositions " + (fullMatch ? "PASS" : "FAIL"),
        );
        if (tag !== "before4") {
          assert.ok(expectedOff && fullMatch);
          assert.equal(d.sourceAccessChecked, false);
          assert.equal(Object.hasOwn(d, "sourceChecked"), false);
          console.log(
            tag +
              ": exact Namespace/agent-capabilities/validate route; main verbosity kept (off submitted); default verbosity replaced; default model kept; main fallbacks omitted; sourceAccessChecked=false",
          );
        }
      }
      stage = "unavailable-source";
      await assert.rejects(
        preview("after4", e.OCC_URL, "--source-id", "cs_" + randomUUID()),
        (err) => {
          assert.equal(err.stdout, "");
          noPrivate(err.stderr, overridden);
          assert.match(err.stderr, /requires a ready TokenService Source/u);
          assert.match(err.stderr, /HTTP 404/u);
          return true;
        },
      );
      console.log("after4: missing Source returned HTTP 404 with remedy; no marker or filename");
    }
  } finally {
    const last = stage;
    stage = "inventory-after";
    assert.deepEqual(await inventory(), before);
    console.log("Agent and Source inventories unchanged.");
    stage = last;
  }
}
try {
  await main();
} catch (err) {
  const code =
    Number.isSafeInteger(err?.code) && err.code > 0 && err.code < 256 ? err.code : "unreported";
  console.error("Comparison failed: stage=" + stage + " exit=" + code);
  process.exitCode = 1;
}
