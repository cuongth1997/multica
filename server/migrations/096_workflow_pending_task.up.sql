-- Adds two columns that enable the event-driven workflow orchestrator:
--
--   agent_ids      — stores the five pipeline-step agent UUIDs so the
--                    orchestrator can advance steps after a server restart
--                    without the caller re-supplying them on every resume.
--
--   pending_task_id — the task currently executing for this run. The
--                    orchestrator sets this when it enqueues a step task
--                    and clears it atomically via ClaimWorkflowRunForTask
--                    when the task reaches a terminal state. This replaces
--                    the in-memory waiters/channels approach: any server
--                    process can pick up an in-flight run by querying on
--                    this column.
--
-- ON DELETE SET NULL on pending_task_id is intentional: if a task row is
-- hard-deleted (rare GC path), the run loses its pointer but stays in
-- 'running' — RecoverStaleRuns picks it up on next restart.

ALTER TABLE workflow_run
    ADD COLUMN agent_ids       JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN pending_task_id UUID  REFERENCES agent_task_queue(id) ON DELETE SET NULL;

-- Point-lookup index used by ClaimWorkflowRunForTask. Partial (IS NOT NULL)
-- so it stays small — the vast majority of rows have pending_task_id = NULL.
CREATE INDEX idx_workflow_run_pending_task
    ON workflow_run(pending_task_id)
    WHERE pending_task_id IS NOT NULL;
