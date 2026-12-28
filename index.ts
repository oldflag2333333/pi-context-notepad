import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";
import { registerManualPruning } from "./manual.ts";
import { changeOf, indexOfNotes, registerNotepad, replay } from "./notes.ts";
import { defaults, planWindow, warningType, watermarks } from "./pruning.ts";

function isNotepadCheckpoint(entry: SessionEntry) {
  return entry.type === "compaction" && (entry.details as { notepad?: boolean } | undefined)?.notepad === true;
}

export default function notepad(pi: ExtensionAPI) {
  let limits = defaults;
  const tools = registerNotepad(pi, () => limits);
  const manual = registerManualPruning(pi, () => limits, () => tools.setActive(true));

  function restore(ctx: ExtensionContext, navigating = false) {
    const branch = ctx.sessionManager.getBranch();
    tools.restore(branch);
    // A session may end after a warning but before Pi records the next tool delta.
    if (branch.some(e => changeOf(e) || isNotepadCheckpoint(e) ||
        (e.type === "custom_message" && e.customType === warningType))) {
      tools.setActive(true);
    } else if (navigating && !branch.some(e => e.type === "message" && e.message.role === "system")) {
      // At the root, Pi has no recorded tool set to restore from the target branch.
      tools.setActive(false);
    }
  }

  pi.on("session_tree", (_, ctx) => restore(ctx, true));

  pi.on("session_start", (_, ctx) => {
    restore(ctx);
    limits = defaults;
    const file = join(ctx.cwd, ".pi", "notepad.json");
    try {
      limits = watermarks(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        ctx.ui.notify(`Invalid ${file}: ${error}. Using default notepad thresholds.`, "warning");
      }
    }
  });

  pi.on("turn_end", (event, ctx) => {
    if (manual.preparing() || event.outcome !== "completed" || event.entries.some(e => e.type === "compaction")) return;
    const usage = ctx.getContextUsage();
    if (!usage || usage.tokens === null || usage.tokens < limits.warning * usage.contextWindow) return;
    const projection = event.context.contextEntries;
    const plan = planWindow(ctx.sessionManager.getBranch(), projection,
      usage.tokens, usage.contextWindow, limits);
    if (!plan) return;
    tools.setActive(true);
    const entries: SessionBoundaryDraft[] = [...event.entries];
    if (plan.type === "compaction") {
      for (const { sourceEntry: e, messages } of projection) {
        if (e.type === "custom_message" && e.customType === warningType && messages.length) {
          entries.push({ type: "context_edit", targetId: e.id, replacement: null });
        }
      }
    }
    entries.push(plan);
    return { entries };
  });

  // Pi's own threshold may fire earlier, or a provider may report overflow.
  pi.on("session_before_compact", (event, ctx) => {
    if (manual.preparing()) return { cancel: true };
    if (event.reason === "manual") {
      if (ctx.mode !== "tui") return;
      ctx.ui.notify("已禁用 /compact。请使用 /prune 选择裁剪范围。", "info");
      return { cancel: true };
    }
    const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow;
    const tokensBefore = event.preparation.tokensBefore;
    if (!window && event.reason === "overflow") return;
    if (!window || (event.reason === "threshold" && tokensBefore < limits.prune * window)) {
      return { cancel: true };
    }
    const plan = planWindow(event.branchEntries, ctx.sessionManager.buildSessionProjection().entries,
      tokensBefore, window, limits, event.reason === "overflow");
    if (plan?.type !== "compaction") return event.reason === "overflow" ? undefined : { cancel: true };
    return { compaction: { ...plan, tokensBefore } };
  });

  // Native threshold/overflow recovery bypasses turn_end. Wait for a saved checkpoint.
  pi.on("session_compact", event => {
    if (isNotepadCheckpoint(event.compactionEntry)) tools.setActive(true);
  });

  // Native /compact and overflow recovery cannot add boundary context edits.
  // Ignore pre-checkpoint warnings and restore the index for external summaries.
  pi.on("context", (event, ctx) => {
    const summary = event.messages.find(m => m.role === "compactionSummary");
    if (!summary) return;
    if (summary.summary.startsWith("<notepad-index>") &&
        !event.messages.some(m => m.role === "custom" && m.customType === warningType)) return;
    const checkpoint = ctx.sessionManager.buildContextEntries()[0];
    if (checkpoint?.type !== "compaction") return;
    const messages = event.messages.filter(m => m.role !== "custom" || m.customType !== warningType ||
      (m.details as { checkpoint?: string } | undefined)?.checkpoint === checkpoint.id);
    if (!isNotepadCheckpoint(checkpoint)) {
      const notes = replay(ctx.sessionManager.getBranch(checkpoint.id));
      if (notes.size) {
        summary.summary = indexOfNotes(notes) + "\n\n" + summary.summary;
        return { messages };
      }
    }
    if (messages.length !== event.messages.length) return { messages };
  });
}
