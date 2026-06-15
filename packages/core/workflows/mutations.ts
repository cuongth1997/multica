import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { workflowKeys } from "./queries";
import { useWorkspaceId } from "../hooks";
import type { CreateWorkflowRunRequest, ResumeWorkflowRunRequest } from "../types";

export function useCreateWorkflowRun() {
  const qc = useQueryClient();
  const wsId = useWorkspaceId();
  return useMutation({
    mutationFn: (data: CreateWorkflowRunRequest) => api.createWorkflowRun(data),
    onSettled: () => {
      qc.invalidateQueries({ queryKey: workflowKeys.list(wsId) });
    },
  });
}

export function useResumeWorkflowRun() {
  const qc = useQueryClient();
  const wsId = useWorkspaceId();
  return useMutation({
    mutationFn: ({ id, ...data }: { id: string } & ResumeWorkflowRunRequest) =>
      api.resumeWorkflowRun(id, data),
    onSettled: (_data, _err, vars) => {
      qc.invalidateQueries({ queryKey: workflowKeys.detail(wsId, vars.id) });
      qc.invalidateQueries({ queryKey: workflowKeys.list(wsId) });
    },
  });
}
