import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const CONFIG = {
  apiUrl: "http://localhost:3000",
  token: "mul_864c7d75a1eb10d44cf7718486cf29266a133f7f",
  workspaceId: "34b097d9-927d-4c4e-afa8-fe03e014a5b6",
  runtimeId: "eee687fc-40be-420b-8340-706ae1a33e75",
  pollIntervalMs: 5_000,
  taskTimeoutMs: 300_000, // 5 minutes
  agentIdsPath: join(__dirname, "../agent-ids.json"),
} as const;

export interface AgentIds {
  agent1_analyst: string;
  agent2_checker: string;
  agent3_clarifier: string;
  agent4_normalizer: string;
  agent5_designer: string;
}

export function loadAgentIds(): AgentIds {
  try {
    return JSON.parse(readFileSync(CONFIG.agentIdsPath, "utf-8")) as AgentIds;
  } catch {
    throw new Error(
      `agent-ids.json not found. Run "npm run setup" first to create the agents.`
    );
  }
}
