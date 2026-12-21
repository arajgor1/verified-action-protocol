# VAP 0.2 protocol overview

JSON Schema (draft 2020-12, `packages/protocol/schemas`) is the source of truth. Schemas use the
reserved, non-resolvable `https://schemas.vap.invalid/0.1/` identifier namespace (kept stable across
0.1 and 0.2) and ship with the package; they are never fetched. The runtime speaks protocol `"0.2"`
and remains backwards-compatible with `"0.1"` clients (`supported_protocol_versions: ["0.1", "0.2"]`).
Every example in `packages/protocol/examples` validates in CI (`*.invalid-*.json` files are
negative examples that must fail).

## Objects

| Object | Purpose | Key rules |
|---|---|---|
| Task | goal, grant, scope, requirements, assumptions, required checks, optional `max_cost`, optional suspension fields | checks are immutable per `contract_revision`; changes create a new revision and stale older plans; agents can add checks (provenance `agent`) but cannot weaken user or operator checks; repeated denials may suspend the task until operator resume |
| Observation | read state through a registered adapter | `source_version` is the destination's (explicit null when absent); `freshness`, `unknowns`, `completeness`; facts are untrusted data and byte-bounded (default 64 KiB) |
| Action | registered adapter operation | `input_schema`, side effects with classes, risk tier (strictest side effect), per-action capability vector, verifiers, recovery modes, optional `cost` estimate spec (`unit`, `per_call`, `per_item`) |
| Plan | immutable, expiring preparation | canonical arguments, resource conditions (`native`/`best_effort`/`none` enforcement), preview with fidelity, bound checks, optional `cost_estimate`, policy revision, grant revocation revision, credential chain digest, keyed digest |
| Operation | durably accepted execution | separate execution/verification/recovery status, effects, attempts, request-key digest, optional `cost` (`unit`, `reserved`, `actual`, `settled`) |
| Evidence | one evaluated check (or batch item) | method, verifier version, source and version, freshness, result, limitations, independence |
| Grant | operator-issued or credential-backed authority | action/target patterns, risk ceiling, preauthorized tier-2 actions, limits (including optional `max_cost`), expiry, revocation revision, optional `source` metadata for credential-backed grants (never raw JWS) |
| Approval | plan-bound decision | exact plan digest, approver from authentication, single use, expiry |
| Event | append-only journal entry | `(operation_id, sequence)` unique and monotonic |
| Activity | append-only request & denial log (ADR 0010) | records allowed, denied and error calls with closed `denial_reason`, keyed `arguments_digest`, `arguments_bytes`, and `flagged` status for repeated-denial detection; never stores raw arguments or secrets |
| GrantCredential | Ed25519 JWS (`typ: vap-grant+jwt`, ADR 0009) | portable authority with `iss`, `sub`, `aud`, `iat`/`nbf`/`exp` (max 24h), `jti`, `vap.scope`, `max_delegation_depth` (0..3), `parent` `{iss, jti, digest}` and `status` URL |
| StatusList | Ed25519 JWS (`typ: vap-status+jwt`, ADR 0009) | short-lived (60s) signed revocation list served at `GET /.well-known/vap/status` containing unexpired revoked `{jti, exp}` entries |
| SignedReceipt | Ed25519 JWS (`typ: vap-receipt+jwt`, ADR 0009) | canonical receipt (including `authority`: `grant_id`, `plan_id`, `approval_id`, `principal`, and optional `credential_chain`) signed by the deployment's Ed25519 key |

## Wire rules

- UTC ISO 8601 timestamps; opaque string ids (`<prefix>_<base62>`); explicit `null` for
  unavailable versions; `protocol_version: "0.2"` (or `"0.1"` from legacy clients) on every body.
- Request bodies reject unknown fields. Principal, approver and issuer always come from
  authentication, never from a body.
- Extensions live under `extensions` with reverse-DNS keys; they never alter security semantics.
- Request bodies are capped at 256 KiB. Observation facts default to 64 KiB with truncation
  reported in `unknowns` and `limits`. Token counts are estimates (bytes/4).
- Resource URIs identify application objects and resolve only through registered adapters;
  they are never permissions or fetch URLs.
- Clients reject unsupported protocol versions (`UNSUPPORTED_PROTOCOL_VERSION`).
- All JWS tokens in VAP 0.2 use `alg: "EdDSA"` (Ed25519) with a required RFC 7638 JWK thumbprint
  `kid` and reject `crit` or injected header parameters.

## Methods

| HTTP | MCP tool | Result |
|---|---|---|
| `POST /v1/tasks` | `vap_task_open` | Task (revision 1) |
| `POST /v1/tasks/{id}/revisions` | — | new contract revision |
| `GET /v1/tasks/{id}/outcome` | `vap_task_outcome` | verified completion evaluation |
| `GET /v1/tasks/{id}/lineage?format=prov\|mermaid[&signed=true]` | — | W3C PROV-JSON (optionally signed `vap-lineage+jwt`) or Mermaid task lineage with summary |
| `POST /v1/observations` | `vap_observe` | Observation |
| `GET /v1/actions?task_id=` | `vap_actions_list` | descriptors with `permitted`, `requires_approval`, `blockers`, `denial_reasons` |
| `POST /v1/plans` | `vap_prepare` | immutable Plan (201) with optional `cost_estimate` |
| `GET /v1/plans/{id}` | — | Plan with evaluated status and approval state |
| `POST /v1/operations` | `vap_execute` | 202 Operation; 200 with `idempotent-replay: true` for repeats |
| `POST /v1/operations/lookup` | `vap_operation_find` | the caller's Operation for (action, request key), or 404 |
| `GET /v1/operations/{id}` | `vap_operation_get` | Operation |
| `GET /v1/operations/{id}/receipt[?signed=true]` | `vap_operation_get` (`include_receipt`) | Receipt (with `authority`), or SignedReceipt when `signed=true` |
| `GET /v1/operations/{id}/evidence` | — | Evidence list |
| `POST /v1/operations/{id}/verify` | `vap_verify` | Operation and new evidence |
| `POST /v1/operations/{id}/reconcile` | `vap_reconcile` | resolution and observations |
| `POST /v1/operations/{id}/recover` | `vap_recover` | recovery plan and separate recovery operation |
| `POST /v1/operations/{id}/cancel` | `vap_cancel` | cancellation requested; never rollback |
| `GET /v1/operations/{id}/events?after=&limit=` | `vap_events_list` | event page with sequence cursor |
| `POST /v1/credentials/accept` | — | verify credential chain (1..4 links), intersect with trust caps, return local Grant |
| `POST /v1/credentials/delegate` | — | mint narrower child credential link from caller's chain |
| `GET /v1/info` | `vap_info` | protocol, build, adapters, capabilities, issuer/JWKS/status URIs |

Unauthenticated discovery endpoints: `GET /healthz`, `GET /readyz`,
`GET /.well-known/vap/jwks.json`, `GET /.well-known/vap/status`.
Operator-only (never agent tools): `POST /v1/operator/grants`, `/grants/{id}/revoke`,
`/grants/{id}/credentials`, `/approvals`, `/principals`, `/evidence` (human judgment),
`/operations/{id}/resolve`, `/tasks/{id}/resume`, `GET /v1/operator/activity`, `POST /v1/operator/sweep`.
Read helpers: `GET /v1/grants`, `GET /v1/approvals/pending`, `/metrics`, `/viewer`.
`/healthz` and `/readyz` reveal no secrets or records.

## Errors

`{ "protocol_version": "0.2", "error": { "code", "message", "retry_disposition", "operation_id", "details", "evidence_refs" } }`

| Code | HTTP | Default retry disposition |
|---|---|---|
| INVALID_ARGUMENT | 400 | fix_request |
| UNAUTHORIZED | 401 | fix_request |
| FORBIDDEN | 403 | do_not_retry |
| NOT_FOUND | 404 | do_not_retry |
| STALE_PLAN | 409 | fix_request |
| PLAN_EXPIRED | 409 | fix_request |
| APPROVAL_REQUIRED | 403 | retry_with_same_key |
| KEY_REUSE_CONFLICT | 409 | fix_request |
| REQUEST_KEY_EXPIRED | 409 | reconcile_first |
| LIMIT_EXCEEDED | 413/429 | fix_request |
| CAPABILITY_UNAVAILABLE | 501 | do_not_retry |
| DESTINATION_UNAVAILABLE | 503 | reconcile_first |
| OUTCOME_UNKNOWN | 409 | reconcile_first |
| CONFLICT | 409 | fix_request |
| UNSUPPORTED_PROTOCOL_VERSION | 400 | fix_request |
| CREDENTIAL_INVALID | 403 | do_not_retry |
| ISSUER_UNTRUSTED | 403 | do_not_retry |
| CREDENTIAL_REVOKED | 403 | do_not_retry |
| CREDENTIAL_STATUS_UNAVAILABLE | 503 | retry_with_same_key |
| UNAVAILABLE | 503 | retry_with_same_key |
| INTERNAL | 500 | retry_with_same_key |

## Cost budgets and activity denials (ADR 0010)

- Policy denials carry a closed `denial_reason` (`principal_mismatch`, `grant_revoked`,
  `grant_expired`, `action_not_in_grant`, `action_not_in_task_scope`, `target_out_of_scope`,
  `risk_above_ceiling`, `approval_required`, `approval_invalid`, `self_approval`,
  `limit_exceeded`, `cost_budget_exceeded`, `credential_invalid`, `credential_revoked`,
  `task_suspended`, `rate_limited`).
- Cost limits (`max_cost: { unit, amount }`) are enforced in exact integer micro-units under the
  grant row lock. Actions without declared cost are refused when a cost cap applies. Unsubmitted
  denials/cancellations release the reservation to `0`; `unknown` outcomes keep the reservation
  until resolved; settled outcomes record actual cost (or reserved when actual is unavailable).

## Request identity

A request key is scoped to deployment, authenticated principal and action, and stored only as a
keyed digest. One logical operation exists per key (unique constraint). The stored request
digest binds the plan: identical repeats return the original operation, a different plan
conflicts, and a plan executes at most once. After the retention window keys expire visibly
(`REQUEST_KEY_EXPIRED`) instead of silently allowing a duplicate.
