"use client";

import { useState } from "react";
import { GitBranch, Play, Plus, CheckCircle2, Clock, AlertCircle, Loader2, ChevronDown, ChevronRight, BarChart2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { workflowListOptions } from "@multica/core/workflows/queries";
import { useCreateWorkflowRun } from "@multica/core/workflows/mutations";
import { agentListOptions } from "@multica/core/workspace/queries";
import { useWorkspaceId } from "@multica/core/hooks";
import { api } from "@multica/core/api";
import { useWorkspacePaths } from "@multica/core/paths";
import { useNavigation } from "../../navigation";
import { PageHeader } from "../../layout/page-header";
import { Button } from "@multica/ui/components/ui/button";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Badge } from "@multica/ui/components/ui/badge";
import { Textarea } from "@multica/ui/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@multica/ui/components/ui/dialog";
import { cn } from "@multica/ui/lib/utils";
import type { WorkflowRun, WorkflowRunStatus, SimilarWorkflowRun } from "@multica/core/types";
import { CoverageHeatmap, analyzeISTQBCoverage } from "./coverage-heatmap";
import { TestCaseExportMenu } from "./test-case-export-menu";

// Ordered step names matching the WF agent name prefixes
const WF_AGENT_NAMES = [
  "WF: Requirement Analyst",
  "WF: Completeness Checker",
  "WF: Clarifier & Assumption Generator",
  "WF: Requirement Normalizer",
  "WF: Test Case Designer",
] as const;

const STEP_LABELS = [
  "Phân tích yêu cầu",
  "Kiểm tra đầy đủ",
  "Làm rõ & giả định",
  "Chuẩn hóa yêu cầu",
  "Thiết kế test cases",
] as const;

function statusBadge(status: WorkflowRunStatus) {
  switch (status) {
    case "running":
      return (
        <Badge variant="secondary" className="gap-1">
          <Loader2 className="size-3 animate-spin" />
          Đang chạy
        </Badge>
      );
    case "blocked":
      return (
        <Badge variant="outline" className="gap-1 border-yellow-500 text-yellow-600">
          <Clock className="size-3" />
          Chờ làm rõ
        </Badge>
      );
    case "done":
      return (
        <Badge variant="outline" className="gap-1 border-green-500 text-green-600">
          <CheckCircle2 className="size-3" />
          Hoàn thành
        </Badge>
      );
    case "exhausted":
      return (
        <Badge variant="destructive" className="gap-1">
          <AlertCircle className="size-3" />
          Thất bại
        </Badge>
      );
    default:
      return <Badge variant="secondary">{status}</Badge>;
  }
}

function StepProgress({ run }: { run: WorkflowRun }) {
  const totalSteps = 5;
  const completed = run.status === "done" ? totalSteps : Math.max(0, run.current_step - 1);

  return (
    <div className="flex items-center gap-1">
      {Array.from({ length: totalSteps }).map((_, i) => (
        <div
          key={i}
          className={cn(
            "h-1.5 flex-1 rounded-full transition-colors",
            i < completed
              ? "bg-green-500"
              : i === completed - 1 + 1 && run.status === "running"
                ? "bg-brand animate-pulse"
                : "bg-muted",
          )}
        />
      ))}
      <span className="ml-1 whitespace-nowrap text-xs text-muted-foreground">
        {run.status === "done" ? `${totalSteps}/${totalSteps}` : `${completed}/${totalSteps}`}
      </span>
    </div>
  );
}

function RunCard({ run }: { run: WorkflowRun }) {
  const [expanded, setExpanded] = useState(false);
  const [showCoverage, setShowCoverage] = useState(false);

  const canShowCoverage = run.status === "done" && analyzeISTQBCoverage(run) !== null;

  return (
    <div className="rounded-lg border bg-card p-4 transition-shadow hover:shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <button
          className="flex min-w-0 flex-1 items-start gap-2 text-left"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? (
            <ChevronDown className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          )}
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{run.requirement}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {new Date(run.created_at).toLocaleString("vi-VN")}
            </p>
          </div>
        </button>
        <div className="flex shrink-0 items-center gap-2">
          <TestCaseExportMenu run={run} />
          {canShowCoverage && (
            <button
              onClick={() => setShowCoverage((v) => !v)}
              className={cn(
                "flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors",
                showCoverage
                  ? "bg-brand/10 text-brand"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
              title="Xem ma trận độ bao phủ ISTQB"
            >
              <BarChart2 className="size-3.5" />
              ISTQB
            </button>
          )}
          {statusBadge(run.status)}
        </div>
      </div>

      <div className="mt-3">
        <StepProgress run={run} />
      </div>

      {expanded && run.steps.length > 0 && (
        <div className="mt-3 space-y-1.5 border-t pt-3">
          {run.steps.map((step) => (
            <div key={step.step} className="flex items-center gap-2 text-xs text-muted-foreground">
              <CheckCircle2 className="size-3.5 shrink-0 text-green-500" />
              <span className="font-medium text-foreground">
                Bước {step.step}: {STEP_LABELS[step.step - 1]}
              </span>
            </div>
          ))}
          {run.status === "running" && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 shrink-0 animate-spin text-brand" />
              <span>Bước {run.current_step}: {STEP_LABELS[run.current_step - 1]} đang xử lý…</span>
            </div>
          )}
          {run.last_error && (
            <p className="mt-1 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive">
              {run.last_error}
            </p>
          )}
        </div>
      )}

      {showCoverage && <CoverageHeatmap run={run} />}
    </div>
  );
}

function RunSkeleton() {
  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="flex items-start gap-2">
        <Skeleton className="mt-0.5 size-4" />
        <div className="flex-1 space-y-1.5">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-3 w-1/3" />
        </div>
        <Skeleton className="h-5 w-20" />
      </div>
      <Skeleton className="mt-3 h-1.5 w-full" />
    </div>
  );
}

function EmptyState({ onNew }: { onNew: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center px-4 py-16 text-center">
      <div className="mb-4 rounded-full bg-muted p-4">
        <GitBranch className="size-8 text-muted-foreground" />
      </div>
      <h3 className="mb-1 text-base font-semibold">Chưa có workflow nào</h3>
      <p className="mb-6 max-w-sm text-sm text-muted-foreground">
        Nhập yêu cầu nghiệp vụ và để 5 AI agents tự động phân tích và tạo test cases.
      </p>
      <Button onClick={onNew} className="gap-2">
        <Play className="size-4" />
        Chạy workflow đầu tiên
      </Button>
    </div>
  );
}

type StartDialogPhase =
  | { kind: "input" }
  | { kind: "checking" }
  | { kind: "similar"; match: SimilarWorkflowRun }
  | { kind: "creating" };

interface StartDialogProps {
  open: boolean;
  onClose: () => void;
  agentIds: string[] | null;
}

function StartDialog({ open, onClose, agentIds }: StartDialogProps) {
  const [requirement, setRequirement] = useState("");
  const [phase, setPhase] = useState<StartDialogPhase>({ kind: "input" });
  const create = useCreateWorkflowRun();
  const navigation = useNavigation();
  const paths = useWorkspacePaths();

  const canStart = requirement.trim().length > 0 && agentIds?.length === 5;
  const isBusy = phase.kind === "checking" || phase.kind === "creating";

  const handleClose = () => {
    setRequirement("");
    setPhase({ kind: "input" });
    onClose();
  };

  const handleStart = async () => {
    if (!canStart || !agentIds) return;
    setPhase({ kind: "checking" });
    try {
      const { run } = await api.findSimilarWorkflowRun(requirement.trim());
      if (run) {
        setPhase({ kind: "similar", match: run });
        return;
      }
    } catch {
      // similarity check failing should not block workflow creation
    }
    await runCreate();
  };

  const runCreate = async () => {
    if (!agentIds) return;
    setPhase({ kind: "creating" });
    await create.mutateAsync({
      requirement: requirement.trim(),
      agent_ids: agentIds,
      max_retries: 3,
    });
    handleClose();
  };

  const handleViewSimilar = () => {
    if (phase.kind !== "similar") return;
    navigation.push(paths.issueDetail(phase.match.issue_id));
    handleClose();
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && handleClose()}>
      <DialogContent className="sm:max-w-lg">
        {phase.kind === "similar" ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <GitBranch className="size-5" />
                Yêu cầu tương tự đã có test case
              </DialogTitle>
            </DialogHeader>

            <div className="space-y-3 py-2">
              <p className="text-sm text-muted-foreground">
                Yêu cầu này đã được xử lý trước đó. Bạn có muốn tham khảo test case đó không?
              </p>
              <div className="rounded-md bg-muted px-3 py-2">
                <p className="line-clamp-3 text-sm">{phase.match.requirement}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {new Date(phase.match.created_at).toLocaleString("vi-VN")}
                </p>
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={runCreate} disabled={create.isPending} className="gap-2">
                {create.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
                Tạo mới
              </Button>
              <Button onClick={handleViewSimilar}>
                Xem test case cũ
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <GitBranch className="size-5" />
                Chạy Workflow mới
              </DialogTitle>
            </DialogHeader>

            <div className="space-y-4 py-2">
              {!agentIds && (
                <div className="rounded-md border border-yellow-200 bg-yellow-50 px-3 py-2 text-sm text-yellow-800">
                  Không tìm thấy đủ 5 workflow agents (tên bắt đầu bằng &quot;WF:&quot;). Hãy tạo agents qua Settings → Agents với đúng tên và instructions từ{" "}
                  <code className="font-mono">server/internal/service/workflow_agent_prompts.go</code>.
                </div>
              )}

              <div className="space-y-2">
                <label className="text-sm font-medium">Yêu cầu nghiệp vụ</label>
                <Textarea
                  placeholder="Ví dụ: Cho phép khách hàng thanh toán đơn hàng bằng thẻ. Nếu lỗi thì báo lại chi tiết."
                  className="min-h-28 resize-none"
                  value={requirement}
                  onChange={(e) => setRequirement(e.target.value)}
                  disabled={isBusy}
                />
              </div>

              <div className="rounded-md bg-muted px-3 py-2">
                <p className="mb-1.5 text-xs font-medium text-muted-foreground">Pipeline sẽ chạy qua 5 bước:</p>
                <ol className="space-y-0.5">
                  {STEP_LABELS.map((label, i) => (
                    <li key={i} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-background text-[10px] font-medium">
                        {i + 1}
                      </span>
                      {label}
                    </li>
                  ))}
                </ol>
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={handleClose} disabled={isBusy}>
                Hủy
              </Button>
              <Button onClick={handleStart} disabled={!canStart || isBusy} className="gap-2">
                {isBusy ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Play className="size-4" />
                )}
                Bắt đầu
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function WorkflowsPage() {
  const wsId = useWorkspaceId();
  const [dialogOpen, setDialogOpen] = useState(false);

  const { data: runs = [], isLoading } = useQuery(workflowListOptions(wsId));
  const { data: agents = [] } = useQuery(agentListOptions(wsId));

  // Auto-detect the 5 WF agents by name, in pipeline order
  const workflowAgentIds: string[] | null = (() => {
    const ids = WF_AGENT_NAMES.map((name) => agents.find((a) => a.name === name)?.id ?? "");
    return ids.every(Boolean) ? ids : null;
  })();

  return (
    <div className="flex h-full flex-col">
      <PageHeader>
        <div className="flex flex-1 items-center justify-between">
          <div className="flex items-center gap-2">
            <GitBranch className="size-4 text-muted-foreground" />
            <h1 className="text-sm font-semibold">Workflows</h1>
            {!isLoading && runs.length > 0 && (
              <Badge variant="secondary" className="text-xs">
                {runs.length}
              </Badge>
            )}
          </div>
          <Button size="sm" className="gap-1.5" onClick={() => setDialogOpen(true)}>
            <Plus className="size-3.5" />
            Chạy workflow
          </Button>
        </div>
      </PageHeader>

      <div className="flex-1 overflow-y-auto">
        {isLoading ? (
          <div className="space-y-3 p-4">
            {Array.from({ length: 3 }).map((_, i) => (
              <RunSkeleton key={i} />
            ))}
          </div>
        ) : runs.length === 0 ? (
          <EmptyState onNew={() => setDialogOpen(true)} />
        ) : (
          <div className="space-y-3 p-4">
            {runs.map((run) => (
              <RunCard key={run.id} run={run} />
            ))}
          </div>
        )}
      </div>

      <StartDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        agentIds={workflowAgentIds}
      />
    </div>
  );
}
