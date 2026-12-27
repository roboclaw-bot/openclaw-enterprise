// Internal to the k3d fixture. Each call gets a new process and a
// single explicit physical store. Never spread an archived entry into a write.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Exit codes let the outer fixture report a fixed reason without forwarding
// SDK diagnostics, paths, message text or row values.
let failure = 20;
async function work() {
  const [action, root] = process.argv.slice(2);
  const writing = action === "write";
  assert.ok(["stage", "write", "readback"].includes(action));
  assert.equal(fs.realpathSync(root), root);
  assert.ok(
    action === "stage" ? root.startsWith("/proof/stage/") : root === "/proof/destination/state",
  );
  const profile = action === "stage" ? "/proof/reader" : "/proof/destination";
  assert.equal(process.env.OPENCLAW_STATE_DIR, profile + "/state");
  assert.equal(process.env.OPENCLAW_CONFIG_PATH, profile + "/state/openclaw.json");
  assert.equal(process.env.HOME, profile + "/home");
  assert.equal(process.cwd(), process.env.HOME);
  assert.equal(fs.statfsSync("/proof").type, 0x01021994);
  assert.match(
    fs.readFileSync("/run/gateway-history-scope/namespace", "utf8"),
    /^gateway-history-[a-z0-9]{5}$/,
  );
  assert.equal(fs.existsSync("/var/run/secrets/kubernetes.io/serviceaccount/token"), false);
  const { captureRuntimeConfigAsyncReader } =
    await import("openclaw/plugin-sdk/runtime-config-snapshot");
  await captureRuntimeConfigAsyncReader()();
  const {
    getSessionEntryAsync,
    listSessionEntriesAsync,
    readTranscriptStatsAsync,
    upsertSessionEntry,
  } = await import("openclaw/plugin-sdk/session-store-runtime");
  const {
    appendSessionTranscriptMessagesByIdentity,
    readSessionTranscriptRawDelta,
    readSessionTranscriptVisibleMessageDelta,
    resolveSessionTranscriptTarget,
  } = await import("openclaw/plugin-sdk/session-transcript-runtime");
  const store = {
    agentId: "main",
    storePath: path.join(root, "agents/main/agent/openclaw-agent.sqlite"),
  };
  if (!writing) {
    assert.ok(fs.statSync(store.storePath).isFile());
  }
  const expected = JSON.parse(fs.readFileSync("/proof/expectations.json", "utf8"));
  const selected = expected.map((session) => session.key);
  assert.equal(new Set(selected).size, 2);
  const keys = async () =>
    (await listSessionEntriesAsync({ ...store, readConsistency: "latest" }))
      .map(({ sessionKey }) => sessionKey)
      .sort();
  failure = 21; // indexed session inventory
  assert.deepEqual(await keys(), writing ? [] : [...selected].sort());

  const output = [];
  const projected = writing ? JSON.parse(fs.readFileSync("/proof/reviewed.json", "utf8")) : null;
  for (const [index, session] of expected.entries()) {
    const scope = { ...store, sessionKey: selected[index], sessionId: session.id };
    failure = 20;
    if (writing) {
      const row = projected[index];
      assert.equal(row.sessionId, session.id);
      assert.deepEqual(
        row.events.map((e) => e.id),
        session.messages.map((m) => m.id),
      );
      assert.equal(await getSessionEntryAsync(scope), undefined);
      await upsertSessionEntry({
        ...scope,
        entry: { sessionId: row.sessionId, updatedAt: row.updatedAt },
      });
      const written = await appendSessionTranscriptMessagesByIdentity({
        ...scope,
        cwd: "/proof/destination/state/workspace",
        messages: row.events.map((e) => ({
          eventId: e.id,
          now: e.now,
          message: {
            role: "assistant",
            content: [{ type: "text", text: e.text }],
            timestamp: e.timestamp,
          },
        })),
      });
      assert.deepEqual(
        written.map((r) => [r.appended, r.messageId]),
        row.events.map((e) => [true, e.id]),
      );
      continue;
    }
    const entry = await getSessionEntryAsync(scope);
    assert.equal(entry?.sessionId, session.id);
    assert.ok(Number.isSafeInteger(entry.updatedAt));
    failure = 23; // a fork cannot be reconstructed by a linear batch
    assert.ok(!entry.forkSource && !entry.parentSessionKey);
    if (action === "readback") {
      for (const field of [
        "label",
        "owner",
        "participants",
        "execHost",
        "authProfileOverride",
        "deliveryContext",
        "lastChannel",
        "origin",
      ]) {
        assert.equal(entry[field], undefined);
      }
    }
    const identity = await resolveSessionTranscriptTarget(scope);
    assert.equal(identity.sessionId, session.id);
    assert.equal(identity.sessionKey, scope.sessionKey);
    assert.equal(identity.agentId, "main");
    // The fixture has at most three messages. A second page, cold/missing
    // projection, reset, truncated event or non-message entry is not a pass.
    failure = 22; // per-session raw/visible inventory
    const raw = await readSessionTranscriptRawDelta({ ...scope, maxEvents: 12, maxBytes: 65536 });
    const visible = await readSessionTranscriptVisibleMessageDelta({
      ...scope,
      start: "transcript",
      maxMessages: 12,
      maxBytes: 65536,
    });
    for (const page of [raw, visible]) {
      assert.equal(page.kind, "page");
      assert.equal(page.hasMore, false);
      assert.equal(page.requiredBytes, undefined);
    }
    const stats = await readTranscriptStatsAsync(scope);
    assert.equal(raw.events.length, stats.eventCount);
    assert.equal(raw.events.at(-1)?.seq, stats.maxSeq);
    assert.equal(raw.events.length, 1 + session.messages.length);
    assert.equal(visible.entries.length, session.messages.length);
    const [{ event: header }, ...rows] = raw.events;
    failure = 23;
    assert.equal(header.type, "session");
    assert.equal(header.id, session.id);
    assert.ok(
      Object.keys(header).every((k) => ["type", "id", "version", "timestamp", "cwd"].includes(k)),
    );
    let parentId = null;
    const events = rows.map(({ event, seq }, i) => {
      const marker = session.messages[i];
      const view = visible.entries[i];
      failure = 23;
      assert.ok(seq > raw.events[i].seq);
      assert.equal(event.type, "message");
      assert.ok(
        Object.keys(event).every((k) =>
          ["type", "id", "parentId", "timestamp", "message"].includes(k),
        ),
      );
      assert.equal(event.id, marker.id);
      assert.equal(view.entryId, event.id);
      assert.equal(event.parentId ?? null, parentId);
      assert.equal(view.parentId, parentId);
      assert.ok(!event.supersedesEntryId && !view.supersedesEntryId);
      failure = 24; // only the source RPC's plain text fixture is selected
      assert.equal(event.message.role, "assistant");
      assert.equal(view.role, "assistant");
      const content = [{ type: "text", text: marker.text }];
      assert.deepEqual(event.message.content, content);
      assert.deepEqual(view.message.content, content);
      if (event.message.openclawDisplayContent !== undefined) {
        assert.deepEqual(event.message.openclawDisplayContent, content);
      }
      // Only known metadata from chat.inject may be dropped. Never silently
      // discard an attachment, tool call, channel address or additional payload.
      assert.ok(
        Object.keys(event.message).every((k) =>
          [
            "role",
            "content",
            "openclawDisplayContent",
            "timestamp",
            "stopReason",
            "usage",
            "api",
            "provider",
            "model",
          ].includes(k),
        ),
      );
      const now = Date.parse(event.timestamp);
      assert.ok(Number.isSafeInteger(now) && Number.isSafeInteger(event.message.timestamp));
      parentId = event.id;
      return {
        id: event.id,
        parentId: view.parentId,
        text: event.message.content[0].text,
        timestamp: event.message.timestamp,
        now,
      };
    });
    output.push({ sessionId: entry.sessionId, updatedAt: entry.updatedAt, events });
  }
  if (writing) {
    assert.deepEqual(await keys(), [...selected].sort());
  } else if (action === "stage") {
    fs.writeFileSync("/proof/reviewed.json", JSON.stringify(output), { flag: "wx", mode: 0o600 });
  } else {
    const review = JSON.parse(fs.readFileSync("/proof/reviewed.json", "utf8"));
    assert.deepEqual(
      output.map((s) => s.events),
      review.map((s) => s.events),
    );
  }
}

try {
  await work();
  process.exit(0);
} catch {
  process.exit(failure);
}
