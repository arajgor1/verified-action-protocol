# Changelog

All notable changes are recorded here. The protocol is experimental until 1.0.

## 0.2.0-rc.1 (experimental, protocol 0.2)

### Added
- **Protocol 0.2** (backwards-compatible with `"0.1"` clients; `supported_protocol_versions: ["0.1", "0.2"]`):
  - Closed `denial_reason` enum (16 values), `activity.schema.json`, `grant_credential.schema.json`,
    `status_list.schema.json`, `signed_receipt.schema.json`, `lineage_response`, cost limit/spec
    types, `receipt.authority`, `grant.source`, and credential error codes (`CREDENTIAL_INVALID`,
    `ISSUER_UNTRUSTED`, `CREDENTIAL_REVOKED`, `CREDENTIAL_STATUS_UNAVAILABLE`).
- **Activity record & repeated-denial detection (ADR 0010, migration 0002)**:
  - Append-only `activity` table (protected by `vap_forbid_update` trigger) recording allowed,
    denied and error requests in separate transactions with keyed argument digests (never raw
    arguments or secrets).
  - Repeated-denial flagging (`principal.denials_repeated`), optional task suspension
    (`VAP_ON_REPEATED_DENIALS=suspend_task`), `POST /v1/operator/tasks/{id}/resume`,
    `GET /v1/operator/activity`, and Prometheus denial/flag counters.
- **Cost budgets (ADR 0010, migration 0002)**:
  - Optional `max_cost` on grants and tasks, optional `cost` estimate spec and response
    `cost_pointer` on HTTP actions, exact micro-unit (`BigInt`) reservation under the grant lock,
    undeclared-cost refusal under caps, and honest settlement rules (`not_submitted` -> 0,
    `unknown` -> retained, settled -> `actual ?? reserved`).
- **Task lineage export (ADR 0010)**:
  - `GET /v1/tasks/{id}/lineage?format=prov|mermaid[&signed=true]` exporting W3C PROV-JSON
    (including credential delegation chains with `actedOnBehalfOf` per hop), Mermaid flowcharts
    with burst collapsing, and self-contained zero-network offline HTML via `vap lineage export`.
  - Lost-reply quickstart task lineage evidence (`docs/demo/evidence/lost-reply-lineage.prov.json`
    and `docs/demo/evidence/lost-reply-lineage.html`).
- **Verifiable permissions & signed receipts (`@verified-action-protocol/credentials`, ADR 0009, migration 0003)**:
  - New zero-external-dependency package (`node:crypto` only) implementing Ed25519 (`EdDSA`) keys,
    RFC 7638 JWK thumbprint `kid`, canonical base64url JWS signing/verification, strict-narrowing
    multi-hop delegation chains (1..4 links), exact `credential ∩ trust cap` pattern intersection,
    signed status lists (`/.well-known/vap/status`), JWKS (`/.well-known/vap/jwks.json`), signed
    receipts (`GET /v1/operations/{id}/receipt?signed=true`), and signed PROV lineage
    (`GET /v1/tasks/{id}/lineage?format=prov&signed=true`).
  - API routes `POST /v1/operator/grants/{id}/credentials`, `POST /v1/credentials/accept`,
    `POST /v1/credentials/delegate`, SSRF-guarded remote JWKS/status resolver checked outside DB
    transactions (fail closed with `CREDENTIAL_STATUS_UNAVAILABLE`), plan digest binding to
    credential chain digests, and `vap credential verify` / `vap receipt verify` CLI commands.
- **Tests**: full unit, conformance, fault and security coverage for ADR 0009 and ADR 0010.

### Changed after review
- Accepting or delegating a credential requires the local `agent` role.
- A cost cap refuses actions that charge per item but cannot bound their item count before dispatch.
- Cost spent by purged operations is kept in `cost_ledger` (migration 0004), so retention never
  refills a budget.
- An unreachable issuer status list delays dispatch (retried with backoff) instead of failing the
  operation; revocation, expiry and an untrusted issuer still fail it.
- Status checks fetch a rotated issuer key; an issuer refuses to publish a revocation list longer
  than 10,000 entries instead of truncating it.
- `vap credential verify` takes one JWKS per issuer (`--jwks <issuer>=<file|url>,...`).
- The public status list is cached for up to 5 s; rate-limited requests are summarised in the
  activity record (one row per principal per minute).

### Changed for the release
- The runtime image is built on Red Hat UBI 10 minimal with Node.js 24.24.0 instead of Debian 12
  slim, which removes the 7 unfixed HIGH/CRITICAL findings of the Debian base; npm and nodemon are
  removed and the image runs as uid 1000.
- `cross-spawn` is pinned to 7.1.1 (CVE-2026-137197, CVE-2026-137198, CVE-2026-137199).

## 0.1.0-rc.1 (experimental)

### Added
- Docker Compose quickstart (`examples/quickstart`): runtime, worker, PostgreSQL and the synthetic
  issue tracker from the release image, with a recovery demo and an SDK connect example
  (`examples/connect`); a fresh-environment cloud check (`vap-cloud.sh quickstart`).
- Supported Docker deployment guide; publication pipeline with a dry-run default
  (`vap-cloud.sh publish`).
- Protocol 0.1: JSON Schemas for Task, Observation, Action, Plan, Operation, Evidence, Grant,
  Approval, Event and all request/response messages; canonical JSON; keyed digests; error codes
  with retry dispositions; outcome derivation; executable and negative examples.
- Runtime: HTTP API (`/v1`), PostgreSQL journal with immutable plans, append-only events and
  evidence, outbox, fenced worker claims, request-key tombstones, retention.
- Coordinator: grants and task scope, plan preparation, plan-bound single-use approvals,
  durable acceptance, dispatch revalidation, reconciliation with sealed destination lookups,
  named-check verification with freshness, recovery as separate operations, cancellation,
  operator resolution, human-judgment evidence, sweeper.
- Adapters: declarative HTTP (SSRF-guarded), Playwright browser recipes, registered-command CLI.
- Fixtures: deterministic issue tracker with fault controls; CLI commands.
- Integration: TypeScript client and adapter SDK, `vap` CLI, `scripts/vap-cloud.sh`, stdio MCP bridge.
- Operations: read-only viewer, metrics, structured redacted logs, runbooks.
- Cloud: Cloud Build pipelines (test, demo, release, deploy, cleanup, lock), GCP bootstrap and
  teardown, keyless GitHub dispatch workflow.
- Tests: unit, conformance, faults T01–T18, security, browser, MCP; deterministic benchmark.

### Known limitations
- Experimental: the browser adapter (excluded from the release) and the managed Google Cloud
  deployment. See docs/limitations.md.
