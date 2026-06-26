package handler

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// workflowRunResponse is the JSON shape returned to clients. Steps are kept as
// raw JSON so the frontend can parse agent-specific fields without Go needing
// to know each step's schema.
type workflowRunResponse struct {
	ID          string          `json:"id"`
	WorkspaceID string          `json:"workspace_id"`
	Requirement string          `json:"requirement"`
	CurrentStep int32           `json:"current_step"`
	Status      string          `json:"status"`
	Steps       json.RawMessage `json:"steps"`
	AgentIDs    json.RawMessage `json:"agent_ids"`
	RetryCount  int32           `json:"retry_count"`
	MaxRetries  int32           `json:"max_retries"`
	LastError   *string         `json:"last_error,omitempty"`
	IssueID     *string         `json:"issue_id,omitempty"`
	CreatedBy   string          `json:"created_by"`
	CreatedAt   string          `json:"created_at"`
	UpdatedAt   string          `json:"updated_at"`
}

func workflowRunToResponse(r db.WorkflowRun) workflowRunResponse {
	resp := workflowRunResponse{
		ID:          uuidToString(r.ID),
		WorkspaceID: uuidToString(r.WorkspaceID),
		Requirement: r.Requirement,
		CurrentStep: r.CurrentStep,
		Status:      r.Status,
		Steps:       json.RawMessage(r.Steps),
		AgentIDs:    json.RawMessage(r.AgentIDs),
		RetryCount:  r.RetryCount,
		MaxRetries:  r.MaxRetries,
		CreatedBy:   uuidToString(r.CreatedBy),
		CreatedAt:   timestampToString(r.CreatedAt),
		UpdatedAt:   timestampToString(r.UpdatedAt),
	}
	if r.LastError.Valid {
		resp.LastError = &r.LastError.String
	}
	if r.IssueID.Valid {
		s := uuidToString(r.IssueID)
		resp.IssueID = &s
	}
	if resp.Steps == nil {
		resp.Steps = json.RawMessage("[]")
	}
	if resp.AgentIDs == nil {
		resp.AgentIDs = json.RawMessage("[]")
	}
	return resp
}

// CreateWorkflowRunRequest is the body for POST /api/workflows/runs.
type CreateWorkflowRunRequest struct {
	Requirement string   `json:"requirement"`
	AgentIDs    []string `json:"agent_ids"` // exactly 5 UUIDs, ordered step 1→5
	MaxRetries  int32    `json:"max_retries"`
}

// CreateWorkflowRun handles POST /api/workflows/runs.
// It persists the run row (including agent_ids) and immediately starts the
// background orchestration. Returns 201 with the run object.
func (h *Handler) CreateWorkflowRun(w http.ResponseWriter, r *http.Request) {
	workspaceID := h.resolveWorkspaceID(r)
	member, ok := h.workspaceMember(w, r, workspaceID)
	if !ok {
		return
	}

	var req CreateWorkflowRunRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	req.Requirement = strings.TrimSpace(req.Requirement)
	if req.Requirement == "" {
		writeError(w, http.StatusBadRequest, "requirement is required")
		return
	}
	if len(req.AgentIDs) != 5 {
		writeError(w, http.StatusBadRequest, "agent_ids must contain exactly 5 UUIDs")
		return
	}

	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace_id")
	if !ok {
		return
	}

	// Validate all 5 agent UUIDs up front.
	for i, id := range req.AgentIDs {
		if _, err := util.ParseUUID(id); err != nil {
			writeError(w, http.StatusBadRequest, "invalid agent_id at index "+strconv.Itoa(i))
			return
		}
	}

	maxRetries := req.MaxRetries
	if maxRetries <= 0 {
		maxRetries = 3
	}

	// Persist agent_ids as JSON so the orchestrator can recover state after restart.
	agentIDsJSON, _ := json.Marshal(req.AgentIDs)

	run, err := h.Queries.CreateWorkflowRun(r.Context(), db.CreateWorkflowRunParams{
		WorkspaceID:   wsUUID,
		Requirement:   req.Requirement,
		AgentIDs:      agentIDsJSON,
		CreatedBy:     member.UserID,
		CreatedByType: "member",
		MaxRetries:    maxRetries,
	})
	if err != nil {
		slog.Error("create workflow run failed", "error", err)
		writeError(w, http.StatusInternalServerError, "create workflow run failed")
		return
	}

	runID := uuidToString(run.ID)
	// Run is fire-and-forget: the orchestrator is event-driven and returns immediately.
	if err := h.WorkflowOrchestrator.Run(runID); err != nil {
		slog.Error("workflow orchestrator start failed", "run_id", runID, "error", err)
		_, _ = h.Queries.UpdateWorkflowRunStatus(r.Context(), db.UpdateWorkflowRunStatusParams{
			ID:        run.ID,
			Status:    "failed",
			LastError: pgtype.Text{String: err.Error(), Valid: true},
		})
		writeError(w, http.StatusInternalServerError, "workflow start failed")
		return
	}

	writeJSON(w, http.StatusCreated, workflowRunToResponse(run))
}

// GetWorkflowRun handles GET /api/workflows/runs/{id}.
func (h *Handler) GetWorkflowRun(w http.ResponseWriter, r *http.Request) {
	runID := chi.URLParam(r, "id")
	workspaceID := h.resolveWorkspaceID(r)

	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
		return
	}

	runUUID, ok := parseUUIDOrBadRequest(w, runID, "run id")
	if !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace_id")
	if !ok {
		return
	}

	run, err := h.Queries.GetWorkflowRunInWorkspace(r.Context(), db.GetWorkflowRunInWorkspaceParams{
		ID:          runUUID,
		WorkspaceID: wsUUID,
	})
	if err != nil {
		writeError(w, http.StatusNotFound, "workflow run not found")
		return
	}

	writeJSON(w, http.StatusOK, workflowRunToResponse(run))
}

// GetWorkflowRunByIssueID handles GET /api/workflows/runs/by-issue/{issueId}.
// Lets the Issue Detail page find the run linked to the issue it's viewing
// (e.g. to offer the same test-case export available on the Workflows page)
// without already knowing the run id. No match is not an error — same
// {"run": null} shape as FindSimilarWorkflowRun.
func (h *Handler) GetWorkflowRunByIssueID(w http.ResponseWriter, r *http.Request) {
	issueID := chi.URLParam(r, "issueId")
	workspaceID := h.resolveWorkspaceID(r)

	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
		return
	}

	issueUUID, ok := parseUUIDOrBadRequest(w, issueID, "issue id")
	if !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace_id")
	if !ok {
		return
	}

	run, err := h.Queries.GetWorkflowRunByIssueID(r.Context(), db.GetWorkflowRunByIssueIDParams{
		IssueID:     issueUUID,
		WorkspaceID: wsUUID,
	})
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"run": nil})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"run": workflowRunToResponse(run)})
}

// ListWorkflowRuns handles GET /api/workflows/runs.
func (h *Handler) ListWorkflowRuns(w http.ResponseWriter, r *http.Request) {
	workspaceID := h.resolveWorkspaceID(r)
	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
		return
	}

	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace_id")
	if !ok {
		return
	}

	limit := int32(20)
	offset := int32(0)
	if l := r.URL.Query().Get("limit"); l != "" {
		if v, err := strconv.Atoi(l); err == nil && v > 0 && v <= 100 {
			limit = int32(v)
		}
	}
	if o := r.URL.Query().Get("offset"); o != "" {
		if v, err := strconv.Atoi(o); err == nil && v >= 0 {
			offset = int32(v)
		}
	}

	runs, err := h.Queries.ListWorkflowRuns(r.Context(), db.ListWorkflowRunsParams{
		WorkspaceID: wsUUID,
		Limit:       limit,
		Offset:      offset,
	})
	if err != nil {
		slog.Error("list workflow runs failed", "error", err)
		writeError(w, http.StatusInternalServerError, "list workflow runs failed")
		return
	}

	resp := make([]workflowRunResponse, len(runs))
	for i, run := range runs {
		resp[i] = workflowRunToResponse(run)
	}
	writeJSON(w, http.StatusOK, map[string]any{"runs": resp})
}

// similarWorkflowRunResponse is the JSON shape for a similarity-search hit.
type similarWorkflowRunResponse struct {
	ID          string  `json:"id"`
	Requirement string  `json:"requirement"`
	IssueID     string  `json:"issue_id"`
	CreatedAt   string  `json:"created_at"`
	Score       float64 `json:"score"`
}

// FindSimilarWorkflowRun handles GET /api/workflows/runs/similar?requirement=<text>.
// Returns the single most-similar completed run (status=done, issue_id set) or
// {"run": null} when no run exceeds the 0.3 trigram-similarity threshold.
func (h *Handler) FindSimilarWorkflowRun(w http.ResponseWriter, r *http.Request) {
	workspaceID := h.resolveWorkspaceID(r)
	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace_id")
	if !ok {
		return
	}
	requirement := strings.TrimSpace(r.URL.Query().Get("requirement"))
	if requirement == "" {
		writeError(w, http.StatusBadRequest, "requirement is required")
		return
	}

	row, err := h.Queries.FindSimilarWorkflowRun(r.Context(), db.FindSimilarWorkflowRunParams{
		WorkspaceID: wsUUID,
		Requirement: requirement,
	})
	if err != nil {
		// pgx.ErrNoRows — no match above threshold
		writeJSON(w, http.StatusOK, map[string]any{"run": nil})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"run": similarWorkflowRunResponse{
		ID:          uuidToString(row.ID),
		Requirement: row.Requirement,
		IssueID:     uuidToString(row.IssueID),
		CreatedAt:   timestampToString(row.CreatedAt),
		Score:       row.Score,
	}})
}

// ResumeWorkflowRunRequest is the body for POST /api/workflows/runs/{id}/resume.
type ResumeWorkflowRunRequest struct {
	ClarificationContext string `json:"clarification_context"`
}

// ResumeWorkflowRun handles POST /api/workflows/runs/{id}/resume.
// Used after the orchestrator paused at step 3 waiting for human clarification.
func (h *Handler) ResumeWorkflowRun(w http.ResponseWriter, r *http.Request) {
	runID := chi.URLParam(r, "id")
	workspaceID := h.resolveWorkspaceID(r)

	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
		return
	}

	runUUID, ok := parseUUIDOrBadRequest(w, runID, "run id")
	if !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace_id")
	if !ok {
		return
	}

	run, err := h.Queries.GetWorkflowRunInWorkspace(r.Context(), db.GetWorkflowRunInWorkspaceParams{
		ID:          runUUID,
		WorkspaceID: wsUUID,
	})
	if err != nil {
		writeError(w, http.StatusNotFound, "workflow run not found")
		return
	}
	switch run.Status {
	case "blocked":
		// expected — proceed
	case "running":
		writeError(w, http.StatusConflict, "workflow run is already in progress")
		return
	default:
		writeError(w, http.StatusBadRequest, "workflow run is not blocked")
		return
	}

	var req ResumeWorkflowRunRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	// Flip status to running immediately so the UI reflects the resume.
	run, err = h.Queries.UpdateWorkflowRunStatus(r.Context(), db.UpdateWorkflowRunStatusParams{
		ID:        run.ID,
		Status:    "running",
		LastError: pgtype.Text{},
	})
	if err != nil {
		slog.Error("resume workflow: status update failed", "run_id", runID, "error", err)
		writeError(w, http.StatusInternalServerError, "resume failed")
		return
	}

	// Resume is fire-and-forget: event-driven and returns immediately.
	if err := h.WorkflowOrchestrator.Resume(runID, req.ClarificationContext); err != nil {
		slog.Error("workflow orchestrator resume failed", "run_id", runID, "error", err)
		_, _ = h.Queries.UpdateWorkflowRunStatus(r.Context(), db.UpdateWorkflowRunStatusParams{
			ID:        run.ID,
			Status:    "blocked",
			LastError: pgtype.Text{String: err.Error(), Valid: true},
		})
		writeError(w, http.StatusInternalServerError, "resume failed")
		return
	}

	writeJSON(w, http.StatusAccepted, workflowRunToResponse(run))
}
