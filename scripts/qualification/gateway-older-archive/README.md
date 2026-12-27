# Verify an older Gateway archive with the target runtime

Run this fixture only in the disposable Linux AMD64 k3d installation created by
the [fork runner](https://github.com/roboclaw-bot/openclaw-enterprise/blob/6da288241685704ae917b011b52a8bf431c292dc/.github/workflows/gateway-import-check.yml).
Use its existing proof manager for cluster selection, image preparation, Pod
completion and cleanup. Do not start a second installation.

A pass means that a real older Gateway produced an archive and the newer
OpenClaw CLI verified the same bytes. It does **not** mean that OCC refused
or applied an import. The [inspected import check](https://github.com/openclaw/openclaw-enterprise/blob/d5b7e0dfaa1ed380d25ced475fb48e9de6e8ad84/internal/occcli/agent_import.go)
reports `versionMatch: "unchecked"`. Do not count a nonzero command caused by
a missing option, bad archive, or failed authentication as a version refusal.

## Runtime selection

- **Producer:** [published runtime](https://github.com/orgs/openclaw/packages/container/openclaw-enterprise-runtime/1741575868),
  [Enterprise source pin](https://github.com/openclaw/openclaw-enterprise/blob/e4d5307a3d03d59ebeac680ba98fb74241112a3c/deploy/runtime/openclaw-source.json)
  and [core package](https://github.com/openclaw/openclaw/blob/779f305ee1e9edfaad4152e807ba914631960df9/package.json):
  `2026.12.6`. Image index: `sha256:0de8b9edaae5e38b3231bc9cd47746fae5b14772711e221201e0f5bc3269f691`.
- **Target:** [published runtime](https://github.com/orgs/openclaw/packages/container/openclaw-enterprise-runtime/1817938667),
  [Enterprise source pin](https://github.com/openclaw/openclaw-enterprise/blob/433db8334ceb6f1c23b4d0ababe67899fcb76112/deploy/runtime/openclaw-source.json)
  and [core package](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/package.json):
  `2026.12.14`. Image index: `sha256:cc86cb57551c4ab3a0c9ac18967950f716af84a6700a5f6a867f53c4b5d163b2`.

The Pod pins each index's published Linux AMD64 child digest, not a tag.
Both processes read their **installed** package version, Enterprise build
commit, core provenance commit and source archive checksum. Expected versions
alone are not runtime evidence.

## Runner interface

After the runner verifies its own `occ dev up` and `occ dev check`, use a fresh,
run-owned namespace with no other policy granting traffic. The existing runner
owns the namespace, kubeconfig, watcher and teardown. Set `PROOF_NAMESPACE` to
that namespace. The following Bash commands use the runner's private context;
do not run them on a workstation or against a shared cluster.

```bash
set -euo pipefail
d=scripts/qualification/gateway-older-archive
state=${OCC_DEVELOPMENT_STATE_DIRECTORY:?}
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${GITHUB_REPOSITORY:-} == roboclaw-bot/openclaw-enterprise && ${GITHUB_ACTOR:-} == roboclaw-bot &&
   $state == "${RUNNER_TEMP:?}/disposable-state" && -z ${KUBECONFIG:-} ]]
cluster=$(jq -er --arg repo "${GITHUB_WORKSPACE:?}/release" '
  select(.repository==$repo and .deploymentMode=="k3d" and .computeDriver=="kubernetes" and
    .sandboxDriver=="openshell") | .cluster | select(test("^occ-dev-[a-z0-9]{10}$"))' "$state/state.json")
k=(kubectl --kubeconfig "$state/kubeconfig" --context "k3d-$cluster" -n "${PROOF_NAMESPACE:?}")
# Use the existing job's verified local node and public image cache.
# No credentials or image pulls are passed to the Pod.
while read -r image; do
  docker --host unix:///var/run/docker.sock exec "k3d-$cluster-server-0" k3s crictl pull "$image" >/dev/null
done < <(awk '$1 == "image:" { print $2 }' "$d/resources.yaml")
"${k[@]}" create configmap gateway-older-archive --from-file="$d/fixture.mjs"
"${k[@]}" create -f "$d/resources.yaml"
```

Do not replace an existing Pod, ConfigMap or policy. The producer uses synthetic
state. It runs `setup --baseline`, checks the receipt and directories, then adds
only its settings to the generated JSON in private memory-backed storage. It
keeps the generated agent roster and unrelated defaults. The stock CLI validates
the config and reads back the bind mode and port. The producer starts a loopback
Gateway, requires a successful health RPC, stops the Gateway, and runs
`openclaw backup create --verify`. It seals the archive with a
digest and a receipt after a second stock verification. The target starts with
a different empty state directory. It mounts the handoff read-only and runs
`openclaw backup verify /handoff/older.tar.gz --json`, not `backup restore`.
Neither phase calls OCC or a model provider.

After the owner's existing watcher reports Pod completion, require the exit
statuses **and** the sanitized receipt:

```bash
"${k[@]}" get pod gateway-older-archive -o json | jq -e '
  .status.phase=="Succeeded" and
  .status.initContainerStatuses[0].state.terminated.exitCode==0 and
  .status.containerStatuses[0].state.terminated.exitCode==0'
"${k[@]}" logs gateway-older-archive -c target | jq -es '
  length==1 and (.[0] | .archiveVerified==true and .versionRelation=="older" and
  .sourcePackageVersion=="2026.12.6" and .archiveVersion==.sourcePackageVersion and
  .targetPackageVersion=="2026.12.14" and (.archiveSha256|test("^[a-f0-9]{64}$")) and
  .productVersionRefusal=="untested" and .imported==false)'
```

If the Pod fails, filter each container log before displaying it. Accept only
complete lines that match this expression; do not print the raw logs:

```text
^Older Gateway archive fixture failed at (environment|runtime-provenance|cli-entrypoint|source-baseline|source-baseline-result|source-settings|source-settings-readback|source-settings-validate|source-gateway|source-backup|source-verification|archive-handoff|target-verification|source-(baseline|settings)-validate-(command|json|valid|path))$
```

The private handoff is the `handoff` memory volume: `/handoff/older.tar.gz` and
`/handoff/producer.json`. A future product refusal check needs a consumer of
that **same read-only volume in the same Pod**, the target's measured version,
and an assertion on a supported version-specific refusal before any import.
There is no product refusal command in this fixture. Preserve only the target
receipt, not the archive or private state. Delete the run-owned namespace on
all outcomes; the archive is not available after Pod deletion.
