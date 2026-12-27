// Only the target container uses this transport. The stock verifier runs first,
// unchanged; no key, OCC URL, network or writable handoff mount is supplied.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
try {
  const out = execFileSync(process.execPath, ["/fixture/fixture.mjs", "verify"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const receipt = JSON.parse(out);
  if (
    receipt.archiveVerified !== true ||
    receipt.versionRelation !== "older" ||
    receipt.imported !== false
  )
    throw Error();
  fs.writeFileSync("/tmp/verified.tmp", JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
  fs.renameSync("/tmp/verified.tmp", "/tmp/verified");
  const deadline = Date.now() + 120000;
  while (!fs.existsSync("/tmp/received") && Date.now() < deadline) await delay(200);
  if (!fs.existsSync("/tmp/received")) throw Error();
} catch {
  process.stderr.write("Older archive: verification or handoff failed\n");
  process.exitCode = 1;
}
