import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import type { WorkflowRun } from "@multica/core/types";

const mockListTimeline = vi.hoisted(() => vi.fn());

vi.mock("@multica/core/api", () => ({
  api: { listTimeline: mockListTimeline },
}));

import { CoverageHeatmap } from "./coverage-heatmap";

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: "run-1",
    workspace_id: "ws-1",
    requirement: "Đăng ký user mới",
    current_step: 5,
    status: "done",
    steps: [
      { step: 1, status: "ok", data: { feature: "Đăng ký user mới" } },
      { step: 5, status: "ok", data: { raw_output: "see comment" } },
    ],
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

describe("CoverageHeatmap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders nothing while step 5 has no test_cases and the run has no issue_id to recover from", () => {
    const run = makeRun({ issue_id: null });
    const { container } = render(<CoverageHeatmap run={run} />);
    expect(container).toBeEmptyDOMElement();
    expect(mockListTimeline).not.toHaveBeenCalled();
  });

  it("recovers test_cases from an issue comment posted as a full step-output envelope and renders the matrix", async () => {
    const run = makeRun();
    mockListTimeline.mockResolvedValue([
      {
        type: "comment",
        id: "c1",
        actor_type: "agent",
        actor_id: "agent-1",
        created_at: "2026-06-26T03:33:25Z",
        content:
          '```json\n{"step": 5, "status": "ok", "data": {"test_cases": [{"id": "TC-001", "category": "positive", "title": "Đăng ký thành công"}]}}\n```',
      },
    ]);

    render(<CoverageHeatmap run={run} />);

    expect(await screen.findByText(/ISTQB Traceability Matrix/i)).toBeInTheDocument();
    expect(mockListTimeline).toHaveBeenCalledWith("issue-1");
  });

  it("renders nothing if comment recovery finds no test_cases either", async () => {
    const run = makeRun();
    mockListTimeline.mockResolvedValue([
      { type: "comment", id: "c1", actor_type: "agent", actor_id: "agent-1", created_at: "2026-06-26T03:33:25Z", content: "no payload here" },
    ]);

    const { container } = render(<CoverageHeatmap run={run} />);

    await waitFor(() => expect(mockListTimeline).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});
