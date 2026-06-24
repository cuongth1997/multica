package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

// StepAgentIDs carries the five workflow agent UUIDs ordered by pipeline step.
// Callers supply these when creating a run; they are persisted in the DB
// (agent_ids column) so the orchestrator never needs them passed again after
// the initial Create call.
type StepAgentIDs [5]string

// maxConcurrentAdvance caps how many goroutines may run advanceRun at the same
// time. Each advanceRun does 8-9 sequential DB round-trips, so 5 concurrent
// callers need at most 5 DB connections — well within the pool's 25-connection
// budget and leaves ample headroom for HTTP handlers.
const maxConcurrentAdvance = 5

// WorkflowOrchestrator runs a 5-step Requirement-to-Test-Case pipeline entirely
// event-driven: each step enqueues one agent task and exits; the Bus subscriber
// fires advanceRun when the task reaches a terminal state. There are no
// long-running goroutines holding DB connections, so the shared pgxpool is never
// exhausted by workflow concurrency.
type WorkflowOrchestrator struct {
	Queries     *db.Queries
	TxStarter   TxStarter
	TaskService *TaskService
	Bus         *events.Bus

	// subscribeOnce ensures the Bus subscribers are registered exactly once
	// regardless of how many Run/Resume/RecoverStaleRuns calls happen concurrently.
	subscribeOnce sync.Once

	// advanceSem is a counting semaphore (buffered channel) that limits the
	// number of goroutines executing advanceRun concurrently. Initialized once
	// inside subscribeOnce so it is always ready before the first Bus event fires.
	advanceSem chan struct{}
}

// WorkflowStepOutput is the structured envelope every pipeline agent MUST
// include as a JSON code block in its final message. Step-specific fields live
// in Data.
type WorkflowStepOutput struct {
	Step   int            `json:"step"`
	Status string         `json:"status"` // "ok" | "NEED_CLARIFICATION"
	Data   map[string]any `json:"data"`
	// Populated only when Status == "NEED_CLARIFICATION"
	QuestionsForUser []string `json:"questions_for_user,omitempty"`
	// Low-risk assumptions the agent made without asking
	AssumptionsMade []map[string]any `json:"assumptions_made,omitempty"`
}

var jsonBlockRe = regexp.MustCompile("(?s)```(?:json)?\\s*(\\{.*?\\})\\s*```")

// subscribe registers Bus subscribers for task terminal events exactly once.
// Must be called before any Run/Resume/RecoverStaleRuns.
func (o *WorkflowOrchestrator) subscribe() {
	o.subscribeOnce.Do(func() {
		o.advanceSem = make(chan struct{}, maxConcurrentAdvance)

		handle := func(e events.Event) {
			if e.TaskID == "" {
				return
			}
			go o.onTaskTerminated(e.TaskID)
		}
		o.Bus.Subscribe(protocol.EventTaskCompleted, handle)
		o.Bus.Subscribe(protocol.EventTaskFailed, handle)
		o.Bus.Subscribe(protocol.EventTaskCancelled, handle)
	})
}

// Run starts the orchestration for a newly created run. The agentIDs must
// already be persisted in the run row (agent_ids column). Returns immediately —
// all pipeline work happens in short-lived goroutines triggered by Bus events.
func (o *WorkflowOrchestrator) Run(runID string) error {
	o.subscribe()
	go func() {
		ctx := context.Background()
		if err := o.startRun(ctx, runID); err != nil {
			slog.Error("workflow start error", "run_id", runID, "error", err)
		}
	}()
	return nil
}

// Resume re-enters the pipeline after the user has provided clarification answers.
// The HTTP handler must flip status blocked→running before calling this.
// Returns immediately — actual work is event-driven.
func (o *WorkflowOrchestrator) Resume(runID, clarificationContext string) error {
	o.subscribe()
	go func() {
		ctx := context.Background()
		if err := o.resumeRun(ctx, runID, clarificationContext); err != nil {
			slog.Error("workflow resume error", "run_id", runID, "error", err)
		}
	}()
	return nil
}

// startRun loads the run from DB, marks it running, and enqueues the first step.
func (o *WorkflowOrchestrator) startRun(ctx context.Context, runID string) error {
	run, err := o.Queries.GetWorkflowRun(ctx, util.MustParseUUID(runID))
	if err != nil {
		return fmt.Errorf("load run: %w", err)
	}

	agentIDs, err := o.decodeAgentIDs(run)
	if err != nil {
		return o.exhaustRun(ctx, &run, fmt.Sprintf("invalid agent_ids in DB: %v", err))
	}

	steps := decodeSteps(run.Steps)

	run, err = o.setStatus(ctx, run, "running", "")
	if err != nil {
		return err
	}

	step := int(run.CurrentStep)
	if step < 1 {
		step = 1
	}
	return o.enqueueStep(ctx, &run, step, agentIDs, steps)
}

// resumeRun appends clarification context to the issue description and
// re-enqueues the blocked step.
func (o *WorkflowOrchestrator) resumeRun(ctx context.Context, runID, clarificationContext string) error {
	run, err := o.Queries.GetWorkflowRun(ctx, util.MustParseUUID(runID))
	if err != nil {
		return fmt.Errorf("load run: %w", err)
	}

	if run.IssueID.Valid && clarificationContext != "" {
		issue, err := o.Queries.GetIssue(ctx, run.IssueID)
		if err == nil {
			newDesc := issue.Description.String + "\n\n--- Clarification Answers ---\n" + clarificationContext
			_, _ = o.Queries.UpdateIssue(ctx, db.UpdateIssueParams{
				ID:           issue.ID,
				Description:  pgtype.Text{String: newDesc, Valid: true},
				AssigneeType: issue.AssigneeType,
				AssigneeID:   issue.AssigneeID,
			})
		}
	}

	agentIDs, err := o.decodeAgentIDs(run)
	if err != nil {
		return o.exhaustRun(ctx, &run, fmt.Sprintf("invalid agent_ids in DB: %v", err))
	}

	steps := decodeSteps(run.Steps)

	step := int(run.CurrentStep)
	if step < 1 {
		step = 1
	}
	return o.enqueueStep(ctx, &run, step, agentIDs, steps)
}

// onTaskTerminated is called by the Bus subscriber (in a short-lived goroutine)
// whenever a task reaches a terminal state. It atomically claims the associated
// workflow run via ClaimWorkflowRunForTask — only one concurrent caller wins;
// others get pgx.ErrNoRows and exit silently (handles duplicate Bus events and
// reconnect replays).
func (o *WorkflowOrchestrator) onTaskTerminated(taskIDStr string) {
	// Backpressure: block until a semaphore slot is available.
	// This caps concurrent DB usage from the workflow engine without dropping work.
	o.advanceSem <- struct{}{}
	defer func() { <-o.advanceSem }()

	ctx := context.Background()

	taskID, err := util.ParseUUID(taskIDStr)
	if err != nil {
		return
	}

	run, err := o.Queries.ClaimWorkflowRunForTask(ctx, taskID)
	if err != nil {
		if !errors.Is(err, pgx.ErrNoRows) {
			slog.Error("workflow: claim run for task failed", "task_id", taskIDStr, "error", err)
		}
		return
	}

	if err := o.advanceRun(ctx, run, taskID); err != nil {
		slog.Error("workflow: advance run failed", "run_id", util.UUIDToString(run.ID), "error", err)
	}
}

// advanceRun processes the result of a completed task and either:
//   - Enqueues the next step (normal progress)
//   - Marks the run blocked (step 3 NEED_CLARIFICATION)
//   - Marks the run done (all 5 steps complete)
//   - Marks the run exhausted (retries used up)
//   - Re-enqueues the same step (task failure with retries remaining)
func (o *WorkflowOrchestrator) advanceRun(ctx context.Context, run db.WorkflowRun, completedTaskID pgtype.UUID) error {
	runID := util.UUIDToString(run.ID)
	wsID := util.UUIDToString(run.WorkspaceID)
	step := int(run.CurrentStep)

	agentIDs, err := o.decodeAgentIDs(run)
	if err != nil {
		return o.exhaustRun(ctx, &run, fmt.Sprintf("invalid agent_ids in DB: %v", err))
	}

	steps := decodeSteps(run.Steps)

	task, err := o.Queries.GetAgentTask(ctx, completedTaskID)
	if err != nil {
		return o.exhaustRun(ctx, &run, fmt.Sprintf("step %d: get completed task: %v", step, err))
	}

	rawOutput, taskErr := extractTaskResult(task)
	if taskErr != nil {
		// Task failed — retry if budget allows.
		newRetryCount := int(run.RetryCount) + 1
		if newRetryCount > int(run.MaxRetries) {
			return o.exhaustRun(ctx, &run, fmt.Sprintf("step %d: exhausted %d retries: %v", step, run.MaxRetries, taskErr))
		}
		slog.Warn("workflow step failed, retrying", "run_id", runID, "step", step, "attempt", newRetryCount, "error", taskErr)
		run.RetryCount = int32(newRetryCount)
		run.LastError = pgtype.Text{String: taskErr.Error(), Valid: true}
		return o.enqueueStep(ctx, &run, step, agentIDs, steps)
	}

	output, parseErr := o.parseStepOutput(rawOutput, step)
	if parseErr != nil {
		slog.Warn("workflow step: JSON parse failed, using raw output", "run_id", runID, "step", step, "error", parseErr)
		output = &WorkflowStepOutput{
			Step:   step,
			Status: "ok",
			Data:   map[string]any{"raw_output": rawOutput},
		}
	}

	if run.IssueID.Valid {
		issue, err := o.Queries.GetIssue(ctx, run.IssueID)
		if err == nil {
			if err := o.updateIssueContext(ctx, issue, output, step, run.Requirement); err != nil {
				slog.Warn("workflow step: context update failed", "run_id", runID, "step", step, "error", err)
			}
		}
	}

	steps = append(steps, *output)
	stepsJSON, _ := json.Marshal(steps)

	if output.Status == "NEED_CLARIFICATION" {
		_, _ = o.Queries.UpdateWorkflowRunProgress(ctx, db.UpdateWorkflowRunProgressParams{
			ID:            run.ID,
			Status:        "blocked",
			CurrentStep:   int32(step),
			Steps:         stepsJSON,
			RetryCount:    0,
			LastError:     pgtype.Text{},
			IssueID:       run.IssueID,
			PendingTaskID: pgtype.UUID{},
		})
		o.Bus.Publish(events.Event{
			Type:        protocol.EventWorkflowRunBlocked,
			WorkspaceID: wsID,
			Payload: map[string]any{
				"run_id":             runID,
				"step":               step,
				"questions_for_user": output.QuestionsForUser,
			},
		})
		return nil
	}

	o.Bus.Publish(events.Event{
		Type:        protocol.EventWorkflowRunStepDone,
		WorkspaceID: wsID,
		Payload: map[string]any{
			"run_id": runID,
			"step":   step,
			"output": output,
		},
	})

	nextStep := step + 1
	if nextStep > 5 {
		// Save step 5 output to the steps column before marking the run done.
		// setStatus only updates status/last_error/pending_task_id — it would
		// silently discard the final step's structured data otherwise.
		_, _ = o.Queries.UpdateWorkflowRunProgress(ctx, db.UpdateWorkflowRunProgressParams{
			ID:            run.ID,
			Status:        "done",
			CurrentStep:   int32(step),
			Steps:         stepsJSON,
			RetryCount:    0,
			LastError:     pgtype.Text{},
			IssueID:       run.IssueID,
			PendingTaskID: pgtype.UUID{},
		})
		o.Bus.Publish(events.Event{
			Type:        protocol.EventWorkflowRunCompleted,
			WorkspaceID: wsID,
			Payload:     map[string]any{"run_id": runID},
		})
		slog.Info("workflow completed", "run_id", runID)
		return nil
	}

	// Advance step counter in DB before enqueueStep so a crash during
	// enqueueStep leaves current_step pointing at the new step — RecoverStaleRuns
	// will re-enqueue from there.
	run.CurrentStep = int32(nextStep)
	run.RetryCount = 0
	run.LastError = pgtype.Text{}
	run.Steps = stepsJSON

	return o.enqueueStep(ctx, &run, nextStep, agentIDs, steps)
}

// enqueueStep assigns the issue to the step's agent, creates the agent task,
// and stores the task ID in pending_task_id. It returns immediately — the
// goroutine exits and the Bus subscriber picks up when the task terminates.
func (o *WorkflowOrchestrator) enqueueStep(ctx context.Context, run *db.WorkflowRun, step int, agentIDs StepAgentIDs, steps []WorkflowStepOutput) error {
	runID := util.UUIDToString(run.ID)
	agentID := agentIDs[step-1]

	agentUUID, err := util.ParseUUID(agentID)
	if err != nil {
		return o.exhaustRun(ctx, run, fmt.Sprintf("invalid agent_id for step %d: %s", step, agentID))
	}

	issue, err := o.ensureIssue(ctx, run, agentUUID)
	if err != nil {
		return o.exhaustRun(ctx, run, fmt.Sprintf("step %d: ensure issue: %v", step, err))
	}

	issue, err = o.Queries.UpdateIssue(ctx, db.UpdateIssueParams{
		ID:           issue.ID,
		AssigneeType: pgtype.Text{String: "agent", Valid: true},
		AssigneeID:   agentUUID,
		Description:  issue.Description,
	})
	if err != nil {
		return o.exhaustRun(ctx, run, fmt.Sprintf("step %d: reassign issue: %v", step, err))
	}

	task, enqErr := o.TaskService.EnqueueTaskForIssue(ctx, issue)
	if enqErr != nil {
		if isUniqueViolation(enqErr) {
			existing, findErr := o.findPendingTask(ctx, issue.ID, agentUUID)
			if findErr != nil {
				return o.exhaustRun(ctx, run, fmt.Sprintf("step %d: duplicate enqueue, can't find existing: %v", step, findErr))
			}
			slog.Info("workflow step: waiting for existing pending task", "run_id", runID, "step", step, "task_id", util.UUIDToString(existing.ID))
			task = existing
		} else {
			return o.exhaustRun(ctx, run, fmt.Sprintf("step %d: enqueue task: %v", step, enqErr))
		}
	}

	stepsJSON, _ := json.Marshal(steps)
	_, err = o.Queries.UpdateWorkflowRunProgress(ctx, db.UpdateWorkflowRunProgressParams{
		ID:            run.ID,
		Status:        "running",
		CurrentStep:   int32(step),
		Steps:         stepsJSON,
		RetryCount:    run.RetryCount,
		LastError:     run.LastError,
		IssueID:       issue.ID,
		PendingTaskID: task.ID,
	})
	if err != nil {
		return fmt.Errorf("step %d: persist pending_task_id: %w", step, err)
	}

	slog.Info("workflow step enqueued", "run_id", runID, "step", step, "task_id", util.UUIDToString(task.ID))
	return nil
}

// findPendingTask returns the most recent queued/dispatched/running task for
// the given (issue, agent) pair. Used when enqueue hits the unique constraint.
func (o *WorkflowOrchestrator) findPendingTask(ctx context.Context, issueID, agentID pgtype.UUID) (db.AgentTaskQueue, error) {
	tasks, err := o.Queries.ListTasksByIssue(ctx, issueID)
	if err != nil {
		return db.AgentTaskQueue{}, err
	}
	for _, t := range tasks {
		if t.AgentID == agentID && (t.Status == "queued" || t.Status == "dispatched" || t.Status == "running") {
			return t, nil
		}
	}
	return db.AgentTaskQueue{}, fmt.Errorf("no pending task for issue %s agent %s", util.UUIDToString(issueID), util.UUIDToString(agentID))
}

// exhaustRun marks the run as exhausted, cancels orphan tasks, and broadcasts
// a failure event.
func (o *WorkflowOrchestrator) exhaustRun(ctx context.Context, run *db.WorkflowRun, reason string) error {
	slog.Error("workflow exhausted", "run_id", util.UUIDToString(run.ID), "reason", reason)
	_, _ = o.setStatus(ctx, *run, "exhausted", reason)

	if run.IssueID.Valid {
		if _, err := o.Queries.CancelAgentTasksByIssue(ctx, run.IssueID); err != nil {
			slog.Warn("workflow exhausted: cancel orphan tasks failed",
				"issue_id", util.UUIDToString(run.IssueID), "error", err)
		}
	}

	o.Bus.Publish(events.Event{
		Type:        protocol.EventWorkflowRunFailed,
		WorkspaceID: util.UUIDToString(run.WorkspaceID),
		Payload: map[string]any{
			"run_id": util.UUIDToString(run.ID),
			"reason": reason,
		},
	})
	return fmt.Errorf("workflow exhausted: %s", reason)
}

// ensureIssue returns the existing workflow issue (stored in run.IssueID) or
// creates a new one. All steps share the same issue; only the assignee changes.
func (o *WorkflowOrchestrator) ensureIssue(ctx context.Context, run *db.WorkflowRun, agentID pgtype.UUID) (db.Issue, error) {
	if run.IssueID.Valid {
		return o.Queries.GetIssue(ctx, run.IssueID)
	}

	tx, err := o.TxStarter.Begin(ctx)
	if err != nil {
		return db.Issue{}, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	qtx := o.Queries.WithTx(tx)

	issueNumber, err := qtx.IncrementIssueCounter(ctx, run.WorkspaceID)
	if err != nil {
		return db.Issue{}, fmt.Errorf("issue counter: %w", err)
	}

	issue, err := qtx.CreateIssue(ctx, db.CreateIssueParams{
		WorkspaceID:  run.WorkspaceID,
		Title:        fmt.Sprintf("[Workflow] %s", truncate(run.Requirement, 80)),
		Description:  pgtype.Text{String: run.Requirement, Valid: true},
		Status:       "todo",
		Priority:     "medium",
		AssigneeType: pgtype.Text{String: "agent", Valid: true},
		AssigneeID:   agentID,
		CreatorType:  run.CreatedByType,
		CreatorID:    run.CreatedBy,
		Number:       issueNumber,
	})
	if err != nil {
		return db.Issue{}, fmt.Errorf("create issue: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return db.Issue{}, fmt.Errorf("commit tx: %w", err)
	}
	return issue, nil
}

func extractTaskResult(task db.AgentTaskQueue) (string, error) {
	switch task.Status {
	case "completed":
		var result struct {
			Output string `json:"output"`
		}
		if len(task.Result) > 0 {
			_ = json.Unmarshal(task.Result, &result)
		}
		return result.Output, nil
	case "failed", "cancelled":
		reason := task.Error.String
		if reason == "" {
			reason = task.Status
		}
		return "", fmt.Errorf("task %s: %s", task.Status, reason)
	default:
		return "", fmt.Errorf("task in unexpected state: %s", task.Status)
	}
}

// parseStepOutput extracts the structured JSON envelope from the agent's output.
func (o *WorkflowOrchestrator) parseStepOutput(raw string, step int) (*WorkflowStepOutput, error) {
	if matches := jsonBlockRe.FindStringSubmatch(raw); matches != nil {
		return unmarshalStepOutput(matches[1], step)
	}

	tail := raw
	if len(raw) > 4000 {
		tail = raw[len(raw)-4000:]
	}
	start := strings.Index(tail, "{")
	end := strings.LastIndex(tail, "}")
	if start >= 0 && end > start {
		if out, err := unmarshalStepOutput(tail[start:end+1], step); err == nil {
			return out, nil
		}
	}

	return nil, fmt.Errorf("no JSON block found in step %d output (len=%d)", step, len(raw))
}

func unmarshalStepOutput(s string, step int) (*WorkflowStepOutput, error) {
	var out WorkflowStepOutput
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return nil, fmt.Errorf("unmarshal step %d output: %w", step, err)
	}
	if out.Status == "" {
		out.Status = "ok"
	}
	out.Step = step
	return &out, nil
}

// updateIssueContext rewrites the issue description to include the current
// step's structured output so the next agent has full context.
func (o *WorkflowOrchestrator) updateIssueContext(ctx context.Context, issue db.Issue, output *WorkflowStepOutput, step int, requirement string) error {
	summary, _ := json.MarshalIndent(output.Data, "", "  ")
	newDesc := fmt.Sprintf(
		"# Requirement\n%s\n\n## Step %d Output\n```json\n%s\n```",
		requirement, step, string(summary),
	)
	_, err := o.Queries.UpdateIssue(ctx, db.UpdateIssueParams{
		ID:           issue.ID,
		Description:  pgtype.Text{String: newDesc, Valid: true},
		AssigneeType: issue.AssigneeType,
		AssigneeID:   issue.AssigneeID,
	})
	return err
}

func (o *WorkflowOrchestrator) setStatus(ctx context.Context, run db.WorkflowRun, status, errMsg string) (db.WorkflowRun, error) {
	lastErr := pgtype.Text{}
	if errMsg != "" {
		lastErr = pgtype.Text{String: errMsg, Valid: true}
	}
	return o.Queries.UpdateWorkflowRunStatus(ctx, db.UpdateWorkflowRunStatusParams{
		ID:        run.ID,
		Status:    status,
		LastError: lastErr,
	})
}

// RecoverStaleRuns is called once at server startup. It inspects all runs with
// status='running' left over from a previous process and handles each case:
//
//   - pending_task_id set + task is terminal → task completed during downtime;
//     advance the run now.
//   - pending_task_id set + task is still active → leave it; the Bus subscriber
//     will advance the run when the task completes.
//   - pending_task_id NULL → run was between steps when the process died;
//     re-enqueue from current_step.
func (o *WorkflowOrchestrator) RecoverStaleRuns(ctx context.Context) error {
	o.subscribe()

	runs, err := o.Queries.ListRunningWorkflowRuns(ctx)
	if err != nil {
		return fmt.Errorf("workflow recovery: query stale runs: %w", err)
	}
	if len(runs) == 0 {
		return nil
	}

	for _, run := range runs {
		run := run // capture
		if !run.PendingTaskID.Valid {
			// No pending task — re-enqueue from current_step.
			slog.Info("workflow recovery: re-entering run with no pending task",
				"run_id", util.UUIDToString(run.ID), "current_step", run.CurrentStep)
			go func() {
				// Use Background so this goroutine outlives the startup context.
				if err := o.recoverReenqueue(context.Background(), run); err != nil {
					slog.Error("workflow recovery: re-enter failed",
						"run_id", util.UUIDToString(run.ID), "error", err)
				}
			}()
			continue
		}

		// Check whether the pending task already terminated during downtime.
		task, err := o.Queries.GetAgentTask(ctx, run.PendingTaskID)
		if err != nil {
			// Task not found — treat as no pending task.
			slog.Warn("workflow recovery: pending task not found, re-entering",
				"run_id", util.UUIDToString(run.ID), "task_id", util.UUIDToString(run.PendingTaskID))
			go func() {
				if err := o.recoverReenqueue(context.Background(), run); err != nil {
					slog.Error("workflow recovery: re-enter (missing task) failed",
						"run_id", util.UUIDToString(run.ID), "error", err)
				}
			}()
			continue
		}

		switch task.Status {
		case "completed", "failed", "cancelled":
			// Missed event — advance now, respecting the same semaphore as the
			// live path so recovery bursts don't starve the DB pool either.
			taskID := run.PendingTaskID
			go func() {
				o.advanceSem <- struct{}{}
				defer func() { <-o.advanceSem }()

				bgCtx := context.Background()
				claimed, err := o.Queries.ClaimWorkflowRunForTask(bgCtx, taskID)
				if err != nil {
					if !errors.Is(err, pgx.ErrNoRows) {
						slog.Error("workflow recovery: claim failed",
							"task_id", util.UUIDToString(taskID), "error", err)
					}
					return
				}
				if err := o.advanceRun(bgCtx, claimed, taskID); err != nil {
					slog.Error("workflow recovery: advance failed",
						"run_id", util.UUIDToString(claimed.ID), "error", err)
				}
			}()
		default:
			// Task still active — Bus subscriber handles it on completion.
			slog.Info("workflow recovery: task still active, waiting for event",
				"run_id", util.UUIDToString(run.ID),
				"task_id", util.UUIDToString(run.PendingTaskID),
				"task_status", task.Status)
		}
	}

	slog.Info("workflow recovery: complete", "total_runs", len(runs))
	return nil
}

// recoverReenqueue re-enqueues a run that has no pending task (typically after
// a crash between steps). Loads agentIDs from the DB run row.
func (o *WorkflowOrchestrator) recoverReenqueue(ctx context.Context, run db.WorkflowRun) error {
	agentIDs, err := o.decodeAgentIDs(run)
	if err != nil {
		return o.exhaustRun(ctx, &run, fmt.Sprintf("recovery: invalid agent_ids in DB: %v", err))
	}

	steps := decodeSteps(run.Steps)

	step := int(run.CurrentStep)
	if step < 1 {
		step = 1
	}
	return o.enqueueStep(ctx, &run, step, agentIDs, steps)
}

// decodeAgentIDs unmarshals the agent_ids JSON column into StepAgentIDs.
func (o *WorkflowOrchestrator) decodeAgentIDs(run db.WorkflowRun) (StepAgentIDs, error) {
	var ids StepAgentIDs
	if len(run.AgentIDs) == 0 {
		return ids, fmt.Errorf("agent_ids column is empty")
	}
	if err := json.Unmarshal(run.AgentIDs, &ids); err != nil {
		return ids, err
	}
	return ids, nil
}

// decodeSteps is a safe helper that returns an empty slice on any parse failure.
func decodeSteps(raw []byte) []WorkflowStepOutput {
	steps := make([]WorkflowStepOutput, 0)
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &steps)
	}
	return steps
}

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}
