import { existsSync, mkdirSync, readFileSync } from "node:fs";
import * as http from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ModelRuntime, VERSION } from "@earendil-works/pi-coding-agent";
import { batches, cases } from "./cases.ts";
import { benchmarkModel, prompts, runArm, type Arm, type Options } from "./runner.ts";
import { resume, save } from "./store.ts";
import { datasets } from "./sources.ts";
import { grade } from "./grade.ts";
import { report } from "./report.ts";

const { values: args } = parseArgs({ options: {
  dataset: { type: "string", default: "pilot" }, limit: { type: "string", default: "5" },
  offset: { type: "string", default: "0" },
  "max-output": { type: "string" },
  window: { type: "string", default: "32768" }, batch: { type: "string", default: "4096" },
  mode: { type: "string", default: "standard" }, model: { type: "string", default: "openai-codex/gpt-6.3-astra" },
  judge: { type: "string" }, label: { type: "string", default: "pilot" }, timeout: { type: "string", default: "180" },
  "dry-run": { type: "boolean" }, "retry-failed": { type: "boolean" },
} });
function count(s: string) {
  if (!Number.isSafeInteger(+s) || +s < 1) throw new Error(`Invalid positive integer: ${s}`);
  return +s;
}
if (!/^[\w-]+$/.test(args.label)) throw new Error("Invalid label");
if (args.mode !== "standard" && args.mode !== "natural") throw new Error("Invalid mode");
const config: Options = { window: count(args.window), batch: count(args.batch), mode: args.mode, timeout: count(args.timeout) * 1000 };
if (args["max-output"] !== undefined) {
  config.maxOutput = args["max-output"] === "model" ? "model" : count(args["max-output"]);
}
if (config.window < 8192 || config.batch > config.window / 4) throw new Error("Use window >= 8192 and batch <= window / 4");
const limit = count(args.limit);
const offset = args.offset === "0" ? 0 : count(args.offset);
const out = join(import.meta.dirname, "results", args.label);
const meta = { version: 1, pi: VERSION, datasets, dataset: args.dataset, model: args.model, judge: args.judge ?? args.model, ...config };
function resolveModel(runtime: ModelRuntime, name: string) {
  const pos = name.indexOf("/");
  const m = runtime.getModel(name.slice(0, pos), name.slice(pos + 1));
  if (!m || !runtime.hasConfiguredAuth(m.provider)) throw new Error(`Model not configured: ${name}`);
  return m;
}
// The standalone SDK runner does not go through Pi CLI's proxy initialization.
if (!args["dry-run"] && (process.env.HTTPS_PROXY || process.env.https_proxy)) http.setGlobalProxyFromEnv?.();
const runtime = args["dry-run"] ? undefined : await ModelRuntime.create();
try {
  if (runtime) {
    mkdirSync(out, { recursive: true, mode: 0o700 });
    const path = join(out, "meta.json");
    if (existsSync(path) && JSON.stringify(JSON.parse(readFileSync(path, "utf8"))) !== JSON.stringify(meta)) {
      throw new Error("Configuration mismatch, use a new --label");
    }
    save(path, meta);
  }
  let index = 0, skipped = 0;
  for await (const { history, ...q } of cases(args.dataset)) {
    if (skipped++ < offset) continue;
    if (!/^[\w.*-]+$/.test(q.id)) throw new Error("Unsafe dataset identifier");
    const chunks = batches(history, config.batch);
    const inputs = prompts(chunks, q.question, config.mode);
    console.log(`${++index}/${limit} ${q.id}: ${q.category} · ${chunks.length} batches`);
    if (runtime) {
      const model = resolveModel(runtime, meta.model);
      const judge = resolveModel(runtime, meta.judge);
      if (config.window > model.contextWindow) throw new Error("Window exceeds model's context");
      const limits = benchmarkModel(model, config);
      console.log(`Model: ${model.provider}/${model.id}, window=${limits.contextWindow}, maxTokens=${limits.maxTokens}`);
      const pair = join(out, q.id);
      mkdirSync(pair, { recursive: true });
      save(join(pair, "question.json"), q);
      const arms: Arm[] = ["native", "notepad"];
      const outcomes = await Promise.allSettled(arms.map(async arm => {
        const record = await resume(pair, arm, !!args["retry-failed"],
          () => runArm(arm, inputs, config, model, runtime, (i, usage) => {
            console.log(new Date().toISOString(), q.id, arm, `${i}/${inputs.length}`, usage ?? "pruned");
          }),
          answer => grade(q, answer, runtime, judge));
        console.log(q.id, arm, "cuts", record.cuts, "score", record.grade?.score, "errors", record.errors);
        return record;
      }));
      for (const result of outcomes) if (result.status === "rejected") throw result.reason;
      if (outcomes.every(r => r.status === "fulfilled" && r.value.errors.length)) {
        throw new Error("Both arms failed; stopping. Check the logs before retrying.");
      }
    }
    if (index >= limit) break;
  }
  if (!index) throw new Error("No cases selected");
  if (runtime) report(out);
} finally {
  await runtime?.dispose();
}
