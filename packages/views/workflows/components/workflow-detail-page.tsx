"use client";

import { useState } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, GitBranch } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { workflowDetailOptions } from "@multica/core/workflows/queries";
import { useActorName } from "@multica/core/workspace/hooks";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { ApiError } from "@multica/core/api";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { cn } from "@multica/ui/lib/utils";
import type { WorkflowStepOutput } from "@multica/core/types";
import { extractTestCases, mightRecoverTestCasesFromComments } from "@multica/core/workflows/export";
import { AppLink } from "../../navigation";
import { PageHeader } from "../../layout/page-header";
import { ActorAvatar } from "../../common/actor-avatar";
import { CoverageHeatmap, analyzeISTQBCoverage } from "./coverage-heatmap";
import { TestCaseExportMenu } from "./test-case-export-menu";
import { STEP_LABELS, statusBadge } from "./workflows-page";

interface WorkflowDetailPageProps {
  runId: string;
}

function AgentLink({ agentId }: { agentId: string }) {
  const paths = useWorkspacePaths();
  const { getActorName } = useActorName();

  return (
    <AppLink
      href={paths.agentDetail(agentId)}
      className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
    >
      <ActorAvatar actorType="agent" actorId={agentId} size={18} profileLink={false} />
      {getActorName("agent", agentId)}
    </AppLink>
  );
}

function StepCard({ step, label, agentId }: { step: WorkflowStepOutput; label: string; agentId?: string }) {
  const [open, setOpen] = useState(false);
  const hasOutput =
    (step.data && Object.keys(step.data).length > 0) ||
    !!step.questions_for_user?.length ||
    !!step.assumptions_made?.length;

  return (
    <div className="rounded-md border">
      <button
        type="button"
        className="flex w-full items-center gap-2 px-3 py-2 text-left disabled:cursor-default"
        onClick={() => hasOutput && setOpen((v) => !v)}
        disabled={!hasOutput}
      >
        {hasOutput ? (
          open ? (
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          )
        ) : (
          <span className="size-4 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          Bước {step.step}: {label}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">{step.status}</span>
      </button>

      {agentId && (
        <div className="flex items-center gap-2 border-t px-3 py-2">
          <AgentLink agentId={agentId} />
        </div>
      )}

      {open && hasOutput && (
        <div className="space-y-2 border-t bg-muted/30 px-3 py-2">
          {!!step.questions_for_user?.length && (
            <div>
              <p className="mb-1 text-xs font-medium text-foreground">Câu hỏi làm rõ</p>
              <ul className="list-inside list-disc space-y-0.5 text-xs text-muted-foreground">
                {step.questions_for_user.map((q, i) => (
                  <li key={i}>{q}</li>
                ))}
              </ul>
            </div>
          )}
          {!!step.assumptions_made?.length && (
            <div>
              <p className="mb-1 text-xs font-medium text-foreground">Giả định</p>
              <pre className="overflow-x-auto rounded bg-background p-2 text-xs text-muted-foreground">
                {JSON.stringify(step.assumptions_made, null, 2)}
              </pre>
            </div>
          )}
          {step.data && Object.keys(step.data).length > 0 && (
            <div>
              <p className="mb-1 text-xs font-medium text-foreground">Kết quả xử lý</p>
              <pre className="overflow-x-auto rounded bg-background p-2 text-xs text-muted-foreground">
                {JSON.stringify(step.data, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function DetailSkeleton() {
  return (
    <div className="space-y-3 p-4">
      <Skeleton className="h-5 w-2/3" />
      <Skeleton className="h-4 w-1/3" />
      {Array.from({ length: 5 }).map((_, i) => (
        <Skeleton key={i} className="h-10 w-full" />
      ))}
    </div>
  );
}

export function WorkflowDetailPage({ runId }: WorkflowDetailPageProps) {
  const wsId = useWorkspaceId();
  const paths = useWorkspacePaths();
  const [showCoverage, setShowCoverage] = useState(false);

  const { data: run, isLoading, error } = useQuery(workflowDetailOptions(wsId, runId));

  if (isLoading) {
    return (
      <div className="flex h-full flex-col">
        <PageHeader>
          <AppLink href={paths.workflows()} className="text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-4" />
          </AppLink>
        </PageHeader>
        <DetailSkeleton />
      </div>
    );
  }

  if (!run || error instanceof ApiError) {
    return (
      <div className="flex h-full flex-col">
        <PageHeader>
          <AppLink href={paths.workflows()} className="text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-4" />
          </AppLink>
        </PageHeader>
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          Không tìm thấy workflow run này.
        </div>
      </div>
    );
  }

  const canShowCoverage =
    run.status === "done" &&
    (analyzeISTQBCoverage(run, extractTestCases(run)) !== null || mightRecoverTestCasesFromComments(run));
  const completedSteps = new Map(run.steps.map((s) => [s.step, s]));

  return (
    <div className="flex h-full flex-col">
      <PageHeader className="justify-between px-5">
        <div className="flex min-w-0 items-center gap-2">
          <AppLink href={paths.workflows()} className="text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-4" />
          </AppLink>
          <GitBranch className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="truncate text-sm font-medium">{run.requirement}</h1>
        </div>
        {statusBadge(run.status)}
      </PageHeader>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">
            Tạo lúc {new Date(run.created_at).toLocaleString("vi-VN")}
            {run.issue_id && (
              <>
                {" · "}
                <AppLink href={paths.issueDetail(run.issue_id)} className="text-brand hover:underline">
                  Xem issue
                </AppLink>
              </>
            )}
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <TestCaseExportMenu run={run} />
            {canShowCoverage && (
              <button
                onClick={() => setShowCoverage((v) => !v)}
                className={cn(
                  "rounded px-2 py-1 text-xs font-medium transition-colors",
                  showCoverage
                    ? "bg-brand/10 text-brand"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                ISTQB
              </button>
            )}
          </div>
        </div>

        {run.last_error && (
          <p className="rounded bg-destructive/10 px-2 py-1 text-xs text-destructive">{run.last_error}</p>
        )}

        <div className="space-y-2">
          {STEP_LABELS.map((label, i) => {
            const stepNum = i + 1;
            const step =
              completedSteps.get(stepNum) ??
              ({ step: stepNum, status: stepNum === run.current_step ? run.status : "pending", data: {} } as WorkflowStepOutput);
            return <StepCard key={stepNum} step={step} label={label} agentId={run.agent_ids?.[i]} />;
          })}
        </div>

        {showCoverage && <CoverageHeatmap run={run} />}
      </div>
    </div>
  );
}
