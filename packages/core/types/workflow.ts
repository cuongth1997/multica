export type WorkflowRunStatus = "running" | "blocked" | "done" | "exhausted";

export interface WorkflowRun {
  id: string;
  workspace_id: string;
  requirement: string;
  current_step: number;
  status: WorkflowRunStatus;
  steps: WorkflowStepOutput[];
  agent_ids: string[];
  retry_count: number;
  max_retries: number;
  last_error: string | null;
  issue_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface WorkflowStepOutput {
  step: number;
  status: string;
  data: Record<string, unknown>;
  questions_for_user?: string[];
  assumptions_made?: Array<Record<string, unknown>>;
}

export interface CreateWorkflowRunRequest {
  requirement: string;
  agent_ids: string[];
  max_retries?: number;
}

export interface ResumeWorkflowRunRequest {
  agent_ids: string[];
  clarification_context: string;
}

export interface ListWorkflowRunsResponse {
  runs: WorkflowRun[];
}

export interface SimilarWorkflowRun {
  id: string;
  requirement: string;
  issue_id: string;
  created_at: string;
  score: number;
}

export interface FindSimilarWorkflowRunResponse {
  run: SimilarWorkflowRun | null;
}

export interface GetWorkflowRunByIssueResponse {
  run: WorkflowRun | null;
}

export interface ISTQBTestRef {
  id: string;
  title: string;
  category: string;
  preconditions: string[];
  steps: string[];
  expected_result: string;
}

export interface ISTQBCoverageRow {
  feature_id: string;
  feature_name: string;
  positive_cases: ISTQBTestRef[];
  negative_cases: ISTQBTestRef[];
  boundary_cases: ISTQBTestRef[];
  validation_cases: ISTQBTestRef[];
}

export interface ISTQBMatrix {
  matrix: ISTQBCoverageRow[];
  istqb_compliance_rate: string;
  critical_missing_alert: string | null;
}
