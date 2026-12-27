import { isDeepStrictEqual } from "node:util";

// These are observer labels only. Never forward stdout, messages, causes, stack strings or row data.
const names = new Map([
  ["a queued Gateway version check audits the exact Namespace create denial", "denial"],
  [
    "a queued Gateway version check reports an unavailable IAM read without auditing a denial",
    "outage",
  ],
]);
const sites = [
  "postgres-agent-provisioning-member.test.ts",
  "postgres-agent-provisioning-fixture.ts",
  "postgres-agent-provisioning-setup.ts",
  "wait-for.ts",
  "worker.ts",
  "postgres-work-queue.ts",
  "native-iam.ts",
  "postgres-native-iam.ts",
  "iam-policy-operations.ts",
  "development-postgres.ts",
  "postgres.ts",
];
const types = new Set([
  "testCodeFailure",
  "testTimeoutFailure",
  "testAborted",
  "cancelledByParent",
  "uncaughtException",
  "unhandledRejection",
  "hookFailed",
  "subtestsFailed",
  "testPromiseFailure",
  "testCodeTimeout",
]);
const count = (n) => (Number.isSafeInteger(n) && n >= 0 && n <= 99 ? n : "unknown");
const terminal = (reason_code) => ({
  state: "failed_permanent",
  reason_code,
  attempt_count: 1,
  gateway_version_started: false,
  gateway_creation_resolved: false,
  gateway_creation_receipt: null,
  gateway_package_version: null,
});
const typesafeEqual = (obj, expected) =>
  obj !== null && typeof obj === "object" && isDeepStrictEqual({ ...obj }, expected);
function classify(msg, code) {
  // Same role/binding pattern asserted in the stock default-users startup test.
  if (/role_config_owner[^\r\n]{0,512}binding_owner_/u.test(msg))
    return "configured-owner-role-in-use";
  if (msg.includes("Timed out waiting for the queued Gateway version IAM read to fail."))
    return "wait-outage-timeout";
  if (/Timed out waiting for Namespace .* to become ready/.test(msg))
    return "namespace-setup-timeout";
  if (/test timed out after|test timeout|did not finish before its parent/i.test(msg))
    return "test-timeout";
  if (
    /idle.*(?:pool|client)|pool.*idle.*error|emitted 'error' event on .*pool|unhandled 'error' event/i.test(
      msg,
    )
  )
    return "idle-pool-error";
  if (/promise resolution is still pending|event loop has already resolved/i.test(msg))
    return "pending-promise";
  if (/test.+aborted|cancelled by parent/i.test(msg)) return "aborted";
  if (/timed out waiting for/i.test(msg)) return "other-wait-timeout";
  if (/already been connected|cannot reuse a client/i.test(msg)) return "client-reuse";
  if (/connection terminated unexpectedly/i.test(msg)) return "unexpected-disconnect";
  if (
    /client (?:was|is|has been) closed|connection (?:is )?(?:closed|terminated)|client.*(?:not queryable|already been released)|cannot use a pool after calling end/i.test(
      msg,
    )
  )
    return "closed-client";
  if (
    /current transaction is aborted|no transaction is active|rollback failed|transaction.*rollback failed/i.test(
      msg,
    ) ||
    code === "25P02"
  )
    return "transaction";
  if (/Cannot find package|Cannot find module/.test(msg)) return "module-setup";
  if (code === "ERR_ASSERTION") return "assertion";
  if (/test failed via walk|test failed|exit code/.test(msg)) return "test-failure";
  return "unknown";
}
export default async function* events(source) {
  for await (const { type, data: d } of source) {
    if (!d) continue;
    if (type === "test:summary" && !d.file) {
      const c = d.counts ?? {};
      yield "iam-event summary=" +
        [c.tests, c.passed, c.failed, c.skipped, c.cancelled, c.todo, c.suites]
          .map(count)
          .join(",") +
        "\n";
    }
    if (type === "test:stderr" || type === "test:stdout" || type === "test:diagnostic") {
      const cls = classify(String(d.message ?? ""), "");
      if (!["unknown", "test-failure"].includes(cls)) yield "iam-event stream-class=" + cls + "\n";
      continue;
    }
    const name = names.get(d.name) ?? "other";
    if ((type === "test:start" || type === "test:enqueue") && name !== "other") {
      yield "iam-event case=" +
        name +
        " event=" +
        (type === "test:start" ? "start" : "enqueue") +
        "\n";
      continue;
    }
    if (type !== "test:fail" && type !== "test:pass") continue;
    const result = d.skip ? "skip" : d.todo ? "todo" : type === "test:pass" ? "pass" : "fail";
    yield "iam-event case=" + name + " result=" + result + "\n";
    if (type !== "test:fail") continue;
    const outer = d.details?.error;
    const ms = d.details?.duration_ms;
    yield "iam-event case=" +
      name +
      " duration=" +
      (!Number.isFinite(ms)
        ? "unknown"
        : ms < 1000
          ? "lt1s"
          : ms < 10000
            ? "lt10s"
            : ms < 30000
              ? "lt30s"
              : ms < 59900
                ? "lt60s"
                : "ge60s") +
      "\n";
    yield "iam-event case=" +
      name +
      " failure-type=" +
      (types.has(outer?.failureType) ? outer.failureType : "unknown") +
      "\n";
    const frames = new Set(),
      classes = new Set();
    let exact = false;
    const queue = [outer],
      visited = new Set();
    for (let i = 0; queue.length && i < 12; i++) {
      const err = queue.shift();
      if (!err || visited.has(err)) continue;
      visited.add(err);
      if (err.cause) queue.push(err.cause);
      if (Array.isArray(err.errors)) queue.push(...err.errors.slice(0, 4));
      if (["TypeError", "RangeError", "AssertionError", "AggregateError"].includes(err.name))
        yield "iam-event case=" + name + " error-kind=" + err.name + "\n";
      classes.add(classify(String(err.message ?? ""), err.code));
      if (
        err.code === "ERR_ASSERTION" &&
        err.operator === "deepStrictEqual" &&
        typesafeEqual(err.expected, terminal("GATEWAY_VERSION_DEPENDENCY_UNAVAILABLE")) &&
        typesafeEqual(err.actual, terminal("GATEWAY_VERSION_DISPATCH_AUTHORIZATION"))
      )
        exact = true;
      for (const frame of String(err.stack ?? "")
        .split("\n")
        .slice(1, 36)) {
        if (!/^\s*at /.test(frame)) continue;
        for (const site of sites) {
          const escaped = site.replaceAll(".", "\\.");
          const m = new RegExp("/" + escaped + ":([1-9][0-9]{0,5}):[0-9]+(?:\\)|$)").exec(frame);
          if (m) frames.add(site + ":" + m[1]);
        }
      }
    }
    for (const cls of classes) yield "iam-event case=" + name + " error-class=" + cls + "\n";
    for (const frame of frames) yield "iam-event case=" + name + " frame=" + frame + "\n";
    if (name === "outage")
      yield "iam-event case=outage expected-actual=" +
        (exact ? "exact-baseline-row" : "not-matched") +
        "\n";
  }
}
