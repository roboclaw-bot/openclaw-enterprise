import { fileURLToPath } from "node:url";
export const reporter = fileURLToPath(new URL("./events.mjs", import.meta.url));
const classes =
  "configured-owner-role-in-use|wait-outage-timeout|namespace-setup-timeout|test-timeout|idle-pool-error|unexpected-disconnect|closed-client|pending-promise|other-wait-timeout|aborted|client-reuse|transaction|module-setup|assertion|test-failure|unknown";
const typ =
  "testCodeFailure|testTimeoutFailure|testAborted|cancelledByParent|uncaughtException|unhandledRejection|hookFailed|subtestsFailed|testPromiseFailure|testCodeTimeout|unknown";
const files =
  "postgres-agent-provisioning-member\\.test\\.ts|postgres-agent-provisioning-fixture\\.ts|postgres-agent-provisioning-setup\\.ts|wait-for\\.ts|worker\\.ts|postgres-work-queue\\.ts|native-iam\\.ts|postgres-native-iam\\.ts|iam-policy-operations\\.ts|development-postgres\\.ts|postgres\\.ts";
const safe = new RegExp(
  "^(?:case=(?:denial|outage|other) (?:result=(?:pass|fail|skip|todo)|event=(?:enqueue|start)|duration=(?:lt1s|lt10s|lt30s|lt60s|ge60s|unknown)|error-kind=(?:TypeError|RangeError|AssertionError|AggregateError)|failure-type=(?:" +
    typ +
    ")|error-class=(?:" +
    classes +
    ")|frame=(?:" +
    files +
    "):[1-9][0-9]{0,5}|expected-actual=(?:exact-baseline-row|not-matched))|stream-class=(?:" +
    classes +
    ")|summary=(?:(?:[0-9]{1,2}|unknown),){6}(?:[0-9]{1,2}|unknown))$",
);
export function observe(r, side, print) {
  const exit =
    !r.error && !r.signal && Number.isInteger(r.status) && r.status >= 0 && r.status <= 255
      ? r.status
      : "none";
  print(
    "process-exit=" +
      exit +
      " completion=" +
      (r.error?.code === "ETIMEDOUT"
        ? "timeout"
        : r.signal
          ? "signal"
          : r.error
            ? "spawn-error"
            : "exit"),
  );
  const all = String(r.stderr ?? "")
    .split(/\r?\n/)
    .filter((l) => l.startsWith("iam-event "))
    .map((l) => l.slice(10))
    .filter((l) => safe.test(l));
  for (const l of new Set(all)) print(l);
  const old = side === "before";
  const results = all.filter((l) => l.includes(" result="));
  const expectedResults = [
    "case=denial result=pass",
    "case=outage result=" + (old ? "fail" : "pass"),
  ];
  const counts = "summary=" + (old ? "2,1,1,0,0,0,0" : "2,2,0,0,0,0,0");
  const summaries = all.filter((l) => l.startsWith("summary="));
  const sumOK = summaries.length === 1 && summaries[0] === counts;
  // Native TAP's entire test count and status list remains an independent cross-check.
  const exact =
    exit === Number(old) &&
    results.length === 2 &&
    expectedResults.every((v, i) => results[i] === v) &&
    sumOK &&
    (!old ||
      (all.includes("case=outage expected-actual=exact-baseline-row") &&
        all.includes("case=outage frame=postgres-agent-provisioning-member.test.ts:585")));
  for (const name of ["denial", "outage"])
    if (!results.some((x) => x.startsWith("case=" + name + " ")))
      print("case=" + name + " result=not-reported");
  if (!summaries.length) print("summary=not-reported");
  return exact;
}
const codes = [
  "GATEWAY_VERSION_DISPATCH_AUTHORIZATION",
  "GATEWAY_VERSION_CREATE_AUTHORIZATION",
  "GATEWAY_VERSION_SETTLEMENT_AUTHORIZATION",
  "GATEWAY_VERSION_DEPENDENCY_UNAVAILABLE",
  "GATEWAY_VERSION_MEASUREMENT_FAILED",
  "GATEWAY_VERSION_COMPUTE_PREFLIGHT",
  "GATEWAY_VERSION_CHECKED",
  "GATEWAY_VERSION_DRIVER_UNAVAILABLE",
  "GATEWAY_VERSION_CLEANUP_PENDING",
  "GATEWAY_VERSION_NOT_DISPATCHED",
  "GATEWAY_VERSION_UNSUPPORTED",
];
const states = ["queued", "claimed", "failed_permanent", "succeeded"];
const bounded = (n) => (Number.isSafeInteger(n) && n >= 0 && n <= 99 ? n : "out-of-range");
const bit = (x) => (x === null ? "none" : x === true ? "true" : x === false ? "false" : "unknown");
export async function readback(app, side, print) {
  // The existing restricted client has already verified its disposable database, role and server UID.
  // No names, IDs, error details, IAM policy bodies, package values or receipt material leave PostgreSQL.
  const q = await app.query(
    `WITH ns AS (SELECT id FROM occ.namespaces WHERE name ~ '^version-outage-[0-9a-f]{8}$'),
    w AS (SELECT work.* FROM occ.controller_work work JOIN ns ON ns.id=work.namespace_id WHERE work_kind='gateway_version')
    SELECT (SELECT count(*)::int FROM ns) AS namespaces,count(*)::int AS rows,
    (SELECT count(*)::int FROM occ.audit_events a JOIN ns ON ns.id=a.namespace_id
      WHERE a.kind='authorization_denial' AND a.action='openclaw.agents.import_version.create') AS denials,
    CASE WHEN count(*)<>1 THEN 'none' WHEN max(state)=ANY($1::text[]) THEN max(state) ELSE 'other' END AS state,
    CASE WHEN count(*)<>1 OR max(reason_code) IS NULL THEN 'none' WHEN max(reason_code)=ANY($2::text[]) THEN max(reason_code) ELSE 'other' END AS reason,
    CASE WHEN count(*)=1 THEN max(attempt_count) END AS attempts,
    bool_or(gateway_version_started) AS dispatched, bool_or(gateway_creation_resolved) AS resolved,
    bool_or(gateway_creation_receipt IS NOT NULL) AS receipt, bool_or(gateway_package_version IS NOT NULL) AS measured
    FROM w`,
    [states, codes],
  );
  if (q.rows.length !== 1) throw Error();
  const x = q.rows[0],
    state = [...states, "none", "other"].includes(x.state) ? x.state : "unknown",
    reason = [...codes, "none", "other"].includes(x.reason) ? x.reason : "unknown";
  print(
    "readback namespaces=" +
      bounded(x.namespaces) +
      " rows=" +
      bounded(x.rows) +
      " denials=" +
      bounded(x.denials) +
      " attempts=" +
      (x.attempts === null ? "none" : bounded(x.attempts)),
  );
  print("readback state=" + state + " reason=" + reason);
  print(
    "readback dispatched=" +
      bit(x.dispatched) +
      " resolved=" +
      bit(x.resolved) +
      " receipt=" +
      bit(x.receipt) +
      " measured=" +
      bit(x.measured),
  );
  return (
    x.namespaces === 1 &&
    x.rows === 1 &&
    x.denials === 0 &&
    x.attempts === 1 &&
    state === "failed_permanent" &&
    reason === (side === "before" ? codes[0] : codes[3]) &&
    [x.dispatched, x.resolved, x.receipt, x.measured].every((v) => v === false)
  );
}
