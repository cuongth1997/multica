-- Backs FindSimilarWorkflowRun, which filters on status='done' AND
-- issue_id IS NOT NULL AND similarity(requirement, $2) > 0.3, ordered by
-- similarity DESC. Without a trigram index the planner sequential-scans
-- every row matching the partial predicate and computes similarity() for
-- each one — cost grows linearly with how many completed workflow runs a
-- workspace has accumulated.
--
-- Partial (mirrors the query's WHERE clause exactly) so the index only
-- covers eligible rows and stays small relative to the full table.
--
-- CONCURRENTLY because workflow_run is written continuously while runs are
-- in flight (UpdateWorkflowRunProgress / UpdateWorkflowRunStatus) — taking
-- a blocking ACCESS EXCLUSIVE lock here would stall every in-progress run.
-- Follows the pattern in 035/067/080/095.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_run_requirement_trgm
    ON workflow_run USING gin (requirement gin_trgm_ops)
    WHERE status = 'done' AND issue_id IS NOT NULL;
