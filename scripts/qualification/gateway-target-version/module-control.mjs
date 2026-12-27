import assert from "node:assert/strict";

// Bind the optional lookup to the single Ready worker selected by the shipping
// helper's deployment exec. Compare privately around readback and around the
// lookup; never output Kubernetes identities, paths or resolution errors.
export function resolutionControl(t, attested, deployment) {
  let identity;
  function current() {
    const ns = t.s.platformNamespace,
      d = deployment();
    assert.equal(d.metadata.uid, attested.deploymentUid);
    assert.equal(d.metadata.labels["app.kubernetes.io/managed-by"], "Helm");
    assert.equal(d.spec.replicas, 1);
    assert.equal(d.status.readyReplicas, 1);
    assert.equal(d.status.observedGeneration, d.metadata.generation);
    const selector = Object.entries(d.spec.selector.matchLabels)
      .map(([k, v]) => k + "=" + v)
      .join(",");
    const list = (kind) =>
      JSON.parse(t.k("-n", ns, "get", kind, "-l", selector, "-o", "json")).items;
    const pods = list("pods");
    assert.equal(pods.length, 1);
    const p = pods[0];
    assert.ok(!p.metadata.deletionTimestamp && p.status.phase === "Running");
    assert.equal(p.spec.nodeName, t.node);
    const ref = p.metadata.ownerReferences?.find((x) => x.controller && x.kind === "ReplicaSet");
    assert.ok(ref?.uid);
    assert.ok(
      list("rs").some(
        (x) =>
          x.metadata.uid === ref.uid &&
          x.metadata.ownerReferences?.some((y) => y.controller && y.uid === d.metadata.uid),
      ),
    );
    const status = p.status.containerStatuses.find((x) => x.name === "worker");
    assert.ok(status.ready && status.state.running && status.containerID);
    assert.equal(status.imageID, attested.imageId);
    assert.equal(p.spec.containers.find((x) => x.name === "worker").image, attested.image);
    assert.ok(p.metadata.uid);
    return {
      pod: p.metadata.name,
      uid: p.metadata.uid,
      container: status.containerID,
      restarts: status.restartCount,
      rs: ref.uid,
    };
  }
  return {
    observe(marker) {
      if (marker !== "kubectl-durable-readback=started") return;
      try {
        identity = current();
      } catch {
        identity = undefined;
      }
    },
    report() {
      try {
        assert.ok(identity);
        assert.deepEqual(current(), identity);
        // Resolve from the two package locations; do not load pg or read the environment.
        const program = `const {createRequire}=require("node:module"),{resolve}=require("node:path");
function has(base){try{createRequire(resolve(base)).resolve("pg");return true;}catch(e){if(e.code==="MODULE_NOT_FOUND")return false;throw e;}}
process.stdout.write(JSON.stringify([has("package.json"),has("apps/controller/package.json")]));`;
        const result = JSON.parse(
          t.k(
            "-n",
            t.s.platformNamespace,
            "exec",
            "pod/" + identity.pod,
            "-c",
            "worker",
            "--",
            "node",
            "--input-type=commonjs",
            "-e",
            program,
          ),
        );
        assert.ok(
          Array.isArray(result) &&
            result.length === 2 &&
            result.every((v) => typeof v === "boolean"),
        );
        assert.deepEqual(current(), identity);
        console.log(
          "Module control: same-worker=true root=" + result[0] + " controller=" + result[1],
        );
      } catch {
        console.log("Module control: unverified");
      }
    },
  };
}
