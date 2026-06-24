-- Workflow run table: persists multi-agent pipeline state so the orchestrator
-- goroutine can be recovered after a server restart and the UI can show
-- per-step progress in real time.
--
-- Design notes:
--   - steps JSONB stores the output of each completed step so we can resume
--     from a checkpoint without re-running earlier agents.
--   - status=blocked means the orchestrator paused at step 3 waiting for the
--     human to answer clarification questions produced by the Clarifier agent.
--   - status=exhausted means all retries were consumed; the run needs manual
--     intervention (re-trigger via /resume after fixing the root cause).
--   - retry_count + max_retries live at the run level; a single step failure
--     increments retry_count and re-runs that same step up to max_retries times
--     before exhausting.
--   - issue_id tracks the single Multica issue the orchestrator reuses across
--     all 5 steps (reassigning the agent each time).

CREATE TABLE workflow_run (
    id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id    UUID        NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
    requirement     TEXT        NOT NULL,
    current_step    INT         NOT NULL DEFAULT 1,
    status          TEXT        NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'running', 'blocked', 'done', 'failed', 'exhausted')),
    steps           JSONB       NOT NULL DEFAULT '[]'::jsonb,
    retry_count     INT         NOT NULL DEFAULT 0,
    max_retries     INT         NOT NULL DEFAULT 3,
    last_error      TEXT,
    issue_id        UUID        REFERENCES issue(id) ON DELETE SET NULL,
    created_by      UUID        NOT NULL,
    created_by_type TEXT        NOT NULL DEFAULT 'member',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_workflow_run_workspace
    ON workflow_run(workspace_id, created_at DESC);
