import { spawn } from "node:child_process";
import { constants } from "node:os";

// Private CLI streams are consumed only in memory. No retained raw logs or data-dependent labels.
const progress = [
  ["cluster-create", /^Creating Kubernetes-only k3d cluster /],
  ["routing-install", /^Installing pinned private routing controllers\.\.\./],
  ["image-preparation", /^Importing the controller and PostgreSQL images /],
  ["network-check", /^Verifying Kubernetes network isolation /],
  ["openshell-assets", /^Preparing pinned OpenShell development assets/],
  ["platform-install", /^Installing (?:OpenShell Gateway and OCE|OCE) in Namespace /],
  [
    "postgres-rollout",
    /^statefulset\.apps\/postgres (?:successfully rolled out|rolling update complete)/,
  ],
  ["gateway-network-check", /^Verifying the initial gateway Namespace network isolation/],
  ["stack-ready", /^OpenClaw Enterprise development stack is ready\./],
];
const timings = [
  "runtime-build",
  "controller-build",
  "image-pull",
  "image-export",
  "image-import",
  "node-image-pull",
  "cluster-create",
  "k3d-image-import",
  "kubernetes-readiness",
  "helm-install",
];
const primaries = [
  "unknown",
  "canceled",
  "deadline",
  "controller-image-import",
  "codex-sandbox-preparation",
  "routing",
  "network-verification",
  "network-cleanup",
  "registry-detach",
  "platform-namespace",
  "openshell-preparation",
  "rollback",
];
const reasons = [
  ["migration-0166", /\b0166_gateway_version_checks\b/],
  [
    "migration-error",
    /(?:migration|migrate).{0,150}(?:failed|error|backoff)|(?:error|failed).{0,150}(?:migration|migrate)\b/i,
  ],
  [
    "database-constraint",
    /constraint .{1,90}(?:does not exist|already exists|is violated)|violates .{0,80}constraint/i,
  ],
  [
    "database-role",
    /\brole .{1,80}(?:does not exist|already exists)|permission denied for (?:schema|table|database)|must be (?:owner|member) of/i,
  ],
  [
    "database-init",
    /(?:failed|error).{0,100}(?:initdb|postgres-bootstrap)|(?:initdb|postgres-bootstrap).{0,100}(?:error|failed)/i,
  ],
  [
    "bootstrap-error",
    /(?:bootstrap|initial admin|initial service key).{0,120}(?:failed|denied|refused|missing|timeout)|(?:failed|cannot).{0,100}bootstrap/i,
  ],
  [
    "template-error",
    /template: [^\n]{1,200}:\d+|error (?:executing|calling|rendering) (?:template|include)|execution error at \(/i,
  ],
  [
    "role-binding",
    /(?:rolebinding|clusterrole).{0,150}(?:forbidden|not found|failed)|does not limit Worker Namespace writes/i,
  ],
  [
    "preflight-error",
    /\bpreflight.{0,130}(?:failed|refused|error)|(?:failed|missing).{0,100}preflight/i,
  ],
  [
    "helm-error",
    /UPGRADE FAILED|INSTALLATION FAILED|failed (?:pre|post)-(?:install|upgrade)|hook failed|failed calling webhook/i,
  ],
  ["job-backoff", /BackoffLimitExceeded|Job has reached the specified backoff limit/i],
  [
    "disk-pressure",
    /no space left on device|diskpressure|insufficient ephemeral-storage|eviction threshold/i,
  ],
  [
    "registry-read",
    /from the development image registry|loopback registry content|registry returned HTTP|registry.{0,100}(?:connection refused|not found)/i,
  ],
  [
    "registry-manifest",
    /digest mismatch|manifest unknown|invalid image config|no single image manifest|manifest.{0,80}does not match/i,
  ],
  [
    "image-selection",
    /selected (?:controller|runtime|repository|PostgreSQL) image must|requires pinned release images|does not match occ build revision|unsupported image platform/i,
  ],
  [
    "node-image-pull",
    /ErrImagePull|ImagePullBackOff|failed to (?:pull|resolve|unpack).{0,80}(?:image|reference)/i,
  ],
  ["state-permissions", /state directory (?:ancestor|parent|must)|must be private and owned/i],
  ["port-in-use", /address already in use|port .{0,80}(?:unavailable|already in use)/i],
  ["kernel-module", /br_netfilter|legacy NAT table/],
  ["dns", /no such host|temporary failure in name resolution|failed to resolve DNS/i],
  ["missing-tool", /is required on PATH|executable file not found/i],
  [
    "timeout",
    /context deadline exceeded|timed out waiting|timeout waiting|client rate limiter Wait returned/i,
  ],
];
export function diagnosticState() {
  const hits = new Set();
  let last, timing, failedTiming, primary, cleanup, routing;
  function ingest(line) {
    for (const [label, re] of progress) if (re.test(line)) last = label;
    for (const [label, re] of reasons) if (re.test(line)) hits.add(label);
    const t = /^\[occ-dev-timing\] stage=([a-z-]+) elapsed_ms=\d+ failed=(true|false)$/.exec(line);
    if (t && timings.includes(t[1])) {
      timing = timings.find((x) => x === t[1]);
      if (t[2] === "true") failedTiming = timing;
    }
    const m =
      /^\[occ-dev-startup\] primary_stage=([a-z-]+) cleanup_failed=(true|false) parent_context_done=(true|false)(?: routing_operation=([a-z-]+)(?: routing_controller=(?:cert-manager|envoy-gateway))?)?$/.exec(
        line,
      );
    if (m && primaries.includes(m[1])) {
      primary = primaries.find((x) => x === m[1]);
      cleanup = m[2] === "true" ? "failed" : "not-failed";
      routing = [
        "node-pod-cidr",
        "manifest-download",
        "gateway-api-readiness",
        "manifest-filter",
        "manifest-write",
        "manifest-apply",
        "controller-crd-readiness",
        "controller-rollout",
        "gateway-class-apply",
        "gateway-class-readiness",
      ].find((x) => x === m[4]);
    }
  }
  return {
    ingest,
    markers: () => [
      "last-progress=" + (last ?? "none"),
      "last-timing=" + (timing ?? "none"),
      "failed-timing=" + (failedTiming ?? "none"),
      "primary=" + (primary ?? "not-reported"),
      "launcher-cleanup=" + (cleanup ?? "not-reported"),
      ...(routing ? ["routing=" + routing] : []),
      ...[...hits].sort().map((s) => "matched=" + s),
    ],
  };
}
// Stream input without saving full output; discard oversized lines rather than
// parsing an arbitrary clipped tail as a trusted stock record.
export function collectLines(stream, ingest) {
  let tail = "",
    dropping = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    const pieces = chunk.split("\n");
    for (let i = 0; i < pieces.length; i++) {
      if (!dropping) {
        if (tail.length + pieces[i].length > 16384) {
          tail = "";
          dropping = true;
        } else tail += pieces[i];
      }
      if (i < pieces.length - 1) {
        if (!dropping) ingest(tail.replace(/\r$/, ""));
        tail = "";
        dropping = false;
      }
    }
  });
  stream.on("end", () => {
    if (!dropping && tail) ingest(tail.replace(/\r$/, ""));
  });
}
export async function launch(occ, action, env) {
  const info = diagnosticState(),
    child = spawn(occ, ["dev", action], { env, stdio: ["ignore", "pipe", "pipe"] });
  collectLines(child.stdout, info.ingest);
  collectLines(child.stderr, info.ingest);
  const rc = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve(code ?? 128 + (constants.signals[signal] ?? 1)));
  });
  if (rc !== 0) {
    console.log("Target version: " + action + " " + info.markers().join("; "));
    const err = new Error("stock launcher nonzero");
    err.exitCode = rc;
    throw err;
  }
  console.log("Target version: dev " + action + " passed");
}
