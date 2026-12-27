// Qualification only. The caller has already checked its profile, store and Pod.
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  getSessionEntryAsync,
  readTranscriptStatsAsync,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import {
  appendSessionTranscriptMessageByIdentityStrict,
  appendSessionTranscriptMessagesByIdentity,
  readSessionTranscriptRawDelta,
  readVisibleSessionTranscriptMessageEntries,
  resolveSessionTranscriptTarget,
} from "openclaw/plugin-sdk/session-transcript-runtime";

const reviewFile = "/proof/branch-reviewed.json";
const sourceFile = "/proof/branch-source-graph.json";
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (file, value) =>
  fs.writeFileSync(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });

async function strict(scope, cwd, messages) {
  for (const append of messages) {
    // No active-branch intent: preserve the reviewed parent, including null.
    const outcome = await appendSessionTranscriptMessageByIdentityStrict({
      ...scope,
      cwd,
      ...append,
      updateMode: "none",
    });
    assert.equal(outcome.kind, "result");
    assert.equal(outcome.result.appended, true);
    assert.equal(outcome.result.messageId, append.eventId);
  }
}

function payload(marker) {
  return {
    role: "assistant",
    content: [{ type: "text", text: marker.text }],
    timestamp: marker.timestamp,
  };
}

// Read the entire bounded graph independently of append receipts. A visible
// result alone cannot distinguish a retained inactive sibling from a lost row.
async function graph(scope, markers, batch) {
  const target = await resolveSessionTranscriptTarget(scope);
  assert.deepEqual(
    [target.agentId, target.sessionKey, target.sessionId],
    [scope.agentId, scope.sessionKey, scope.sessionId],
  );
  const raw = await readSessionTranscriptRawDelta({ ...scope, maxEvents: 12, maxBytes: 65536 });
  assert.equal(raw.kind, "page");
  assert.equal(raw.hasMore, false);
  assert.equal(raw.requiredBytes, undefined);
  assert.equal(raw.events.length, 4);
  const stats = await readTranscriptStatsAsync(scope);
  assert.equal(raw.events.length, stats.eventCount);
  assert.equal(raw.events.at(-1).seq, stats.maxSeq);
  const [{ event: header }, ...rows] = raw.events;
  assert.equal(header.type, "session");
  assert.equal(header.id, scope.sessionId);
  assert.ok(
    Object.keys(header).every((k) => ["type", "id", "version", "timestamp", "cwd"].includes(k)),
  );
  const parents = [null, markers[0].id, markers[batch ? 1 : 0].id];
  const events = rows.map(({ seq, event }, i) => {
    const marker = markers[i];
    assert.ok(seq > raw.events[i].seq);
    assert.deepEqual(event, {
      type: "message",
      id: marker.id,
      parentId: parents[i],
      timestamp: new Date(marker.now).toISOString(),
      message: payload(marker),
    });
    return {
      eventId: event.id,
      parentId: event.parentId,
      now: Date.parse(event.timestamp),
      message: event.message,
    };
  });
  const visible = await readVisibleSessionTranscriptMessageEntries(scope);
  const active = (batch ? [0, 1, 2] : [0, 2]).map((i) => events[i]);
  assert.deepEqual(
    visible.map((entry) => [entry.entryId, entry.parentId, entry.createdAt, entry.message]),
    active.map((e) => [e.eventId, e.parentId, new Date(e.now).toISOString(), e.message]),
  );
  return events;
}

export async function qualifyBranch(action, store, branch, cwd) {
  const scope = { ...store, sessionKey: branch.key, sessionId: branch.id };
  const entry = await getSessionEntryAsync(scope);
  const markers = branch.messages;
  assert.equal(markers.length, 3);
  if (action === "seed-branch") {
    assert.equal(entry?.sessionId, branch.id); // sessions.create, never an invented source row
    const appends = markers.map((m) => ({ eventId: m.id, now: m.now, message: payload(m) }));
    const [root, left, right] = appends;
    await strict(scope, cwd, [
      { ...root, parentId: null },
      { ...left, parentId: root.eventId },
      { ...right, parentId: root.eventId },
    ]);
    return;
  }
  if (action === "write" || action === "batch-write") {
    assert.equal(entry, undefined);
    const reviewed = read(reviewFile);
    assert.deepEqual([reviewed.key, reviewed.id], [branch.key, branch.id]);
    await upsertSessionEntry({
      ...scope,
      entry: { sessionId: reviewed.id, updatedAt: reviewed.updatedAt },
    });
    if (action === "write") {
      await strict(scope, cwd, reviewed.events);
    } else {
      // Give the old public batch all three raw messages, not just the active path.
      // Its public inputs have no parent links.
      const result = await appendSessionTranscriptMessagesByIdentity({
        ...scope,
        cwd,
        messages: reviewed.events.map(({ eventId, now, message }) => ({ eventId, now, message })),
      });
      assert.deepEqual(
        result.map((r) => [r.appended, r.messageId]),
        markers.map((m) => [true, m.id]),
      );
    }
    return;
  }
  assert.equal(entry?.sessionId, branch.id);
  assert.ok(Number.isSafeInteger(entry.updatedAt));
  assert.ok(!entry.forkSource && !entry.parentSessionKey);
  const events = await graph(scope, markers, action === "batch-read");
  if (action === "source-graph") {
    save(sourceFile, events);
  } else if (action === "stage") {
    assert.deepEqual(events, read(sourceFile));
    save(reviewFile, {
      key: scope.sessionKey,
      id: entry.sessionId,
      updatedAt: entry.updatedAt,
      events,
    });
  } else if (action === "readback") {
    assert.deepEqual(events, read(reviewFile).events);
    for (const key of [
      "label",
      "owner",
      "participants",
      "execHost",
      "authProfileOverride",
      "deliveryContext",
      "lastChannel",
      "origin",
    ]) {
      assert.equal(entry[key], undefined);
    }
  } else {
    assert.equal(action, "batch-read");
    // The last stored edge must demonstrably differ from the archived graph.
    assert.notEqual(events[2].parentId, read(reviewFile).events[2].parentId);
  }
}
