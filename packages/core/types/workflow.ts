export type WorkflowRunStatus = "running" | "blocked" | "done" | "exhausted";

export interface WorkflowRun {
  id: string;
  workspace_id: string;
  requirement: string;
  current_step: number;
  status: WorkflowRunStatus;
  steps: WorkflowStepOutput[];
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
