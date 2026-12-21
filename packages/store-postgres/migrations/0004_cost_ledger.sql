-- VAP 0.2 (ADR 0010): cost already spent by operations that retention purged.
-- Budgets sum this ledger plus the operations still in the journal, so purging never refills a cap.

CREATE TABLE cost_ledger (
  grant_id  text NOT NULL,
  task_id   text NOT NULL,
  unit      text NOT NULL,
  amount    numeric(18, 6) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  PRIMARY KEY (grant_id, task_id, unit)
);

CREATE INDEX cost_ledger_grant_idx ON cost_ledger (grant_id, unit);
