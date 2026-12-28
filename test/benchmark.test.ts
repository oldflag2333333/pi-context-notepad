import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxProvider, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import { batches, lmeCase, type Question } from "../benchmark/cases.ts";
import { deterministic, grade, judgePrompt } from "../benchmark/grade.ts";
import { benchmarkModel, measure, prompts, runArm } from "../benchmark/runner.ts";
import { report } from "../benchmark/report.ts";
import { resume } from "../benchmark/store.ts";

const q: Question = { id: "test", question: "Which?", expected: ["green apple"], category: "knowledge-update", metric: "judge" };

test("dataset adapter preserves history and dates, withholding the answer and provenance flags", () => {
  const turn = { role: "user", content: "Test", has_answer: true };
  const c = lmeCase({ question_id: "a", question_type: "multi-session", question: "query", question_date: "today",
    answer: "GOLD", haystack_dates: ["yesterday"], haystack_sessions: [[turn]] });
  const data = c.history + "\n" + "长文本🌿".repeat(50) + "\n\n" + "abc ".repeat(130);
  const chunks = batches(data, 48);
  assert.equal(chunks.join(""), data);
  assert.ok(chunks.every(chunk => encode(chunk).length <= 48));
  const items = prompts(chunks, c.question, "natural");
  assert.match(items[0], /yesterday/);
  assert.doesNotMatch(items.join(""), /GOLD|has_answer|notepad|remember/);
  assert.doesNotMatch(items.slice(0, -1).join(""), /query/);
  assert.match(items.at(-1)!, /today\nquery/);
});

test("a scaled context can use the model output limit without changing the original model", () => {
  const model = fauxProvider({ models: [{ id: "large", contextWindow: 872000, maxTokens: 128000 }] }).getModel();
  const config = { window: 272000, batch: 12288, mode: "standard" as const, timeout: 900000 };
  assert.equal(benchmarkModel(model, config).maxTokens, 4096);
  const scaled = benchmarkModel(model, { ...config, maxOutput: "model" });
  assert.equal(scaled.maxTokens, 128000);
  assert.equal(scaled.contextWindow, 272000);
  assert.equal(model.contextWindow, 872000);
  assert.equal(benchmarkModel(model, { ...config, maxOutput: 200000 }).maxTokens, 128000);
});

test("a later successful write does not mask a missed first warning", () => {
  const s = SessionManager.inMemory();
  const first = s.appendCustomMessageEntry("notepad:warning", "one", false);
  s.appendCompaction("cut", first, 250000);
  s.appendCustomMessageEntry("notepad:warning", "two", false);
  s.appendCustomEntry("notepad", { action: "write", id: "a", title: "Title", content: "Note" });
  const metrics = measure(s.getBranch(), 272000);
  assert.equal(metrics.firstWarningSaved, false);
  assert.equal(metrics.writesBeforeFirstCut, 0);
  assert.equal(metrics.warningsWithWrite, 1);
});

test("task-specific scoring and judge isolation", () => {
  assert.equal(deterministic({ ...q, metric: "em" }, "Answer: A green apple!"), 1);
  assert.equal(deterministic({ ...q, metric: "event" }, "The Green Apple."), 1);
  assert.equal(deterministic({ ...q, metric: "f1" }, "red apple"), 0.5);
  assert.equal(deterministic({ ...q, metric: "rougeL" }, "apple green"), 0.5);
  assert.equal(deterministic({ ...q, metric: "recall10" }, "1. Green Apple (2005)\n2. Orange"), 1);
  assert.doesNotMatch(judgePrompt(q, "pear"), /notepad|native/);
  assert.match(judgePrompt(q, "pear"), /current answer/);
});

test("paired isolated SDK sessions exercise both compression paths and account for summaries separately", async t => {
  const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false, modelsPath: null });
  const dir = mkdtempSync(join(tmpdir(), "pi-bench-test-"));
  t.after(async () => { await runtime.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const target = join(dir, q.id);
  mkdirSync(target);
  writeFileSync(join(target, "question.json"), JSON.stringify(q));
  const f = fauxProvider({ models: [{ id: "local", contextWindow: 32768, maxTokens: 4096 }] });
  const inputs = prompts(Array(10).fill("x".repeat(15000)), "Question", "standard");
  for (const arm of ["native", "notepad"] as const) {
    f.setResponses(Array.from({ length: 25 }, () => reply("OK")));
    const { run, branch } = await runArm(arm, inputs, { window: 32768, batch: 4096, mode: "standard", timeout: 5000 },
      f.getModel(), runtime, () => {}, pi => pi.registerProvider(f.provider));
    assert.deepEqual(run.errors, []);
    assert.ok(run.cuts > 0);
    assert.equal(run.nativeCuts > 0, arm === "native");
    assert.equal(run.summaries.output > 0, arm === "native");
    assert.equal(run.warnings > 0, arm === "notepad");
    assert.equal(run.steps, inputs.length);
    assert.equal(branch.filter(e => e.type === "message" && e.message.role === "user").length, inputs.length);
    f.setResponses([reply("YES")]);
    const unexpected = async (): Promise<never> => { throw new Error("Unexpected replay"); };
    await assert.rejects(resume(target, arm, false, async () => ({ run, branch }), async () => {
      throw new Error("Judge unavailable");
    }), /Judge unavailable/);
    const record = await resume(target, arm, false, unexpected, answer => grade(q, answer, runtime, f.getModel()));
    assert.equal(record.grade?.score, 1);
    assert.deepEqual(await resume(target, arm, true, unexpected, unexpected), record);
  }
  report(dir);
  const md = readFileSync(join(dir, "report.md"), "utf8");
  assert.match(md, /native/);
  assert.match(md, /notepad/);
});
