import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Only stack frames in the exact pinned helper are meaningful. Never log a
// frame, exception message, command, response body, identity or file path.
const lines = new Set([
  38, 39, 52, 53, 54, 66, 67, 68, 69, 70, 71, 72, 73, 75, 77, 79, 80, 85, 86, 90, 91, 93, 96, 98,
  104, 107, 108, 110, 111, 115, 116, 121, 122, 125, 136, 137, 139, 148, 150, 152, 153, 155, 157,
  158,
]);
const http = new Set([
  200, 201, 202, 204, 301, 302, 307, 308, 400, 401, 403, 404, 405, 409, 410, 413, 422, 429, 500,
  502, 503, 504,
]);
const structuredCodes = new Map([
  ["UNAUTHENTICATED", "service-authentication"],
  ["UNAUTHORIZED", "service-authentication"],
  ["FORBIDDEN", "service-authorization"],
  ["NOT_FOUND", "not-found"],
  ["CONFLICT", "conflict"],
  ["INVALID_REQUEST", "request-parse"],
  ["VALIDATION_FAILED", "request-parse"],
  ["DEPENDENCY_UNAVAILABLE", "service-dependency"],
]);
const cli = [
  ["request-announced", /^Version check request: req_[a-f0-9-]+\. To recover a lost reply,/m],
  ["request-id-validation", /--version-request-id must be an OCC request ID/],
  ["destination-not-explicit", /select the version-check destination explicitly/],
  ["worker-terminal-refusal", /the worker could not verify the target Gateway package/],
  ["unknown-or-expired", /OCC returned an invalid or expired Gateway version check/],
  ["unknown-check-status", /OCC returned an unknown Gateway version check status/],
  ["invalid-package-comparison", /OCC returned an invalid Gateway package comparison/],
  ["matching-image-remedy", /Select a matching image or upgrade a separate source copy/],
  ["wait-timeout", /version check wait ended|context deadline exceeded/],
  ["service-authentication", /OCC rejected the service key in |invalid, expired or revoked/],
  ["service-authorization", /The exact platform operation was not authorized/],
  [
    "service-key-input",
    /set OCC_SERVICE_KEY_FILE|failed to read service-key file|has no usable data.key|has an empty data.key/,
  ],
  [
    "request-parse",
    /invalid request body|request validation failed|invalid JSON|request body is invalid/i,
  ],
  [
    "invalid-http-response",
    /OCC returned an invalid (?:empty )?response|OCC returned an unexpected response/,
  ],
  ["stock-verifier-unavailable", /install the OpenClaw CLI to verify this backup/],
  [
    "stock-verifier-refused",
    /OpenClaw could not verify the backup|OpenClaw did not return a verified backup report/,
  ],
  [
    "full-archive-required",
    /create a full OpenClaw backup|use a full backup with a verified SQLite inventory/,
  ],
  [
    "archive-path-validation",
    /use a backup with an absolute POSIX configuration path|select a regular backup file/,
  ],
  ["archive-version-unrecognized", /backup has no recognized OpenClaw release version/],
  ["archive-staging", /cannot create private backup staging|cannot stage the complete backup/],
];
// Report an exact known assertion site, never the exception message or stack.
export function assertionLocation(error, helper) {
  if (error?.code !== "ERR_ASSERTION") return null;
  const files = [
    ["shipping-helper", pathToFileURL(helper)],
    ...[
      "cases",
      "worker-evidence",
      "runner",
      "context",
      "runtime-manifest",
      "shipping-diagnostics",
    ].map((n) => [n, new URL("./" + n + ".mjs", import.meta.url)]),
  ];
  try {
    for (const frame of String(error.stack ?? "")
      .slice(-32768)
      .split("\n")) {
      if (!/^\s+at /.test(frame) || frame.length > 1500) continue;
      for (const [tag, url] of files) {
        const at = frame.lastIndexOf(url.href + ":");
        if (at < 0 || !/[ (]$/.test(frame.slice(0, at))) continue;
        const m = /^:(\d{1,4}):(\d{1,4})\)?$/.exec(frame.slice(at + url.href.length));
        if (!m) continue;
        const line = Number(m[1]),
          col = Number(m[2]),
          text = readFileSync(url, "utf8").split("\n")[line - 1];
        if (col > 0 && text && col <= text.length + 1 && /\bassert(?:\.|\()/.test(text))
          return "assertion-site=" + tag + ":" + line + ":" + col;
      }
    }
  } catch {}
  return "assertion-site=not-captured";
}
export function helperDiagnostics(error, helper) {
  const markers = new Set(),
    found = new Set();
  const target = pathToFileURL(helper).href.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, "\\$&");
  const match = new RegExp(
    "^(?:\\s+at\\s+(?:[^\\n()]+?\\s+\\()?|\\s+at\\s+)" + target + ":([0-9]{1,3}):[0-9]+\\)?$",
  );
  for (const line of String(error?.stack ?? "")
    .slice(-16384)
    .split("\n")) {
    const m = match.exec(line);
    if (m && lines.has(+m[1])) found.add(+m[1]);
  }
  for (const n of found) markers.add("helper-line=" + n);
  if (!found.size) markers.add("helper-line=not-captured");
  const status = error?.code;
  if (Number.isInteger(status) && status >= 1 && status <= 255) markers.add("cli-exit=" + status);
  for (const [key, val] of [
    ["ERR_ASSERTION", "assertion"],
    ["ERR_MODULE_NOT_FOUND", "module-not-found"],
    ["ENOENT", "executable-or-file-missing"],
    ["ETIMEDOUT", "timeout"],
    ["ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "output-limit"],
  ])
    if (status === key) markers.add("category=" + val);
  if (error?.name === "SyntaxError") markers.add("category=parse-error");
  if (error?.killed === true && ["SIGTERM", "SIGKILL"].includes(error.signal))
    markers.add("category=child-terminated");
  if ([...found].some((n) => [108, 115, 121, 137, 148, 153].includes(n)) && http.has(error?.actual))
    markers.add("asserted-http=" + error.actual);
  const raw =
    typeof error?.stderr === "string"
      ? error.stderr
      : found.has(85) && error?.operator === "match" && typeof error.actual === "string"
        ? error.actual
        : "";
  const bounded = raw.slice(0, 32768) + "\n" + (raw.length > 32768 ? raw.slice(-32768) : "");
  for (const [category, pattern] of cli)
    if (pattern.test(bounded)) markers.add("category=" + category);
  for (const l of bounded.split("\n")) {
    const m =
      /^(?:Error: )?(?:OCC operation failed \(HTTP (\d{3})\)|OCC returned an (?:invalid|unexpected)(?: empty)? response \(HTTP (\d{3})\)|The configured endpoint or gateway returned HTTP (\d{3}))(?:: ([A-Z_]+):)?/.exec(
        l,
      );
    if (!m) continue;
    const n = Number(m[1] ?? m[2] ?? m[3]);
    if (http.has(n)) markers.add("cli-http=" + n);
    if (structuredCodes.has(m[4])) markers.add("category=" + structuredCodes.get(m[4]));
  }
  if (![...markers].some((x) => x.startsWith("category="))) markers.add("category=unclassified");
  return [...markers];
}

const guarded = "openclaw.dev/version-check";
const reasons = [
  "Completed",
  "Error",
  "OOMKilled",
  "DeadlineExceeded",
  "ContainerCannotRun",
  "StartError",
  "ImagePullBackOff",
  "ErrImagePull",
  "CreateContainerConfigError",
  "CreateContainerError",
  "ContainerCreating",
  "PodInitializing",
  "SchedulingGated",
  "Unschedulable",
  "BackoffLimitExceeded",
  "FailedCreate",
];
export function lifecycle(history, node) {
  assert.ok(Array.isArray(history) && history.length === 2);
  for (const list of history)
    assert.ok(list.every((e) => ["BOOKMARK", "ADDED", "MODIFIED", "DELETED"].includes(e.type)));
  const jobs = history[0].filter((e) => e.type !== "BOOKMARK");
  const podEvents = history[1].filter((e) => e.type !== "BOOKMARK");
  const validJob = (o) =>
    o?.kind === "Job" &&
    /^version-[a-f0-9]{40}$/.test(o.metadata?.name) &&
    o.metadata.labels?.[guarded] === o.metadata.name &&
    typeof o.metadata.uid === "string";
  assert.ok(jobs.every((e) => validJob(e.object)));
  const ids = new Set(jobs.map((e) => e.object.metadata.uid));
  const markers = new Set();
  if (!ids.size) {
    markers.add("job=not-observed");
    markers.add(podEvents.length ? "pod=unattributed" : "pod=not-observed");
    return [...markers];
  }
  if (ids.size !== 1) return ["job=ambiguous", "pod=unattributed"];
  const job = jobs[0].object;
  markers.add(jobs.some((e) => e.type === "ADDED") ? "job=created" : "job=observed");
  for (const e of jobs)
    for (const c of e.object.status?.conditions ?? []) {
      if (c.status === "True" && reasons.includes(c.reason))
        markers.add("reason=" + reasons.find((x) => x === c.reason));
    }
  const pods = podEvents.filter(
    ({ object: p }) =>
      p?.kind === "Pod" &&
      p.metadata.namespace === job.metadata.namespace &&
      p.metadata.labels?.[guarded] === job.metadata.name &&
      p.metadata.ownerReferences?.some(
        (r) => r.controller === true && r.kind === "Job" && r.uid === job.metadata.uid,
      ),
  );
  if (pods.length !== podEvents.length) markers.add("pod=unattributed");
  if (!pods.length) markers.add("pod=not-observed");
  else if (new Set(pods.map((e) => e.object.metadata.uid)).size !== 1) markers.add("pod=ambiguous");
  else {
    markers.add("pod=owned");
    for (const { object: p, type } of pods) {
      if (
        !p.spec.nodeName &&
        p.spec.schedulingGates?.some((g) => g.name === "openclaw.dev/version-isolation")
      )
        markers.add("pod=gated");
      if (p.spec.nodeName === node) markers.add("pod=scheduled");
      else if (p.spec.nodeName) markers.add("pod=unexpected-placement");
      const status = p.status?.containerStatuses?.find((s) => s.name === "measure");
      if (status?.state?.running) markers.add("pod=running");
      const term = status?.state?.terminated;
      if (term) {
        markers.add("pod=terminated");
        if (Number.isInteger(term.exitCode) && term.exitCode >= 0 && term.exitCode <= 255)
          markers.add("exit=" + term.exitCode);
      }
      for (const reason of [
        term?.reason,
        status?.state?.waiting?.reason,
        ...(p.status?.conditions ?? []).map((c) => c.reason),
      ])
        if (reasons.includes(reason)) markers.add("reason=" + reasons.find((r) => r === reason));
      if (type === "DELETED") markers.add("pod=retired");
    }
  }
  if (jobs.some((e) => e.type === "DELETED")) markers.add("job=retired");
  return [...markers];
}
