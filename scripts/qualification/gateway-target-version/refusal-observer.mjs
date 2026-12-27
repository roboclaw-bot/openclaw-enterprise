import { channel } from "node:diagnostics_channel";

// Observe only asynchronous subprocesses inside the pinned helper call. The
// operation name is selected from constants. Never retain an argument, read a
// child stream, change an exit status or substitute a binary.
export function classify(bin, argv, occ, prefix, restoredCheck, policy) {
  if (bin === occ && argv.includes("--check-target-version"))
    return policy ? "occ-isolation-refusal" : "occ-original-completion";
  if (bin !== "kubectl" || !prefix.every((x, i) => x === argv[i])) return;
  const a = argv.slice(prefix.length);
  if (a[0] === "get" && a[1] === "namespace")
    return a[2] === "kube-system" ? "kubectl-placement-namespace" : "kubectl-tenant";
  if (a[0] === "get" && a[1] === "-n" && a[3]?.startsWith("deployment/"))
    return "kubectl-worker-readback";
  if (a[0] === "patch" && a[1] === "-n" && a[3]?.startsWith("deployment/"))
    return restoredCheck ? "kubectl-worker-restore" : "kubectl-worker-pause";
  if (a[0] === "wait" && a[1] === "--for=delete" && a[2] === "pod")
    return "kubectl-worker-pods-gone";
  if (a[0] === "rollout" && a[1] === "status") return "kubectl-worker-ready";
  if (a[0] === "create" && a[1] === "-f") return "kubectl-policy-create";
  if (
    a[0] === "exec" &&
    a[1] === "-n" &&
    a[3]?.startsWith("deployment/") &&
    a[4] === "-c" &&
    a[5] === "worker"
  )
    return "kubectl-durable-readback";
  if (a[0] === "delete" && a[1]?.startsWith("--raw=/apis/networking.k8s.io/"))
    return "kubectl-policy-delete";
  if (a[0] === "-n") {
    if (a[2] === "get" && a[3] === "deployments") return "kubectl-worker-discovery";
    if (a[2] === "get" && a[3] === "pods") return "kubectl-peer-check";
    if (a[2] === "get" && a[3] === "networkpolicy") return "kubectl-policy-readback";
    if (a[2] === "wait" && a[3] === "--for=delete" && a[4]?.startsWith("networkpolicy/"))
      return "kubectl-policy-wait";
  }
  return "kubectl-unclassified";
}

export function observe(occ, prefix, say = (s) => console.log("Refusal diagnostic: " + s)) {
  const ch = channel("child_process"),
    seen = new Map();
  let restoredCheck = false,
    policy = false;
  const subscriber = ({ process: p }) => {
    let label;
    p.once("spawn", () => {
      label = classify(p.spawnfile, p.spawnargs.slice(1), occ, prefix, restoredCheck, policy);
      if (!label) return;
      seen.set(label, "started");
      say(label + "=started");
    });
    p.once("close", (code, signal) => {
      if (!label) return;
      const status =
        !signal && code === 0
          ? "ok"
          : !signal && Number.isInteger(code) && code > 0 && code <= 255
            ? "exit-" + code
            : "not-completed";
      seen.set(label, status);
      say(label + "=" + status);
      if (status === "ok" && label === "kubectl-worker-readback") restoredCheck = true;
      if (status === "ok" && label === "kubectl-policy-create") policy = true;
    });
  };
  ch.subscribe(subscriber);
  return () => {
    ch.unsubscribe(subscriber);
    for (const name of [
      "kubectl-worker-ready",
      "occ-original-completion",
      "occ-isolation-refusal",
      "kubectl-durable-readback",
      "kubectl-policy-delete",
      "kubectl-policy-wait",
    ])
      say("checkpoint-" + name + "=" + (seen.get(name) ?? "not-reached"));
    return seen;
  };
}

// Only categorize the rejected command's bounded stderr in memory. The text
// itself (including any arguments, subprocess errors or server reply) never
// enters the public log. No match is an unknown cause, not a verdict.
export function failureKind(error) {
  const text = typeof error?.stderr === "string" ? error.stderr.slice(0, 8192) : "";
  if (/no matching resources found|no resources found/i.test(text)) return "no-matching-resource";
  if (/not found|NotFound/.test(text)) return "resource-or-file-not-found";
  if (
    /unknown flag|unknown shorthand|only one of|may not be specified|cannot be used together|must be specified/i.test(
      text,
    )
  )
    return "command-usage";
  if (/timed out waiting|deadline exceeded/i.test(text)) return "wait-timeout";
  if (/ERR_MODULE_NOT_FOUND|Cannot find package|MODULE_NOT_FOUND/.test(text))
    return "module-resolution";
  if (/forbidden|unauthorized/i.test(text)) return "authorization";
  if (/command terminated with exit code/.test(text)) return "remote-command-nonzero";
  if (/conflict|precondition/i.test(text)) return "conflict-or-precondition";
  if (error?.code === "ERR_ASSERTION") return "assertion";
  return "unclassified";
}
