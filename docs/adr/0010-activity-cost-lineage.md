# ADR 0010: Activity record, cost budgets and task lineage export

Status: proposed (protocol 0.2)

## Context

VAP records accepted work in detail (plans, operations, events, evidence), but a request it
refuses leaves no trace: a call outside the grant, above the risk ceiling or over a limit returns
an error and nothing is kept. Repeated attempts to exceed authority are therefore invisible.
Budgets are counting limits only (operations, items per operation, concurrency, risk ceiling);
VAP has no notion of cost. And there is no way to export or view how a task's authority, inputs,
decisions, execution and evidence connect.

## Decision

### Activity record

- A new append-only table `activity` records every authenticated request that concerns a grant,
  task, plan or operation, allowed or not: time, principal, the method (`task.open`,
  `actions.list`, `observe`, `plan.prepare`, `operation.execute`, `approval.decide`, `reconcile`,
  `recover`, `cancel`, `credential.accept`, …), the ids it referred to, the action id, at most 16
  resource URIs, the result (`allowed`, `denied`, `error`), the error code and a denial reason.
  Denied rows are written in their own transaction so a rolled-back policy transaction never drops
  them; rate-limited requests (HTTP 429) are recorded from the API gateway.
- Denial reasons are a closed list: `principal_mismatch`, `grant_revoked`, `grant_expired`,
  `action_not_in_grant`, `action_not_in_task_scope`, `target_out_of_scope`,
  `risk_above_ceiling`, `approval_required`, `approval_invalid`, `self_approval`,
  `limit_exceeded`, `cost_budget_exceeded`, `credential_invalid`, `credential_revoked`,
  `task_suspended`, `rate_limited`. Policy checks return these codes instead of free text.
- Arguments are never stored: only a keyed digest and their size, as for plans. Free text goes
  through the existing redaction. Retention follows ADR 0008.
- **Repeated denials.** When one principal collects 5 denials under one grant within 10 minutes
  (both configurable), VAP writes a flagged `principal.denials_repeated` activity entry (keeping
  the `events` table strictly per-operation, since denied calls may have no operation), logs a
  warning, and increments a Prometheus counter. Operators inspect flagged rows via
  `GET /v1/operator/activity`. `VAP_ON_REPEATED_DENIALS=suspend_task` also suspends the
  referenced task (`suspended_at`, `suspension_reason`), refusing new plans and operations with
  `task_suspended` until an operator calls `POST /v1/operator/tasks/{id}/resume`; the default only
  flags. (Denial bursts without a `task_id` flag only.)

### Cost budgets

- An action definition may declare a cost estimate: `{unit, per_call, per_item}`; `unit` is a
  short string such as `USD` or `api_credits`. An adapter may report the actual cost of a
  dispatch.
- A grant may set `limits.max_cost: {unit, amount}`; a task may narrow it (matching unit, no higher
  amount). Costs use exact decimal arithmetic (`numeric` in Postgres, fixed-point micro-units in
  core) so boundary checks never drift. At acceptance (under the grant row lock) VAP reserves the
  estimate and refuses (`LIMIT_EXCEEDED`, reason `cost_budget_exceeded`) when reserved plus spent
  would pass the cap. Operations that end with `submission = not_submitted` (cancelled or denied
  before dispatch) release their reservation to `0`; `completed`, `partial` and post-submission
  failures settle to `actual_cost ?? reserved_cost`; an operation whose outcome is `unknown` keeps
  its reservation until it is reconciled or resolved.
- An action without a declared cost under a grant with a cost cap is refused (it cannot be
  budgeted). Costs are VAP's accounting of declared and reported figures, not a bill.
- In ADR 0009 credentials, `max_cost` narrows like the other limits.

### Lineage export

- `GET /v1/tasks/{id}/lineage?format=prov|mermaid` (the task's principal, operators, viewers)
  returns the task's full history: who authorized it (operator, grant and, under ADR 0009, every
  credential link), the task and its scope, every plan with its input digest, preview, risk tier
  and cost estimate, each decision gate (policy result, approvals), every operation with its
  dispatch attempts, reconciliation, effects, checks, evidence and receipt, recovery operations,
  limit and cost usage at each step, and every denied request under the task.
- **PROV.** The `prov` format is W3C PROV-JSON. People, the agent, the VAP deployment and the
  destination are `prov:Agent`; preparing, gate evaluation, dispatch, reconciliation,
  verification, recovery and denied requests are `prov:Activity`; grants, credentials, plans,
  approvals, effects, evidence and receipts are `prov:Entity`. The agent `actedOnBehalfOf` the
  operator; under delegation each link is another `actedOnBehalfOf`. VAP-specific attributes use
  the `vap:` prefix.
- **Mermaid.** The `mermaid` format is a flowchart grouped by stage (authority, intent, plan,
  gate, execution, outcome), with denied requests shown apart (collapsing repetitive identical
  denials into counted summary nodes when a task has many refusals so diagrams stay readable and
  within renderer size limits). It renders on GitHub and in docs.
- **HTML.** `vap lineage export --task <id> --html <file>` writes one self-contained offline page:
  the diagram, a stage-by-stage timeline, budget and cost usage, denial counts, and details for
  each node on click. It loads nothing from the network; the renderer is part of the SDK, with no
  new dependency.
- Exports contain only what the caller may read, with arguments as digests and text redacted.
  When a signing key exists (ADR 0009), `?signed=true` adds a JWS over the PROV document so an
  auditor can check where it came from.

## Consequences

- Every request writes one more row. The activity table is indexed by task, grant and principal
  and purged with the rest of an operation's records.
- Denied requests become visible to operators, so does a misbehaving or manipulated agent.
- Cost enforcement is only as good as the declared estimates and reported actuals. It is a
  control on what VAP dispatches, not an invoice reconciliation.
- Out of scope for this release: a lineage view for a whole grant over time, a page served by the
  API, and automatic grant revocation on repeated denials.

## Tests

Unit: denial reason for every policy rule, cost reservation and settlement, unknown outcomes
keeping reservations, the cap refusing undeclared costs, PROV mapping and Mermaid output for a
fixed task. Conformance: the lost-reply and partial-batch demo tasks export complete lineage,
with PROV validated against the PROV-JSON schema. Faults: concurrent acceptances never exceed a
cost cap. Security: lineage access by another principal is refused, no argument values or
secrets appear in activity rows or exports, repeated denials are flagged and (when configured)
suspend the task.
