import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Run, Arm, runArm } from "./runner.ts";
import type { grade } from "./grade.ts";

export function save(path: string, data: unknown) {
  const tmp = path + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, path);
}

export type GradedRun = Run & { grade?: Awaited<ReturnType<typeof grade>> };

// Checkpoint the expensive history replay first. If the judge fails, resume at
// the verdict instead of charging for another session.
export async function resume(dir: string, arm: Arm, retry: boolean,
  execute: () => ReturnType<typeof runArm>, evaluate: (answer: string) => ReturnType<typeof grade>) {
  const path = join(dir, arm + ".json");
  let record: GradedRun | undefined = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  if (!record || (retry && record.errors.length)) {
    const { run, branch } = await execute();
    writeFileSync(join(dir, arm + ".jsonl"), branch.map(e => JSON.stringify(e)).join("\n") + "\n");
    save(path, run);
    record = run;
  }
  if (!record.errors.length && !record.grade) {
    record.grade = await evaluate(record.answer);
    save(path, record);
  }
  return record;
}
