import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { indexOfNotes, registerNotebook, replay } from "./notes.ts";
import { defaults, planWindow, warningType, watermarks } from "./pruning.ts";

export default function notebook(pi: ExtensionAPI) {
  registerNotebook(pi);
  let limits = defaults;

  pi.on("session_start", (_, ctx) => {
    limits = defaults;
    const file = join(ctx.cwd, ".pi", "notebook.json");
    try {
      limits = watermarks(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        ctx.ui.notify(`Invalid ${file}: ${error}. Using default notebook thresholds.`, "warning");
      }
    }
  });

  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed" || event.entries.some(e => e.type === "compaction")) return;
    const usage = ctx.getContextUsage();
    if (!usage || usage.tokens === null || usage.tokens < limits.warning * usage.contextWindow) return;
    const projection = event.context.contextEntries;
    const plan = planWindow(ctx.sessionManager.getBranch(), projection,
      usage.tokens, usage.contextWindow, limits);
    if (!plan) return;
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
  // Explicit /compact remains a user-requested Pi operation.
  pi.on("session_before_compact", (event, ctx) => {
    if (event.reason === "manual") return;
    const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow;
    const tokensBefore = event.preparation.tokensBefore;
    if (!window || (event.reason === "threshold" && tokensBefore < limits.prune * window)) {
      return { cancel: true };
    }
    const plan = planWindow(event.branchEntries, ctx.sessionManager.buildSessionProjection().entries,
      tokensBefore, window, limits, event.reason === "overflow");
    if (plan?.type !== "compaction") return { cancel: true };
    return { compaction: { ...plan, tokensBefore } };
  });

  // Native /compact and overflow recovery cannot add boundary context edits.
  // Ignore pre-checkpoint warnings and restore the index for external summaries.
  pi.on("context", (event, ctx) => {
    const summary = event.messages.find(m => m.role === "compactionSummary");
    if (!summary) return;
    if (summary.summary.startsWith("<notebook-index>") &&
        !event.messages.some(m => m.role === "custom" && m.customType === warningType)) return;
    const checkpoint = ctx.sessionManager.buildContextEntries()[0];
    if (checkpoint?.type !== "compaction") return;
    const messages = event.messages.filter(m => m.role !== "custom" || m.customType !== warningType ||
      (m.details as { checkpoint?: string } | undefined)?.checkpoint === checkpoint.id);
    if (!(checkpoint.details as { notebook?: boolean } | undefined)?.notebook) {
      const notes = replay(ctx.sessionManager.getBranch(checkpoint.id));
      if (notes.size) {
        summary.summary = indexOfNotes(notes) + "\n\n" + summary.summary;
        return { messages };
      }
    }
    if (messages.length !== event.messages.length) return { messages };
  });
}
