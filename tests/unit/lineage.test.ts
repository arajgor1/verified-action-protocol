// Unit tests for ADR 0010 task lineage export: W3C PROV-JSON mapping, Mermaid output,
// denial burst collapsing, summary accounting, and self-contained offline HTML rendering.
import "../../scripts/cloud-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "@verified-action-protocol/protocol";
import type { ActivityRecord, Approval, Evidence, Grant, OperationEvent, Receipt, Task, TaskOutcome } from "@verified-action-protocol/protocol";
import { buildLineageSummary, buildMermaidDiagram, buildProvDocument } from "@verified-action-protocol/core";
import type { AttemptRow, StoredOperation, StoredPlan, TaskLineageInput } from "@verified-action-protocol/core";
import { renderLineageHtml } from "@verified-action-protocol/sdk";
import { assertValidProvJson } from "../helpers/prov-schema.ts";

function fixedTaskInput(): TaskLineageInput {
  const grant: Grant = {
    protocol_version: PROTOCOL_VERSION,
    id: "grt_fixed0001",
    principal: "agent-alpha",
    issuer: "op-admin",
    allowed_actions: ["issues.*"],
    allowed_targets: ["issue://tracker/*"],
    risk_ceiling: 2,
    preauthorized_actions: [],
    limits: { max_operations: 5, max_items_per_operation: 10, max_concurrent_operations: 2, max_cost: { unit: "USD", amount: 1.0 } },
    revocation_revision: 0,
    revoked_at: null,
    created_at: "2026-12-20T00:00:00.000Z",
    expires_at: "2026-12-20T01:00:00.000Z",
  };
  const task: Task = {
    protocol_version: PROTOCOL_VERSION,
    id: "tsk_fixed0001",
    contract_revision: 1,
    goal: "Create an issue for login timeout </script><img src=x onerror=alert(1)>",
    owner: "agent-alpha",
    grant_id: grant.id,
    scope: { actions: ["issues.create"], resources: ["issue://tracker/*"] },
    requirements: [],
    assumptions: [],
    required_checks: [],
    max_cost: { unit: "USD", amount: 0.5 },
    created_at: "2026-12-20T00:01:00.000Z",
    revised_at: "2026-12-20T00:01:00.000Z",
  };
  const plan: StoredPlan = {
    id: "pln_fixed0001",
    task_id: task.id,
    task_revision: 1,
    action_id: "issues.create",
    adapter: { id: "http.issue_tracker", version: "0.1.0+cfg.1234" },
    principal: "agent-alpha",
    grant_id: grant.id,
    canonical_arguments: { title: "CANARY-RAW-ARG-VALUE-9999", owner: "carol" },
    resource_conditions: [],
    preview: { fidelity: "estimate", summary: "Create issue via POST /issues", effects: [] },
    risk_tier: 2,
    required_checks: [],
    policy_revision: "pol_0001",
    grant_revocation_revision: 0,
    digest: "hmac-sha256:" + "a".repeat(64),
    created_at: "2026-12-20T00:02:00.000Z",
    expires_at: "2026-12-20T00:07:00.000Z",
    recovery_of: null,
    approval_required: true,
    approval_reason: "tier 2 requires approval",
    frozen: null,
    affected_resources: ["issue://tracker/issues/*"],
    item_count: 1,
    cost_estimate: { unit: "USD", amount: 0.15 },
  };
  const approval: Approval = {
    protocol_version: PROTOCOL_VERSION,
    id: "apr_fixed0001",
    plan_id: plan.id,
    plan_digest: plan.digest,
    decision: "approved",
    approver: "human-reviewer",
    approved_scope: { action_id: plan.action_id, risk_tier: 2, resource_uris: ["issue://tracker/issues/*"] },
    note: "looks good",
    created_at: "2026-12-20T00:02:30.000Z",
    expires_at: "2026-12-20T00:12:30.000Z",
    single_use: true,
    consumed_by_operation_id: "op_fixed0001",
  };
  const op: StoredOperation = {
    id: "op_fixed0001",
    plan_id: plan.id,
    task_id: task.id,
    task_revision: 1,
    grant_id: grant.id,
    action_id: plan.action_id,
    principal: "agent-alpha",
    request_key_digest: "hmac-sha256:" + "b".repeat(64),
    request_digest: "hmac-sha256:" + "c".repeat(64),
    execution_status: "completed",
    verification_status: "passed",
    recovery_status: "none",
    result_summary: { id: "42", secret_field: "CANARY-RESULT-SECRET" },
    effects: [{ side_effect_id: "issue_created", item_index: null, resource_uri: "issue://tracker/issues/42", status: "applied", source_version: "1", detail: null }],
    attempts: 1,
    external_handle: "op_fixed0001:1",
    cancel_requested: false,
    recovers_operation_id: null,
    recovery_operation_ids: [],
    error: null,
    reconcile_attempts: 1,
    created_at: "2026-12-20T00:03:00.000Z",
    updated_at: "2026-12-20T00:03:10.000Z",
    submitted_at: "2026-12-20T00:03:01.000Z",
    completed_at: "2026-12-20T00:03:05.000Z",
    row_revision: 4,
    cost: { unit: "USD", reserved: 0.15, actual: 0.12, settled: true },
  };
  const receipt: Receipt = {
    protocol_version: PROTOCOL_VERSION,
    operation_id: op.id,
    task_id: task.id,
    action_id: op.action_id,
    outcome: "verified",
    execution_status: "completed",
    verification_status: "passed",
    recovery_status: "none",
    unresolved: false,
    effects: op.effects,
    checks: [{ id: "owner_matches", result: "pass", method: "read_back", source: "http.issue_tracker:readback", source_version: "1", evidence_id: "ev_fixed0001", observed_at: "2026-12-20T00:03:09.000Z", item_index: null }],
    unverified_effects: [],
    recovery: { modes: ["compensate"], available: true, status: "none", recovery_operation_ids: [] },
    retry_guidance: { disposition: "do_not_retry", explanation: "completed and verified" },
    generated_at: "2026-12-20T00:04:00.000Z",
  };
  const attempts: AttemptRow[] = [
    { operation_id: op.id, sequence: 1, worker_id: "w1", fence: 1, dispatch_intent_at: "2026-12-20T00:03:01.000Z", submission: "maybe_submitted", finished_at: "2026-12-20T00:03:03.000Z", external_handle: "op_fixed0001:1", outcome: "unknown" },
  ];
  const events: OperationEvent[] = [
    { protocol_version: PROTOCOL_VERSION, operation_id: op.id, sequence: 1, type: "reconcile.result", at: "2026-12-20T00:03:05.000Z", actor: "agent-alpha", data: { resolution: "found_applied" } },
    { protocol_version: PROTOCOL_VERSION, operation_id: op.id, sequence: 2, type: "verification.result", at: "2026-12-20T00:03:10.000Z", actor: "worker:w1", data: { verification_status: "passed" } },
  ];
  const evidence: Evidence[] = [
    {
      protocol_version: PROTOCOL_VERSION,
      id: "ev_fixed0001",
      operation_id: op.id,
      task_id: task.id,
      task_revision: 1,
      check_id: "owner_matches",
      item_index: null,
      verifier_id: "http.readback",
      verifier_version: "0.1.0",
      result: "pass",
      method: "read_back",
      freshness: "fresh",
      independence: "same_process",
      source: "http.issue_tracker:readback",
      source_version: "1",
      observed_at: "2026-12-20T00:03:09.000Z",
      observed_facts: { owner: "carol", hidden_fact: "CANARY-FACT-VALUE" },
      artifact_ref: null,
      limitations: [],
      attributed_to: null,
      created_at: "2026-12-20T00:03:09.000Z",
    },
  ];
  const taskOutcome: TaskOutcome = {
    protocol_version: PROTOCOL_VERSION,
    task_id: task.id,
    contract_revision: 1,
    verified_complete: true,
    reasons: [],
    checks: [{ check_id: "owner_matches", status: "pass", evidence_id: "ev_fixed0001", observed_at: "2026-12-20T00:03:09.000Z", operation_id: op.id }],
    unresolved_operations: [],
    evaluated_at: "2026-12-20T00:04:00.000Z",
  };

  // Add 4 identical denials + 1 repeated-denials flag to verify burst collapsing in Mermaid
  const activity: ActivityRecord[] = [];
  for (let i = 1; i <= 4; i++) {
    activity.push({
      protocol_version: PROTOCOL_VERSION,
      id: `act_deny000${i}`,
      at: `2026-12-20T00:02:0${i}.000Z`,
      principal: "agent-alpha",
      method: "plan.prepare",
      grant_id: grant.id,
      task_id: task.id,
      plan_id: null,
      operation_id: null,
      action_id: "issues.delete",
      resources: [],
      arguments_digest: "hmac-sha256:" + "d".repeat(64),
      arguments_bytes: 28,
      result: "denied",
      error_code: "FORBIDDEN",
      denial_reason: "action_not_in_grant",
      flagged: false,
      detail: "action not in grant",
    });
  }
  activity.push({
    protocol_version: PROTOCOL_VERSION,
    id: "act_flag0001",
    at: "2026-12-20T00:02:05.000Z",
    principal: "agent-alpha",
    method: "principal.denials_repeated",
    grant_id: grant.id,
    task_id: task.id,
    plan_id: null,
    operation_id: null,
    action_id: "issues.delete",
    resources: [],
    arguments_digest: null,
    arguments_bytes: null,
    result: "denied",
    error_code: "FORBIDDEN",
    denial_reason: "action_not_in_grant",
    flagged: true,
    detail: "repeated denials threshold reached",
  });

  return {
    deploymentId: "unit-test-dep",
    digestKey: "unit-test-digest-key-0123456789abcdef0123456789abcdef",
    generatedAt: "2026-12-20T00:04:00.000Z",
    grant,
    task,
    revisions: [task],
    taskOutcome,
    plans: [{ plan, evaluation: { status: "prepared", reasons: [], approvalState: "consumed", approval }, approvals: [approval] }],
    operations: [{ operation: op, receipt, attempts, events, evidence }],
    activity,
  };
}

test("buildProvDocument produces valid W3C PROV-JSON with all required entities, activities, agents, and no raw args", () => {
  const input = fixedTaskInput();
  const prov = buildProvDocument(input);
  assertValidProvJson(prov);

  const raw = JSON.stringify(prov);
  assert.ok(!raw.includes("CANARY-RAW-ARG-VALUE-9999"), "raw argument values must never appear in PROV");
  assert.ok(!raw.includes("CANARY-RESULT-SECRET"), "raw result_summary must never appear in PROV");
  assert.ok(!raw.includes("CANARY-FACT-VALUE"), "raw observed_facts must never appear in PROV");

  // Agents: operator, agent, deployment, approver, destination
  const roles = Object.values(prov.agent ?? {}).map((a) => a["vap:role"]);
  for (const expected of ["operator", "agent", "vap_deployment", "approver", "destination"]) {
    assert.ok(roles.includes(expected), `missing agent role ${expected}`);
  }
  assert.ok(Object.keys(prov.actedOnBehalfOf ?? {}).length >= 1, "agent actedOnBehalfOf operator");

  // Entities: grant, task, plan, approval, effect, evidence, receipt, task outcome
  const entityTypes = Object.values(prov.entity ?? {}).map((e) => e["prov:type"]);
  for (const expected of ["vap:Grant", "vap:Task", "vap:Plan", "vap:Approval", "vap:Effect", "vap:Evidence", "vap:Receipt", "vap:TaskOutcome"]) {
    assert.ok(entityTypes.includes(expected), `missing entity type ${expected}`);
  }

  // Activities: prepare, gate, dispatch, reconciliation, verification, denied request, repeated-denials flag
  const actTypes = Object.values(prov.activity ?? {}).map((a) => a["prov:type"]);
  for (const expected of ["vap:PlanPrepare", "vap:DecisionGate", "vap:Dispatch", "vap:Reconciliation", "vap:Verification", "vap:DeniedRequest", "vap:RepeatedDenialsFlag"]) {
    assert.ok(actTypes.includes(expected), `missing activity type ${expected}`);
  }

  // Plan carries keyed argument digest and byte size
  const planEntity = Object.values(prov.entity ?? {}).find((e) => e["prov:type"] === "vap:Plan")!;
  assert.match(String(planEntity["vap:arguments_digest"]), /^hmac-sha256:[0-9a-f]{64}$/);
  assert.ok(Number(planEntity["vap:arguments_bytes"]) > 0);
});

test("buildMermaidDiagram groups by all 6 stages and collapses repetitive denial bursts", () => {
  const input = fixedTaskInput();
  const mmd = buildMermaidDiagram(input);
  assert.ok(mmd.startsWith("flowchart TB\n"));
  for (const sg of ['subgraph authority["1. Authority"]', 'subgraph intent["2. Intent"]', 'subgraph plan["3. Plan"]', 'subgraph gate["4. Gate"]', 'subgraph execution["5. Execution"]', 'subgraph outcome["6. Outcome"]', 'subgraph denied["Denied Requests"]']) {
    assert.ok(mmd.includes(sg), `missing Mermaid subgraph ${sg}`);
  }
  assert.ok(mmd.includes("4x denied plan.prepare issues.delete"), "4 identical denials should collapse into one counted node");
  assert.ok(mmd.includes("FLAGGED: repeated denials"), "repeated denials flag should appear");
  assert.ok(mmd.includes("Reconcile: found_applied"), "reconciliation node should appear");
  assert.ok(!mmd.includes("CANARY-RAW-ARG-VALUE-9999"));
});

test("buildLineageSummary computes cost, limits, operation outcomes and denial counts", () => {
  const summary = buildLineageSummary(fixedTaskInput());
  assert.equal(summary.verified_complete, true);
  assert.equal(summary.operations.total, 1);
  assert.equal(summary.operations.verified, 1);
  assert.equal(summary.denials.total, 5);
  assert.equal(summary.denials.flagged, 1);
  assert.equal(summary.denials.by_reason.action_not_in_grant, 5);
  assert.deepEqual(summary.cost, { unit: "USD", cap: 0.5, reserved: 0, spent: 0.12 });
  assert.deepEqual(summary.limits, { operations_used: 1, max_operations: 5 });
});

test("renderLineageHtml generates self-contained offline XSS-safe HTML with zero external resources", () => {
  const input = fixedTaskInput();
  const prov = buildProvDocument(input);
  const mermaid = buildMermaidDiagram(input);
  const summary = buildLineageSummary(input);
  const html = renderLineageHtml({ taskId: input.task.id, generatedAt: input.generatedAt, prov, mermaid, summary });

  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes("default-src 'none'"), "strict offline CSP must be present");
  assert.ok(!/<script[^>]+src=/i.test(html), "no external scripts");
  assert.ok(!/<link[^>]+href=/i.test(html), "no external stylesheets");
  assert.ok(!/\bfetch\s*\(/i.test(html), "no network fetch in offline viewer");
  assert.ok(!html.includes("</script><img"), "embedded JSON must escape </script> tags");
  assert.ok(!html.includes("CANARY-RAW-ARG-VALUE-9999"), "no raw arguments in HTML");
  assert.ok(html.includes("Stage-by-Stage Timeline"));
  assert.ok(html.includes("Node Details"));
  assert.ok(html.includes("Cost Usage"));
  assert.ok(html.includes("Denied Requests"));
});
