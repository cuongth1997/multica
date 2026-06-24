import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";

export const workflowKeys = {
  all: (wsId: string) => ["workflow_runs", wsId] as const,
  list: (wsId: string) => [...workflowKeys.all(wsId), "list"] as const,
  detail: (wsId: string, id: string) => [...workflowKeys.all(wsId), "detail", id] as const,
  byIssue: (wsId: string, issueId: string) => [...workflowKeys.all(wsId), "by-issue", issueId] as const,
};

export function workflowListOptions(wsId: string) {
  return queryOptions({
    queryKey: workflowKeys.list(wsId),
    queryFn: () => api.listWorkflowRuns({ limit: 50 }),
    select: (data) => data.runs,
  });
}

export function workflowDetailOptions(wsId: string, id: string) {
  return queryOptions({
    queryKey: workflowKeys.detail(wsId, id),
    queryFn: () => api.getWorkflowRun(id),
  });
}

export function workflowRunByIssueOptions(wsId: string, issueId: string) {
  return queryOptions({
    queryKey: workflowKeys.byIssue(wsId, issueId),
    queryFn: () => api.getWorkflowRunByIssueId(issueId),
    enabled: !!issueId,
  });
}
