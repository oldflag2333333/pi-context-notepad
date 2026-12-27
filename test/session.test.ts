import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import notebook from "../index.ts";
import { replay } from "../notes.ts";

test("a real Pi session: CRUD, warnings, pruning, resume, no summary request", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-notebook-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: "local", contextWindow: 32_000, maxTokens: 1_000 }] });
  const errors: string[] = [];
  const open = async (sessionManager: SessionManager) => {
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: 4000 }, retry: { enabled: false },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noContextFiles: true, noThemes: true,
      extensionFactories: [notebook, pi => pi.registerProvider(faux.provider)],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd, agentDir: cwd, resourceLoader, sessionManager, settingsManager,
      model: faux.getModel(), noTools: "builtin",
    });
    await session.bindExtensions({ onError: e => errors.push(e.error) });
    return session;
  };

  const manager = SessionManager.create(cwd, cwd);
  let session = await open(manager);
  t.after(() => session.dispose());
  assert.deepEqual(session.getActiveToolNames().sort(), ["notebook_delete", "notebook_read", "notebook_write"]);
  const tool = (name: string, args: Record<string, string>) =>
    reply(fauxToolCall(name, args), { stopReason: "toolUse" });
  faux.setResponses([
    tool("notebook_write", { title: "人物", content: "第一稿" }), reply("OK"),
  ]);
  await session.prompt("写一部小说");
  const [note] = [...replay(manager.getBranch()).values()];
  assert.equal(note?.title, "人物", JSON.stringify(errors));
  const id = note.id;
  faux.setResponses([tool("notebook_write", { id, title: "人物设定", content: "她喜欢蓝色" }), reply("OK")]);
  await session.prompt("更改设定");
  assert.equal(replay(manager.getBranch()).get(id)?.content, "她喜欢蓝色");

  const add = async (target: number) => {
    const size = target - (session.getContextUsage()?.tokens ?? 0);
    assert.ok(size > 0);
    faux.setResponses([reply("OK")]);
    await session.prompt("More: " + "x".repeat(size * 4));
  };
  await add(8000);
  await add(15000);
  await add(21000);
  await add(26000);
  const warnings = () => manager.getBranch().filter(e => e.type === "custom_message" && e.customType === "notebook:warning");
  const warning = warnings()[0];
  assert.ok(warning?.type === "custom_message", JSON.stringify(errors));
  assert.match(String(warning.content), /context-warning/);
  const boundary = (warning.details as { firstKeptEntryId: string }).firstKeptEntryId;
  await add(27000);
  assert.equal(warnings().length, 1);
  await add(29300);
  const checkpoint = manager.buildContextEntries()[0];
  assert.ok(checkpoint.type === "compaction", JSON.stringify(errors));
  assert.equal(checkpoint.firstKeptEntryId, boundary);
  assert.match(checkpoint.summary, /<context-pruned>/);
  assert.match(checkpoint.summary, /Created: 人物/);
  assert.match(checkpoint.summary, /Updated: 人物设定/);
  assert.match(checkpoint.summary, new RegExp(id));
  assert.doesNotMatch(checkpoint.summary, /她喜欢蓝色/);
  assert.equal(session.messages.some(m => m.role === "custom" && m.customType === "notebook:warning"), false);
  assert.equal(faux.state.callCount, 10);
  const path = manager.getSessionFile()!;
  session.dispose();
  session = await open(SessionManager.open(path, cwd));
  let seen = "";
  faux.setResponses([tool("notebook_read", { id }), ctx => {
    seen = JSON.stringify(ctx.messages);
    return reply("OK");
  }]);
  await session.prompt("继续");
  assert.match(seen, /她喜欢蓝色/);
  assert.match(seen, /notebook-index/);
  assert.doesNotMatch(seen, /context-warning/);
  faux.setResponses([tool("notebook_delete", { id }), reply("OK")]);
  await session.prompt("删除笔记");
  assert.equal(replay(session.sessionManager.getBranch()).size, 0);
  assert.deepEqual(errors, []);
});
