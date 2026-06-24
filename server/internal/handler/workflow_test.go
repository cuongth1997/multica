package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

// seedWorkflowRunDone inserts a done workflow_run with the given requirement
// linked to a newly-created issue. Returns (runID, issueID).
// The caller is responsible for cleanup via t.Cleanup.
func seedWorkflowRunDone(t *testing.T, requirement string) (runID, issueID string) {
	t.Helper()
	ctx := context.Background()

	// pg_trgm must be present for similarity() to work.
	if _, err := testPool.Exec(ctx, `CREATE EXTENSION IF NOT EXISTS pg_trgm`); err != nil {
		t.Fatalf("pg_trgm extension: %v", err)
	}

	// Create a real issue via handler so all required columns are populated.
	w := httptest.NewRecorder()
	req := newRequest("POST", "/api/issues?workspace_id="+testWorkspaceID, map[string]any{
		"title": "Workflow similarity test issue",
	})
	testHandler.CreateIssue(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("seed issue: expected 201, got %d: %s", w.Code, w.Body.String())
	}
	var issue IssueResponse
	if err := json.NewDecoder(w.Body).Decode(&issue); err != nil {
		t.Fatalf("seed issue decode: %v", err)
	}
	issueID = issue.ID

	if err := testPool.QueryRow(ctx, `
		INSERT INTO workflow_run
			(workspace_id, requirement, status, issue_id, agent_ids, created_by, created_by_type)
		VALUES ($1, $2, 'done', $3, '[]'::jsonb, $4, 'member')
		RETURNING id
	`, testWorkspaceID, requirement, issueID, testUserID).Scan(&runID); err != nil {
		t.Fatalf("seed workflow run: %v", err)
	}

	t.Cleanup(func() {
		testPool.Exec(context.Background(), `DELETE FROM workflow_run WHERE id = $1`, runID)
		testPool.Exec(context.Background(), `DELETE FROM issue WHERE id = $1`, issueID)
	})
	return runID, issueID
}

// TestFindSimilarWorkflowRunEmptyRequirement verifies that omitting the
// requirement query param returns 400 instead of panicking or returning noise.
func TestFindSimilarWorkflowRunEmptyRequirement(t *testing.T) {
	w := httptest.NewRecorder()
	req := newRequest("GET", "/api/workflows/runs/similar", nil)
	testHandler.FindSimilarWorkflowRun(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d: %s", w.Code, w.Body.String())
	}
}

// TestFindSimilarWorkflowRunNoMatch verifies that when no done run exists in
// the workspace, the handler returns 200 with {"run": null}.
func TestFindSimilarWorkflowRunNoMatch(t *testing.T) {
	w := httptest.NewRecorder()
	req := newRequest("GET", "/api/workflows/runs/similar?requirement=some+totally+unique+requirement+xyz", nil)
	testHandler.FindSimilarWorkflowRun(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	var resp map[string]any
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp["run"] != nil {
		t.Fatalf("expected run=null, got %v", resp["run"])
	}
}

// TestFindSimilarWorkflowRunReturnsMatch verifies that a seeded done run with
// a similar requirement is returned with the expected fields.
func TestFindSimilarWorkflowRunReturnsMatch(t *testing.T) {
	requirement := "Cho phép khách hàng thanh toán đơn hàng bằng thẻ tín dụng"
	runID, issueID := seedWorkflowRunDone(t, requirement)

	w := httptest.NewRecorder()
	// Slightly rephrased but trigram-similar requirement.
	query := url.QueryEscape("Cho phép khách hàng thanh toán đơn hàng bằng thẻ")
	req := newRequest("GET", "/api/workflows/runs/similar?requirement="+query, nil)
	testHandler.FindSimilarWorkflowRun(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	var resp struct {
		Run *struct {
			ID          string  `json:"id"`
			Requirement string  `json:"requirement"`
			IssueID     string  `json:"issue_id"`
			Score       float64 `json:"score"`
		} `json:"run"`
	}
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Run == nil {
		t.Fatal("expected a match, got run=null")
	}
	if resp.Run.ID != runID {
		t.Fatalf("run.id = %q, want %q", resp.Run.ID, runID)
	}
	if resp.Run.IssueID != issueID {
		t.Fatalf("run.issue_id = %q, want %q", resp.Run.IssueID, issueID)
	}
	if resp.Run.Score <= 0 {
		t.Fatalf("run.score = %f, want > 0", resp.Run.Score)
	}
}

// TestFindSimilarWorkflowRunIgnoresNonDoneRuns verifies that runs with
// status != 'done' or issue_id = NULL are never returned even if the
// requirement is identical.
func TestFindSimilarWorkflowRunIgnoresNonDoneRuns(t *testing.T) {
	ctx := context.Background()
	if _, err := testPool.Exec(ctx, `CREATE EXTENSION IF NOT EXISTS pg_trgm`); err != nil {
		t.Fatalf("pg_trgm extension: %v", err)
	}

	requirement := "Cho phép khách hàng đăng nhập bằng Google OAuth"
	var runIDRunning, runIDDoneNoIssue string

	// running run (no issue_id)
	if err := testPool.QueryRow(ctx, `
		INSERT INTO workflow_run
			(workspace_id, requirement, status, agent_ids, created_by, created_by_type)
		VALUES ($1, $2, 'running', '[]'::jsonb, $3, 'member')
		RETURNING id
	`, testWorkspaceID, requirement, testUserID).Scan(&runIDRunning); err != nil {
		t.Fatalf("seed running run: %v", err)
	}

	// done run but no issue_id
	if err := testPool.QueryRow(ctx, `
		INSERT INTO workflow_run
			(workspace_id, requirement, status, agent_ids, created_by, created_by_type)
		VALUES ($1, $2, 'done', '[]'::jsonb, $3, 'member')
		RETURNING id
	`, testWorkspaceID, requirement, testUserID).Scan(&runIDDoneNoIssue); err != nil {
		t.Fatalf("seed done-no-issue run: %v", err)
	}

	t.Cleanup(func() {
		testPool.Exec(context.Background(), `DELETE FROM workflow_run WHERE id = $1`, runIDRunning)
		testPool.Exec(context.Background(), `DELETE FROM workflow_run WHERE id = $1`, runIDDoneNoIssue)
	})

	w := httptest.NewRecorder()
	req := newRequest("GET", "/api/workflows/runs/similar?requirement="+url.QueryEscape(requirement), nil)
	testHandler.FindSimilarWorkflowRun(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	var resp map[string]any
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp["run"] != nil {
		t.Fatalf("expected run=null (only running/done-no-issue runs exist), got %v", resp["run"])
	}
}
