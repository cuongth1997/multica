/**
 * workflow-controller.ts
 *
 * Orchestrates the 5-agent Requirement-to-Test workflow:
 *   Agent 1: Analyze requirement
 *   Agent 2: Check completeness
 *   Agent 3: Clarify / generate assumptions
 *   Agent 4: Normalize requirement
 *   Agent 5: Design test cases
 *
 * Usage:
 *   npm run workflow -- "Cho phép khách hàng thanh toán đơn hàng bằng thẻ, nếu lỗi thì báo lại."
 *   npm run workflow                          # prompts for input interactively
 */

import { createInterface } from "readline";
import { writeFileSync, appendFileSync } from "fs";
import { CONFIG, loadAgentIds } from "./config.js";
import { MulticaClient, type AgentTask } from "./client.js";

// ─────────────────────────────────────────────────────────────────────────────
// Types for structured agent outputs
// ─────────────────────────────────────────────────────────────────────────────

interface AnalysisOutput {
  feature: string;
  actors: string[];
  main_flow: string[];
  business_rules_found: string[];
  goal: string;
}

interface CompletenessOutput {
  completeness_score: number;
  missing_critical: string[];
  missing_minor: string[];
  can_proceed: boolean;
}

interface Assumption {
  assumption: string;
  rationale: string;
  confidence: number;
  risk: "low" | "medium" | "high";
  needs_review: true;
}

interface ClarifierOutput {
  status: "NEED_CLARIFICATION" | "CAN_PROCEED";
  questions_for_user: string[];
  assumptions_made: Assumption[];
}

interface NormalizerOutput {
  normalized_requirement: string;
}

interface TestCase {
  id: string;
  category: string;
  title: string;
  preconditions: string[];
  steps: string[];
  expected_result: string;
}

interface DesignerOutput {
  test_cases: TestCase[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function parseJsonBlock<T>(text: string): T {
  // Find the LAST ```json...``` block (agent may have text after it)
  const matches = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  const last = matches[matches.length - 1];
  if (!last || !last[1]) {
    throw new Error(
      `No JSON block found in agent output.\n\nOutput was:\n${text.slice(-600)}`
    );
  }
  return JSON.parse(last[1].trim()) as T;
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// getAgentOutput extracts the structured output from a completed task.
//
// Multica agents are instructed to post results as issue comments via
// `multica issue comment add`. The raw task.result.output is often empty
// because the agent's terminal text is not captured — only issue comments are
// visible. So we:
//   1. Try task.result.output first (works if the agent's last message has the JSON).
//   2. Fall back to the most recent agent comment posted after the task was created.
async function getAgentOutput(
  client: MulticaClient,
  issueId: string,
  task: AgentTask
): Promise<string> {
  // Try direct task output first
  const directOutput = task.result?.output ?? "";
  if (directOutput && /```json[\s\S]*?```/.test(directOutput)) {
    return directOutput;
  }

  // Fall back: read the latest agent comment posted since this task was created
  const comments = await client.listComments(issueId, task.created_at);
  const agentComments = comments.filter((c) => c.author_type === "agent");

  if (agentComments.length > 0) {
    return agentComments[agentComments.length - 1].content;
  }

  // Last resort: get all comments (in case of clock skew) and find latest agent comment
  const allComments = await client.listComments(issueId);
  const allAgentComments = allComments.filter((c) => c.author_type === "agent");

  if (allAgentComments.length > 0) {
    return allAgentComments[allAgentComments.length - 1].content;
  }

  // Return direct output even if empty — parseJsonBlock will give a clear error
  return directOutput;
}

async function waitForTask(
  client: MulticaClient,
  issueId: string,
  stepLabel: string
): Promise<AgentTask> {
  const deadline = Date.now() + CONFIG.taskTimeoutMs;
  let lastStatus = "";

  while (Date.now() < deadline) {
    const tasks = await client.listTasksByIssue(issueId);
    const latest = tasks[0];

    if (!latest) {
      await sleep(CONFIG.pollIntervalMs);
      continue;
    }

    if (latest.status !== lastStatus) {
      process.stdout.write(`\r  [${stepLabel}] status: ${latest.status}      `);
      lastStatus = latest.status;
    }

    if (latest.status === "completed") {
      process.stdout.write("\n");
      return latest;
    }

    if (latest.status === "failed" || latest.status === "cancelled") {
      process.stdout.write("\n");
      throw new Error(
        `Task ${latest.status}: ${latest.error ?? "no error details"}`
      );
    }

    await sleep(CONFIG.pollIntervalMs);
  }

  throw new Error(`Timeout waiting for task after ${CONFIG.taskTimeoutMs / 1000}s`);
}

async function askUser(questions: string[]): Promise<Record<string, string>> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  const ask = (q: string) =>
    new Promise<string>((resolve) => rl.question(q, resolve));

  console.log("\n" + "─".repeat(60));
  console.log("NEED CLARIFICATION — Please answer the following questions:");
  console.log("─".repeat(60) + "\n");

  const answers: Record<string, string> = {};
  for (let i = 0; i < questions.length; i++) {
    console.log(`Q${i + 1}: ${questions[i]}`);
    const answer = await ask("Your answer: ");
    answers[`Q${i + 1}`] = answer.trim();
    console.log();
  }

  rl.close();
  return answers;
}

function buildStep2Context(requirement: string, analysis: AnalysisOutput): string {
  return `ORIGINAL REQUIREMENT:
${requirement}

── STEP 1: REQUIREMENT ANALYSIS ──
${JSON.stringify(analysis, null, 2)}

TASK: Check if the above requirement has sufficient information to write test cases.`;
}

function buildStep3Context(
  requirement: string,
  analysis: AnalysisOutput,
  completeness: CompletenessOutput
): string {
  return `ORIGINAL REQUIREMENT:
${requirement}

── STEP 1: REQUIREMENT ANALYSIS ──
${JSON.stringify(analysis, null, 2)}

── STEP 2: COMPLETENESS CHECK ──
${JSON.stringify(completeness, null, 2)}

TASK: For each CRITICAL missing item generate a clarification question. For each MINOR missing item generate a controlled assumption.`;
}

function buildStep4Context(
  requirement: string,
  analysis: AnalysisOutput,
  completeness: CompletenessOutput,
  clarifier: ClarifierOutput,
  answers: Record<string, string>
): string {
  const answersSection =
    Object.keys(answers).length > 0
      ? `\n── CLARIFICATION ANSWERS ──\n${Object.entries(answers)
          .map(([q, a]) => `${q}: ${a}`)
          .join("\n")}`
      : "";

  return `ORIGINAL REQUIREMENT:
${requirement}

── STEP 1: REQUIREMENT ANALYSIS ──
${JSON.stringify(analysis, null, 2)}

── STEP 2: COMPLETENESS CHECK ──
${JSON.stringify(completeness, null, 2)}
${answersSection}
── STEP 3: ASSUMPTIONS ──
${JSON.stringify(clarifier.assumptions_made, null, 2)}

TASK: Combine all of the above into a single, clear, structured requirement specification.`;
}

function buildStep5Context(
  normalizedRequirement: string
): string {
  return `NORMALIZED REQUIREMENT:

${normalizedRequirement}

TASK: Design comprehensive test cases covering all scenarios in the requirement above.`;
}

function renderTestCases(testCases: TestCase[]): string {
  const byCategory = testCases.reduce(
    (acc, tc) => {
      (acc[tc.category] ??= []).push(tc);
      return acc;
    },
    {} as Record<string, TestCase[]>
  );

  const lines: string[] = ["# Test Cases\n"];

  for (const [category, cases] of Object.entries(byCategory)) {
    lines.push(`## ${category.toUpperCase()} (${cases.length})\n`);
    for (const tc of cases) {
      lines.push(`### ${tc.id} — ${tc.title}`);
      if (tc.preconditions.length) {
        lines.push("**Preconditions:**");
        tc.preconditions.forEach((p) => lines.push(`- ${p}`));
      }
      lines.push("\n**Steps:**");
      tc.steps.forEach((s) => lines.push(s));
      lines.push(`\n**Expected:** ${tc.expected_result}\n`);
    }
  }

  return lines.join("\n");
}

let _logFile = "";

function initLog(issueId: string): string {
  _logFile = `workflow-log-${issueId.slice(0, 8)}.txt`;
  writeFileSync(_logFile, `=== Workflow Log — ${new Date().toISOString()} ===\n\n`);
  return _logFile;
}

function logAgentOutput(step: string, agentName: string, rawOutput: string) {
  const sep = "─".repeat(60);
  const entry = [
    `${sep}`,
    `[${step}] ${agentName}  (${new Date().toISOString()})`,
    sep,
    rawOutput || "(empty — no output captured)",
    "",
  ].join("\n");

  appendFileSync(_logFile, entry + "\n");

  // Console: first 3 lines of output so developer can see at a glance
  const preview = rawOutput
    .split("\n")
    .filter((l) => l.trim())
    .slice(0, 3)
    .map((l) => `    ${l.slice(0, 120)}`)
    .join("\n");
  console.log(`  └─ raw output preview:\n${preview || "    (empty)"}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Main workflow
// ─────────────────────────────────────────────────────────────────────────────

async function runWorkflow(requirement: string) {
  const agentIds = loadAgentIds();
  const client = new MulticaClient(CONFIG.apiUrl, CONFIG.token, CONFIG.workspaceId);

  console.log("\n=== AI Requirement-to-Test Workflow ===\n");
  console.log(`Requirement: ${requirement.slice(0, 120)}${requirement.length > 120 ? "…" : ""}\n`);

  // ── Step 1: Requirement Analysis ──────────────────────────────────────────

  console.log("[1/5] Requirement Analysis...");

  const issue = await client.createIssue({
    title: `[Workflow] ${requirement.slice(0, 80)}`,
    description: `ORIGINAL REQUIREMENT:\n${requirement}\n\nTASK: Analyze this requirement and extract structured information.`,
    status: "in_progress",
    assignee_type: "agent",
    assignee_id: agentIds.agent1_analyst,
  });

  console.log(`  Issue created: ${issue.identifier} (${issue.id})`);
  const logFile = initLog(issue.id);
  console.log(`  Log file: ${logFile}`);

  const task1 = await waitForTask(client, issue.id, "Agent 1");
  const output1 = await getAgentOutput(client, issue.id, task1);
  logAgentOutput("1/5", "Requirement Analyst", output1);
  const analysis = parseJsonBlock<AnalysisOutput>(output1);

  console.log(`  Feature: ${analysis.feature}`);
  console.log(`  Actors:  ${analysis.actors.join(", ")}`);

  // ── Step 2: Completeness Check ────────────────────────────────────────────

  console.log("\n[2/5] Completeness Check...");

  await client.updateIssue(issue.id, {
    description: buildStep2Context(requirement, analysis),
    status: "in_progress",
    assignee_type: "agent",
    assignee_id: agentIds.agent2_checker,
  });

  const task2 = await waitForTask(client, issue.id, "Agent 2");
  const output2 = await getAgentOutput(client, issue.id, task2);
  logAgentOutput("2/5", "Completeness Checker", output2);
  const completeness = parseJsonBlock<CompletenessOutput>(output2);

  console.log(`  Score: ${completeness.completeness_score}/100`);
  console.log(`  Critical gaps: ${completeness.missing_critical.length}`);
  console.log(`  Minor gaps: ${completeness.missing_minor.length}`);

  // ── Step 3: Clarify / Generate Assumptions ────────────────────────────────

  console.log("\n[3/5] Clarification & Assumptions...");

  await client.updateIssue(issue.id, {
    description: buildStep3Context(requirement, analysis, completeness),
    status: "in_progress",
    assignee_type: "agent",
    assignee_id: agentIds.agent3_clarifier,
  });

  const task3 = await waitForTask(client, issue.id, "Agent 3");
  const output3 = await getAgentOutput(client, issue.id, task3);
  logAgentOutput("3/5", "Clarifier", output3);
  const clarifier = parseJsonBlock<ClarifierOutput>(output3);

  let answers: Record<string, string> = {};

  if (clarifier.status === "NEED_CLARIFICATION") {
    await client.updateIssue(issue.id, { status: "blocked" });
    answers = await askUser(clarifier.questions_for_user);
    await client.updateIssue(issue.id, { status: "in_progress" });
  } else {
    console.log(`  All gaps handled via assumptions (${clarifier.assumptions_made.length} assumptions).`);
  }

  if (clarifier.assumptions_made.length > 0) {
    console.log(`  Assumptions made:`);
    clarifier.assumptions_made.forEach((a) =>
      console.log(`    [${a.risk.toUpperCase()}] ${a.assumption}`)
    );
  }

  // ── Step 4: Normalize Requirement ─────────────────────────────────────────

  console.log("\n[4/5] Normalizing Requirement...");

  await client.updateIssue(issue.id, {
    description: buildStep4Context(requirement, analysis, completeness, clarifier, answers),
    status: "in_progress",
    assignee_type: "agent",
    assignee_id: agentIds.agent4_normalizer,
  });

  const task4 = await waitForTask(client, issue.id, "Agent 4");
  const output4 = await getAgentOutput(client, issue.id, task4);
  logAgentOutput("4/5", "Requirement Normalizer", output4);
  const normalizer = parseJsonBlock<NormalizerOutput>(output4);

  console.log(`  Normalized requirement: ${normalizer.normalized_requirement.length} chars`);

  // ── Step 5: Design Test Cases ─────────────────────────────────────────────

  console.log("\n[5/5] Designing Test Cases...");

  await client.updateIssue(issue.id, {
    description: buildStep5Context(normalizer.normalized_requirement),
    status: "in_progress",
    assignee_type: "agent",
    assignee_id: agentIds.agent5_designer,
  });

  const task5 = await waitForTask(client, issue.id, "Agent 5");
  const output5 = await getAgentOutput(client, issue.id, task5);
  logAgentOutput("5/5", "Test Case Designer", output5);
  const designer = parseJsonBlock<DesignerOutput>(output5);

  // Mark issue done
  await client.updateIssue(issue.id, { status: "done" });

  // ── Output ────────────────────────────────────────────────────────────────

  const summary = renderTestCases(designer.test_cases);
  const outFile = `test-cases-${issue.id.slice(0, 8)}.md`;
  writeFileSync(outFile, summary);

  console.log("\n" + "═".repeat(60));
  console.log(`DONE — ${designer.test_cases.length} test cases generated`);
  console.log(`Issue : ${issue.identifier} (status: done)`);
  console.log(`Output: ${outFile}`);

  if (clarifier.assumptions_made.some((a) => a.needs_review)) {
    console.log("\nREVIEW REQUIRED — The following assumptions need confirmation:");
    clarifier.assumptions_made.forEach((a, i) =>
      console.log(`  ${i + 1}. [${a.risk.toUpperCase()}] ${a.assumption}`)
    );
  }

  console.log("═".repeat(60) + "\n");

  console.log(summary);
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  let requirement = process.argv.slice(2).join(" ").trim();

  if (!requirement) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    requirement = await new Promise<string>((resolve) =>
      rl.question("Enter requirement: ", (ans) => {
        rl.close();
        resolve(ans.trim());
      })
    );
  }

  if (!requirement) {
    console.error("No requirement provided.");
    process.exit(1);
  }

  await runWorkflow(requirement);
}

main().catch((err) => {
  console.error("\nWorkflow failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
