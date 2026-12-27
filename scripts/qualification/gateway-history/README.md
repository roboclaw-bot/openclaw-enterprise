# Check a clean Gateway history transfer

On the existing fork's GitHub-hosted Linux x64 runner, after its image checks,
`occ dev up` and `occ dev check`, run this from the checkout that contains the
reviewed probe:

```sh
./scripts/qualification/gateway-history/run
```

Use the job environment from
[the runner definition](https://github.com/roboclaw-bot/openclaw-enterprise/blob/6da288241685704ae917b011b52a8bf431c292dc/.github/workflows/gateway-import-check.yml).
The old candidate checkout in that definition does not contain this probe.
The command accepts no arguments. Do not point it at a workstation, another
cluster or an existing archive. Leave stack teardown to the runner owner.

The launcher requires the fork, actor, validation branch, local Docker socket,
release checkout, image digests and private OpenShell development state from that
job. It checks that the running k3d load balancer owns the loopback API port and
that the Installation advertises Dedicated OpenClaw provisioning. It selects
the already imported image in that k3d node by its image config ID. It creates
one temporary namespace with ingress and egress denied and runs one non-root
Pod there. The Pod uses no service account token, writable root filesystem,
host mount or image pull. The Gateways bind to loopback and store fixture data
in memory-backed volumes. The published release image is built from core commit
`8ed97a8df5fed1fa52fe6684302fe71728d0d2fe`; this is a check of that packaged
image, not of an independently built pristine upstream image.

## Read the result

Require exit zero and the final line `gateway-history: verified`. On failure,
the last phase identifies the check that did not finish. A fixed
`unqualified=` reason identifies unsupported data or a failed control.
`not-tested=` lines report what even a passing fixture cannot establish.
Do not publish raw state, archive contents, SDK errors or Gateway output.
The launcher deletes its own namespace on exit. Forced loss of the runner
relies on disposal of its VM.

- **Source and archive:** Stock `setup --baseline` creates the source config,
  workspace and session directory from empty state. The probe checks the setup
  receipt, then adds only its settings to the generated JSON in private memory-backed
  storage. It keeps the generated agent roster and unrelated defaults. The stock CLI
  validates the config and reads back the bind mode and port before launch.
  Validation also checks the untouched baseline. Failure markers distinguish the
  command, JSON parsing, validity and path checks without printing config values.
  The standalone loopback Gateway creates the two linear controls and a third local session.
  The probe injects two and three distinct assistant text messages with no
  model call. A workspace document, non-default setting and random Gateway
  authentication token identify this fixture. A loopback CLI call with a shared
  token does not present a device identity. The probe connects the stock SDK
  client with read access in each fresh profile. It checks that the Gateway lists
  the profile's primary device and that the SQLite binding survives shutdown.
  The source must also list its disabled schedule. After shutdown, three stock
  strict SDK calls append a root and two text siblings to the third session.
  A fresh process reads the stored graph and active path before the stock CLI
  creates a verified backup. The probe deletes the source before staging.
- **Projection:** The stock verifier and staging restore use a separate home.
  The probe checks the SQLite inventory and reads archived configuration as
  JSON data only. The original two linear controls still check counts, order,
  parent links, visible messages and all five source RPC IDs. The third
  session must have exactly a header and three raw messages. The fixture checks
  all three IDs, both siblings’ parent IDs, event and message times, text,
  and the active path (root, right) against its source observations.
  Unexpected events, extra pages or cross-session ancestry fail the check.
- **Batch comparison:** In a separate empty profile, the unmodified batch SDK
  receives all three reviewed messages. An independent read must show a chain:
  right is now a child of left, and all three messages are visible. The batch
  profile never launches and is discarded before destination setup.
- **Destination, before first start:** Stock baseline setup runs in an empty
  profile at the final path. The original two transfers use the batch API.
  For the third, strict single-message appends replay the reviewed raw events
  in order with explicit parents. A new process checks all three sessions,
  including the inactive sibling and the selected active path.
  The fixture checks the three physical SQLite files and the completed client
  receipt against the actual shared file. No destination Gateway has launched;
  no source database, configuration or credential file is copied. A missing
  store or incomplete binding fails the case, without a warm-up launch.
- **First start and restart:** On first health, the stock client pairs and must
  have a different identity from the source. Both launches must serve the two linear conversations and only the active
  path of the third with no source paired device, source schedule (enabled or
  disabled), or session artifacts. After shutdown, each must retain the same
  device identity, binding and physical stores. A final fresh SDK read checks
  IDs, parent links and timestamps after each shutdown. The destination
  token, absence of the source setting, and separate ordinary document digest
  remain checked. Require `batch-linearized`, `offline-verified`,
  `first-start-verified`, `second-start-verified`, and `branch-preserved` in order
  before the final `verified`.

Pinned stock sources: [empty-profile setup](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/commands/setup.ts#L236-L256),
[shared/client binding on commit](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/infra/client-credential-migration.ts#L259-L281),
the [strict append](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugin-sdk/session-transcript-runtime.ts#L527-L610),
[parent selection](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/config/sessions/transcript-append-parent.ts#L1-L18),
and the [public session upsert](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugin-sdk/session-store-runtime.ts#L527-L534).

This fixture does not enumerate every physical transcript outside the session
index. It does not qualify orphan or cold histories, cross-session forks,
leaf-control records, resets, compactions, supersessions,
attachments, or authority removal from arbitrary backups. It does not seed
provider sign-ins, approval rules, other access grants or queued deliveries. The
document check is not an OpenShell workspace transfer. No Agent is provisioned:
the Kubernetes checks establish Installation prerequisites, not an applied
import, a running Dedicated Agent, or its provisioning order. Only standalone destination
Gateway ordering is exercised.
