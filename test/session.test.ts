import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  fauxAssistantMessage as reply, fauxProvider, fauxToolCall, getCurrentTools, type Message,
} from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, initTheme, SessionManager, SettingsManager,
  TreeSelectorComponent, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, type AutocompleteProvider } from "@earendil-works/pi-tui";
import notepad from "../index.ts";
import { replay } from "../notes.ts";

const notepadTools = ["notepad_delete", "notepad_list", "notepad_read", "notepad_write"];
const tool = (name: string, args: Record<string, string>) =>
  reply(fauxToolCall(name, args), { stopReason: "toolUse" });

function fixture(t: TestContext, withBuiltins = false) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-context-notepad-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: "local", contextWindow: 32_000, maxTokens: 1_000 }] });
  const errors: string[] = [];
  const open = async (sessionManager: SessionManager, uiContext?: ExtensionUIContext) => {
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: 4000 }, retry: { enabled: false },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noContextFiles: true, noThemes: true,
      extensionFactories: [notepad, pi => pi.registerProvider(faux.provider)],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd, agentDir: cwd, resourceLoader, sessionManager, settingsManager,
      model: faux.getModel(), noTools: withBuiltins ? undefined : "builtin",
    });
    await session.bindExtensions({ uiContext, mode: uiContext ? "tui" : "print", onError: e => errors.push(e.error) });
    return session;
  };

  return { cwd, faux, errors, open };
}

test("the first warning adds tools and guidance to the next request in the same tool loop", async t => {
  const { cwd, faux, errors, open } = fixture(t, true);
  const manager = SessionManager.create(cwd, cwd);
  const session = await open(manager);
  t.after(() => session.dispose());
  const initial = session.getActiveToolNames();
  assert.ok(initial.includes("read"));
  assert.ok(notepadTools.every(name => !initial.includes(name)));
  assert.ok(notepadTools.every(name => session.getAllTools().some(tool => tool.name === name)));
  const requests: Message[][] = [];
  writeFileSync(join(cwd, "example.txt"), "example");
  faux.setResponses([reply("OK"), ctx => {
    requests.push(structuredClone(ctx.messages));
    return tool("read", { path: "example.txt" });
  }, ctx => {
    requests.push(structuredClone(ctx.messages));
    return tool("notepad_write", { title: "Plan", content: "Keep going" });
  }, reply("OK")]);
  await session.prompt("Start");
  const before = manager.getLeafId()!;
  const size = 26000 - session.getContextUsage()!.tokens!;
  await session.prompt("x".repeat(size * 4));
  assert.equal(requests.length, 2, JSON.stringify(errors));
  const [original, updated] = requests;
  assert.doesNotMatch(JSON.stringify(original), /notepad_write|memory across pruning|context-warning/);
  assert.deepEqual(updated.slice(0, original.length), original);
  const delta = JSON.stringify(updated.slice(original.length));
  assert.match(delta, /context-warning/);
  assert.match(delta, /memory across pruning/);
  assert.deepEqual(getCurrentTools(updated).map(t => t.name).sort(), [...initial, ...notepadTools].sort());
  assert.deepEqual(session.getActiveToolNames().sort(), [...initial, ...notepadTools].sort());
  assert.equal(replay(manager.getBranch()).size, 1);
  const after = manager.getLeafId()!;
  await session.navigateTree(before);
  assert.deepEqual(session.getActiveToolNames().sort(), [...initial].sort());
  await session.navigateTree(after);
  assert.deepEqual(session.getActiveToolNames().sort(), [...initial, ...notepadTools].sort());
  assert.deepEqual(errors, []);
});

for (const [target, kind] of [[26000, "warning"], [29300, "direct pruning"]] as const) {
  test(`${kind} activates tools even when resumed before the next request`, async t => {
    const { cwd, faux, errors, open } = fixture(t);
    const manager = SessionManager.create(cwd, cwd);
    let session = await open(manager);
    t.after(() => session.dispose());
    assert.deepEqual(session.getActiveToolNames(), []);
    faux.setResponses([reply("OK"), reply("OK")]);
    await session.prompt("First task");
    const size = target - session.getContextUsage()!.tokens!;
    await session.prompt("x".repeat(size * 4));
    assert.equal(faux.state.callCount, 2);
    assert.deepEqual(session.getActiveToolNames().sort(), notepadTools);
    const warnings = manager.getBranch().filter(e => e.type === "custom_message" && e.customType === "notepad:warning");
    assert.equal(warnings.length, kind === "warning" ? 1 : 0);
    assert.equal(manager.buildContextEntries()[0].type === "compaction", kind === "direct pruning");
    const path = manager.getSessionFile()!;
    session.dispose();
    session = await open(SessionManager.open(path, cwd));
    assert.deepEqual(session.getActiveToolNames().sort(), notepadTools);
    faux.setResponses([tool("notepad_write", { title: "Plan", content: "Resume" }), reply("OK")]);
    await session.prompt("Continue");
    assert.equal(replay(session.sessionManager.getBranch()).size, 1);
    assert.deepEqual(errors, []);
  });
}

test("overflow recovery exposes the notepad on the retry without a prior warning", async t => {
  const { cwd, faux, errors, open } = fixture(t);
  const manager = SessionManager.create(cwd, cwd);
  const session = await open(manager);
  t.after(() => session.dispose());
  let retry = "";
  faux.setResponses([reply("OK"), reply("OK"), reply("", {
    stopReason: "error", errorMessage: "Your input exceeds the context window of this model",
  }), ctx => {
    retry = JSON.stringify(ctx.messages);
    return reply("Recovered");
  }]);
  await session.prompt("Start");
  // Pi prepares overflow recovery only when there is history before its 20k retained tail.
  await session.prompt("x".repeat(83000));
  assert.deepEqual(session.getActiveToolNames(), []);
  await session.prompt("Continue");
  assert.match(retry, /context-pruned/);
  assert.doesNotMatch(retry, /context-warning/);
  assert.match(retry, /notepad_write/);
  assert.deepEqual(session.getActiveToolNames().sort(), notepadTools);
  assert.deepEqual(errors, []);
});

function treeUI() {
  initTheme("dark", false);
  const ui = {
    keys: ["\r"], confirmed: true, notifications: [] as string[], screens: [] as string[],
    completion: undefined as AutocompleteProvider | undefined,
    addAutocompleteProvider(factory: Parameters<ExtensionUIContext["addAutocompleteProvider"]>[0]) {
      ui.completion = factory(new CombinedAutocompleteProvider([
        { name: "compact", description: "Summarize" },
        { name: "prune", description: "Prune" },
        { name: "compact-log", description: "Other command" },
        { name: "pick", description: "Pick", getArgumentCompletions: () => [{ value: "compact", label: "compact" }] },
      ], "."));
    },
    notify(message: string) { ui.notifications.push(message); },
    async confirm() { return ui.confirmed; },
    async custom(factory: Parameters<ExtensionUIContext["custom"]>[0]) {
      let selection: unknown;
      const tree = await factory({ terminal: { rows: 35 } } as never, undefined as never,
        undefined as never, result => { selection = result; });
      assert.ok(tree instanceof TreeSelectorComponent);
      ui.screens.push(tree.render(110).join("\n"));
      for (const key of ui.keys) tree.handleInput(key);
      return selection;
    },
  };
  return ui;
}

test("TUI hides only the built-in compact command, not other commands or arguments", async t => {
  const { cwd, open, errors } = fixture(t);
  const ui = treeUI();
  const session = await open(SessionManager.create(cwd, cwd), ui as unknown as ExtensionUIContext);
  t.after(() => session.dispose());
  const complete = async (text: string) => {
    const results = await ui.completion!.getSuggestions([text], 0, text.length, { signal: new AbortController().signal });
    return results?.items.map(item => item.value) ?? [];
  };
  assert.deepEqual(await complete("/"), ["prune", "compact-log", "pick"]);
  assert.deepEqual(await complete("/comp"), ["compact-log"]);
  assert.deepEqual(await complete("/pick "), ["compact"]);
  assert.deepEqual(errors, []);
});

for (const short of [true, false]) {
  test(`TUI blocks /compact; /prune prepares notes before cutting the selected prefix (${short ? "short" : "long"})`, async t => {
    const { cwd, faux, errors, open } = fixture(t);
    const manager = SessionManager.create(cwd, cwd);
    const ui = treeUI();
    const session = await open(manager, ui as unknown as ExtensionUIContext);
    t.after(() => session.dispose());
    let preparation = "";
    faux.setResponses([reply("OK"), reply("OK"), ctx => {
      preparation = JSON.stringify(ctx.messages);
      return tool("notepad_write", { title: "Decision", content: "Blue" });
    }, reply("Saved notes")]);
    await session.prompt("Old task");
    await session.prompt("Current task" + (short ? "" : "x".repeat(83000)));
    const keep = manager.getBranch().findLast(e => e.type === "message" && e.message.role === "user")!;
    const leaf = manager.getLeafId();
    await assert.rejects(session.compact(), short ? /too small/ : /cancelled/);
    assert.equal(manager.getLeafId(), leaf);
    assert.equal(ui.screens.length, 0);
    assert.equal(faux.state.callCount, 2);
    assert.deepEqual(session.getActiveToolNames(), []);
    await session.prompt("/prune");
    await session.waitForIdle();
    assert.deepEqual(errors, []);
    assert.equal(ui.screens.length, 1, JSON.stringify(ui.notifications));
    assert.match(ui.notifications.at(-1)!, /已按选择/);
    assert.match(ui.screens[0], /Current task/);
    assert.match(ui.screens[0], /移除约 .*保留约/);
    assert.match(preparation, /context-warning/);
    assert.match(preparation, /notepad_write/);
    assert.equal(faux.state.callCount, 4);
    const checkpoint = manager.buildContextEntries()[0];
    assert.ok(checkpoint.type === "compaction");
    assert.equal(checkpoint.firstKeptEntryId, keep.id);
    assert.match(checkpoint.summary, /Decision/);
    assert.match(checkpoint.summary, /Old task/);
    assert.doesNotMatch(checkpoint.summary, /Blue|Current task/);
    assert.doesNotMatch(JSON.stringify(session.messages), /context-warning|Saved notes|Blue/);
  });
}

test("moving down in the native tree keeps the chosen user message, without switching branches", async t => {
  const { cwd, faux, errors, open } = fixture(t);
  const manager = SessionManager.create(cwd, cwd);
  const ui = treeUI();
  const session = await open(manager, ui as unknown as ExtensionUIContext);
  t.after(() => session.dispose());
  faux.setResponses([reply("OK"), reply("OK"), reply("OK"), reply("Ready")]);
  await session.prompt("Task A");
  await session.prompt("Task B");
  await session.prompt("Task C");
  const original = manager.getLeafId();
  const last = manager.getBranch().findLast(e => e.type === "message" && e.message.role === "user")!;
  ui.keys = ["\x1b[B", "\r"];
  await session.prompt("/prune");
  await session.waitForIdle();
  assert.deepEqual(errors, []);
  const checkpoint = manager.buildContextEntries()[0];
  assert.ok(checkpoint.type === "compaction");
  assert.equal(checkpoint.firstKeptEntryId, last.id);
  assert.ok(manager.getBranch().some(e => e.id === original));
  assert.deepEqual(session.messages.filter(m => m.role === "user").map(m => m.content),
    [[{ type: "text", text: "Task C" }]]);
});

test("tree cancellation is inert and clearing requires confirmation", async t => {
  const { cwd, faux, errors, open } = fixture(t);
  const manager = SessionManager.create(cwd, cwd);
  const ui = treeUI();
  const session = await open(manager, ui as unknown as ExtensionUIContext);
  t.after(() => session.dispose());
  faux.setResponses([reply("OK"), tool("notepad_write", { title: "Plan", content: "Private" }), reply("Ready")]);
  await session.prompt("Only task");
  const leaf = manager.getLeafId();
  ui.keys = ["\x1b"];
  await session.prompt("/prune");
  ui.keys = ["\r"];
  ui.confirmed = false;
  await session.prompt("/prune");
  assert.equal(manager.getLeafId(), leaf);
  assert.deepEqual(session.getActiveToolNames(), []);
  ui.confirmed = true;
  await session.prompt("/prune");
  await session.waitForIdle();
  assert.deepEqual(errors, []);
  assert.equal(faux.state.callCount, 3);
  const checkpoint = manager.buildContextEntries()[0];
  assert.ok(checkpoint.type === "compaction");
  assert.equal(checkpoint.firstKeptEntryId, checkpoint.id);
  assert.match(checkpoint.summary, /Plan/);
  assert.doesNotMatch(checkpoint.summary, /Only task|Private|context-pruned/);
  assert.equal(replay(manager.getBranch()).size, 1);
});

test("failed preparation never applies a manual cut to the next run", async t => {
  const { cwd, faux, errors, open } = fixture(t);
  const manager = SessionManager.create(cwd, cwd);
  const ui = treeUI();
  const session = await open(manager, ui as unknown as ExtensionUIContext);
  t.after(() => session.dispose());
  faux.setResponses([reply("OK"), reply("", { stopReason: "error", errorMessage: "Preparation failed" }), reply("OK")]);
  await session.prompt("Still needed");
  await session.prompt("/prune");
  await session.waitForIdle();
  await session.prompt("Continue");
  assert.equal(faux.state.callCount, 3);
  assert.ok(!manager.getBranch().some(e => e.type === "compaction"));
  assert.match(JSON.stringify(session.messages), /Still needed/);
  assert.deepEqual(errors, []);
});

test("a branch with notes but no warning restores all four tools", async t => {
  const { cwd, faux, open } = fixture(t);
  const manager = SessionManager.create(cwd, cwd);
  manager.appendCustomEntry("notepad", { action: "write", id: "note", title: "Plan", content: "Blue" });
  const session = await open(manager);
  t.after(() => session.dispose());
  assert.deepEqual(session.getActiveToolNames().sort(), notepadTools);
  faux.setResponses([tool("notepad_read", { id: "note" }), reply("OK")]);
  await session.prompt("Continue");
  assert.match(JSON.stringify(session.messages.at(-2)), /Blue/);
});

test("list shows titles only and creation reminders follow the current note count", async t => {
  const { cwd, faux, errors, open } = fixture(t);
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "notepad.json"), JSON.stringify({ remindAfter: 1, remindEvery: 2 }));
  const manager = SessionManager.create(cwd, cwd);
  const session = await open(manager);
  t.after(() => session.dispose());
  session.setActiveToolsByName(notepadTools);
  const run = async (name: string, args: Record<string, string> = {}) => {
    faux.setResponses([tool(name, args), reply("OK")]);
    await session.prompt(name);
    const result = session.messages.at(-2);
    assert.ok(result?.role === "toolResult" && !result.isError, JSON.stringify(errors));
    const block = result.content[0];
    assert.ok(block.type === "text");
    return block.text;
  };
  const create = (title: string) => run("notepad_write", { title, content: "private" });
  assert.equal(await run("notepad_list"), "<notepad-index>\n</notepad-index>");
  assert.doesNotMatch(await create("A"), /notepad_list/);
  assert.doesNotMatch(await create("B"), /notepad_list/);
  assert.match(await create("C"), /3 notes.*notepad_list/);
  const [a, b, c] = replay(manager.getBranch()).keys();
  assert.doesNotMatch(await run("notepad_write", { id: a, title: "A & D", content: "private" }), /notepad_list/);
  assert.equal(await run("notepad_list"),
    `<notepad-index>\n- ${a}: A &amp; D\n- ${b}: B\n- ${c}: C\n</notepad-index>`);
  assert.doesNotMatch(await create("D"), /notepad_list/);
  assert.match(await create("E"), /5 notes.*notepad_list/);
  await run("notepad_delete", { id: a });
  assert.doesNotMatch(await run("notepad_list"), new RegExp(a));
  assert.match(await create("F"), /5 notes.*notepad_list/);
  assert.deepEqual(errors, []);
});

test("a real Pi session: CRUD, warnings, pruning, resume, no summary request", async t => {
  const { cwd, faux, errors, open } = fixture(t);
  const manager = SessionManager.create(cwd, cwd);
  let session = await open(manager);
  t.after(() => session.dispose());
  session.setActiveToolsByName(notepadTools);
  faux.setResponses([
    tool("notepad_write", { title: "人物", content: "第一稿" }), reply("OK"),
  ]);
  await session.prompt("写一部小说");
  const [note] = [...replay(manager.getBranch()).values()];
  assert.equal(note?.title, "人物", JSON.stringify(errors));
  const id = note.id;
  faux.setResponses([tool("notepad_write", { id, title: "人物设定", content: "她喜欢蓝色" }), reply("OK")]);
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
  const warnings = () => manager.getBranch().filter(e => e.type === "custom_message" && e.customType === "notepad:warning");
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
  assert.equal(session.messages.some(m => m.role === "custom" && m.customType === "notepad:warning"), false);
  assert.equal(faux.state.callCount, 10);
  const path = manager.getSessionFile()!;
  session.dispose();
  session = await open(SessionManager.open(path, cwd));
  let seen = "";
  faux.setResponses([tool("notepad_read", { id }), ctx => {
    seen = JSON.stringify(ctx.messages);
    return reply("OK");
  }]);
  await session.prompt("继续");
  assert.match(seen, /她喜欢蓝色/);
  assert.match(seen, /notepad-index/);
  assert.doesNotMatch(seen, /context-warning/);
  faux.setResponses([tool("notepad_delete", { id }), reply("OK")]);
  await session.prompt("删除笔记");
  assert.equal(replay(session.sessionManager.getBranch()).size, 0);
  assert.deepEqual(errors, []);
});
