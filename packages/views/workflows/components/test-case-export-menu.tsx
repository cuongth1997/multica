"use client";

import { useState } from "react";
import { Download, FileSpreadsheet, FileText, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@multica/ui/components/ui/dropdown-menu";
import { cn } from "@multica/ui/lib/utils";
import type { WorkflowRun } from "@multica/core/types";
import { api } from "@multica/core/api";
import {
  type TestCase,
  extractTestCases,
  hasStructuredTestCases,
  buildTestCaseWorkbook,
  buildTestCaseDocument,
  testCaseFileBaseName,
  triggerBrowserDownload,
} from "@multica/core/workflows/export";

interface TestCaseExportMenuProps {
  run: WorkflowRun;
  /**
   * Raw markdown body of the linked issue's comments, when the caller
   * already has the issue timeline loaded (e.g. Issue Detail). Some workflow
   * agents post the full `{"test_cases": [...]}` payload as a comment
   * instead of returning it to the orchestrator, so step 5's own data can be
   * just a one-line summary — `extractTestCases` recovers from the comment
   * body in that case. When omitted (e.g. the Workflows page, which doesn't
   * load issue comments up front), the menu fetches the issue's timeline
   * itself, lazily, the first time the user actually clicks an export option.
   */
  commentContents?: string[];
  className?: string;
}

export function TestCaseExportMenu({ run, commentContents, className }: TestCaseExportMenuProps) {
  const [exporting, setExporting] = useState<"xlsx" | "docx" | null>(null);

  const knownTestCases = extractTestCases(run, commentContents ?? []);
  // commentContents === undefined means the caller never checked the issue's
  // comments at all (as opposed to checking and finding none) — there may
  // still be something to recover lazily on click, so don't hide the button.
  const mightRecoverFromComments = commentContents === undefined && run.status === "done" && !!run.issue_id;
  if (knownTestCases.length === 0 && !mightRecoverFromComments) return null;

  const resolveTestCases = async (): Promise<TestCase[]> => {
    // Step 5 already answered with structured data — nothing to recover.
    if (hasStructuredTestCases(run)) return knownTestCases;
    // Comments were already checked by the caller (Issue Detail, which has
    // the timeline loaded up front) — `knownTestCases` already reflects
    // that, and the raw_output regex inside it is a genuine last resort.
    if (commentContents !== undefined || !run.issue_id) return knownTestCases;
    // Comments haven't been checked yet (Workflows page) — fetch them now
    // instead of settling for the regex fallback, which would always match
    // *something* (id/category only) from the agent's prose summary and
    // mask the full payload sitting in a comment.
    const timeline = await api.listTimeline(run.issue_id);
    const fetchedContents = timeline
      .filter((entry): entry is typeof entry & { content: string } => entry.type === "comment" && !!entry.content)
      .map((entry) => entry.content);
    return extractTestCases(run, fetchedContents);
  };

  const handleExport = async (format: "xlsx" | "docx") => {
    setExporting(format);
    try {
      const testCases = await resolveTestCases();
      if (testCases.length === 0) {
        toast.error("Không tìm thấy test case nào để export.");
        return;
      }
      const baseName = testCaseFileBaseName(run);
      const blob = format === "xlsx" ? await buildTestCaseWorkbook(run, testCases) : await buildTestCaseDocument(run, testCases);
      triggerBrowserDownload(blob, `${baseName}.${format}`);
    } finally {
      setExporting(null);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className={cn(
              "flex items-center gap-1 rounded px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
              className,
            )}
            title="Tải xuống test case"
          >
            {exporting ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Download className="size-3.5" />
            )}
            Tải xuống
          </button>
        }
      />
      <DropdownMenuContent align="end" className="w-auto">
        <DropdownMenuItem onClick={() => handleExport("xlsx")} disabled={!!exporting}>
          <FileSpreadsheet className="size-3.5" />
          Tải Excel (.xlsx)
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => handleExport("docx")} disabled={!!exporting}>
          <FileText className="size-3.5" />
          Tải Word (.docx)
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
