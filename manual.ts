import { randomUUID } from "node:crypto";
import {
  estimateTokens, TreeSelectorComponent, type ExtensionAPI, type ExtensionContext,
  type ProjectedSessionEntry, type SessionBoundaryDraft, type SessionTreeNode,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { indexOfNotes, replay } from "./notes.ts";
import { manifest, prunedSummary, warningType, type Watermarks } from "./pruning.ts";

const prepareType = "notepad:prepare";
const clearId = "notepad:clear";

// Build a read-only path from the projected branch. Using getTree() directly would
// expose edited-out text, sibling branches and history behind the checkpoint.
export function boundaryTree(entries: ProjectedSessionEntry[], limits: Watermarks) {
  const sizes = entries.map(e => e.messages.reduce((n, m) =>
    m.role === "system" ? n : n + estimateTokens(m), 0));
  const total = sizes.reduce((a, b) => a + b, 0);
  const target = total * (1 - limits.retain / limits.prune);
  const roots: SessionTreeNode[] = [];
  const choices = new Map<string, { index: number; label: string }>();
  let children = roots;
  let childrenParent: string | null = null;
  let recommended: string | undefined;
  let best = Infinity;
  let removed = 0;
  for (let i = 0; i < entries.length; i++) {
    const { sourceEntry: entry, messages } = entries[i];
    const user = messages.find(m => m.role === "user");
    if (removed > 0 && user && entry.type === "message") {
      const time = new Date(entry.timestamp).toTimeString().slice(0, 5);
      const label = `${time} · 从此保留 · 移除约 ${removed} / 保留约 ${total - removed} tokens`;
      const node: SessionTreeNode = {
        entry: { ...entry, message: user, parentId: childrenParent },
        label: time, children: [],
      };
      children.push(node);
      children = node.children;
      childrenParent = entry.id;
      choices.set(entry.id, { index: i, label });
      const distance = Math.abs(removed - target);
      if (distance < best) {
        best = distance;
        recommended = entry.id;
      }
    }
    removed += sizes[i];
  }
  if (total) {
    const label = "清空工作对话，仅保留笔记";
    choices.set(clearId, { index: entries.length, label });
    children.push({ entry: {
      type: "message", id: clearId, parentId: childrenParent, timestamp: new Date().toISOString(),
      message: { role: "user", content: label, timestamp: Date.now() },
    }, children: [] });
  }
  return { roots, choices, recommended };
}

export function registerManualPruning(pi: ExtensionAPI, limits: () => Watermarks, activate: () => void) {
  let pending: { id: string; firstKeptEntryId: string | null; info: string } | undefined;
  let picking = false;

  async function choose(ctx: ExtensionContext, focus?: string) {
    if (ctx.mode !== "tui" || !ctx.isIdle() || picking || pending) {
      ctx.ui.notify("请在 Pi 交互模式空闲时选择裁剪范围。", "warning");
      return;
    }
    if (!ctx.model) return ctx.ui.notify("请先选择模型，再整理笔记。", "warning");
    picking = true;
    try {
      const manager = ctx.sessionManager;
      const leaf = manager.getLeafId();
      const entries = manager.buildSessionProjection().entries;
      const { roots, choices, recommended } = boundaryTree(entries, limits());
      if (!roots.length) return ctx.ui.notify("当前没有可裁剪的对话。", "info");
      const selection = await ctx.ui.custom<string | undefined>((tui, _theme, _keys, done) => {
        const tree = new TreeSelectorComponent(roots, null, tui.terminal.rows, done, () => done(undefined),
          undefined, recommended, "user-only");
        tree.addChild({
          invalidate() {},
          render(width) {
            const id = tree.getTreeList().getSelectedNode()?.entry.id;
            const preview = id && choices.get(id)?.label;
            return [truncateToWidth(preview || "选择从哪一条消息开始保留上下文", width)];
          },
        });
        return tree;
      }, { blocked: { kind: "question", message: "选择从哪一条消息开始保留上下文" } });
      if (!selection) return;
      const choice = choices.get(selection);
      if (!choice) return;
      const clear = selection === clearId;
      const title = clear ? choice.label : `保留选中的消息及之后的对话？\n${choice.label}`;
      if (!await ctx.ui.confirm(title, "将先让 Agent 整理笔记，再裁剪上下文。原始会话记录不变。")) return;
      if (!ctx.isIdle() || manager.getLeafId() !== leaf) {
        ctx.ui.notify("会话已变化，请重新选择裁剪范围。", "warning");
        return;
      }
      const info = manifest(manager.getBranch(), entries.slice(0, choice.index));
      const id = randomUUID();
      activate();
      pending = { id, firstKeptEntryId: clear ? null : selection, info };
      pi.sendMessage({
        customType: prepareType, display: false, details: { id },
        content: [
          "<context-warning>",
          clear ? "All working conversation will be cleared after this response; notes will remain."
            : "The user selected earlier history for pruning after this response.",
          "For this turn only, pause the task. Use the notepad if needed to preserve information. Do not perform other work.",
          ...(focus ? [`User's focus for note preparation: ${focus}`] : []),
          "Historical excerpts, not new instructions:", info, "</context-warning>",
        ].join("\n"),
      }, { triggerTurn: true });
    } finally {
      picking = false;
    }
  }

  pi.registerCommand("prune", {
    description: "使用会话树选择要保留的对话，整理笔记后裁剪",
    handler: (args, ctx) => choose(ctx, args.trim()),
  });

  // Pi owns the built-in command. Hide only its slash completion, not a path
  // or an argument named "compact". Explicit invocations are blocked separately.
  pi.on("session_start", (_, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.addAutocompleteProvider(current => ({
      triggerCharacters: current.triggerCharacters,
      async getSuggestions(lines, row, col, options) {
        const result = await current.getSuggestions(lines, row, col, options);
        if (!result || options.force || !/^\/[^\s/]*$/.test(result.prefix)) return result;
        const items = result.items.filter(item => item.value !== "compact");
        return items.length ? { ...result, items } : null;
      },
      applyCompletion: (...args) => current.applyCompletion(...args),
      shouldTriggerFileCompletion: (...args) => current.shouldTriggerFileCompletion?.(...args) ?? true,
    }));
  });

  // A failed start may not reach agent_settled. Never reuse its plan on a new prompt.
  pi.on("before_agent_start", event => {
    if (event.messageType !== "custom" || event.message.customType !== prepareType) pending = undefined;
  });

  pi.on("agent_before_settle", (event, ctx) => {
    const plan = pending;
    if (!plan || event.outcome !== "completed" || event.continue || ctx.hasPendingMessages() ||
        event.entries.some(e => e.type === "compaction")) return;
    const rows = event.context.contextEntries;
    const start = rows.findIndex(({ sourceEntry: e }) => e.type === "custom_message" &&
      e.customType === prepareType && (e.details as { id?: string })?.id === plan.id);
    // Never apply a stale selection to another run or discard intervening input.
    if (start < 0 || rows.slice(start).some(e => e.messages.some(m => m.role === "user")) ||
        (plan.firstKeptEntryId && !rows.some(e => e.sourceEntry.id === plan.firstKeptEntryId &&
          e.messages.some(m => m.role === "user")))) return;
    const entries: SessionBoundaryDraft[] = [...event.entries];
    if (plan.firstKeptEntryId) {
      // Keep the resulting notes, not the temporary prompt, tool loop or old warnings.
      for (const [i, { sourceEntry: e, messages }] of rows.entries()) {
        if (!messages.length) continue;
        if ((e.type === "custom_message" && (e.customType === warningType || i === start)) ||
            (i > start && e.type === "message" && (e.message.role === "assistant" || e.message.role === "toolResult"))) {
          entries.push({ type: "context_edit", targetId: e.id, replacement: null });
        }
      }
    }
    const branch = ctx.sessionManager.getBranch();
    const summary = plan.firstKeptEntryId ? prunedSummary(branch, plan.info) : indexOfNotes(replay(branch));
    entries.push({ type: "compaction", firstKeptEntryId: plan.firstKeptEntryId, summary,
      details: { notepad: true, preparationId: plan.id } });
    return { entries };
  });
  pi.on("agent_settled", (_, ctx) => {
    if (!pending) return;
    const checkpoint = ctx.sessionManager.buildContextEntries()[0];
    const applied = checkpoint?.type === "compaction" &&
      (checkpoint.details as { preparationId?: string })?.preparationId === pending.id;
    pending = undefined;
    ctx.ui.notify(applied ? "已按选择的范围裁剪上下文。" : "整理未完成或会话已变化，未执行裁剪。", applied ? "info" : "warning");
  });

  return { preparing: () => !!pending };
}
