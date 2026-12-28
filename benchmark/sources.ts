import { join } from "node:path";

export const dataDir = join(import.meta.dirname, "data");
export const datasets = {
  lme: { repo: "xiaowu0162/longmemeval-cleaned", revision: "98d7416c24c778c2fee6e6f3006e7a073259d48f" },
  mab: { repo: "ai-hyz/MemoryAgentBench", revision: "7ea066982b140a19337e17e60d45d4076e042faf" },
};
export const splits = ["Accurate_Retrieval", "Conflict_Resolution", "Long_Range_Understanding", "Test_Time_Learning"];
