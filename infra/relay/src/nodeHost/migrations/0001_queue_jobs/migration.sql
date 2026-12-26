-- Jobs of the Node host's in-process queues. The Cloudflare Worker keeps these in Cloudflare
-- Queues; this table is only read and written by `infra/relay/src/nodeHost`.
CREATE TABLE relay_node_queue_jobs (
  id bigserial PRIMARY KEY,
  queue text NOT NULL,
  body jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  available_at_ms bigint NOT NULL,
  created_at_ms bigint NOT NULL,
  dead_at_ms bigint
);

CREATE INDEX relay_node_queue_jobs_due_idx
  ON relay_node_queue_jobs (queue, available_at_ms)
  WHERE dead_at_ms IS NULL;
