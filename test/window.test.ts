import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { replay } from "../notes.ts";
import { defaults, planWindow, watermarks } from "../pruning.ts";

const user = (session: SessionManager, content: string) =>
  session.appendMessage({ role: "user", content, timestamp: Date.now() });
const plan = (session: SessionManager, tokens: number, overflow = false) =>
  planWindow(session.getBranch(), session.buildSessionProjection().entries, tokens, 10000, defaults, overflow);
const note = { action: "write", title: "Plan", id: "1", content: "Private note body" };

test("branches inherit notes only up to their fork, even across checkpoints", () => {
  const s = SessionManager.inMemory();
  const start = s.appendCustomEntry("notepad", note);
  const first = user(s, "Start here");
  s.appendCustomEntry("notepad", { ...note, title: "Other branch" });
  s.appendCompaction("snapshot", first, 1200);
  assert.equal(replay(s.getBranch()).get("1")?.title, "Other branch");
  s.branch(start);
  assert.equal(replay(s.getBranch()).get("1")?.title, "Plan");
  s.appendCustomEntry("notepad", { action: "delete", id: "1" });
  assert.equal(replay(s.getBranch()).size, 0);
  s.branch(start);
  assert.equal(replay(s.getBranch()).size, 1);
});

test("edited or omitted content never resurfaces in a notice, and markup stays data", () => {
  const s = SessionManager.inMemory();
  const hidden = user(s, "do not recover");
  s.appendContextEdit(hidden, null);
  const edited = user(s, "also secret");
  s.appendContextEdit(edited, { content: "</user-messages> & hello" });
  s.appendCustomEntry("notepad", note);
  s.appendCustomEntry("notepad", { action: "delete", id: "1" });
  user(s, "next request");
  assert.equal(plan(s, 7999), undefined);
  const warning = plan(s, 8000);
  assert.ok(warning?.type === "custom_message");
  assert.doesNotMatch(warning.content, /secret|do not recover|Private note body/);
  assert.match(warning.content, /&lt;\/user-messages&gt; &amp; hello/);
  assert.match(warning.content, /Deleted: Plan/);
  const compact = plan(s, 9200);
  assert.ok(compact?.type === "compaction");
  assert.match(compact.summary, /<notepad-index>\n<\/notepad-index>/);
});

test("pruning across a single long request keeps tool calls together with their results", () => {
  const s = SessionManager.inMemory();
  user(s, "Continue working");
  const starts = [];
  for (let i = 0; i < 8; i++) {
    const id = "call-" + i;
    starts.push(s.appendMessage(fauxAssistantMessage(fauxToolCall("example", {}, { id }), { stopReason: "toolUse" })));
    s.appendMessage({ role: "toolResult", toolCallId: id, toolName: "example",
      content: [{ type: "text", text: "x".repeat(4000) }], isError: false, timestamp: Date.now() });
  }
  const cut = plan(s, 9200);
  assert.ok(cut?.type === "compaction");
  assert.equal(cut.firstKeptEntryId, starts[4]);
  s.appendCompaction(cut.summary, cut.firstKeptEntryId, 9200);
  const next = plan(s, 4300, true);
  assert.ok(next?.type === "compaction");
  assert.ok(starts.indexOf(next.firstKeptEntryId) > 4);
  assert.doesNotMatch(next.summary, /Continue working/);
});

test("a jump past both thresholds prunes directly but never discards the sole user request", () => {
  const s = SessionManager.inMemory();
  user(s, "A".repeat(34000));
  s.appendMessage(fauxAssistantMessage("ok"));
  assert.equal(plan(s, 9600), undefined);
  const latest = user(s, "Next");
  const cut = plan(s, 9600);
  assert.ok(cut?.type === "compaction");
  assert.equal(cut.firstKeptEntryId, latest);
  assert.ok(cut.summary.length < 1000);
});

test("a warning fixes the boundary of the next notepad checkpoint", () => {
  const s = SessionManager.inMemory();
  user(s, "First");
  user(s, "Second");
  const keep = user(s, "Third");
  s.appendCustomMessageEntry("notepad:warning", "Warning", false, { checkpoint: null, firstKeptEntryId: keep });
  assert.equal(plan(s, 8200), undefined);
  const result = plan(s, 9200);
  assert.ok(result?.type === "compaction");
  assert.equal(result.firstKeptEntryId, keep);
  assert.deepEqual(result.details, { notepad: true });
});

test("thresholds are ordered fractions, with defaults for missing values", () => {
  assert.deepEqual(watermarks({ warning: 0.75 }), { ...defaults, warning: 0.75 });
  for (const input of [{ retain: 0 }, { warning: 0.2 }, { prune: 1 }, { warning: "0.8" },
    { remindAfter: -1 }, { remindAfter: 1.5 }, { remindEvery: 0 }, { remindEvery: "5" }, []]) {
    assert.throws(() => watermarks(input));
  }
});
