import ExcelJS from "exceljs";
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import { api } from "../api";
import type { WorkflowRun } from "../types";

// ─── Shared test-case shape ──────────────────────────────────────────────────
//
// Mirrors the JSON the "WF: Test Case Designer" agent writes into step 5's
// `data.test_cases[]` (see server/internal/service/workflow_agent_prompts.go).
// Fields are optional because older/partial runs may be missing some of them.

export interface TestCase {
  id: string;
  category: string;
  title: string;
  preconditions?: string[];
  steps?: string[];
  expected_result?: string;
}

const CATEGORY_LABEL_VI: Record<string, string> = {
  positive: "Positive (Happy Path)",
  negative: "Negative",
  exception: "Exception",
  boundary: "Boundary (BVA)",
  edge: "Edge Case",
  security: "Security",
};

// Light fills matching the in-app heatmap's Tailwind *-100 chip colors
// (see CATEGORY_COLORS in coverage-heatmap.tsx) so the exported file reads
// consistently with what the user already sees on screen.
const CATEGORY_FILL_ARGB: Record<string, string> = {
  positive: "FFDBEAFE",
  negative: "FFFFEDD5",
  exception: "FFFFEDD5",
  boundary: "FFF3E8FF",
  edge: "FFF3E8FF",
  security: "FFFEE2E2",
};

// Darker *-700 equivalents for legible text-on-white in the Word doc.
const CATEGORY_TEXT_HEX: Record<string, string> = {
  positive: "1D4ED8",
  negative: "C2410C",
  exception: "C2410C",
  boundary: "7E22CE",
  edge: "7E22CE",
  security: "B91C1C",
};

// Fallback parser for the rare case where the agent's raw output couldn't be
// parsed into structured `test_cases` (mirrors the same fallback in
// coverage-heatmap.tsx's analyzeISTQBCoverage).
function parseTestCasesFromRawOutput(raw: string): TestCase[] {
  const cases: TestCase[] = [];
  const re = /\bTC-(\d+)\b[^(]*\((\w+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    if (m[1] && m[2]) {
      cases.push({ id: `TC-${m[1]}`, category: m[2].toLowerCase(), title: `TC-${m[1]}` });
    }
  }
  return cases;
}

// Scans forward from `fromIndex` for a balanced `{...}` object, tracking
// string/escape state so braces inside string values (or nested
// objects/arrays) don't terminate the scan early. This is what the regex
// fallback above can't do reliably — it only recovers `id`/`category`.
function extractBalancedJSON(text: string, fromIndex = 0): string | null {
  const start = text.indexOf("{", fromIndex);
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

// Some workflow agents post the full `{"test_cases": [...]}` payload as an
// issue comment (e.g. via a "create comment" tool call) instead of returning
// it as their final answer to the orchestrator — in that case `data` on step
// 5 only has a short prose wrap-up, and the structured payload has to be
// recovered from the comment body instead.
function extractTestCasesFromCommentText(content: string): TestCase[] {
  const fenceMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/);
  const searchText = fenceMatch?.[1] ?? content;

  const block = extractBalancedJSON(searchText) ?? searchText.trim();
  try {
    const parsed = JSON.parse(block) as { test_cases?: unknown; data?: { test_cases?: unknown } };
    // Some agents post the comment as a bare `{"test_cases": [...]}` payload;
    // others post the full step-output envelope `{step, status, data: {test_cases: [...]}}`
    // (mirroring the orchestrator's own step schema) — check both shapes.
    if (Array.isArray(parsed.test_cases)) {
      return parsed.test_cases as TestCase[];
    }
    if (Array.isArray(parsed.data?.test_cases)) {
      return parsed.data.test_cases as TestCase[];
    }
  } catch {
    // Not parseable JSON in this comment — caller tries the next one.
  }
  return [];
}

// True only when step 5 already returned a structured `test_cases` array —
// i.e. the happy path where the agent answered the orchestrator directly, no
// comment-recovery or raw_output regex involved. Callers use this to decide
// whether it's still worth fetching the issue's comments: the raw_output
// regex fallback in `extractTestCases` always matches *something* when the
// agent's prose summary lists "TC-001 (positive): ..." lines, so checking
// `extractTestCases(...).length > 0` is not a safe way to skip that fetch —
// it would accept the regex's id/category-only result over the full payload
// sitting in a comment.
export function hasStructuredTestCases(run: WorkflowRun): boolean {
  const step5 = run.steps.find((s) => s.step === 5);
  const testCases = step5?.data?.test_cases as TestCase[] | undefined;
  return Array.isArray(testCases) && testCases.length > 0;
}

// `commentContents` is the raw markdown body of the issue's comments (oldest
// first is fine, order doesn't matter — the first one that parses into a
// non-empty `test_cases` array wins). Pass it when the caller already has the
// issue's timeline loaded; omit it to skip the comment-recovery path entirely.
export function extractTestCases(run: WorkflowRun, commentContents: string[] = []): TestCase[] {
  const step5 = run.steps.find((s) => s.step === 5);
  const data = step5?.data;

  let testCases = (data?.test_cases as TestCase[] | undefined) ?? [];

  if (testCases.length === 0) {
    for (const content of commentContents) {
      const found = extractTestCasesFromCommentText(content);
      if (found.length > 0) {
        testCases = found;
        break;
      }
    }
  }

  if (testCases.length === 0) {
    const raw = data?.raw_output as string | undefined;
    if (raw) testCases = parseTestCasesFromRawOutput(raw);
  }

  return testCases;
}

// True whenever it's worth fetching the issue's comments to look for a
// structured `test_cases` payload the agent may have posted there instead of
// answering the orchestrator directly (see `extractTestCasesFromCommentText`
// above) — i.e. the run is done and linked to an issue, regardless of
// whether step 5's own data already has something. Callers (export menu,
// coverage heatmap) use this to decide whether to show their trigger
// optimistically and resolve lazily on first use, rather than hiding it just
// because `extractTestCases(run)` (with no comments) came back empty.
export function mightRecoverTestCasesFromComments(run: WorkflowRun): boolean {
  return run.status === "done" && !!run.issue_id;
}

// Fetches the issue's timeline and extracts test cases the same way
// `extractTestCases` would, but for callers that don't already have the
// issue's comments loaded (e.g. the Workflows page, which doesn't load issue
// comments up front). Skips the network call entirely when step 5 already
// answered with structured data.
export async function resolveTestCasesForRun(run: WorkflowRun): Promise<TestCase[]> {
  if (hasStructuredTestCases(run) || !run.issue_id) return extractTestCases(run);
  const timeline = await api.listTimeline(run.issue_id);
  const commentContents = timeline
    .filter((entry): entry is typeof entry & { content: string } => entry.type === "comment" && !!entry.content)
    .map((entry) => entry.content);
  return extractTestCases(run, commentContents);
}

// ─── Excel export ─────────────────────────────────────────────────────────

export async function buildTestCaseWorkbook(run: WorkflowRun, testCases: TestCase[]): Promise<Blob> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Multica";
  workbook.created = new Date();

  const sheet = workbook.addWorksheet("Test Cases");
  sheet.columns = [
    { width: 10 },
    { width: 16 },
    { width: 30 },
    { width: 34 },
    { width: 42 },
    { width: 34 },
  ];

  sheet.mergeCells("A1:F1");
  const titleCell = sheet.getCell("A1");
  titleCell.value = `Yêu cầu: ${run.requirement}`;
  titleCell.font = { bold: true, size: 12 };
  titleCell.alignment = { wrapText: true, vertical: "middle" };
  sheet.getRow(1).height = 32;

  sheet.addRow([]);

  const headerRow = sheet.addRow([
    "Mã TC",
    "Hạng mục",
    "Tiêu đề",
    "Điều kiện tiên quyết",
    "Các bước thực hiện",
    "Kết quả mong đợi",
  ]);
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF374151" } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  });
  sheet.views = [{ state: "frozen", ySplit: 3 }];

  for (const tc of testCases) {
    const row = sheet.addRow([
      tc.id,
      CATEGORY_LABEL_VI[tc.category] ?? tc.category,
      tc.title,
      (tc.preconditions ?? []).join("\n"),
      (tc.steps ?? []).join("\n"),
      tc.expected_result ?? "",
    ]);
    row.eachCell((cell) => {
      cell.alignment = { wrapText: true, vertical: "top" };
    });
    const fill = CATEGORY_FILL_ARGB[tc.category];
    if (fill) {
      row.getCell(2).fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
    }
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

// ─── Word export ──────────────────────────────────────────────────────────

export async function buildTestCaseDocument(run: WorkflowRun, testCases: TestCase[]): Promise<Blob> {
  const children: Paragraph[] = [
    new Paragraph({
      heading: HeadingLevel.TITLE,
      children: [new TextRun("Test Cases")],
    }),
    new Paragraph({
      spacing: { after: 300 },
      children: [
        new TextRun({ text: "Yêu cầu: ", bold: true }),
        new TextRun(run.requirement),
      ],
    }),
  ];

  for (const tc of testCases) {
    const hasTitle = tc.title && tc.title !== tc.id;
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_2,
        spacing: { before: 300, after: 120 },
        children: [
          new TextRun({ text: tc.id, bold: true }),
          new TextRun({ text: "   " }),
          new TextRun({
            text: (CATEGORY_LABEL_VI[tc.category] ?? tc.category).toUpperCase(),
            bold: true,
            color: CATEGORY_TEXT_HEX[tc.category] ?? "6B7280",
          }),
          ...(hasTitle ? [new TextRun({ text: `   —   ${tc.title}` })] : []),
        ],
      }),
    );

    if ((tc.preconditions ?? []).length > 0) {
      children.push(
        new Paragraph({
          spacing: { after: 60 },
          children: [new TextRun({ text: "Điều kiện tiên quyết", bold: true })],
        }),
      );
      for (const p of tc.preconditions ?? []) {
        children.push(new Paragraph({ text: `•  ${p}`, indent: { left: 240 } }));
      }
    }

    if ((tc.steps ?? []).length > 0) {
      children.push(
        new Paragraph({
          spacing: { before: 120, after: 60 },
          children: [new TextRun({ text: "Các bước thực hiện", bold: true })],
        }),
      );
      for (const s of tc.steps ?? []) {
        children.push(new Paragraph({ text: s, indent: { left: 240 } }));
      }
    }

    if (tc.expected_result) {
      children.push(
        new Paragraph({
          spacing: { before: 120 },
          children: [
            new TextRun({ text: "Kết quả mong đợi: ", bold: true }),
            new TextRun(tc.expected_result),
          ],
        }),
      );
    }
  }

  const doc = new Document({ sections: [{ children }] });
  return Packer.toBlob(doc);
}

// ─── Shared download helpers ──────────────────────────────────────────────

// Strips Vietnamese combining diacritics (U+0300-U+036F) after NFD
// normalization, e.g. "Thanh toán" -> "thanh toan", for a clean ASCII slug.
function stripDiacritics(input: string): string {
  return Array.from(input.normalize("NFD"))
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code < 0x0300 || code > 0x036f;
    })
    .join("");
}

export function testCaseFileBaseName(run: WorkflowRun): string {
  const slug = stripDiacritics(run.requirement)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `test-cases-${slug || run.id.slice(0, 8)}`;
}

export function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
