/**
 * setup-agents.ts
 *
 * Run ONCE to bootstrap the 5 workflow agents in the Multica workspace.
 * Saves the generated agent IDs to agent-ids.json for use by
 * workflow-controller.ts.
 *
 * Usage: npm run setup
 */

import { writeFileSync } from "fs";
import { CONFIG, type AgentIds } from "./config.js";
import { MulticaClient } from "./client.js";
import { AGENT_PROMPTS } from "./prompts.js";

const client = new MulticaClient(CONFIG.apiUrl, CONFIG.token, CONFIG.workspaceId);

interface AgentDefinition {
  key: keyof AgentIds;
  name: string;
  description: string;
  promptKey: keyof typeof AGENT_PROMPTS;
  model: string;
}

const AGENT_DEFINITIONS: AgentDefinition[] = [
  {
    key: "agent1_analyst",
    name: "WF: Requirement Analyst",
    description: "Step 1 — Reads a raw requirement and extracts actors, flows, and business rules",
    promptKey: "analyst",
    model: "claude-haiku-4-5-20251001",
  },
  {
    key: "agent2_checker",
    name: "WF: Completeness Checker",
    description: "Step 2 — Checks if the requirement has enough information to write test cases",
    promptKey: "checker",
    model: "claude-haiku-4-5-20251001",
  },
  {
    key: "agent3_clarifier",
    name: "WF: Clarifier & Assumption Generator",
    description: "Step 3 — Generates clarification questions for critical gaps and assumptions for minor gaps",
    promptKey: "clarifier",
    model: "claude-sonnet-4-6",
  },
  {
    key: "agent4_normalizer",
    name: "WF: Requirement Normalizer",
    description: "Step 4 — Merges original requirement, clarification answers, and assumptions into a clean spec",
    promptKey: "normalizer",
    model: "claude-haiku-4-5-20251001",
  },
  {
    key: "agent5_designer",
    name: "WF: Test Case Designer",
    description: "Step 5 — Designs comprehensive test cases from the normalized requirement",
    promptKey: "designer",
    model: "claude-haiku-4-5-20251001",
  },
];

async function findExistingAgent(name: string) {
  const agents = await client.listAgents();
  return agents.find((a) => a.name === name) ?? null;
}

async function upsertAgent(def: AgentDefinition) {
  const instructions = AGENT_PROMPTS[def.promptKey];

  const existing = await findExistingAgent(def.name);
  if (existing) {
    console.log(`  Updating existing agent: ${def.name} (${existing.id})`);
    const updated = await client.updateAgent(existing.id, { instructions });
    return updated;
  }

  console.log(`  Creating agent: ${def.name}`);
  return client.createAgent({
    name: def.name,
    description: def.description,
    instructions,
    runtime_id: CONFIG.runtimeId,
    model: def.model,
    visibility: "workspace",
    max_concurrent_tasks: 1,
  });
}

async function main() {
  console.log("=== Multica Workflow Agent Setup ===\n");
  console.log(`Workspace : ${CONFIG.workspaceId}`);
  console.log(`Runtime   : ${CONFIG.runtimeId}`);
  console.log(`API URL   : ${CONFIG.apiUrl}\n`);

  const agentIds: Partial<AgentIds> = {};

  for (const def of AGENT_DEFINITIONS) {
    try {
      const agent = await upsertAgent(def);
      agentIds[def.key] = agent.id;
      console.log(`  OK: ${agent.name} → ${agent.id}\n`);
    } catch (err) {
      console.error(`  FAILED: ${def.name}`);
      console.error(err);
      process.exit(1);
    }
  }

  writeFileSync(CONFIG.agentIdsPath, JSON.stringify(agentIds, null, 2));
  console.log(`\nAgent IDs saved to: ${CONFIG.agentIdsPath}`);
  console.log("\nSetup complete. You can now run: npm run workflow -- \"<your requirement>\"\n");
}

main();
