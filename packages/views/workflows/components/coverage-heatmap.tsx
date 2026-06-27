"use client";

import { useEffect, useState } from "react";
import { X, Loader2 } from "lucide-react";
import { cn } from "@multica/ui/lib/utils";
import type { WorkflowRun, ISTQBMatrix, ISTQBCoverageRow, ISTQBTestRef } from "@multica/core/types";
import {
  extractTestCases,
  mightRecoverTestCasesFromComments,
  resolveTestCasesForRun,
  type TestCase,
} from "@multica/core/workflows/export";

// ─── Column definitions with ISTQB rationale ────────────────────────────────

const COLUMNS = [
  {
    key: "positive_cases" as const,
    label: "Positive",
    subtitle: "Happy path — luồng thành công",
    missingRationale:
      "Chưa có test case Positive (happy path). Đây là luồng cơ bản nhất — người dùng thực hiện đúng các bước và hệ thống phản hồi thành công.",
  },
  {
    key: "negative_cases" as const,
    label: "Negative",
    subtitle: "Kịch bản lỗi & từ chối",
    missingRationale:
      "Chưa có test case Negative/Exception. Cần kiểm tra: input không hợp lệ, vi phạm điều kiện nghiệp vụ, hệ thống trả về thông báo lỗi rõ ràng thay vì crash.",
  },
  {
    key: "boundary_cases" as const,
    label: "Boundary",
    subtitle: "BVA — giá trị ngưỡng min/max",
    missingRationale:
      "Chưa có test case Boundary Value Analysis (BVA). Cần kiểm tra giá trị tại ranh giới: min, max, min−1, max+1, và các ngưỡng quan trọng được định nghĩa trong yêu cầu.",
  },
  {
    key: "validation_cases" as const,
    label: "Security",
    subtitle: "Bảo mật & phân quyền",
    missingRationale:
      "Chưa có test case Security/Validation. Cần kiểm tra: phân quyền (chỉ user được phép mới thực hiện được), ngăn injection, bảo vệ dữ liệu nhạy cảm, và kiểm soát truy cập theo vai trò.",
  },
] as const;

type ColumnKey = (typeof COLUMNS)[number]["key"];

// ─── Local data shapes ───────────────────────────────────────────────────────
//
// `TestCase` itself lives in @multica/core/workflows/export — shared with the
// Excel/Word export so both consumers parse step 5's output the same way.

interface StepOneData {
  feature?: string;
  business_rules_found?: string[];
  main_flow?: string[];
  raw_output?: string;
}

// ─── Text helpers ────────────────────────────────────────────────────────────

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[\s,.:;!?""''\-/\\()[\]]+/)
      .filter((t) => t.length > 2),
  );
}

function relevanceScore(featureTokens: Set<string>, tc: TestCase): number {
  if (featureTokens.size === 0) return 1;
  const searchText = [tc.title, ...(tc.preconditions ?? []), ...(tc.steps ?? [])].join(" ");
  const tcTokens = tokenize(searchText);
  let overlap = 0;
  for (const t of featureTokens) {
    if (tcTokens.has(t)) overlap++;
  }
  return overlap / featureTokens.size;
}

function relevantCases(feature: string, testCases: TestCase[]): TestCase[] {
  const tokens = tokenize(feature);
  const scored = testCases.map((tc) => ({ tc, score: relevanceScore(tokens, tc) }));
  const matched = scored.filter((s) => s.score >= 0.3).map((s) => s.tc);
  return matched.length > 0 ? matched : testCases;
}

// ─── Build coverage row ──────────────────────────────────────────────────────

function toRef(tc: TestCase): ISTQBTestRef {
  return {
    id: tc.id,
    title: tc.title,
    category: tc.category,
    preconditions: tc.preconditions ?? [],
    steps: tc.steps ?? [],
    expected_result: tc.expected_result ?? "",
  };
}

function buildRow(featureId: string, featureName: string, testCases: TestCase[]): ISTQBCoverageRow {
  const cases = relevantCases(featureName, testCases);
  return {
    feature_id: featureId,
    feature_name: featureName,
    positive_cases: cases.filter((tc) => tc.category === "positive").map(toRef),
    negative_cases: cases.filter((tc) => ["negative", "exception"].includes(tc.category)).map(toRef),
    boundary_cases: cases.filter((tc) => ["boundary", "edge"].includes(tc.category)).map(toRef),
    validation_cases: cases.filter((tc) => tc.category === "security").map(toRef),
  };
}

// ─── Public analysis function ────────────────────────────────────────────────
//
// Takes already-resolved `testCases` rather than deriving them itself, so
// callers control how those are obtained — synchronously from step 5's data
// for a fast/optimistic check, or via `resolveTestCasesForRun` (which can
// recover from issue comments) once the user actually opens the heatmap.

export function analyzeISTQBCoverage(run: WorkflowRun, testCases: TestCase[]): ISTQBMatrix | null {
  if (run.status !== "done") return null;

  const step1 = run.steps.find((s) => s.step === 1);
  if (!step1?.data) return null;

  const d1 = step1.data as StepOneData;

  if (testCases.length === 0) return null;

  const features: string[] = [];
  if (d1.feature) {
    features.push(d1.feature);
    const subFeatures =
      (d1.business_rules_found?.length ?? 0) > 0 ? (d1.business_rules_found ?? []) : (d1.main_flow ?? []);
    features.push(...subFeatures);
  } else {
    features.push(run.requirement);
  }
  if (features.length === 0) return null;

  const matrix = features.map((f, i) => buildRow(`REQ_${String(i + 1).padStart(2, "0")}`, f, testCases));

  const totalCells = matrix.length * 4;
  const coveredCells = matrix.reduce(
    (sum, row) =>
      sum +
      [
        row.positive_cases.length > 0,
        row.negative_cases.length > 0,
        row.boundary_cases.length > 0,
        row.validation_cases.length > 0,
      ].filter(Boolean).length,
    0,
  );
  const rate = totalCells > 0 ? Math.round((coveredCells / totalCells) * 100) : 0;

  const alerts: string[] = [];
  if (matrix.every((r) => r.positive_cases.length === 0)) alerts.push("Thiếu test case Positive (happy path)");
  if (matrix.every((r) => r.negative_cases.length === 0)) alerts.push("Thiếu test case Negative / Exception");
  const fullyUncovered = matrix.filter(
    (r) =>
      r.positive_cases.length === 0 &&
      r.negative_cases.length === 0 &&
      r.boundary_cases.length === 0 &&
      r.validation_cases.length === 0,
  );
  if (fullyUncovered.length > 0) alerts.push(`${fullyUncovered.length} yêu cầu chưa có test case nào`);

  return {
    matrix,
    istqb_compliance_rate: `${rate}%`,
    critical_missing_alert: alerts.length > 0 ? alerts.join("; ") : null,
  };
}

// ─── Sub-components ──────────────────────────────────────────────────────────

type SelectionState =
  | { kind: "tc"; tc: ISTQBTestRef }
  | { kind: "missing"; columnLabel: string; rationale: string; featureName: string }
  | null;

const CATEGORY_COLORS: Record<string, string> = {
  positive: "bg-blue-100 text-blue-700",
  negative: "bg-orange-100 text-orange-700",
  exception: "bg-orange-100 text-orange-700",
  boundary: "bg-purple-100 text-purple-700",
  edge: "bg-purple-100 text-purple-700",
  security: "bg-red-100 text-red-700",
};

const CATEGORY_EXPLANATIONS: Record<string, { label: string; why: string; bg: string }> = {
  positive: {
    label: "Positive (Happy Path)",
    why: "Test case này kiểm tra kịch bản thành công — người dùng thực hiện đúng các bước và hệ thống phản hồi đúng như mong đợi. Đây là test quan trọng nhất, phải pass trước khi kiểm tra các trường hợp khác.",
    bg: "bg-blue-50 border-blue-100 text-blue-900",
  },
  negative: {
    label: "Negative",
    why: "Test case này kiểm tra hành vi khi có lỗi — input không hợp lệ, điều kiện không thỏa mãn, hoặc thao tác sai quy trình. Mục tiêu: xác nhận hệ thống thông báo lỗi rõ ràng thay vì crash hoặc xử lý sai.",
    bg: "bg-orange-50 border-orange-100 text-orange-900",
  },
  exception: {
    label: "Exception",
    why: "Test case này kiểm tra xử lý ngoại lệ — lỗi mạng, timeout, hệ thống không phản hồi. Mục tiêu: xác nhận hệ thống phục hồi đúng cách và không làm mất dữ liệu của người dùng.",
    bg: "bg-orange-50 border-orange-100 text-orange-900",
  },
  boundary: {
    label: "Boundary (BVA)",
    why: "Test case này áp dụng kỹ thuật Boundary Value Analysis — kiểm tra giá trị tại đúng ranh giới (min, max) và sát ranh giới (min−1, max+1). Đây là nơi lỗi lập trình xuất hiện nhiều nhất vì điều kiện if/else dễ bị viết sai dấu ≤ hay <.",
    bg: "bg-purple-50 border-purple-100 text-purple-900",
  },
  edge: {
    label: "Edge Case",
    why: "Test case này kiểm tra tình huống bất thường nhưng hợp lệ — dữ liệu rỗng, nhiều request đồng thời, chuỗi ký tự đặc biệt. Mục tiêu: phát hiện lỗi chỉ xuất hiện trong điều kiện đặc biệt mà dev chưa nghĩ tới.",
    bg: "bg-purple-50 border-purple-100 text-purple-900",
  },
  security: {
    label: "Security",
    why: "Test case này kiểm tra bảo mật — chỉ người có quyền mới thực hiện được, hệ thống ngăn SQL injection/XSS, dữ liệu nhạy cảm được bảo vệ. Lỗi bảo mật thường có hậu quả nghiêm trọng nhất và khó phát hiện nhất.",
    bg: "bg-red-50 border-red-100 text-red-900",
  },
};

function CategoryChip({ category }: { category: string }) {
  return (
    <span
      className={cn(
        "rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide",
        CATEGORY_COLORS[category] ?? "bg-muted text-muted-foreground",
      )}
    >
      {category}
    </span>
  );
}

function CoveredCell({
  cases,
  onSelectTC,
  isActive,
}: {
  cases: ISTQBTestRef[];
  onSelectTC: (tc: ISTQBTestRef) => void;
  isActive: (tc: ISTQBTestRef) => boolean;
}) {
  return (
    <div className="flex flex-wrap justify-center gap-1 p-1.5">
      {cases.map((tc) => {
        const hasTitle = tc.title && tc.title !== tc.id;
        return (
          <button
            key={tc.id}
            onClick={() => onSelectTC(tc)}
            className={cn(
              "flex max-w-[110px] flex-col items-center rounded px-1.5 py-1 text-center transition-colors",
              isActive(tc)
                ? "bg-green-600 text-white"
                : "bg-green-100 text-green-700 hover:bg-green-200 hover:text-green-800",
            )}
          >
            <span className="font-mono text-[10px] font-bold">{tc.id}</span>
            {hasTitle && (
              <span className={cn("mt-px line-clamp-1 text-[9px] leading-tight", isActive(tc) ? "text-green-100" : "text-green-600")}>
                {tc.title}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

function MissingCell({ onSelect, isActive }: { onSelect: () => void; isActive: boolean }) {
  return (
    <button
      onClick={onSelect}
      className={cn(
        "flex w-full flex-col items-center gap-0.5 rounded p-1.5 text-center transition-colors",
        isActive ? "bg-red-50" : "hover:bg-red-50/60",
      )}
      title="Xem lý do cần thêm test case này"
    >
      <span
        className={cn(
          "flex h-5 w-5 items-center justify-center rounded text-[11px] font-bold",
          isActive ? "bg-red-500 text-white" : "bg-red-100 text-red-500",
        )}
      >
        ✗
      </span>
      <span className="text-[9px] leading-tight text-muted-foreground">Cần thêm</span>
    </button>
  );
}

function TestCasePanel({ tc, onClose }: { tc: ISTQBTestRef; onClose: () => void }) {
  const explanation = CATEGORY_EXPLANATIONS[tc.category];
  const displayTitle = tc.title && tc.title !== tc.id ? tc.title : null;

  return (
    <div className="rounded-md border bg-card p-3 shadow-sm">
      <div className="mb-2.5 flex items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs font-bold text-foreground">{tc.id}</span>
          <CategoryChip category={tc.category} />
          {displayTitle && (
            <span className="text-xs font-medium text-foreground">{displayTitle}</span>
          )}
        </div>
        <button
          onClick={onClose}
          className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>

      {explanation && (
        <div className={cn("mb-3 rounded border px-3 py-2", explanation.bg)}>
          <p className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider opacity-70">
            Tại sao là {explanation.label}?
          </p>
          <p className="text-xs leading-relaxed">{explanation.why}</p>
        </div>
      )}

      {tc.preconditions.length > 0 && (
        <div className="mb-2">
          <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Điều kiện tiên quyết
          </p>
          <ul className="space-y-0.5">
            {tc.preconditions.map((p, i) => (
              <li key={i} className="flex gap-1.5 text-xs text-foreground">
                <span className="mt-0.5 shrink-0 text-muted-foreground">•</span>
                {p}
              </li>
            ))}
          </ul>
        </div>
      )}

      {tc.steps.length > 0 && (
        <div className="mb-2">
          <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Các bước thực hiện
          </p>
          <ol className="space-y-0.5">
            {tc.steps.map((s, i) => (
              <li key={i} className="flex gap-1.5 text-xs text-foreground">
                <span className="w-4 shrink-0 font-mono text-[10px] text-muted-foreground">{i + 1}.</span>
                {s.replace(/^\d+\.\s*/, "")}
              </li>
            ))}
          </ol>
        </div>
      )}

      {tc.expected_result && (
        <div className="rounded bg-green-50 px-2.5 py-2">
          <p className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-green-700">
            Kết quả mong đợi
          </p>
          <p className="text-xs leading-relaxed text-green-800">{tc.expected_result}</p>
        </div>
      )}
    </div>
  );
}

function MissingPanel({
  columnLabel,
  rationale,
  featureName,
  onClose,
}: {
  columnLabel: string;
  rationale: string;
  featureName: string;
  onClose: () => void;
}) {
  return (
    <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3">
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="text-sm font-bold text-destructive">✗</span>
          <span className="text-xs font-semibold text-destructive">Chưa có test case {columnLabel}</span>
        </div>
        <button
          onClick={onClose}
          className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted"
        >
          <X className="size-3.5" />
        </button>
      </div>
      <p className="mb-1.5 text-[11px] text-muted-foreground">
        <span className="font-medium text-foreground">Yêu cầu: </span>
        {featureName}
      </p>
      <p className="text-xs leading-relaxed text-foreground">{rationale}</p>
    </div>
  );
}

function ComplianceBadge({ rate }: { rate: string }) {
  const pct = parseInt(rate, 10);
  return (
    <span
      className={cn(
        "rounded px-1.5 py-0.5 text-xs font-semibold",
        pct >= 80
          ? "bg-green-100 text-green-700"
          : pct >= 50
            ? "bg-yellow-100 text-yellow-700"
            : "bg-red-100 text-red-600",
      )}
    >
      {rate} compliance
    </span>
  );
}

// ─── Main component ──────────────────────────────────────────────────────────

export function CoverageHeatmap({ run }: { run: WorkflowRun }) {
  const [selection, setSelection] = useState<SelectionState>(null);
  // commentContents-less testCases — the fast path when step 5 already
  // answered with structured data, no network round-trip needed.
  const knownTestCases = extractTestCases(run);
  const [recoveredTestCases, setRecoveredTestCases] = useState<TestCase[] | undefined>(undefined);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (knownTestCases.length > 0 || recoveredTestCases !== undefined || !mightRecoverTestCasesFromComments(run)) {
      return;
    }
    let cancelled = false;
    setLoading(true);
    resolveTestCasesForRun(run)
      .then((testCases) => {
        if (!cancelled) setRecoveredTestCases(testCases);
      })
      .catch(() => {
        if (!cancelled) setRecoveredTestCases([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // Re-run only when the run identity changes — `knownTestCases` is
    // recomputed fresh every render and would otherwise retrigger the fetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.id]);

  const testCases = knownTestCases.length > 0 ? knownTestCases : (recoveredTestCases ?? []);
  const result = analyzeISTQBCoverage(run, testCases);

  if (loading && !result) {
    return (
      <div className="mt-3 flex items-center gap-1.5 border-t pt-3 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        Đang tải dữ liệu test case…
      </div>
    );
  }

  if (!result) return null;

  const handleSelectTC = (tc: ISTQBTestRef) => {
    setSelection((prev) => (prev?.kind === "tc" && prev.tc.id === tc.id ? null : { kind: "tc", tc }));
  };

  const handleSelectMissing = (col: (typeof COLUMNS)[number], featureName: string) => {
    setSelection((prev) =>
      prev?.kind === "missing" && prev.columnLabel === col.label && prev.featureName === featureName
        ? null
        : { kind: "missing", columnLabel: col.label, rationale: col.missingRationale, featureName },
    );
  };

  const isActiveMissing = (colLabel: string, featureName: string) =>
    selection?.kind === "missing" && selection.columnLabel === colLabel && selection.featureName === featureName;

  return (
    <div className="mt-3 space-y-2.5 border-t pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          ISTQB Traceability Matrix
        </span>
        <ComplianceBadge rate={result.istqb_compliance_rate} />
      </div>

      {result.critical_missing_alert && (
        <p className="rounded bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
          ⚠ {result.critical_missing_alert}
        </p>
      )}

      <div className="overflow-x-auto rounded border">
        <table className="w-full min-w-[520px] text-xs">
          <thead>
            <tr className="bg-muted/50">
              <th className="py-2 pl-3 pr-2 text-left font-medium text-muted-foreground">
                Tính năng / Yêu cầu
              </th>
              {COLUMNS.map((col) => (
                <th key={col.key} className="w-32 px-2 py-2 text-center">
                  <div className="font-medium text-foreground">{col.label}</div>
                  <div className="mt-0.5 text-[9px] font-normal text-muted-foreground">{col.subtitle}</div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {result.matrix.map((row) => (
              <tr key={row.feature_id} className="hover:bg-muted/20">
                <td className="py-2 pl-3 pr-2">
                  <div className="flex items-start gap-1.5">
                    <span className="mt-px shrink-0 rounded bg-muted px-1 py-px font-mono text-[9px] text-muted-foreground">
                      {row.feature_id}
                    </span>
                    <span className="leading-tight text-foreground">{row.feature_name}</span>
                  </div>
                </td>
                {COLUMNS.map((col) => {
                  const cases = (row as unknown as Record<ColumnKey, ISTQBTestRef[]>)[col.key];
                  return (
                    <td key={col.key} className="px-1 py-1 text-center">
                      {cases.length > 0 ? (
                        <CoveredCell
                          cases={cases}
                          onSelectTC={handleSelectTC}
                          isActive={(tc) => selection?.kind === "tc" && selection.tc.id === tc.id}
                        />
                      ) : (
                        <MissingCell
                          onSelect={() => handleSelectMissing(col, row.feature_name)}
                          isActive={isActiveMissing(col.label, row.feature_name)}
                        />
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selection?.kind === "tc" && (
        <TestCasePanel tc={selection.tc} onClose={() => setSelection(null)} />
      )}
      {selection?.kind === "missing" && (
        <MissingPanel
          columnLabel={selection.columnLabel}
          rationale={selection.rationale}
          featureName={selection.featureName}
          onClose={() => setSelection(null)}
        />
      )}

      <div className="flex flex-wrap gap-4 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1">
          <span className="inline-block h-3 w-3 rounded bg-green-100" />
          Đã bao phủ — nhấn mã TC để xem chi tiết
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-3 w-3 rounded bg-red-100" />
          Chưa có — nhấn để xem lý do cần thêm
        </span>
      </div>
    </div>
  );
}
