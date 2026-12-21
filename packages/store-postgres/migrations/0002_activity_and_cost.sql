-- VAP 0.2 (ADR 0010): append-only activity record, task suspension, and operation cost accounting.

CREATE TABLE activity (
  id                text PRIMARY KEY,
  at                timestamptz NOT NULL DEFAULT now(),
  principal         text NOT NULL,
  method            text NOT NULL,
  grant_id          text,
  task_id           text,
  plan_id           text,
  operation_id      text,
  action_id         text,
  resources         text[] NOT NULL DEFAULT '{}',
  arguments_digest  text,
  arguments_bytes   integer,
  result            text NOT NULL CHECK (result IN ('allowed', 'denied', 'error')),
  error_code        text,
  denial_reason     text,
  flagged           boolean NOT NULL DEFAULT false,
  detail            text
);

CREATE INDEX activity_task_idx ON activity (task_id, at DESC) WHERE task_id IS NOT NULL;
CREATE INDEX activity_grant_principal_idx ON activity (grant_id, principal, at DESC) WHERE grant_id IS NOT NULL;
CREATE INDEX activity_principal_idx ON activity (principal, at DESC);
CREATE INDEX activity_flagged_idx ON activity (at DESC) WHERE flagged;
CREATE INDEX activity_at_idx ON activity (at);

CREATE TRIGGER activity_immutable BEFORE UPDATE ON activity FOR EACH ROW EXECUTE FUNCTION vap_forbid_update();

ALTER TABLE tasks
  ADD COLUMN suspended_at       timestamptz,
  ADD COLUMN suspension_reason  text;

ALTER TABLE operations
  ADD COLUMN cost_unit      text,
  ADD COLUMN cost_reserved  numeric(18, 6),
  ADD COLUMN cost_actual    numeric(18, 6),
  ADD COLUMN cost_settled   boolean NOT NULL DEFAULT false;

CREATE INDEX operations_grant_cost_idx ON operations (grant_id, cost_unit) WHERE cost_unit IS NOT NULL;
CREATE INDEX operations_task_cost_idx ON operations (task_id, cost_unit) WHERE cost_unit IS NOT NULL;
