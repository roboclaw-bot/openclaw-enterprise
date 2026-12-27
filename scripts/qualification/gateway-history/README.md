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
  The standalone loopback Gateway creates two sessions.
  The probe injects two and three distinct assistant text messages with no
  model call. A workspace document, non-default setting and random Gateway
  authentication token identify this fixture. A loopback CLI call with a shared
  token does not present a device identity. The probe connects the stock SDK
  client with read access in each fresh profile. It checks that the Gateway lists
  the profile's primary device and that the SQLite binding survives shutdown.
  The source must also list its disabled schedule. After shutdown, the stock CLI
  creates a verified backup. The probe deletes the source before staging.
- **Projection:** The stock verifier and staging restore use a separate home.
  The probe checks the SQLite inventory and reads archived configuration as
  JSON data only. For each indexed session, it compares the raw event count
  and last sequence, raw parent chain, visible messages and the IDs returned
  by the source Gateway. The SDK batch writer accepts event IDs, not explicit
  parents. The probe checks the reconstructed chain rather than assuming it.
  Unexpected rows, forks, extra pages, non-text
  content, missing events or listed artifacts fail the check.
- **Destination:** The probe repeats baseline setup at the final destination
  path. It applies and checks the destination settings the same way, then starts
  a fresh Gateway and client to create their own identity and SQLite binding.
  The SDK writes new entries under the same opaque local keys, preserving the
  selected session IDs, entry IDs, parent links,
  roles, text, and message and event times. No source database, settings or
  client credential file is copied there. Imported labels, model attribution,
  usage data and source routing or authority are not part of this projection.
  A new reader checks both transcripts after staging is gone. A restarted
  Gateway also reads each history. Its device inventory must show its own
  device and not the source device; its schedule inventory must not show the
  source job. The probe checks the binding to the actual state file, the
  destination token and setting, and a separately copied ordinary document.

This fixture does not enumerate every physical transcript outside the session
index. It does not qualify orphan or cold histories, fork or branch replay,
attachments, or authority removal from arbitrary backups. It does not seed
provider sign-ins, approval rules, other access grants or queued deliveries. The
document check is not an OpenShell workspace transfer. No Agent is provisioned:
the Kubernetes checks establish Installation prerequisites, not an applied
import, a running Dedicated Agent, or first-start ordering.
