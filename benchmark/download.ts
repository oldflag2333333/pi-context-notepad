import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { dataDir, datasets, splits } from "./sources.ts";

mkdirSync(dataDir, { recursive: true });
for (const [name, { repo, revision }] of Object.entries(datasets)) {
  const files = name === "lme" ? ["longmemeval_s_cleaned.json"]
    : [...splits.map(s => `data/${s}-00000-of-00001.parquet`), "entity2id.json"];
  for (const file of files) {
    const target = join(dataDir, file.split("/").at(-1)!);
    if (existsSync(target)) continue;
    console.log("Downloading", file);
    execFileSync("curl", ["-fsSL", "--retry", "3", "--connect-timeout", "20", "--max-time", "600",
      "-o", target + ".part", `https://huggingface.co/datasets/${repo}/resolve/${revision}/${file}`], { stdio: "inherit" });
    renameSync(target + ".part", target);
  }
}
