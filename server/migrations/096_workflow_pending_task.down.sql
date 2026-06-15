DROP INDEX IF EXISTS idx_workflow_run_pending_task;

ALTER TABLE workflow_run
    DROP COLUMN IF EXISTS pending_task_id,
    DROP COLUMN IF EXISTS agent_ids;
