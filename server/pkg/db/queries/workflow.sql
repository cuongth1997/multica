-- name: CreateWorkflowRun :one
INSERT INTO workflow_run (
    workspace_id, requirement, agent_ids, created_by, created_by_type, max_retries
) VALUES (
    $1, $2, $3, $4, $5, $6
) RETURNING id, workspace_id, requirement, current_step, status, steps, retry_count, max_retries, last_error, issue_id, agent_ids, pending_task_id, created_by, created_by_type, created_at, updated_at;

-- name: GetWorkflowRun :one
SELECT id, workspace_id, requirement, current_step, status, steps, retry_count, max_retries, last_error, issue_id, agent_ids, pending_task_id, created_by, created_by_type, created_at, updated_at
FROM workflow_run WHERE id = $1;

-- name: GetWorkflowRunInWorkspace :one
SELECT id, workspace_id, requirement, current_step, status, steps, retry_count, max_retries, last_error, issue_id, agent_ids, pending_task_id, created_by, created_by_type, created_at, updated_at
FROM workflow_run
WHERE id = $1 AND workspace_id = $2;

-- name: GetWorkflowRunByIssueID :one
-- Looks up the workflow run linked to an issue, so the Issue Detail page can
-- offer the same test-case export as the Workflows page without knowing the
-- run id. Most recent run wins if more than one ever pointed at the issue.
SELECT id, workspace_id, requirement, current_step, status, steps, retry_count, max_retries, last_error, issue_id, agent_ids, pending_task_id, created_by, created_by_type, created_at, updated_at
FROM workflow_run
WHERE issue_id = $1 AND workspace_id = $2
ORDER BY created_at DESC
LIMIT 1;

-- name: ListWorkflowRuns :many
SELECT id, workspace_id, requirement, current_step, status, steps, retry_count, max_retries, last_error, issue_id, agent_ids, pending_task_id, created_by, created_by_type, created_at, updated_at
FROM workflow_run
WHERE workspace_id = $1
ORDER BY created_at DESC
LIMIT $2 OFFSET $3;

-- name: ListRunningWorkflowRuns :many
-- Used by RecoverStaleRuns on startup to find in-flight runs from a previous
-- process so they can be resumed or marked failed.
SELECT id, workspace_id, requirement, current_step, status, steps, retry_count, max_retries, last_error, issue_id, agent_ids, pending_task_id, created_by, created_by_type, created_at, updated_at
FROM workflow_run WHERE status = 'running';

-- name: ClaimWorkflowRunForTask :one
-- Atomically clears pending_task_id and returns the run. Only one concurrent
-- caller succeeds — the second gets pgx.ErrNoRows. This prevents the same
-- task-terminal event from advancing the run twice (Bus replay, reconnect).
UPDATE workflow_run
SET pending_task_id = NULL,
    updated_at      = now()
WHERE pending_task_id = $1
  AND status = 'running'
RETURNING id, workspace_id, requirement, current_step, status, steps, retry_count, max_retries, last_error, issue_id, agent_ids, pending_task_id, created_by, created_by_type, created_at, updated_at;

-- name: UpdateWorkflowRunProgress :one
-- Called by enqueueStep after the next task is created. Sets the active
-- pending_task_id so the event-driven handler can find this run when the task
-- reaches a terminal state.
UPDATE workflow_run SET
    status          = $2,
    current_step    = $3,
    steps           = $4,
    retry_count     = $5,
    last_error      = sqlc.narg('last_error'),
    issue_id        = sqlc.narg('issue_id'),
    pending_task_id = sqlc.narg('pending_task_id'),
    updated_at      = now()
WHERE id = $1
RETURNING id, workspace_id, requirement, current_step, status, steps, retry_count, max_retries, last_error, issue_id, agent_ids, pending_task_id, created_by, created_by_type, created_at, updated_at;

-- name: FindSimilarWorkflowRun :one
-- Returns the single most-similar completed run (with issue_id populated)
-- using pg_trgm trigram similarity. Returns no row if best score <= 0.3.
SELECT id, requirement, issue_id, created_at,
       similarity(requirement, $2) AS score
FROM workflow_run
WHERE workspace_id = $1
  AND status = 'done'
  AND issue_id IS NOT NULL
  AND similarity(requirement, $2) > 0.3
ORDER BY similarity(requirement, $2) DESC
LIMIT 1;

-- name: UpdateWorkflowRunStatus :one
-- Used for terminal-state transitions (done, failed, exhausted, blocked) and
-- for the ResumeWorkflowRun handler flipping blocked→running. Always clears
-- pending_task_id because terminal and blocked states have no active task.
UPDATE workflow_run SET
    status          = $2,
    last_error      = sqlc.narg('last_error'),
    pending_task_id = NULL,
    updated_at      = now()
WHERE id = $1
RETURNING id, workspace_id, requirement, current_step, status, steps, retry_count, max_retries, last_error, issue_id, agent_ids, pending_task_id, created_by, created_by_type, created_at, updated_at;
