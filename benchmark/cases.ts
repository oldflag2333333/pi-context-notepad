import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asyncBufferFromFile, parquetReadObjects } from "hyparquet";
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import { dataDir, splits } from "./sources.ts";

export type Question = {
  id: string; category: string; question: string; expected: string[];
  metric: "judge" | "event" | "f1" | "em" | "rougeL" | "recall10";
};
export type Case = Question & { dataset: "lme" | "mab"; history: string };
type Lme = {
  question_id: string; question_type: string; question: string; question_date: string; answer: string | number;
  haystack_dates: string[]; haystack_sessions: { role: string; content: string }[][];
};
type Mab = { context: string; questions: string[]; answers: string[][];
  metadata: { source: string; question_types?: string[]; question_ids?: string[] } };

export function lmeCase(q: Lme): Case {
  // Keep chronology and speaker roles, never expose has_answer or the gold session IDs.
  const history = q.haystack_sessions.map((turns, i) => [
    `Session ${i + 1} — ${q.haystack_dates[i]}`,
    ...turns.map(t => `${t.role}: ${t.content}`),
  ].join("\n")).join("\n\n");
  return { dataset: "lme", id: `lme-${q.question_id}`, category: q.question_type, history,
    question: `Current date: ${q.question_date}\n${q.question}`, expected: [String(q.answer)], metric: "judge" };
}

let movies: Map<string, string> | undefined;
function movieTitle(id: string) {
  if (!movies) {
    const mapping: Record<string, number> = JSON.parse(readFileSync(join(dataDir, "entity2id.json"), "utf8"));
    movies = new Map(Object.entries(mapping).map(([uri, n]) => [String(n),
      uri.split("/").at(-1)!.replace(/[_>-]/g, " ").replace(/\([^)]*\)/g, "").trim()]));
  }
  const title = movies.get(id);
  if (!title) throw new Error(`Unknown movie ID: ${id}`);
  return title;
}

function mabCase(row: Mab, rowIndex: number, qi: number): Case {
  const src = row.metadata.source;
  const metric = src.startsWith("eventqa") ? "event" : src.startsWith("factconsolidation") ? "f1"
    : src.startsWith("infbench") ? "rougeL" : src.startsWith("recsys") ? "recall10"
    : src.startsWith("longmemeval") ? "judge" : "em";
  const format = metric === "recall10" ? "\nRecommend ten movie titles, one per line. No numbering or commentary."
    : src.startsWith("icl_") ? "\nReturn only the class ID." : "";
  return { dataset: "mab", id: `mab-${src}-${rowIndex}-${qi}`, category: row.metadata.question_types?.[qi] ?? src,
    history: row.context, question: row.questions[qi] + format,
    expected: row.answers[qi].map(v => metric === "recall10" ? movieTitle(String(v)) : String(v)), metric };
}

export function loadLme(): Lme[] {
  return JSON.parse(readFileSync(join(dataDir, "longmemeval_s_cleaned.json"), "utf8"));
}
async function loadMab(split: string) {
  const file = await asyncBufferFromFile(join(dataDir, `${split}-00000-of-00001.parquet`));
  return await parquetReadObjects({ file }) as unknown as Mab[];
}

// One QA = one independent pair. Round-robin across categories before taking another question.
export async function* cases(dataset: string): AsyncGenerator<Case> {
  if (dataset === "pilot") {
    const lme = loadLme();
    for (const category of ["single-session-user", "multi-session", "knowledge-update"]) {
      yield lmeCase(lme.find(q => q.question_type === category && !q.question_id.endsWith("_abs"))!);
    }
    for (const [i, source] of ["eventqa_65536", "factconsolidation_mh_64k"].entries()) {
      const rows = await loadMab(splits[i]);
      const row = rows.findIndex(r => r.metadata.source === source);
      yield mabCase(rows[row], row, 0);
    }
  } else if (dataset === "long") {
    // Fixed rows in the pinned MAB release; question zero in each, no truncation.
    const [retrieval, conflict] = await Promise.all([loadMab(splits[0]), loadMab(splits[1])]);
    yield mabCase(conflict[3], 3, 0);
    yield mabCase(retrieval[1], 1, 0);
    yield mabCase(retrieval[17], 17, 0);
    yield mabCase(retrieval[5], 5, 0);
    yield mabCase(conflict[7], 7, 0);
  } else if (dataset === "lme") {
    for (const q of loadLme()) yield lmeCase(q);
  } else if (dataset === "mab") {
    const groups = await Promise.all(splits.map(loadMab));
    const maxQuestions = Math.max(...groups.flat().map(r => r.questions.length));
    for (let qi = 0; qi < maxQuestions; qi++) {
      for (let i = 0; i < Math.max(...groups.map(g => g.length)); i++) {
        for (const rows of groups) {
          const row = rows[i];
          if (row && qi < row.questions.length) yield mabCase(row, i, qi);
        }
      }
    }
  } else throw new Error("Expected --dataset pilot, long, lme or mab");
}

// Prefer paragraph/line breaks; even a long unbroken line is split losslessly.
export function batches(text: string, maxTokens: number) {
  const result: string[] = [];
  let parts: string[] = [], size = 0;
  const flush = () => { if (parts.length) result.push(parts.join("")); parts = []; size = 0; };
  function add(line: string) {
    const length = encode(line).length;
    if (length > maxTokens) {
      const chars = Array.from(line);
      const mid = Math.floor(chars.length / 2);
      if (!mid) throw new Error("Batch size too small");
      add(chars.slice(0, mid).join(""));
      add(chars.slice(mid).join(""));
      return;
    }
    if (size + length > maxTokens) flush();
    parts.push(line);
    size += length;
  }
  for (const line of text.split(/(?<=\n)/)) add(line);
  flush();
  return result;
}
