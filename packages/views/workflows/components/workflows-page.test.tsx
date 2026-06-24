import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// ---------------------------------------------------------------------------
// Constants hoisted so they are available inside vi.mock factories (which are
// evaluated before imports, at module-load time).
// ---------------------------------------------------------------------------

const WF_AGENT_NAMES = vi.hoisted(() => [
  "WF: Requirement Analyst",
  "WF: Completeness Checker",
  "WF: Clarifier & Assumption Generator",
  "WF: Requirement Normalizer",
  "WF: Test Case Designer",
]);

const FIVE_AGENT_IDS = vi.hoisted(() =>
  ["a1", "a2", "a3", "a4", "a5"].map(
    (x) => `00000000-0000-0000-0000-00000000000${x}`,
  ),
);

// ---------------------------------------------------------------------------
// Hoisted mock functions
// ---------------------------------------------------------------------------

const mockFindSimilarWorkflowRun = vi.hoisted(() => vi.fn());
const mockCreateMutateAsync = vi.hoisted(() => vi.fn());
const mockNavigationPush = vi.hoisted(() => vi.fn());
const mockIssueDetailPath = vi.hoisted(() =>
  vi.fn((id: string) => `/handler-tests/issues/${id}`),
);

// ---------------------------------------------------------------------------
// Module mocks — evaluated before imports
// ---------------------------------------------------------------------------

vi.mock("@multica/core/api", () => ({
  api: { findSimilarWorkflowRun: mockFindSimilarWorkflowRun },
}));

vi.mock("@multica/core/workflows/mutations", () => ({
  useCreateWorkflowRun: () => ({
    mutateAsync: mockCreateMutateAsync,
    isPending: false,
  }),
}));

// Options factories just need to produce distinguishable queryKeys.
vi.mock("@multica/core/workflows/queries", () => ({
  workflowListOptions: () => ({ queryKey: ["wf_runs"], queryFn: async () => ({ runs: [] }) }),
}));

vi.mock("@multica/core/workspace/queries", () => ({
  agentListOptions: () => ({ queryKey: ["ws_agents"], queryFn: async () => [] }),
}));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/paths", () => ({
  useWorkspacePaths: () => ({ issueDetail: mockIssueDetailPath }),
}));

vi.mock("../../navigation", () => ({
  useNavigation: () => ({ push: mockNavigationPush }),
}));

// useQuery is mocked to return 5 WF agents for the agents query so that
// StartDialog's canStart condition (agentIds?.length === 5) is satisfiable.
vi.mock("@tanstack/react-query", async () => {
  const actual = await vi.importActual<typeof import("@tanstack/react-query")>(
    "@tanstack/react-query",
  );
  return {
    ...actual,
    useQuery: (options: { queryKey: unknown[] }) => {
      if (Array.isArray(options.queryKey) && options.queryKey[0] === "ws_agents") {
        return {
          data: WF_AGENT_NAMES.map((name: string, i: number) => ({
            id: FIVE_AGENT_IDS[i],
            name,
          })),
          isLoading: false,
        };
      }
      // workflow runs query
      return { data: [], isLoading: false };
    },
  };
});

// Strip Base UI dialog portal/animation so jsdom can query the content.
vi.mock("@multica/ui/components/ui/dialog", () => ({
  Dialog: ({ children, open }: { children: ReactNode; open: boolean }) =>
    open ? <div data-testid="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

// ---------------------------------------------------------------------------
// Imports after mocks
// ---------------------------------------------------------------------------

import { WorkflowsPage } from "./workflows-page";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function renderPage() {
  return render(<WorkflowsPage />);
}

async function openStartDialog() {
  // The PageHeader always shows a "Chạy workflow" button. Click it.
  const buttons = screen.getAllByRole("button", { name: /chạy workflow/i });
  await userEvent.click(buttons[0]!);
}

async function typeRequirement(text: string) {
  const textarea = screen.getByPlaceholderText(/ví dụ/i);
  await userEvent.clear(textarea);
  await userEvent.type(textarea, text);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("WorkflowsPage — StartDialog similarity flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: no similar run, create succeeds
    mockFindSimilarWorkflowRun.mockResolvedValue({ run: null });
    mockCreateMutateAsync.mockResolvedValue({ id: "new-run-1" });
  });

  it("disables Bắt đầu button when textarea is empty", async () => {
    renderPage();
    await openStartDialog();
    expect(screen.getByRole("button", { name: /bắt đầu/i })).toBeDisabled();
  });

  it("calls findSimilarWorkflowRun with the trimmed requirement on submit", async () => {
    renderPage();
    await openStartDialog();
    await typeRequirement("  Cho phép thanh toán bằng thẻ tín dụng  ");

    await userEvent.click(screen.getByRole("button", { name: /bắt đầu/i }));

    await waitFor(() => {
      expect(mockFindSimilarWorkflowRun).toHaveBeenCalledWith(
        "Cho phép thanh toán bằng thẻ tín dụng",
      );
    });
  });

  it("calls createWorkflowRun directly when no similar run is found", async () => {
    mockFindSimilarWorkflowRun.mockResolvedValue({ run: null });
    renderPage();
    await openStartDialog();
    await typeRequirement("Cho phép thanh toán bằng thẻ tín dụng");

    await userEvent.click(screen.getByRole("button", { name: /bắt đầu/i }));

    await waitFor(() => {
      expect(mockCreateMutateAsync).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText(/yêu cầu tương tự/i)).not.toBeInTheDocument();
  });

  it("shows confirmation dialog instead of creating when a similar run is found", async () => {
    mockFindSimilarWorkflowRun.mockResolvedValue({
      run: {
        id: "old-run-1",
        requirement: "Cho phép khách hàng thanh toán đơn hàng bằng thẻ tín dụng/ghi nợ",
        issue_id: "issue-abc",
        created_at: new Date("2024-01-01T00:00:00Z").toISOString(),
        score: 0.75,
      },
    });

    renderPage();
    await openStartDialog();
    await typeRequirement("Cho phép thanh toán thẻ");

    await userEvent.click(screen.getByRole("button", { name: /bắt đầu/i }));

    await waitFor(() => {
      expect(screen.getByText(/yêu cầu tương tự đã có test case/i)).toBeInTheDocument();
    });
    // The old requirement text is shown in the dialog
    expect(
      screen.getByText(/Cho phép khách hàng thanh toán đơn hàng bằng thẻ tín dụng/),
    ).toBeInTheDocument();
    // Workflow has NOT been created yet
    expect(mockCreateMutateAsync).not.toHaveBeenCalled();
  });

  it("navigates to issue detail and closes when 'Xem test case cũ' is clicked", async () => {
    mockFindSimilarWorkflowRun.mockResolvedValue({
      run: {
        id: "old-run-1",
        requirement: "Cho phép thanh toán thẻ",
        issue_id: "issue-abc",
        created_at: new Date("2024-01-01T00:00:00Z").toISOString(),
        score: 0.8,
      },
    });

    renderPage();
    await openStartDialog();
    await typeRequirement("Cho phép thanh toán");
    await userEvent.click(screen.getByRole("button", { name: /bắt đầu/i }));
    await waitFor(() => screen.getByText(/yêu cầu tương tự/i));

    await userEvent.click(screen.getByRole("button", { name: /xem test case cũ/i }));

    expect(mockIssueDetailPath).toHaveBeenCalledWith("issue-abc");
    expect(mockNavigationPush).toHaveBeenCalledWith("/handler-tests/issues/issue-abc");
    expect(mockCreateMutateAsync).not.toHaveBeenCalled();
    // Dialog closed — confirmation text gone
    expect(screen.queryByText(/yêu cầu tương tự/i)).not.toBeInTheDocument();
  });

  it("creates a new workflow when 'Tạo mới' is clicked in the confirmation dialog", async () => {
    mockFindSimilarWorkflowRun.mockResolvedValue({
      run: {
        id: "old-run-1",
        requirement: "Cho phép thanh toán thẻ",
        issue_id: "issue-abc",
        created_at: new Date("2024-01-01T00:00:00Z").toISOString(),
        score: 0.8,
      },
    });

    renderPage();
    await openStartDialog();
    const requirement = "Cho phép thanh toán bằng thẻ ghi nợ";
    await typeRequirement(requirement);
    await userEvent.click(screen.getByRole("button", { name: /bắt đầu/i }));
    await waitFor(() => screen.getByText(/yêu cầu tương tự/i));

    await userEvent.click(screen.getByRole("button", { name: /tạo mới/i }));

    await waitFor(() => {
      expect(mockCreateMutateAsync).toHaveBeenCalledTimes(1);
      expect(mockCreateMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({ requirement }),
      );
    });
    expect(mockNavigationPush).not.toHaveBeenCalled();
  });

  it("falls through to create workflow when the similarity API throws", async () => {
    mockFindSimilarWorkflowRun.mockRejectedValue(new Error("network error"));

    renderPage();
    await openStartDialog();
    await typeRequirement("Cho phép thanh toán");

    await userEvent.click(screen.getByRole("button", { name: /bắt đầu/i }));

    await waitFor(() => {
      expect(mockCreateMutateAsync).toHaveBeenCalledTimes(1);
    });
    // Confirmation dialog must NOT have appeared
    expect(screen.queryByText(/yêu cầu tương tự/i)).not.toBeInTheDocument();
  });
});
