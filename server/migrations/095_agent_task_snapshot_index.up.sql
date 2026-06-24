-- Partial index that backs the outcome half of ListWorkspaceAgentTaskSnapshot.
-- That query uses DISTINCT ON (agent_id) ORDER BY agent_id, completed_at DESC
-- to find each agent's most recent completed/failed task. Without this index
-- the planner falls back to a sequential scan of all historical terminal rows,
-- which grows unboundedly and causes 10s+ response times once task history
-- accumulates.
--
-- Restricting to status IN ('completed','failed') keeps the index bounded by
-- the set of outcome rows (mirrors the WHERE clause). cancelled rows are
-- intentionally excluded per the query comment: cancel is a procedural signal
-- and must not mask a prior failure.
--
-- CONCURRENTLY because agent_task_queue is hot (dispatch, claim, and the
-- TTL sweeper all write to it continuously). Follows the pattern in 035/067/080.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_task_queue_agent_outcome
    ON agent_task_queue (agent_id, completed_at DESC NULLS LAST)
    WHERE status IN ('completed', 'failed');
