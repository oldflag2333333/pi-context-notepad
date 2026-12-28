import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { measure, type Run } from "./runner.ts";
import type { Question } from "./cases.ts";

type Record = Run & Pick<Question, "id" | "category" | "metric"> & { grade?: { score: number; usage?: Usage } };
const load = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8"));
const input = (r: Record) => r.usage.input + r.usage.cacheRead + r.usage.cacheWrite;
const sum = (rows: Record[], pick: (row: Record) => number) => rows.reduce((s, r) => s + pick(r), 0);
const usd = (r: Record) => r.usage.cost;
const score = (r: Record) => r.grade?.score ?? 0;
const rate = (s: number, n: number) => n ? `${(100 * s / n).toFixed(1)}%` : "—";

export function report(out: string) {
  const runs: Record[] = [];
  const metadata = join(out, "meta.json");
  const meta = existsSync(metadata) ? load<{ model: string; window: number; batch: number; judge: string; mode: string; maxOutput?: number | "model" }>(metadata) : null;
  const arms = ["native", "notepad"] as const;
  for (const item of readdirSync(out, { withFileTypes: true })) {
    const dir = join(out, item.name);
    if (!item.isDirectory() || !existsSync(join(dir, "question.json"))) continue;
    const q = load<Question>(join(dir, "question.json"));
    for (const arm of arms) {
      const path = join(dir, arm + ".json");
      if (!existsSync(path)) continue;
      const run = load<Run & { grade?: Record["grade"] }>(path);
      // Recompute counters from the original transcript when adding new diagnostics offline.
      const transcript = join(dir, arm + ".jsonl");
      if (meta && run.firstWarningSaved === undefined && existsSync(transcript)) {
        const branch: SessionEntry[] = readFileSync(transcript, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
        Object.assign(run, measure(branch, meta.window));
      }
      runs.push({ id: q.id, category: q.category, metric: q.metric, ...run });
    }
  }
  const lines = ["# Pi context benchmark", ""];
  if (meta) lines.push(`Model: ${meta.model} · judge: ${meta.judge} · ${meta.mode} · window ${meta.window} · batch ${meta.batch} · output cap ${meta.maxOutput ?? 4096}`, "");
  const paired = new Set(runs.filter(r => r.arm === "native").map(r => r.id));
  const ids = new Set(runs.filter(r => r.arm === "notepad" && paired.has(r.id)).map(r => r.id));
  lines.push(`${ids.size} recorded pairs. Totals below are paired only. Treat mixed-task scores as descriptive, not benchmark accuracy.`, "",
    "| Arm | Graded / paired | Score incl. failures | Graded only | Input incl. cache | Output | Cache hit | Seconds | USD estimate |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const arm of arms) {
    const rows = runs.filter(r => ids.has(r.id) && r.arm === arm);
    const n = rows.filter(r => r.grade).length;
    const total = sum(rows, input);
    lines.push(`| ${arm} | ${n}/${rows.length} | ${rate(sum(rows, score), rows.length)} | ${rate(sum(rows, score), n)} | ${total} | ${sum(rows, r => r.usage.output)} | ${rate(sum(rows, r => r.usage.cacheRead), total)} | ${(sum(rows, r => r.elapsedMs) / 1000).toFixed(1)} | ${sum(rows, usd).toFixed(3)} |`);
  }
  lines.push("", "Seconds are summed session durations, not parallel wall-clock. USD is Pi's estimate, not an invoice. Judge is excluded above.", "",
    "| Case | Category / metric | Arm | Score | Cuts | Warnings | Note writes | Reads | Steps | Input | Output | Cache read | Seconds | USD |",
    "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of runs) {
    const value = r.grade ? +r.grade.score.toFixed(4) : r.errors.length ? "FAIL" : "UNSCORED";
    lines.push(`| ${r.id} | ${r.category} / ${r.metric} | ${r.arm} | ${value} | ${r.cuts} | ${r.warnings} | ${r.ops.create + r.ops.update} | ${r.ops.read} | ${r.steps} | ${input(r)} | ${r.usage.output} | ${r.usage.cacheRead} | ${(r.elapsedMs / 1000).toFixed(1)} | ${usd(r).toFixed(3)} |`);
  }
  lines.push("", "## Diagnostics", "", "Steps count assistant messages; successful summary token usage is included in cost, not steps.", "");
  if (runs.some(r => r.aboveWindow)) {
    lines.push("**Window overrun:** the configured window is a Pi-side simulation. Some calls exceeded it. Scores are not strict window-limited results.", "");
  }
  lines.push("Failed summary calls may be absent from Pi token totals. An unavailable failure count is shown as —.", "",
    "| Case | Arm | Summary output | Warnings with write | Above window | Length stops | Tool errors | Overflow errors | Failed compactions | Peak |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of runs) lines.push(`| ${r.id} | ${r.arm} | ${r.summaries.output} | ${r.warningsWithWrite} | ${r.aboveWindow} | ${r.lengthStops} | ${r.toolErrors} | ${r.overflows} | ${r.compactionFailures?.length ?? "—"} | ${r.peak} |`);
  const notes = runs.filter(r => r.arm === "notepad");
  lines.push("", "## Notepad after the first warning", "",
    "| Case | Stop reason | Output tokens | Attempted write | Saved after first warning before next cut | Writes before first cut | Failed writes (whole session) |",
    "|---|---|---:|---|---|---:|---:|");
  for (const r of notes) {
    const reply = r.firstWarningReply;
    lines.push(`| ${r.id} | ${reply?.stop ?? "—"} | ${reply?.output ?? "—"} | ${reply?.attemptedWrite ?? "—"} | ${r.firstWarningSaved ?? "—"} | ${r.writesBeforeFirstCut} | ${r.failedWrites} |`);
  }
  lines.push("", `Judge cost estimate: $${sum(runs, r => r.grade?.usage?.cost.total ?? 0).toFixed(4)}.`);
  writeFileSync(join(out, "summary.json"), JSON.stringify(runs, null, 2));
  writeFileSync(join(out, "report.md"), lines.join("\n") + "\n");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const label = process.argv[2] ?? "pilot";
  if (!/^[\w-]+$/.test(label)) throw new Error("Invalid label");
  report(join(import.meta.dirname, "results", label));
}
