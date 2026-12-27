import assert from "node:assert/strict";
import { failedStartupTarget, imageInputs } from "./context.mjs";

const release = "openclaw-enterprise",
  jobName = release + "-initialization",
  ns = "oce-system";
const roles = ["installation-check", "migration", "bootstrap"],
  uid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const prefix = "installation-check: API and worker startup would refuse the Installation";
const migrationCodes = new Map([
  ["MIGRATION_FAILED", "migration-failed"],
  ["MIGRATION_SERVER_UNSUPPORTED", "migration-server-unsupported"],
  ["MIGRATION_HISTORY_UNSUPPORTED", "migration-history-unsupported"],
  ["MIGRATION_HISTORY_NOT_EMPTY", "migration-history-not-empty"],
  ["MIGRATION_HISTORY_PENDING", "migration-history-pending"],
  ["MIGRATION_DATABASE_BUSY", "migration-database-busy"],
  ["MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED", "migration-oauth-cleanup"],
  ["MIGRATION_OAUTH_CONNECTIONS_PENDING", "migration-oauth-pending"],
  ["MIGRATION_CREDENTIAL_CUTOVER_BLOCKED", "migration-cutover"],
  ["MIGRATION_DEVICE_LOGIN_PENDING", "migration-device-login"],
  ["MIGRATION_AGENT_INTERACT_INVALID", "migration-agent-interact"],
  ["MIGRATION_LEGACY_PROXY_REFERENCES", "migration-legacy-proxy"],
  ["MIGRATION_NAMESPACE_SECRETS_REMAIN", "migration-namespace-secrets"],
  ["MIGRATION_LEGACY_CONFIGURATION_BINDINGS", "migration-legacy-config"],
  ["MIGRATION_LEGACY_HARNESS_BINDINGS", "migration-legacy-harness"],
  ["MIGRATION_REGISTRATION_PENDING", "migration-registration-pending"],
  ["MIGRATION_SANDBOX_NETWORK_POLICY_PENDING", "migration-network-policy"],
  ["MIGRATION_CREDENTIAL_BINDING_UPGRADE", "migration-credential-binding"],
  ["MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING", "migration-proxy-retirement"],
]);
const bootCodes = new Map([
  ["BOOTSTRAP_INPUT_INVALID", "bootstrap-input"],
  ["INSTALLATION_NAME_INVALID", "bootstrap-name"],
  ["AUTH_SECRET_INVALID", "bootstrap-auth"],
  ["AUTH_BASE_URL_INVALID", "bootstrap-origin"],
  ["DATABASE_CONFIGURATION_INVALID", "bootstrap-database"],
  ["COMMIT_OUTCOME_UNKNOWN", "bootstrap-outcome-unknown"],
  ["PERSISTENCE_UNAVAILABLE", "bootstrap-persistence"],
  ["BOOTSTRAP_FAILED", "bootstrap-failed"],
]);
const sqlClass = new Map([
  ["08", "sql-connection"],
  ["22", "sql-data"],
  ["23", "sql-integrity"],
  ["28", "sql-authorization"],
  ["3D", "sql-catalog"],
  ["3F", "sql-schema"],
  ["40", "sql-transaction"],
  ["42", "sql-syntax-or-access"],
  ["53", "sql-resources"],
  ["55", "sql-object-state"],
  ["57", "sql-intervention"],
  ["58", "sql-system"],
]);

export function categories(role, text) {
  assert.ok(roles.includes(role));
  const hits = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (line.length > 16384) continue;
    if (
      /\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b|Cannot find (?:package|module) ['"]/.test(line)
    )
      hits.add("node-module-not-found");
    if (
      /\b(?:SyntaxError|ERR_INVALID_TYPESCRIPT_SYNTAX)\b|(?:^|: )Invalid regular expression:|(?:^|: )Unexpected (?:token|identifier|end of input)\b/.test(
        line,
      )
    )
      hits.add("module-or-parse-syntax");
    if (role === "installation-check") {
      if (line.startsWith(prefix)) hits.add("installation-startup-refusal");
      if (
        line.startsWith("installation-check:") &&
        /\b(?:CONSOLE_THEME_INVALID|PRESET_FILE_INVALID)\b/.test(line)
      )
        hits.add("startup-mounted-input");
      if (
        /Gateway version inspection requires a verified platform manifest for the configured image\./.test(
          line,
        )
      )
        hits.add("platform-manifest-invalid");
      if (
        /(?:Gateway|Agent) image (?:must use an immutable SHA-256 digest|repository path must be lowercase|must be a container image reference Kubernetes can pull)/.test(
          line,
        )
      )
        hits.add("runtime-image-invalid");
      if (
        /must expose a closed configuration schema before construction|Driver configuration validator (?:failed|returned incomplete diagnostics)/.test(
          line,
        )
      )
        hits.add("driver-configuration-schema");
      if (
        line.startsWith(prefix) &&
        /(?:unknown|unrecognized|unsupported) (?:field|key|property)[: ]+['"]?gatewayManifestBase64\b/i.test(
          line,
        )
      )
        hits.add("manifest-field-unknown");
      const start = prefix + ": DRIVER_CONFIGURATION_INVALID: ";
      if (line.startsWith(start)) {
        hits.add("driver-configuration-invalid");
        let details;
        try {
          details = JSON.parse(line.slice(start.length));
        } catch {
          continue;
        }
        if (!Array.isArray(details)) continue;
        for (const d of details.slice(0, 32)) {
          const p = typeof d?.path === "string" ? d.path : "";
          const code = d?.code;
          if (code === "UNKNOWN_FIELD") hits.add("schema-unknown-field");
          if (/(?:^|[./])images[./]gatewayManifestBase64$/.test(p))
            hits.add(
              code === "UNKNOWN_FIELD" ? "manifest-field-unknown" : "manifest-field-invalid",
            );
          else if (/(?:^|[./])images[./](?:gateway|agent)$/.test(p))
            hits.add(
              code === "UNKNOWN_FIELD"
                ? "runtime-image-field-unknown"
                : "runtime-image-field-invalid",
            );
          else if (/(?:^|[./])images$/.test(p))
            hits.add(
              code === "UNKNOWN_FIELD" ? "images-object-unknown-field" : "images-object-invalid",
            );
          if (
            ["INVALID_TYPE", "INVALID_FORMAT", "TOO_LONG", "REQUIRED", "INVALID_VALUE"].includes(
              code,
            )
          )
            hits.add("schema-value-refused");
        }
      }
    }
    if (role === "migration") {
      if (line.startsWith("A connection was refused. Check that PostgreSQL is listening"))
        hits.add("migration-connection-refused");
      if (
        line.includes("The image does not declare a supported production migration command.") ||
        line.includes("The image does not declare support for production migration mode arguments.")
      )
        hits.add("migration-image-entrypoint");
    }
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      e = undefined;
    }
    if (role === "migration") {
      if (e?.event === "migration.failed") {
        hits.add("migration-failed");
        if (migrationCodes.has(e.code)) hits.add(migrationCodes.get(e.code));
      }
      // A generic MIGRATION_FAILED is not a SQLSTATE. Match only a diagnostic
      // explicitly carrying a PostgreSQL code; never repeat the code or message.
      const code =
        e?.sqlstate ??
        e?.sqlState ??
        e?.code ??
        line.match(/\bSQLSTATE[\s:=]+([0-9A-Z]{5})\b/)?.[1];
      if (typeof code === "string" && /^[A-Z0-9]{5}$/.test(code) && sqlClass.has(code.slice(0, 2)))
        hits.add(sqlClass.get(code.slice(0, 2)));
    }
    if (role === "bootstrap" && e?.event === "installation.bootstrap-failed") {
      hits.add("bootstrap-failed");
      if (bootCodes.has(e.code)) hits.add(bootCodes.get(e.code));
    }
  }
  return hits.size ? [...hits].sort() : ["unclassified"];
}
const reasons = [
  "Error",
  "OOMKilled",
  "Completed",
  "ContainerCannotRun",
  "StartError",
  "DeadlineExceeded",
  "ContainerStatusUnknown",
  "CreateContainerError",
  "CreateContainerConfigError",
  "ImagePullBackOff",
  "ErrImagePull",
  "PodInitializing",
  "ContainerCreating",
  "CrashLoopBackOff",
];
function labels(m) {
  for (const [key, v] of Object.entries({
    name: release,
    instance: release,
    component: "initialization",
    "managed-by": "Helm",
  }))
    assert.equal(m.labels?.["app.kubernetes.io/" + key], v);
}
function identity(p, job, node, image) {
  assert.equal(p.kind, "Pod");
  assert.equal(p.metadata.namespace, ns);
  labels(p.metadata);
  assert.match(p.metadata.uid, uid);
  assert.match(p.metadata.name, /^openclaw-enterprise-initialization-[a-z0-9]{5}$/);
  const owners = p.metadata.ownerReferences?.filter((x) => x.controller === true);
  assert.equal(owners?.length, 1);
  const o = owners[0];
  assert.ok(
    o.kind === "Job" &&
      o.apiVersion === "batch/v1" &&
      o.uid === job.metadata.uid &&
      o.name === jobName,
  );
  assert.equal(p.spec.nodeName, node);
  assert.equal(p.spec.serviceAccountName, jobName);
  assert.deepEqual(
    p.spec.initContainers.map((c) => c.name),
    roles.slice(0, 2),
  );
  assert.deepEqual(
    p.spec.containers.map((c) => c.name),
    roles.slice(2),
  );
  assert.ok([...p.spec.initContainers, ...p.spec.containers].every((c) => c.image === image));
}
export function inspectFailedInitialization() {
  let stage = "owned-state";
  const emit = (s) => console.log("Initialization diagnostic: " + s);
  try {
    const { s, node, k } = failedStartupTarget();
    assert.equal(s.platformNamespace, ns);
    const image = imageInputs().controller;
    stage = "job-read";
    const data = k("-n", ns, "get", "job.batch", jobName, "--ignore-not-found=true", "-o", "json");
    const job = data.trim() ? JSON.parse(data) : null;
    if (
      !job ||
      !job.status?.conditions?.some(
        (x) => ["Failed", "FailureTarget"].includes(x.type) && x.status === "True",
      )
    ) {
      // Only names/namespaces/condition types are selected. Never read another service's logs.
      const rows = k(
        "get",
        "jobs.batch",
        "-A",
        "-o",
        'jsonpath={range .items[*]}{.metadata.namespace}{"\\t"}{.metadata.name}{"\\t"}{range .status.conditions[?(@.status=="True")]}{.type}{","}{end}{"\\n"}{end}',
      )
        .trim()
        .split("\n");
      const services = new Set();
      for (const row of rows) {
        const [n, j, conditions] = row.split("\t");
        if (
          !conditions?.split(",").some((x) => ["Failed", "FailureTarget"].includes(x)) ||
          (n === ns && j === jobName)
        )
          continue;
        services.add(
          (n === ns && /^openshell[-]/.test(j)) || /^openshell(?:-|$)/.test(n)
            ? "other-openshell-job"
            : n === "envoy-gateway-system" || n === "cert-manager"
              ? "other-routing-job"
              : n === ns
                ? "other-platform-job"
                : "other-service-job",
        );
      }
      for (const category of services) emit(category);
      if (!job) {
        emit("initialization-job-absent");
        return;
      }
      emit("initialization-job-not-marked-failed");
    }
    stage = "job-identity";
    assert.equal(job.kind, "Job");
    assert.equal(job.apiVersion, "batch/v1");
    assert.equal(job.metadata.namespace, ns);
    assert.equal(job.metadata.name, jobName);
    assert.match(job.metadata.uid, uid);
    labels(job.metadata);
    assert.equal(job.metadata.annotations?.["helm.sh/hook"], "pre-install,pre-upgrade");
    assert.equal(job.spec.backoffLimit, 0);
    assert.equal(job.spec.template.spec.serviceAccountName, jobName);
    stage = "pod-identity";
    const pods = JSON.parse(
      k(
        "-n",
        ns,
        "get",
        "pods",
        "-l",
        "batch.kubernetes.io/controller-uid=" + job.metadata.uid,
        "-o",
        "json",
      ),
    ).items;
    assert.ok(pods.length > 0 && pods.length <= 4);
    for (const p of pods) identity(p, job, node, image);
    emit("owned-initialization-job-and-pod-verified");
    let failed = false;
    for (const p of pods) {
      for (const role of roles) {
        const all =
          role === "bootstrap" ? p.status.containerStatuses : p.status.initContainerStatuses;
        const status = all?.find((x) => x.name === role);
        const term = status?.state?.terminated;
        const waiting = status?.state?.waiting;
        if (term) {
          const rc = term.exitCode;
          assert.ok(Number.isInteger(rc) && rc >= 0 && rc <= 255);
          const why = reasons.find((x) => x === term.reason) ?? "other";
          emit("role=" + role + "; termination=" + why + "; exit=" + rc);
          if (rc === 0) continue;
          failed = true;
          stage = "container-log";
          // Bound the server response and local memory. No stream, error, path,
          // Pod identity, configuration detail or untrusted string is printed.
          const same = () =>
            assert.equal(
              k("-n", ns, "get", "pod", p.metadata.name, "-o", "jsonpath={.metadata.uid}").trim(),
              p.metadata.uid,
            );
          same();
          const tail = k(
            "-n",
            ns,
            "logs",
            "pod/" + p.metadata.name,
            "-c",
            role,
            "--tail=160",
            "--limit-bytes=65536",
          );
          same();
          for (const category of categories(role, tail))
            emit("role=" + role + "; category=" + category);
        } else if (waiting) {
          emit(
            "role=" + role + "; waiting=" + (reasons.find((x) => x === waiting.reason) ?? "other"),
          );
        }
      }
    }
    if (!failed) emit("no-nonzero-termination-observed");
  } catch {
    emit("inspection-incomplete=" + stage);
  }
}
