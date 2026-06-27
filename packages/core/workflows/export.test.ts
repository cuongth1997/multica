import { describe, expect, it } from "vitest";
import type { WorkflowRun } from "../types";
import { extractTestCases } from "./export";

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: "run-1",
    workspace_id: "ws-1",
    requirement: "Test requirement",
    current_step: 5,
    status: "done",
    steps: [],
    agent_ids: [],
    retry_count: 0,
    max_retries: 3,
    last_error: null,
    issue_id: "issue-1",
    created_by: "user-1",
    created_at: "2026-06-26T00:00:00Z",
    updated_at: "2026-06-26T00:00:00Z",
    ...overrides,
  };
}

describe("extractTestCases", () => {
  it("reads test_cases directly from step 5 data", () => {
    const run = makeRun({
      steps: [{ step: 5, status: "ok", data: { test_cases: [{ id: "TC-001", category: "positive", title: "x" }] } }],
    });
    expect(extractTestCases(run)).toEqual([{ id: "TC-001", category: "positive", title: "x" }]);
  });

  it("recovers test_cases from a comment posted as a bare {test_cases} payload", () => {
    const run = makeRun({ steps: [{ step: 5, status: "ok", data: { raw_output: "see comment" } }] });
    const comment = '```json\n{"test_cases": [{"id": "TC-001", "category": "positive", "title": "x"}]}\n```';
    expect(extractTestCases(run, [comment])).toEqual([{ id: "TC-001", category: "positive", title: "x" }]);
  });

  it("recovers test_cases from a comment posted as a full step-output envelope", () => {
    // Some agents reply with the orchestrator's own step schema
    // ({step, status, data: {test_cases: [...]}}) instead of a bare payload.
    const run = makeRun({ steps: [{ step: 5, status: "ok", data: { raw_output: "see comment" } }] });
    const comment =
      '```json\n{"step": 5, "status": "ok", "data": {"test_cases": [{"id": "TC-001", "category": "positive", "title": "x"}]}}\n```';
    expect(extractTestCases(run, [comment])).toEqual([{ id: "TC-001", category: "positive", title: "x" }]);
  });

  it("returns an empty array when nothing recovers", () => {
    const run = makeRun({ steps: [{ step: 5, status: "ok", data: { raw_output: "no structured payload here" } }] });
    expect(extractTestCases(run, ["not json at all"])).toEqual([]);
  });
});
