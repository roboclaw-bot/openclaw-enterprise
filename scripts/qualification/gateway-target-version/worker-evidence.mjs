import assert from "node:assert/strict";

// Closed sets from processGatewayVersion and GatewayVersionEvidenceFailure.
// Work IDs, timestamps and object identities are compared privately, never rendered.
const failure = new Set([
  "GATEWAY_VERSION_JOB_IDENTITY",
  "GATEWAY_VERSION_POD_IDENTITY",
  "GATEWAY_VERSION_POD_PHASE",
  "GATEWAY_VERSION_POD_EXIT",
  "GATEWAY_VERSION_IMAGE_IDENTITY",
  "GATEWAY_VERSION_TERMINATION_MESSAGE",
  "GATEWAY_VERSION_JOB_COMPLETION",
  "GATEWAY_VERSION_ISOLATION",
  "GATEWAY_VERSION_CLEANUP_RECOVERY",
  "GATEWAY_VERSION_NOT_DISPATCHED",
  "GATEWAY_VERSION_DISPATCH_AUTHORIZATION",
  "GATEWAY_VERSION_COMPUTE_PREFLIGHT",
  "GATEWAY_VERSION_CREATE_AUTHORIZATION",
  "GATEWAY_VERSION_MEASUREMENT_FAILED",
  "GATEWAY_VERSION_SETTLEMENT_AUTHORIZATION",
]);
const key = "openclaw.dev/version-check",
  workId = /^ivc_[0-9a-f]{64}$/,
  digest = /^sha256:[0-9a-f]{64}$/;
const phases = ["Pending", "Running", "Succeeded", "Failed", "Unknown"];
const phaseOf = (p) => phases.find((x) => x === p?.status?.phase) ?? "not-reported";
const bounded = (n) => (Number.isSafeInteger(n) && n >= 0 && n <= 255 ? n : "not-reported");
const bool = (v) => (v ? "true" : "false");
const version = /^v?[0-9]{4}[.][0-9]{1,2}[.][0-9]{1,2}(-[0-9]+|-(alpha|beta|rc)[.][0-9]+)?$/u;
export function caseObjects(history, namespaceId) {
  assert.ok(
    history.length === 2 &&
      history.every((a) =>
        a.every((e) => ["ADDED", "MODIFIED", "DELETED", "BOOKMARK"].includes(e.type)),
      ),
  );
  const jobs = history[0].filter((e) => e.type !== "BOOKMARK").map((e) => e.object);
  const pp = history[1].filter((e) => e.type !== "BOOKMARK").map((e) => e.object);
  if (!jobs.length) {
    assert.equal(pp.length, 0);
    return { id: null, jobs, pods: [] };
  }
  const job = jobs[0],
    id = job.metadata.annotations?.[key];
  assert.ok(workId.test(id));
  assert.ok(
    job.metadata.uid &&
      job.metadata.namespace &&
      job.metadata.name === "version-" + id.slice(4, 44),
  );
  for (const j of jobs)
    assert.ok(
      j.kind === "Job" &&
        j.metadata.uid === job.metadata.uid &&
        j.metadata.name === job.metadata.name &&
        j.metadata.namespace === job.metadata.namespace &&
        j.metadata.annotations?.[key] === id &&
        j.metadata.labels?.[key] === job.metadata.name &&
        j.metadata.labels?.["openclaw.dev/namespace"] === namespaceId,
    );
  for (const p of pp) {
    const owner = p.metadata.ownerReferences;
    assert.ok(
      p.kind === "Pod" &&
        p.metadata.uid &&
        p.metadata.namespace === job.metadata.namespace &&
        p.metadata.annotations?.[key] === id &&
        p.metadata.labels?.[key] === job.metadata.name &&
        p.metadata.labels?.["openclaw.dev/namespace"] === namespaceId &&
        owner?.length === 1 &&
        owner[0].kind === "Job" &&
        owner[0].controller === true &&
        owner[0].name === job.metadata.name &&
        owner[0].uid === job.metadata.uid,
    );
  }
  assert.ok(new Set(pp.map((p) => p.metadata.uid)).size <= 1);
  return { id, jobs, pods: pp };
}
export function observedPredicates({ jobs, pods }, target, platform, config) {
  assert.ok(
    typeof target === "string" &&
      version.test(target) &&
      digest.test(platform) &&
      digest.test(config),
  );
  const out = [];
  out.push(
    "job-complete-observed=" +
      bool(
        jobs.some((j) =>
          j.status?.conditions?.some((c) => c.type === "Complete" && c.status === "True"),
        ),
      ),
  );
  for (const phase of [...new Set(pods.map(phaseOf))]) out.push("pod-phase=" + phase);
  const terminated = pods.filter((p) =>
    p.status?.containerStatuses?.some((s) => s.name === "measure" && s.state?.terminated),
  );
  if (!terminated.length) return [...out, "first-terminated=not-observed"];
  for (const [which, p] of [
    ["first", terminated[0]],
    ["last", terminated.at(-1)],
  ]) {
    const statuses = p.status.containerStatuses,
      s = statuses.find((x) => x.name === "measure" && x.state?.terminated),
      term = s.state.terminated;
    const msg = term.message,
      present = typeof msg === "string" && msg.length > 0;
    const norm =
      typeof s.imageID === "string"
        ? s.imageID.replace(/^(?:docker-pullable|containerd|docker):\/\//u, "")
        : "";
    const d = /^(?:[^\s@]+@)?(sha256:[0-9a-f]{64})$/u.exec(norm)?.[1];
    out.push(
      which + "-terminated-phase=" + phaseOf(p),
      which + "-spec-containers=" + bounded(p.spec?.containers?.length),
      which + "-container-statuses=" + bounded(statuses.length),
      which + "-restarts=" + bounded(s.restartCount),
      which + "-exit=" + bounded(term.exitCode),
      which + "-message-present=" + bool(present),
      which + "-message-valid=" + bool(present && msg.length <= 64 && version.test(msg)),
      which + "-message-equal=" + bool(msg === target),
      which + "-image-id=" + (d === platform ? "platform" : d === config ? "config" : "neither"),
    );
  }
  return out;
}
export function safeCompletions(raw, begin, end, id) {
  assert.ok(typeof raw === "string" && Buffer.byteLength(raw) < 512 * 1024);
  assert.ok(
    Number.isFinite(begin) &&
      Number.isFinite(end) &&
      begin <= end &&
      (id === null || workId.test(id)),
  );
  const out = [],
    ids = new Set();
  for (const line of raw.split("\n")) {
    if (line.length > 32768) continue;
    const sep = line.indexOf(" ");
    if (sep < 1) continue;
    const t = Date.parse(line.slice(0, sep));
    if (!Number.isFinite(t) || t < begin || t > end) continue;
    let r;
    try {
      r = JSON.parse(line.slice(sep + 1));
    } catch {
      continue;
    }
    if (
      !r ||
      r.service !== "occ-worker" ||
      r.event !== "worker.completed" ||
      r.operation !== "agent.import_version" ||
      !workId.test(r.workId)
    )
      continue;
    if (id !== null && r.workId !== id) continue;
    const appTime = Date.parse(r.time);
    if (!Number.isFinite(appTime) || appTime < begin || appTime > end) continue;
    ids.add(r.workId);
    const code = r.code,
      outcome = r.outcome,
      reason = r.reasonCode;
    const expected =
      code === "GATEWAY_VERSION_CHECKED"
        ? "success"
        : code === "GATEWAY_VERSION_CLEANUP_PENDING" ||
            code === "GATEWAY_VERSION_DRIVER_UNAVAILABLE"
          ? "retry"
          : failure.has(code) || code === "GATEWAY_VERSION_UNSUPPORTED"
            ? "failure"
            : null;
    assert.ok(expected !== null && outcome === expected);
    if (reason !== undefined)
      assert.ok(code === "GATEWAY_VERSION_CLEANUP_PENDING" && failure.has(reason));
    out.push(
      "code=" +
        code +
        (reason === undefined ? "" : "; reasonCode=" + reason) +
        "; outcome=" +
        expected,
    );
  }
  // If no Job was created, the serialized, exclusive case window must have
  // exactly one work identity across the entire worker log read. Never guess.
  assert.ok(ids.size === 1 && out.length > 0);
  return out;
}
export function workerWindow(t, binding, which) {
  const { s, k } = t;
  const { workers } = binding;
  assert.ok(Array.isArray(workers) && workers.length > 0 && workers.length <= 8);
  function same(w) {
    const get = (type, name) =>
      JSON.parse(k("-n", s.platformNamespace, "get", type, name, "-o", "json"));
    const d = get("deployment", "openclaw-enterprise-worker"),
      rs = get("rs", w.rs),
      p = get("pod", w.pod);
    assert.ok(
      d.metadata.uid === w.deploymentUid &&
        d.status.observedGeneration === d.metadata.generation &&
        rs.metadata.uid === w.rsUid &&
        p.metadata.uid === w.podUid &&
        !p.metadata.deletionTimestamp &&
        p.spec.nodeName === t.node,
    );
    assert.ok(
      rs.metadata.ownerReferences?.some(
        (r) => r.kind === "Deployment" && r.controller && r.uid === d.metadata.uid,
      ),
    );
    assert.ok(
      p.metadata.ownerReferences?.some(
        (r) => r.kind === "ReplicaSet" && r.controller && r.uid === rs.metadata.uid,
      ),
    );
    const spec = [...(p.spec.initContainers ?? []), ...p.spec.containers].find(
        (c) => c.name === "worker",
      ),
      st = [...(p.status.initContainerStatuses ?? []), ...p.status.containerStatuses].find(
        (c) => c.name === "worker",
      );
    assert.ok(
      spec?.image === w.image &&
        st?.state?.running &&
        st.ready &&
        st.imageID === w.imageId &&
        st.containerID === w.containerId &&
        st.restartCount === w.restarts,
    );
  }
  for (const w of workers) same(w);
  const begin = Date.now();
  return (id) => {
    const end = Date.now();
    let logs = "";
    for (const w of workers) {
      same(w);
      const raw = k(
        "-n",
        s.platformNamespace,
        "logs",
        w.pod,
        "-c",
        "worker",
        "--timestamps=true",
        "--since-time=" + new Date(begin).toISOString(),
        "--limit-bytes=524288",
      );
      assert.ok(Buffer.byteLength(raw) < 524288);
      same(w);
      logs += raw + "\n";
    }
    const out = safeCompletions(logs, begin, end, id);
    for (const row of out) console.log("Worker " + which + ": " + row);
    return out;
  };
}
