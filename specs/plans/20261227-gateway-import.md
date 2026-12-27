---
rfc: ../rfcs/20261227-gateway-import.md
---

# Implementation plan: Migrate a standalone Gateway

- **ID:** RFC-20261227-gateway-import
- **Delivery status:** In progress
- **Owner:** roboclaw-bot
- **Authority:** [Proposed Gateway import](../rfcs/20261227-gateway-import.md), [PR #9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Source baseline:** `dd119d393f5d8bbda5feb81c2704539bf9b2c86f`

## Outcome and scope

An operator previews a full backup, resolves credentials and creates a new
Agent. Its first start must preserve the reviewed sessions and workspace
without importing the old Gateway's authority. See [AC-1 through AC-3 and AC-5 through AC-6](../rfcs/20261227-gateway-import.md#acceptance-criteria).
Attach is not part of this plan.

## Implementation

### 1. Check the target version without uploading

- The [version check](../../docs/flows/gateway-import.md#6-measure-the-target-without-uploading)
  accepts only version and request ID. Compute records placement before CREATE.
  Placement checks and failure reporting await qualification. Gate enforcement
  and early slot release remain proposals. Reauthorize both grants and the
  original actor. Keep GET read-only. Audit outcomes and denials without contents.
- Extend [durable work](../../packages/occ/src/controller-work.ts) with a pre-Agent
  check. Under the Namespace lock, return the same handle on an exact replay,
  conflict on changed input and enforce one execution and at most two unsettled
  checks per Namespace in persistence. Under the current lease and Namespace
  lock, atomically make recovered started work cleanup-only, invalidate the old
  claim and save its permanent slot disposition. Forbid redispatch and gate
  release. Free the slot early only if no UID was recorded before first takeover.
  A known UID retains the slot until verified cleanup because a gate update can
  be in flight. Late UID discovery and another crash cannot reclaim a freed slot.
  Retain reconciliation after result expiry at 15 minutes. Two unsent CREATEs
  can block admission indefinitely: advise operator investigation without exposing
  another request or suggesting expiry clears it. Replay returns cleanup pending,
  a terminal interrupted refusal after cleanup, or expiry. Never execute again.
- Add optional [Compute](../../packages/contracts/src/drivers/compute/index.ts)
  measurement and cleanup. The [worker](../../apps/controller/src/worker.ts)
  owns the lease. Kubernetes Compute uses the configured Dedicated Gateway digest,
  not an image tag or controller pin. The fixed command reads the installed
  OpenClaw package version, not archived files. Use a read-only root, no network,
  no service account token and no credential mounts. Bound time, retries and
  output. Accept only a successful result from the owned Job and exact Pod.
  Before CREATE, require admission that preserves scheduling gates and persist
  opaque cleanup evidence bound to the original physical placement. Compute
  must verify that placement on every cleanup attempt; absence on a different
  target cannot settle work. Refuse placements without these guarantees.
  Verify the observed image identity. Reject missing, mutable or changed images
  at dispatch and before reporting. Never expose helper logs.
- Offline k3d uses [Compute's platform manifest](../rfcs/20261227-gateway-import.md#driver-contracts).
  Take at most 64 KiB from containerd by digest. Verify canonical Base64,
  reject stale evidence without registry fallback and check the observed image.
  Only the Installation supplies manifest bytes. Check SHA-256 in Compute.
- Reconcile cleanup by identity on failure, success, expiry and worker restart.
  Record the UID under the valid lease before releasing a scheduling gate.
  A lease check cannot cancel an in-flight Kubernetes update. Keep absent
  readback unresolved. Retire cleanup only after confirmed rejection or verified
  UID-based deletion and Pod removal. Never retry CREATE during cleanup. Test
  interruption before send, late CREATE after takeover, second-check progress,
  old replay, the two-unsettled bound, and known-UID retention during a delayed
  gate update. Crash again after recording a late UID while another request owns
  the execution slot; recovery must not reclaim that slot. Verify placement
  drift cannot produce false cleanup. Use queue retry delays and fair claim order.
  Publish no terminal comparison or refusal before verified cleanup or confirmed
  non-creation. Test the CLI on a disposable
  stack before creating an Agent. Use real equal and older releases. Check refusal
  with both versions and a remedy, a revoked grant, wrong actor, changed image,
  lost reply, expired handle and cleanup after interruption. Verify unchanged
  Agent and Source inventories. This does not complete AC-2: preview must repeat
  the comparison against the verified staged bytes.

### 2. Preview a backup without creating an Agent

- Add the proposed preview command in [occ](../../internal/occcli/cli.go) and
  stream the archive through [the Go client](../../internal/occclient/client.go).
  Require an explicit destination and consent. Never read live Gateway state.
- Register the [route](../../packages/contracts/src/api/routes.ts) and wire
  [Agent handlers](../../apps/controller/src/http/agents.ts) to OCC. Check
  Namespace grants before consuming the body. Apply upload limits even when
  the client omits the length. Audit refusal without recording the payload.
- Extend the [Compute contract](../../packages/contracts/src/drivers/compute/index.ts)
  for preview and initial state. Refuse unsupported Drivers, runtime images and
  placements before upload. Keep storage and helper execution inside
  [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts).
  Use an isolated Job without a service account token or network access.
- Qualify [protected staging](../rfcs/20261227-gateway-import.md#protect-the-archive-and-every-temporary-copy)
  before accepting bytes. Test a fresh, exclusive ext4 filesystem per import
  with a hard capacity limit and [fscrypt v2](https://docs.kernel.org/filesystems/fscrypt.html).
  Refuse shared filesystems and [local-path](https://github.com/rancher/local-path-provisioner#cons).
  Compute records the volume identity and verifies exclusive access and
  capacity before key creation. The helper installs a fresh key in the
  filesystem keyring, wipes its copy and verifies the empty directory's
  policy. Save only the key identifier before upload. Require a read-only
  root. Verify the working directory, home, OS temporary
  directory, restore target and SQLite scratch all use that encrypted tree.
  Fill it with simultaneous copies to verify the limit.
- Kill the helper at each step. Fence writers, close files and remove the key
  as the same user on the original filesystem. Require kernel status `ABSENT`
  and verified volume disposal. Busy files, other claims or missing evidence
  keep cleanup pending. For a crash before recording the identifier, require
  proof of final unmount and destruction of that exclusive filesystem. A
  deleted Pod or claim proves neither. Refuse providers without this evidence.
  Never resume a preview after key loss. Test these failures on k3d (AC-6).
- Compute hashes the immutable upload with SHA-256. Return that digest, distinct
  from the inventory digest, on both authorized preview creation and retrieval.
  Freeze the name, reviewed Configuration, execution mode, model, Source bindings,
  image and policy with the preview. Verify with the target runtime. Return
  a report for incompatible versions, incomplete inventories and unsupported
  layouts. Expire private staging even if the caller disconnects. Prove AC-2
  through the CLI and real API. Keep apply unavailable.

### 3. Turn reviewed settings into provisioning inputs

- Accept only explicitly supported nonsecret fields from the complete archived
  configuration. Pass the result through the regular Configuration and Compute
  validators. Report replacements and omissions without showing values.
- Reuse [Credential Source enrollment](../../docs/reference/credential-sources.md).
  Check each Source's Namespace, permissions, provider and intended use. Require
  operator confirmation before enrolling a supported static key. Refuse unresolved
  bindings. Verify that the report and provisioning data contain no test key.
- Apply the [workspace file rules](../rfcs/20261227-gateway-import.md#review-the-workspace-separately).
  Show separate decisions for document placement and instruction activation.
  Recompute each digest in staging. Reuse the [bootstrap validation limits](../../packages/contracts/src/workspace-setup.ts)
  there, then discard the temporary text. Never pass imported bytes through
  `initialWorkspaceFiles`. Ordinary admission saves that input in the work plan,
  and the [worker](../../packages/occ/src/agent-provisioning-worker.ts) copies it into
  `workspace_setups`. Import must skip both copies and the bootstrap Secret.
- Keep the inventory and allowed destinations in protected staging. Bind its
  digest, expiry and opaque reference to the principal, Namespace, archive and
  image. Implement the [preview read](../rfcs/20261227-gateway-import.md#apis)
  for a new CLI process. Reauthorize the owner and destination. Resolve each
  opaque option to one source digest, action and destination, including omission.
  Show the final list before confirmation. For instruction activation, accept
  the local archive again, verify its digest and the file digest, and escape
  control characters when displaying the text. Do not send file contents.
  Flush the private receipt and its directory before submitting. Refuse a reused
  receipt path or failed write.
  Resume only with the authenticated actor and selected OCC origin, Installation
  and Namespace matching the receipt. Never take a connection or credential from it.
- Extend [provisioning admission](../../packages/occ/src/agent-provisioning-requests.ts)
  with a separate `gatewayImport` variant of [ProvisionAgentBody](../../packages/contracts/src/api/common.ts).
  Accept exactly the six [RFC fields](../rfcs/20261227-gateway-import.md#apis).
  Require a Boolean `development`, false unless explicitly selected. Store the
  complete body in the local receipt. Fingerprint its canonical JSON, including
  the discriminator and deployment choice, without resolving the preview.
  Under the Namespace lock in the [PostgreSQL transaction](../../packages/occ/src/state/postgres-provisioning.ts),
  call `findByRequest` before checking preview expiry. Reauthorize a saved record.
  Return its handle on an exact match or a conflict on changed input without
  touching staging. Otherwise lock the unused preview, recheck owner, grants,
  expiry and destination, and validate each choice against the displayed inventory.
  For new admission only, resolve the frozen inputs from protected staging, add the
  explicit development choice and repeat normal provisioning and binding checks.
  Refuse inline Configuration or authentication overrides. Reject stale, duplicate,
  unknown or missing decisions. Consume the preview
  and bind the selection before queuing in that transaction. Save only the
  protected reference and digests for file delivery. Transfer cleanup to the
  job with a fixed retention limit. Its expiry must stop restore and clean up,
  not extend the preview or permit a second admission.

### 4. Restore once and start through normal provisioning

- First verify a supported state conversion against the [pinned runtime](../../deploy/runtime/openclaw-source.json).
  Full [backup restore](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md)
  does not remove saved sign-ins. The runtime must preserve transcript links
  while creating fresh local identities and a valid client store binding.
  If this cannot be demonstrated, block apply. Do not patch OpenClaw in OCE.
- Bind one confirmed preview to one provisioning request in the same transaction.
  The [worker](../../packages/occ/src/agent-provisioning-worker.ts) creates the
  Configuration and Agent, then passes the restore reference with first revision
  preparation. No other deployment can start this Agent until restore completes.
- Extend [Sandbox provisioning](../../packages/contracts/src/drivers/sandbox/index.ts)
  separately from the bootstrap Secret. Before upload, qualify the selected
  Backend with a disposable initializer, not an Agent. Reject missing support.
  [Name-based exec](https://github.com/ai-openshell/openshell/issues/5872) cannot bind a transfer.
- Before `prepareHarnessNode`, reserve a fresh Sandbox running only the private
  [initializer](../../apps/controller/src/drivers/sandbox/openshell/driver.ts).
  No model credentials, node setup or Harness yet. Test OpenShell's
  [direct SSH relay](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/proto/openshell.proto#L2220-L2236)
  over authenticated gRPC. Require the advertised capability, immutable Sandbox
  ID and Gateway-published host fingerprint. Never fall back to name-only
  routing or a session token. Use only the initializer's loopback port.
- The host key survives restarts. At reservation, pin a fresh public key from
  the initializer over that verified channel. Keep its private key in process
  memory only. Pin the worker's public identity at creation. Require mutual
  TLS with both pins on each connection before sending approved bytes or
  activating. Stop on a changed process or key. Bind setup, Agent, Namespace, Sandbox, process,
  storage and manifest to the receipt. Under the workspace lock, check paths,
  sizes and digests, write once and verify file bytes. Test replacement under
  the same name and restart under the same ID. Recover lost replies from the
  receipt. Never replay files or delete a replacement.
- Restore the converted state to the fresh Gateway claim. Hold both execution
  and Gateway Deployment creation until Compute verifies both storage receipts.
  Never send the backup or the Gateway claim to the Sandbox. For AC-5 check
  nested documents, denied startup files, changed digests and a lost reply.
  Test a changed destination and concurrent confirmations. Check an approved
  instruction marker in the destination only. Check its absence from the work
  plan, setup rows, database backup, Secrets, audit and logs before and after
  cleanup. Verify that expiry or a failed transfer leaves no readable copy.
- After both receipts, start the Gateway and wait for enrollment readiness.
  Supply fresh node setup to the reserved instance. Recheck instance, storage
  identity and completion marker before Harness activation. Keep user access
  closed until enrollment and activation succeed. If the reservation changes,
  stop the target and hold for recovery. Refuse incapable providers before upload.
  Test a first deployment with no existing node, restart between these phases,
  and replace the Sandbox before activation. Require no early start or replay.
- After a lost admission reply, resend the receipt to recover the work handle.
  Check fresh-process Apply, denied inventory reads by another actor or Namespace,
  revoked grants, an expired unused preview, and replay after cleanup with
  matching and changed choices. Replace the local archive and require refusal
  before showing instructions. Replay with a changed development flag and expect
  conflict. Assert one queue entry. On worker
  restart, compare the durable receipt with the exact Agent, volume and digest.
  Never repeat a completed restore or overwrite an ambiguous volume. Prove
  AC-1 and AC-3, then enable apply. Verify ordinary provisioning still works.

## Verification

Use a fresh [local k3d stack](../../docs/guides/deploy/local-kubernetes-development.md)
with `OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell occ dev up` and its private
PostgreSQL database. Check that the Installation advertises Dedicated native
OpenClaw and that the Sandbox provisions its Harness. A missing capability
blocks this scenario. Do not substitute Embedded or Codex.

Extend the [provisioning integration](../../tests/integration/kubernetes-compute-provisioning-api-case.ts)
for admission, ownership and recovery. Extend the Dedicated OpenClaw subtest in
[First Agent](../../tests/integration/local-first-agent-real.test.mjs) through
its [OpenShell k3d entry point](../../tests/integration/local-first-agent-openshell-k3d-real.test.mjs).
Reuse the native worker workspace reads, same-session turns and redeployment
checks. Keep the ordinary first-Agent case. A Codex turn cannot prove native
continuity. Separate archive and file checks from provider-dependent assertions.
Register new coverage in the owning CI suite. Run each new scenario against
the parent and changed commits. Record the expected failure and passing output,
not a compilation error or skipped case.

1. In the disposable environment, start an isolated standalone Gateway with
   several identifiable sessions, workspace files, a non-default setting and
   one disposable credential. Stop writes. Run `openclaw backup create --verify`.
2. Preview and apply through the CLI. Compare the report with saved settings,
   Source metadata and bindings. Verify key absence without printing it. Record
   restore and startup ordering, Agent readiness, session history and file
   hashes after replacement. Run a model turn only with an authorized test key.
3. Repeat with a real older release. Capture the version refusal and check for
   no new Agent. Check revoked access, expired staging, duplicate requests and
   interrupted writes. Confirm cleanup without touching the original Gateway.
4. Record commands, redacted results, versions and unproven outcomes in each
   PR. Stop only the disposable stack using its recorded cleanup command.

## Delivery record

[Target comparison](../../docs/guides/cli.md#compare-the-target-package-before-uploading)
[matched 2026.12.14 and refused 2026.12.6](https://github.com/roboclaw-bot/openclaw-enterprise/actions/runs/52116542803/job/161151346898)
on OpenShell k3d. Both checks waited for Pod and Job completion. Agent and
Source inventories stayed unchanged. Verify interruption, expiry and image changes separately.

[Local checks](../../docs/guides/cli.md#check-a-gateway-backup) verify the archive and target capabilities.
[Settings preview](../../docs/guides/cli.md#preview-agent-settings) validates an unsaved draft from one JSON file without includes.
[Source preparation](../../docs/guides/cli.md#prepare-one-openai-credential-source) checks or enrolls an OpenAI Source without binding it.
Preview checks permission, not model compatibility.
[Workspace review](../../docs/guides/cli.md#review-workspace-files-locally)
[passed on k3d](https://github.com/roboclaw-bot/openclaw-enterprise/actions/runs/52091852709/job/161072235358).
It reports digests and destinations without approving files. No migration proof yet.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-27: Record placement checks from `73e9bf216452` pending verification.
- 2026-12-27: Propose storage and initializer qualification against `587f5413d157`.
- 2026-12-27: Record pending recovery work at `b4bdfc4e142d`.
- 2026-12-27: Propose cleanup-only recovery after inspecting `169d6af58a90`.
- 2026-12-27 10:25 UTC: Separate package measurement from archive preview before changing Compute.

- 2026-12-27 05:58 UTC: Specify the archive digest and complete import request after review of `ec958d9d9490`.

- 2026-12-27 05:45 UTC: Define authorized preview retrieval and recovery after expiry following review of `14c313ea2124`.
- 2026-12-27 05:23 UTC: Bind confirmed file choices at admission and keep imported instructions out of ordinary setup storage after review of `979436a49773`.
- 2026-12-27 05:12 UTC: Record separate OpenAI Source preparation against `49e7f44df091`.
- 2026-12-27 05:01 UTC: Record unsaved settings validation against `d5b7e0dfaa1e`.
- 2026-12-27 04:31 UTC: Specify protected scratch, Sandbox handoff and native First Agent proof after review of `2d705977258a`.
- 2026-12-27 04:24 UTC: Recorded the local prerequisite check against `2d705977258a`.
- 2026-12-27 04:10 UTC: Planned Migrate against `dd119d393f5d` after RFC submission.
