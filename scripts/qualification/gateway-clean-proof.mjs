// Calls only the pinned ordinary CLI helpers on this job's disposable stack.
// Never relay test errors, command arguments, stdout or stderr.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
const exec = promisify(execFile);
const [proof, side] = process.argv.slice(2);
let stage = "scope",
  category = "unclassified";
async function main() {
  const e = process.env,
    tmp = e.RUNNER_TEMP;
  assert.equal(e.GITHUB_REPOSITORY, "roboclaw-bot/openclaw-enterprise");
  assert.equal(e.GITHUB_REF, "refs/heads/validation/gateway-import-check");
  assert.equal(e.GITHUB_EVENT_NAME, "push");
  assert.equal(e.GITHUB_ACTOR, "roboclaw-bot");
  assert.equal(e.RUNNER_ENVIRONMENT, "github-hosted");
  assert.ok(["source", "workspace"].includes(proof) && ["before", "after"].includes(side));
  const url = "http://127.0.0.1:3000",
    keyPath = join(tmp, "disposable-state", "initial-admin-service-key.json");
  assert.equal(e.OCC_URL, url);
  assert.equal(e.OCC_SERVICE_KEY_FILE, keyPath);
  const base = join(tmp, "clean-check"),
    verifierPath = join(base, "bin") + ":" + e.PATH;
  const root = await realpath(await mkdtemp(join(base, proof + "-" + side + "-")));
  assert.deepEqual(await readdir(root), []);
  const archive = join(base, "stock-full.tar.gz"),
    namespaceId = e.OCC_NAMESPACE;
  const repository = join(tmp, "tree-workspace");
  const tag =
    proof === "source"
      ? side === "before"
        ? "reference"
        : "source"
      : side === "before"
        ? "source"
        : "workspace";
  const occ = join(tmp, tag + "-occ");
  const env = {
    PATH: verifierPath,
    OCC_URL: url,
    OCC_NAMESPACE: namespaceId,
    OCC_SERVICE_KEY_FILE: keyPath,
  };
  const inventory = () =>
    Promise.all(
      ["agent", "credential-source"].map(async (k) => {
        const { stdout } = await exec(join(tmp, "source-occ"), [k, "list", "-o", "json"], {
          cwd: root,
          env,
          timeout: 30000,
        });
        const rows = JSON.parse(stdout);
        assert.ok(Array.isArray(rows) && rows.every((r) => typeof r.id === "string"));
        return rows.map((r) => r.id).sort();
      }),
    );
  stage = "inventory-before";
  const before = await inventory();
  try {
    if (proof === "source") {
      stage = side === "before" ? "prior-sigterm" : "authorized-source";
      const mod = await import(
        pathToFileURL(join(tmp, "tree-source/tests/helpers/gateway-import-source.mjs")).href
      );
      const args = { occ, root, archive, namespaceId, url, keyPath, verifierPath };
      if (side === "before") {
        let observed = false;
        try {
          await mod.verifyGatewayImportSource(args);
        } catch (err) {
          if (
            err?.message !== "Idle SIGTERM did not release the hidden prompt within three seconds"
          )
            throw err;
          observed = true;
        }
        assert.equal(observed, true);
        assert.deepEqual(await readdir(root), []);
        console.log(
          "Source before: idle SIGTERM restoration FAIL; hidden prompt still blocked after three seconds; no receipt.",
        );
      } else {
        await mod.verifyGatewayImportSource(args);
        console.log(
          "Source after: idle SIGTERM PASS; terminal restored; no echo or cancellation receipt.",
        );
        console.log(
          "Source after: grant-free preflight denied before prompt; authorized registration, receipt and replay refusal, Source access-checked draft, preset refusal and cleanup PASS.",
        );
      }
    } else {
      stage = "extract-reviewed-function";
      const pinned = await readFile(
        join(repository, "tests/integration/dev-up-openshell-k3d-real.test.mjs"),
        "utf8",
      );
      const a = pinned.indexOf("async function verifyGatewayWorkspace("),
        b = pinned.indexOf("\n}\n", a);
      assert.ok(a >= 0 && b > a);
      const fn = pinned.slice(a, b + 2);
      assert.equal(
        createHash("sha256").update(fn).digest("hex"),
        "1250976e535915c2a8e757ec850bcd345c4572b55fc20d249534f4e0f6e05566",
      );
      const modulePath = join(base, "workspace-function-" + side + ".mjs");
      await writeFile(
        modulePath,
        'import assert from "node:assert/strict";\nimport {createHash,randomUUID} from "node:crypto";\nimport {mkdir,mkdtemp,writeFile} from "node:fs/promises";\nimport {join} from "node:path";\nexport function bind({occ,repository,execute}) {\n' +
          fn +
          "\nreturn verifyGatewayWorkspace;\n}\n",
        { mode: 0o600, flag: "wx" },
      );
      const { bind } = await import(pathToFileURL(modulePath).href);
      let missingFlagError, ordinaryArchive;
      const execute = async (file, args, options) => {
        const flags = args.slice(0, 3);
        if (file === "openclaw" && flags[0] === "setup") stage = "setup";
        else if (file === "openclaw" && flags[0] === "backup") stage = "full-archive";
        else if (file === "openclaw" && flags[0] === "config") stage = "custom-layout-config";
        else if (file === occ && flags[2] === "--review-workspace") {
          const f = args[args.indexOf("--archive") + 1];
          if (f === join(root, "review.tar.gz")) {
            ordinaryArchive = f;
            stage = args.at(-1) === "table" ? "table-omissions" : "classification-and-omissions";
          } else if (f === join(root, "collision.tar.gz")) stage = "collision";
          else if (f === join(root, "custom.tar.gz")) stage = "custom-layout";
          else throw Error("unexpected fixture input");
        } else throw Error("unexpected fixture invocation");
        try {
          return await exec(file, args, options);
        } catch (err) {
          const msg = typeof err?.stderr === "string" ? err.stderr : "";
          if (
            file === occ &&
            stage === "classification-and-omissions" &&
            err.stdout === "" &&
            /unknown flag: --review-workspace/u.test(msg)
          )
            missingFlagError = err;
          for (const [needle, label] of [
            ["workspace review requires one default main Agent", "default-layout-refusal"],
            ["unsupported, duplicate or conflicting archive paths", "archive-path-or-type-refusal"],
            ["requires the backup to end at the tar terminator", "tar-terminator-refusal"],
            ["lacks the declared configuration or manifest", "manifest-config-refusal"],
            ["cannot scan the backup archive", "archive-scan-refusal"],
            ["limits", "limit-refusal"],
          ]) {
            if (msg.includes(needle)) {
              category = label;
              break;
            }
          }
          throw err;
        }
      };
      const review = bind({ occ, repository, execute });
      try {
        await review({ root, verifierPath, namespaceId, url, keyPath, inventory });
        assert.equal(side, "after");
        console.log(
          "Workspace after: nested document and inactive bootstrap classification, private omissions, text/table review, collision and custom-layout refusal PASS; imported=false.",
        );
      } catch (err) {
        if (side === "before" && missingFlagError !== undefined && err === missingFlagError) {
          console.log("Workspace before: unknown flag --review-workspace; stdout empty.");
        } else {
          if (side === "after" && ordinaryArchive && stage === "classification-and-omissions") {
            // An optional shape diagnostic only. Read the bounded manifest of
            // the ordinary archive that this very fixture created, never payloads.
            try {
              const { stdout } = await exec(
                "python3",
                [
                  "-I",
                  "-c",
                  `import json,sys,tarfile
with tarfile.open(sys.argv[1],"r:gz") as t:
 for i,m in enumerate(t):
  if i>=16384: break
  if m.isfile() and m.name.count("/")==1 and m.name.endswith("/manifest.json") and 0<m.size<=1048576:
   d=json.load(t.extractfile(m)); p=d.get("paths",{}); o=d.get("options",{}); sk=d.get("skipped",[]); st=p.get("stateDir")
   print(json.dumps([d.get("schemaVersion")==1,o.get("onlyConfig") is False,o.get("includeWorkspace") is True,p.get("configSourcePath")==p.get("configPath"),isinstance(st,str) and p.get("workspaceDirs")==[st+"/workspace"],len(d.get("assets",[]))==1,any(x.get("kind")=="workspace" and x.get("reason")=="covered" for x in sk)]))
   break`,
                  ordinaryArchive,
                ],
                { env: { PATH: verifierPath }, timeout: 10000, maxBuffer: 1024 },
              );
              const v = JSON.parse(stdout);
              assert.ok(
                Array.isArray(v) && v.length === 7 && v.every((x) => typeof x === "boolean"),
              );
              console.log(
                "Workspace manifest shape: " +
                  [
                    "schema1",
                    "full",
                    "includesWorkspace",
                    "configPathsEqual",
                    "singleDefaultWorkspace",
                    "singleAsset",
                    "workspaceCovered",
                  ]
                    .map((k, i) => k + "=" + v[i])
                    .join(" "),
              );
            } catch {}
          }
          throw err;
        }
      }
    }
  } finally {
    const previous = stage;
    stage = "inventory-after";
    assert.deepEqual(await inventory(), before);
    console.log(
      (proof === "source" ? "Source" : "Workspace") +
        " " +
        side +
        ": Agent and Source inventories unchanged.",
    );
    stage = previous;
  }
}
try {
  await main();
} catch (error) {
  const line = String(error?.stack ?? "").match(
    /^\s*at [^\n]*(?:gateway-import-source|workspace-function-(?:after|before))\.mjs:(\d{1,4}):\d+\)?$/m,
  )?.[1];
  const typed =
    category !== "unclassified"
      ? category
      : error?.code === "ERR_ASSERTION"
        ? "assertion"
        : "execution";
  console.error(
    "Fixture failed: stage=" +
      stage +
      " category=" +
      typed +
      " helperLine=" +
      (line || "unavailable"),
  );
  process.exitCode = 1;
}
