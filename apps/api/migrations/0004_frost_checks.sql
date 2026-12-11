-- Frost checks: the job status store for the queued frost-risk check (AD371 Week 06, ADR-012).
--
-- The API inserts a row as 'queued', publishes the job's id to RabbitMQ and answers 202.
-- The worker moves it to 'processing', then 'completed' (with the result) or 'failed'.
-- The client polls the row. Postgres, not the broker, is the record of what each job is
-- and where it stands: a message only carries the id.

CREATE TABLE frost_checks (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  -- Ownership comes from the garden (3NF), and a garden's checks go with it.
  garden_id   uuid NOT NULL REFERENCES gardens (id) ON DELETE CASCADE,
  -- The forecast low the check was asked for, in Celsius.
  low_c       numeric(4, 1) NOT NULL CHECK (low_c BETWEEN -60 AND 20),
  status      text NOT NULL DEFAULT 'queued'
              CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  -- How many times a worker picked it up. More than 1 means it was redelivered.
  attempts    integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- A snapshot of what was at risk when the check ran (FrostCheckResult in @firstfrost/core).
  -- jsonb because it is written once, read whole, and must not change when plantings do.
  result      jsonb,
  -- Plain words for the person, never a stack trace.
  error       text CHECK (length(error) <= 200),
  created_at  timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  finished_at timestamptz,
  -- A finished job has its outcome; an unfinished one has none.
  CHECK ((status = 'completed') = (result IS NOT NULL)),
  CHECK ((status IN ('completed', 'failed')) = (finished_at IS NOT NULL))
);
-- "This garden's recent checks", newest first. Also covers the foreign key.
CREATE INDEX frost_checks_garden_id_idx ON frost_checks (garden_id, created_at DESC);
