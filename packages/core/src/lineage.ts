import { canonicalize, keyedDigest, sha256Digest } from "@verified-action-protocol/protocol";
import type {
  ActivityRecord,
  Approval,
  Evidence,
  Grant,
  LineageSummary,
  OperationEvent,
  ProvAttributes,
  ProvDocument,
  Receipt,
  Task,
  TaskOutcome,
} from "@verified-action-protocol/protocol";
import { effectiveCostLimit, fromMicros, toMicros } from "./cost.js";
import type { AttemptRow, StoredOperation, StoredPlan } from "./journal.js";
import { redactString } from "./redact.js";
import type { PlanEvaluation } from "./views.js";

export const VAP_PROV_NS = "https://verifiedactionprotocol.org/ns/0.2#";

export interface LineagePlanBundle {
  plan: StoredPlan;
  evaluation: PlanEvaluation;
  approvals: Approval[];
}

export interface LineageOperationBundle {
  operation: StoredOperation;
  receipt: Receipt;
  attempts: AttemptRow[];
  events: OperationEvent[];
  evidence: Evidence[];
}

export interface TaskLineageInput {
  deploymentId: string;
  digestKey: string | Uint8Array;
  generatedAt: string;
  grant: Grant;
  task: Task;
  revisions: Task[];
  taskOutcome: TaskOutcome;
  plans: LineagePlanBundle[];
  operations: LineageOperationBundle[];
  activity: ActivityRecord[];
}

/**
 * Produces a valid W3C PROV-JSON qualified name (`vap:<local>`). Local names use only
 * ASCII letters, digits, underscores, dots and hyphens so every PROV-JSON parser accepts them.
 */
function qn(kind: string, raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9_.-]/g, "_");
  if (clean === raw && clean.length <= 80) return `vap:${kind}_${clean}`;
  const hash = sha256Digest(raw).slice("sha256:".length, "sha256:".length + 10);
  return `vap:${kind}_${clean.slice(0, 48)}_${hash}`;
}

function safeStr(v: string | null | undefined, max = 512): string {
  if (!v) return "";
  return redactString(v, max);
}

/** Sanitizes a label for Mermaid flowchart nodes without losing readability. */
function mmdLabel(s: string, max = 96): string {
  const cleaned = redactString(s, max)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/["`<>[\]{}()#;|\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function mmdId(prefix: string, raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9_]/g, "_");
  if (clean === raw && clean.length <= 48) return `${prefix}_${clean}`;
  const hash = sha256Digest(raw).slice("sha256:".length, "sha256:".length + 8);
  return `${prefix}_${clean.slice(0, 32)}_${hash}`;
}

function chronologicalOps(ops: LineageOperationBundle[]): LineageOperationBundle[] {
  return [...ops].sort((a, b) => (a.operation.created_at < b.operation.created_at ? -1 : a.operation.created_at > b.operation.created_at ? 1 : a.operation.id.localeCompare(b.operation.id)));
}

function chronologicalPlans(plans: LineagePlanBundle[]): LineagePlanBundle[] {
  return [...plans].sort((a, b) => (a.plan.created_at < b.plan.created_at ? -1 : a.plan.created_at > b.plan.created_at ? 1 : a.plan.id.localeCompare(b.plan.id)));
}

function chronologicalActivity(rows: ActivityRecord[]): ActivityRecord[] {
  return [...rows].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id.localeCompare(b.id)));
}

/** Computes aggregate counts, denial breakdown and cost/limit usage for the task. */
export function buildLineageSummary(input: TaskLineageInput): LineageSummary {
  const ops = input.operations.map((o) => o.receipt);
  const opCounts = { total: ops.length, verified: 0, unknown: 0, failed: 0, partial: 0, other: 0 };
  for (const r of ops) {
    if (r.outcome === "verified") opCounts.verified++;
    else if (r.outcome === "unknown") opCounts.unknown++;
    else if (r.outcome === "failed" || r.outcome === "verification_failed") opCounts.failed++;
    else if (r.outcome === "partially_applied") opCounts.partial++;
    else opCounts.other++;
  }

  const byReason: Record<string, number> = {};
  let denialsTotal = 0;
  let flaggedCount = 0;
  for (const row of input.activity) {
    if (row.flagged) flaggedCount++;
    if (row.result === "denied") {
      denialsTotal++;
      const key = row.denial_reason ?? "unspecified";
      byReason[key] = (byReason[key] ?? 0) + 1;
    }
  }

  const cap = effectiveCostLimit(input.grant.limits.max_cost, input.task.max_cost);
  const opCosts = input.operations.map((o) => o.operation.cost).filter((c): c is NonNullable<typeof c> => Boolean(c));
  const unit = cap?.unit ?? opCosts[0]?.unit ?? null;
  let costSummary: LineageSummary["cost"] = null;
  if (unit) {
    let reservedMicros = 0n;
    let spentMicros = 0n;
    for (const c of opCosts) {
      if (c.unit !== unit) continue;
      if (c.settled) spentMicros += toMicros(c.actual ?? 0);
      else reservedMicros += toMicros(c.reserved);
    }
    costSummary = {
      unit,
      cap: cap && cap.unit === unit ? cap.amount : null,
      reserved: fromMicros(reservedMicros),
      spent: fromMicros(spentMicros),
    };
  }

  return {
    task_id: input.task.id,
    goal: safeStr(input.task.goal, 2048),
    owner: input.task.owner,
    grant_id: input.grant.id,
    contract_revision: input.task.contract_revision,
    verified_complete: input.taskOutcome.verified_complete,
    suspended_at: input.task.suspended_at ?? null,
    operations: opCounts,
    denials: { total: denialsTotal, flagged: flaggedCount, by_reason: byReason },
    cost: costSummary,
    limits: {
      operations_used: input.operations.length,
      max_operations: input.grant.limits.max_operations,
    },
  };
}

/**
 * Builds a W3C PROV-JSON document representing the task's complete authority, intent,
 * planning, gate, execution, reconciliation, verification, recovery and denial history.
 * Never embeds raw plan arguments or secrets.
 */
export function buildProvDocument(input: TaskLineageInput): ProvDocument {
  const agent: Record<string, ProvAttributes> = {};
  const entity: Record<string, ProvAttributes> = {};
  const activity: Record<string, ProvAttributes> = {};
  const wasGeneratedBy: Record<string, ProvAttributes> = {};
  const used: Record<string, ProvAttributes> = {};
  const wasAssociatedWith: Record<string, ProvAttributes> = {};
  const wasAttributedTo: Record<string, ProvAttributes> = {};
  const actedOnBehalfOf: Record<string, ProvAttributes> = {};
  const wasDerivedFrom: Record<string, ProvAttributes> = {};

  let seq = 0;
  const relId = (prefix: string) => `_:${prefix}${++seq}`;

  const addWgb = (eid: string, aid: string, time?: string | null) => {
    const attrs: ProvAttributes = { "prov:entity": eid, "prov:activity": aid };
    if (time) attrs["prov:time"] = time;
    wasGeneratedBy[relId("wgb")] = attrs;
  };
  const addUsed = (aid: string, eid: string, time?: string | null) => {
    const attrs: ProvAttributes = { "prov:activity": aid, "prov:entity": eid };
    if (time) attrs["prov:time"] = time;
    used[relId("u")] = attrs;
  };
  const addAssoc = (aid: string, agid: string, role?: string) => {
    const attrs: ProvAttributes = { "prov:activity": aid, "prov:agent": agid };
    if (role) attrs["prov:role"] = role;
    wasAssociatedWith[relId("waw")] = attrs;
  };
  const addAttrib = (eid: string, agid: string) => {
    wasAttributedTo[relId("wat")] = { "prov:entity": eid, "prov:agent": agid };
  };
  const addBehalf = (delegate: string, responsible: string, extra: ProvAttributes = {}) => {
    actedOnBehalfOf[relId("aob")] = { "prov:delegate": delegate, "prov:responsible": responsible, ...extra };
  };
  const addDerived = (gen: string, src: string, extra: ProvAttributes = {}) => {
    wasDerivedFrom[relId("wdf")] = { "prov:generatedEntity": gen, "prov:usedEntity": src, ...extra };
  };

  // --- Stage 1: Authority (Agents & Grant) ---
  const operatorId = qn("person", input.grant.issuer);
  agent[operatorId] = {
    "prov:type": "prov:Person",
    "prov:label": `Operator ${input.grant.issuer}`,
    "vap:stage": "authority",
    "vap:role": "operator",
    "vap:principal": input.grant.issuer,
  };

  const agentPrincipalId = qn("agent", input.task.owner);
  agent[agentPrincipalId] = {
    "prov:type": "prov:SoftwareAgent",
    "prov:label": `Agent ${input.task.owner}`,
    "vap:stage": "authority",
    "vap:role": "agent",
    "vap:principal": input.task.owner,
  };

  const deploymentAgentId = qn("deployment", input.deploymentId);
  agent[deploymentAgentId] = {
    "prov:type": "prov:SoftwareAgent",
    "prov:label": `VAP deployment ${input.deploymentId}`,
    "vap:stage": "authority",
    "vap:role": "vap_deployment",
    "vap:deployment_id": input.deploymentId,
  };

  const grantEntityId = qn("grant", input.grant.id);
  const grantAttrs: ProvAttributes = {
    "prov:type": "vap:Grant",
    "prov:label": `Grant ${input.grant.id}`,
    "vap:stage": "authority",
    "vap:grant_id": input.grant.id,
    "vap:principal": input.grant.principal,
    "vap:issued_by": input.grant.issuer,
    "vap:risk_ceiling": input.grant.risk_ceiling,
    "vap:allowed_actions": input.grant.allowed_actions,
    "vap:allowed_targets": input.grant.allowed_targets,
    "vap:preauthorized_actions": input.grant.preauthorized_actions,
    "vap:created_at": input.grant.created_at,
    "vap:expires_at": input.grant.expires_at,
  };
  if (input.grant.revoked_at) grantAttrs["vap:revoked_at"] = input.grant.revoked_at;
  if (input.grant.limits.max_operations !== null) grantAttrs["vap:max_operations"] = input.grant.limits.max_operations;
  if (input.grant.limits.max_items_per_operation !== null) grantAttrs["vap:max_items_per_operation"] = input.grant.limits.max_items_per_operation;
  if (input.grant.limits.max_concurrent_operations !== null) grantAttrs["vap:max_concurrent_operations"] = input.grant.limits.max_concurrent_operations;
  if (input.grant.limits.max_cost) {
    grantAttrs["vap:max_cost_unit"] = input.grant.limits.max_cost.unit;
    grantAttrs["vap:max_cost_amount"] = input.grant.limits.max_cost.amount;
  }
  if (input.grant.source?.kind === "credential") {
    grantAttrs["vap:source_kind"] = "credential";
    grantAttrs["vap:chain_digest"] = input.grant.source.chain_digest;
    grantAttrs["vap:credential_issuers"] = input.grant.source.issuers;
    grantAttrs["vap:credential_jtis"] = input.grant.source.jtis;
  } else {
    grantAttrs["vap:source_kind"] = "local";
  }
  entity[grantEntityId] = grantAttrs;

  const grantSource = input.grant.source;
  if (grantSource?.kind === "credential" && grantSource.links.length > 0) {
    let prevCredEid: string | null = null;
    for (let idx = 0; idx < grantSource.links.length; idx++) {
      const link = grantSource.links[idx];
      const issuerAgId = qn("issuer", link.iss);
      if (!agent[issuerAgId]) {
        agent[issuerAgId] = {
          "prov:type": "prov:Organization",
          "prov:label": `Issuer ${link.iss}`,
          "vap:stage": "authority",
          "vap:role": "credential_issuer",
          "vap:issuer": link.iss,
        };
      }
      const authAgId =
        idx === 0 && link.authorized_by === input.grant.issuer
          ? operatorId
          : idx === 0
            ? qn("person", link.authorized_by)
            : link.authorized_by === input.task.owner
              ? agentPrincipalId
              : qn("agent", link.authorized_by);
      if (!agent[authAgId]) {
        agent[authAgId] = {
          "prov:type": idx === 0 ? "prov:Person" : "prov:SoftwareAgent",
          "prov:label": `${idx === 0 ? "Authorizer" : "Delegator"} ${link.authorized_by}`,
          "vap:stage": "authority",
          "vap:role": idx === 0 ? "operator" : "delegator",
          "vap:principal": link.authorized_by,
        };
      }
      const subAgId = link.sub === input.task.owner ? agentPrincipalId : qn("agent", link.sub);
      if (!agent[subAgId]) {
        agent[subAgId] = {
          "prov:type": "prov:SoftwareAgent",
          "prov:label": `Agent ${link.sub}`,
          "vap:stage": "authority",
          "vap:role": "agent",
          "vap:principal": link.sub,
        };
      }
      const credEid = qn("cred", `${link.jti}_${idx}`);
      entity[credEid] = {
        "prov:type": "vap:GrantCredential",
        "prov:label": `Credential ${link.jti} (hop ${idx + 1})`,
        "vap:stage": "authority",
        "vap:link_index": idx,
        "vap:jti": link.jti,
        "vap:issuer": link.iss,
        "vap:subject": link.sub,
        "vap:audience": link.aud,
        "vap:authorized_by": link.authorized_by,
        "vap:digest": link.digest,
        "vap:max_delegation_depth": link.max_delegation_depth,
        "vap:expires_at": new Date(link.exp * 1000).toISOString(),
      };
      addAttrib(credEid, issuerAgId);
      addBehalf(subAgId, authAgId, { "vap:jti": link.jti, "vap:issuer": link.iss, "vap:link_index": idx });
      if (prevCredEid) addDerived(credEid, prevCredEid, { "vap:relation": "delegation" });
      prevCredEid = credEid;
    }
    if (prevCredEid) {
      addDerived(grantEntityId, prevCredEid, { "vap:chain_digest": grantSource.chain_digest });
    }
    addAttrib(grantEntityId, deploymentAgentId);
  } else {
    addAttrib(grantEntityId, operatorId);
    addBehalf(agentPrincipalId, operatorId, { "vap:grant_id": input.grant.id });
  }

  // --- Stage 2: Intent (Task & Contract Revisions) ---
  const revisions = input.revisions.length > 0 ? [...input.revisions].sort((a, b) => a.contract_revision - b.contract_revision) : [input.task];
  const taskEntityByRev = new Map<number, string>();
  let prevTaskEid: string | null = null;
  for (const rev of revisions) {
    const isLatest = rev.contract_revision === input.task.contract_revision;
    const eid = qn("task", `${rev.id}_r${rev.contract_revision}`);
    const attrs: ProvAttributes = {
      "prov:type": "vap:Task",
      "prov:label": `Task ${rev.id} rev ${rev.contract_revision}`,
      "vap:stage": "intent",
      "vap:task_id": rev.id,
      "vap:contract_revision": rev.contract_revision,
      "vap:goal": safeStr(rev.goal, 512),
      "vap:owner": rev.owner,
      "vap:scope_actions": rev.scope.actions,
      "vap:scope_resources": rev.scope.resources,
      "vap:required_checks": rev.required_checks.map((c) => c.id),
      "vap:created_at": rev.created_at,
      "vap:revised_at": rev.revised_at,
    };
    if (rev.max_cost) {
      attrs["vap:max_cost_unit"] = rev.max_cost.unit;
      attrs["vap:max_cost_amount"] = rev.max_cost.amount;
    }
    if (isLatest && input.task.suspended_at) {
      attrs["vap:suspended_at"] = input.task.suspended_at;
      if (input.task.suspension_reason) attrs["vap:suspension_reason"] = safeStr(input.task.suspension_reason, 256);
    }
    entity[eid] = attrs;
    taskEntityByRev.set(rev.contract_revision, eid);
    addAttrib(eid, agentPrincipalId);
    addDerived(eid, prevTaskEid ?? grantEntityId);
    prevTaskEid = eid;
  }
  const latestTaskEid = taskEntityByRev.get(input.task.contract_revision) ?? prevTaskEid!;

  // Helper to ensure destination agents are registered once
  const ensureDestination = (adapterId: string): string => {
    const destId = qn("destination", adapterId);
    if (!agent[destId]) {
      agent[destId] = {
        "prov:type": "prov:Organization",
        "prov:label": `Destination ${adapterId}`,
        "vap:stage": "execution",
        "vap:role": "destination",
        "vap:adapter_id": adapterId,
      };
    }
    return destId;
  };

  const ensureApprover = (approver: string): string => {
    const appId = qn("approver", approver);
    if (!agent[appId]) {
      agent[appId] = {
        "prov:type": "prov:Person",
        "prov:label": `Approver ${approver}`,
        "vap:stage": "gate",
        "vap:role": "approver",
        "vap:principal": approver,
      };
    }
    return appId;
  };

  // --- Stage 3 & 4: Plans, Approvals & Decision Gates ---
  const planEntityById = new Map<string, string>();
  const approvalEntityById = new Map<string, string>();
  const plans = chronologicalPlans(input.plans);
  const ops = chronologicalOps(input.operations);
  const opByPlanId = new Map<string, LineageOperationBundle>();
  for (const ob of ops) opByPlanId.set(ob.operation.plan_id, ob);

  for (const pb of plans) {
    const { plan, evaluation, approvals } = pb;
    const planEid = qn("plan", plan.id);
    planEntityById.set(plan.id, planEid);
    const taskEid = taskEntityByRev.get(plan.task_revision) ?? latestTaskEid;

    const argBytes = Buffer.byteLength(canonicalize(plan.canonical_arguments));
    const argDigest = keyedDigest(input.digestKey, plan.canonical_arguments);

    const planAttrs: ProvAttributes = {
      "prov:type": "vap:Plan",
      "prov:label": `Plan ${plan.action_id} (${plan.id})`,
      "vap:stage": "plan",
      "vap:plan_id": plan.id,
      "vap:action_id": plan.action_id,
      "vap:adapter_id": plan.adapter.id,
      "vap:adapter_version": plan.adapter.version,
      "vap:risk_tier": plan.risk_tier,
      "vap:digest": plan.digest,
      "vap:arguments_digest": argDigest,
      "vap:arguments_bytes": argBytes,
      "vap:preview_summary": safeStr(plan.preview.summary, 512),
      "vap:preview_fidelity": plan.preview.fidelity,
      "vap:approval_required": plan.approval_required,
      "vap:status": evaluation.status,
      "vap:created_at": plan.created_at,
      "vap:expires_at": plan.expires_at,
    };
    if (plan.affected_resources.length > 0) planAttrs["vap:affected_resources"] = plan.affected_resources.slice(0, 16);
    if (plan.cost_estimate) {
      planAttrs["vap:cost_estimate_unit"] = plan.cost_estimate.unit;
      planAttrs["vap:cost_estimate_amount"] = plan.cost_estimate.amount;
    }
    if (plan.recovery_of) planAttrs["vap:recovery_of"] = plan.recovery_of;
    entity[planEid] = planAttrs;
    addAttrib(planEid, agentPrincipalId);

    const prepActId = qn("act_prepare", plan.id);
    activity[prepActId] = {
      "prov:type": "vap:PlanPrepare",
      "prov:label": `Prepare ${plan.action_id}`,
      "prov:startTime": plan.created_at,
      "prov:endTime": plan.created_at,
      "vap:stage": "plan",
      "vap:plan_id": plan.id,
      "vap:action_id": plan.action_id,
    };
    addUsed(prepActId, taskEid, plan.created_at);
    addUsed(prepActId, grantEntityId, plan.created_at);
    addWgb(planEid, prepActId, plan.created_at);
    addAssoc(prepActId, agentPrincipalId, "requester");
    addAssoc(prepActId, deploymentAgentId, "coordinator");

    // Approvals on this plan
    for (const ap of approvals) {
      const appEid = qn("approval", ap.id);
      approvalEntityById.set(ap.id, appEid);
      const approverAgId = ensureApprover(ap.approver);
      const appAttrs: ProvAttributes = {
        "prov:type": "vap:Approval",
        "prov:label": `Approval ${ap.decision} by ${ap.approver}`,
        "vap:stage": "gate",
        "vap:approval_id": ap.id,
        "vap:plan_id": ap.plan_id,
        "vap:plan_digest": ap.plan_digest,
        "vap:decision": ap.decision,
        "vap:approver": ap.approver,
        "vap:created_at": ap.created_at,
        "vap:expires_at": ap.expires_at,
      };
      if (ap.consumed_by_operation_id) appAttrs["vap:consumed_by_operation_id"] = ap.consumed_by_operation_id;
      if (ap.note) appAttrs["vap:note"] = safeStr(ap.note, 256);
      entity[appEid] = appAttrs;
      addAttrib(appEid, approverAgId);
      addDerived(appEid, planEid);
    }

    // Decision Gate Activity
    const gateActId = qn("act_gate", plan.id);
    const gateResult = !plan.approval_required
      ? "preauthorized"
      : evaluation.approvalState === "approved" || evaluation.approvalState === "consumed"
        ? "approved"
        : evaluation.approvalState;
    const gateTime = evaluation.approval?.created_at ?? plan.created_at;
    const gateAttrs: ProvAttributes = {
      "prov:type": "vap:DecisionGate",
      "prov:label": `Gate: ${gateResult} (${plan.action_id})`,
      "prov:startTime": plan.created_at,
      "prov:endTime": gateTime,
      "vap:stage": "gate",
      "vap:plan_id": plan.id,
      "vap:action_id": plan.action_id,
      "vap:approval_required": plan.approval_required,
      "vap:gate_result": gateResult,
      "vap:plan_status": evaluation.status,
    };
    if (plan.approval_reason) gateAttrs["vap:approval_reason"] = safeStr(plan.approval_reason, 256);
    activity[gateActId] = gateAttrs;
    addUsed(gateActId, planEid, plan.created_at);
    addUsed(gateActId, grantEntityId, plan.created_at);
    addAssoc(gateActId, deploymentAgentId, "policy_engine");
    for (const ap of approvals) {
      const appEid = approvalEntityById.get(ap.id);
      if (appEid) {
        addUsed(gateActId, appEid, ap.created_at);
        addAssoc(gateActId, ensureApprover(ap.approver), "approver");
      }
    }
  }

  // --- Stage 5 & 6: Operations, Dispatch Attempts, Reconciliation, Effects, Verification, Evidence, Receipts ---
  const receiptEntityByOpId = new Map<string, string>();
  const effectiveCap = effectiveCostLimit(input.grant.limits.max_cost, input.task.max_cost);
  const trackedCostUnit = effectiveCap?.unit ?? ops.find((o) => o.operation.cost)?.operation.cost?.unit ?? null;
  let runningOps = 0;
  let runningReservedMicros = 0n;
  let runningSpentMicros = 0n;

  for (const ob of ops) {
    const { operation: op, receipt, attempts, events, evidence } = ob;
    runningOps++;
    if (op.cost && trackedCostUnit && op.cost.unit === trackedCostUnit) {
      if (op.cost.settled) runningSpentMicros += toMicros(op.cost.actual ?? 0);
      else runningReservedMicros += toMicros(op.cost.reserved);
    }

    const planEid = planEntityById.get(op.plan_id);
    const planBundle = plans.find((p) => p.plan.id === op.plan_id);
    const destAgId = ensureDestination(planBundle?.plan.adapter.id ?? op.action_id.split(".")[0]);
    const consumedApproval = planBundle?.approvals.find((a) => a.consumed_by_operation_id === op.id);
    const consumedAppEid = consumedApproval ? approvalEntityById.get(consumedApproval.id) : undefined;

    // Dispatch activities (one per attempt, or one synthetic execution activity if never dispatched)
    const dispatchActIds: string[] = [];
    if (attempts.length > 0) {
      for (const att of [...attempts].sort((a, b) => a.sequence - b.sequence)) {
        const dActId = qn("act_dispatch", `${op.id}_a${att.sequence}`);
        dispatchActIds.push(dActId);
        const dAttrs: ProvAttributes = {
          "prov:type": op.recovers_operation_id ? "vap:RecoveryDispatch" : "vap:Dispatch",
          "prov:label": `${op.recovers_operation_id ? "Recover" : "Dispatch"} ${op.action_id} #${att.sequence} (${att.outcome ?? op.execution_status})`,
          "prov:startTime": att.dispatch_intent_at,
          "vap:stage": "execution",
          "vap:operation_id": op.id,
          "vap:plan_id": op.plan_id,
          "vap:action_id": op.action_id,
          "vap:attempt": att.sequence,
          "vap:operations_used_at_step": runningOps,
        };
        if (att.finished_at) dAttrs["prov:endTime"] = att.finished_at;
        else if (op.completed_at) dAttrs["prov:endTime"] = op.completed_at;
        if (att.submission) dAttrs["vap:submission"] = att.submission;
        if (att.outcome) dAttrs["vap:outcome"] = att.outcome;
        if (op.recovers_operation_id) dAttrs["vap:recovers_operation_id"] = op.recovers_operation_id;
        if (trackedCostUnit) {
          dAttrs["vap:cost_unit"] = trackedCostUnit;
          dAttrs["vap:cost_reserved_at_step"] = fromMicros(runningReservedMicros);
          dAttrs["vap:cost_spent_at_step"] = fromMicros(runningSpentMicros);
        }
        if (op.cost) {
          dAttrs["vap:op_cost_reserved"] = op.cost.reserved;
          if (op.cost.actual !== null) dAttrs["vap:op_cost_actual"] = op.cost.actual;
          dAttrs["vap:op_cost_settled"] = op.cost.settled;
        }
        activity[dActId] = dAttrs;
        if (planEid) addUsed(dActId, planEid, att.dispatch_intent_at);
        if (consumedAppEid) addUsed(dActId, consumedAppEid, att.dispatch_intent_at);
        addAssoc(dActId, deploymentAgentId, "executor");
        addAssoc(dActId, destAgId, "destination");
      }
    } else {
      const dActId = qn("act_operation", op.id);
      dispatchActIds.push(dActId);
      const dAttrs: ProvAttributes = {
        "prov:type": op.recovers_operation_id ? "vap:RecoveryOperation" : "vap:Operation",
        "prov:label": `Operation ${op.action_id} (${op.execution_status})`,
        "prov:startTime": op.created_at,
        "vap:stage": "execution",
        "vap:operation_id": op.id,
        "vap:plan_id": op.plan_id,
        "vap:action_id": op.action_id,
        "vap:execution_status": op.execution_status,
        "vap:operations_used_at_step": runningOps,
      };
      if (op.completed_at) dAttrs["prov:endTime"] = op.completed_at;
      if (op.error) dAttrs["vap:error_code"] = op.error.code;
      if (trackedCostUnit) {
        dAttrs["vap:cost_unit"] = trackedCostUnit;
        dAttrs["vap:cost_reserved_at_step"] = fromMicros(runningReservedMicros);
        dAttrs["vap:cost_spent_at_step"] = fromMicros(runningSpentMicros);
      }
      activity[dActId] = dAttrs;
      if (planEid) addUsed(dActId, planEid, op.created_at);
      if (consumedAppEid) addUsed(dActId, consumedAppEid, op.created_at);
      addAssoc(dActId, deploymentAgentId, "executor");
    }

    const lastDispatchId = dispatchActIds[dispatchActIds.length - 1];

    // Reconciliation activities from journal events
    const reconcileEvents = events.filter((e) => e.type === "reconcile.result");
    let lastExecActId = lastDispatchId;
    reconcileEvents.forEach((ev, idx) => {
      const rActId = qn("act_reconcile", `${op.id}_${idx + 1}`);
      const resName = typeof ev.data.resolution === "string" ? ev.data.resolution : "reconciled";
      activity[rActId] = {
        "prov:type": "vap:Reconciliation",
        "prov:label": `Reconcile ${op.action_id}: ${resName}`,
        "prov:startTime": ev.at,
        "prov:endTime": ev.at,
        "vap:stage": "execution",
        "vap:operation_id": op.id,
        "vap:resolution": resName,
        "vap:actor": ev.actor,
      };
      if (planEid) addUsed(rActId, planEid, ev.at);
      addAssoc(rActId, deploymentAgentId, "reconciler");
      addAssoc(rActId, destAgId, "destination");
      lastExecActId = rActId;
    });

    // Effects entities
    const effectEids: string[] = [];
    op.effects.forEach((ef, idx) => {
      const efEid = qn("effect", `${op.id}_${idx}`);
      effectEids.push(efEid);
      const efAttrs: ProvAttributes = {
        "prov:type": "vap:Effect",
        "prov:label": `Effect ${ef.side_effect_id}${ef.item_index !== null && ef.item_index !== undefined ? `[${ef.item_index}]` : ""}: ${ef.status}`,
        "vap:stage": "outcome",
        "vap:operation_id": op.id,
        "vap:side_effect_id": ef.side_effect_id,
        "vap:status": ef.status,
      };
      if (ef.item_index !== null && ef.item_index !== undefined) efAttrs["vap:item_index"] = ef.item_index;
      if (ef.resource_uri) efAttrs["vap:resource_uri"] = ef.resource_uri;
      if (ef.source_version) efAttrs["vap:source_version"] = ef.source_version;
      if (ef.detail) efAttrs["vap:detail"] = safeStr(ef.detail, 256);
      entity[efEid] = efAttrs;
      addWgb(efEid, lastExecActId, op.completed_at ?? op.updated_at);
      addAttrib(efEid, destAgId);
    });

    // Verification activity + Evidence entities
    const evidenceEids: string[] = [];
    let verifyActId: string | null = null;
    if (evidence.length > 0 || events.some((e) => e.type === "verification.result")) {
      verifyActId = qn("act_verify", op.id);
      const vEv = events.filter((e) => e.type === "verification.result").at(-1);
      const vStart = events.find((e) => e.type === "verification.started")?.at ?? evidence[0]?.observed_at ?? op.updated_at;
      const vEnd = vEv?.at ?? evidence.at(-1)?.observed_at ?? op.updated_at;
      activity[verifyActId] = {
        "prov:type": "vap:Verification",
        "prov:label": `Verify ${op.action_id}: ${op.verification_status}`,
        "prov:startTime": vStart,
        "prov:endTime": vEnd,
        "vap:stage": "outcome",
        "vap:operation_id": op.id,
        "vap:verification_status": op.verification_status,
        "vap:evidence_count": evidence.length,
      };
      for (const efEid of effectEids) addUsed(verifyActId, efEid, vStart);
      if (effectEids.length === 0 && planEid) addUsed(verifyActId, planEid, vStart);
      addAssoc(verifyActId, deploymentAgentId, "verifier");
      addAssoc(verifyActId, destAgId, "state_source");

      for (const ev of evidence) {
        const evEid = qn("evidence", ev.id);
        evidenceEids.push(evEid);
        const evAttrs: ProvAttributes = {
          "prov:type": "vap:Evidence",
          "prov:label": `Evidence ${ev.check_id}${ev.item_index !== null ? `[${ev.item_index}]` : ""}: ${ev.result}`,
          "vap:stage": "outcome",
          "vap:evidence_id": ev.id,
          "vap:operation_id": ev.operation_id,
          "vap:check_id": ev.check_id,
          "vap:result": ev.result,
          "vap:method": ev.method,
          "vap:freshness": ev.freshness,
          "vap:independence": ev.independence,
          "vap:source": ev.source,
          "vap:observed_at": ev.observed_at,
        };
        if (ev.item_index !== null) evAttrs["vap:item_index"] = ev.item_index;
        if (ev.source_version) evAttrs["vap:source_version"] = ev.source_version;
        if (ev.limitations.length > 0) evAttrs["vap:limitations"] = ev.limitations.map((l) => safeStr(l, 256));
        entity[evEid] = evAttrs;
        addWgb(evEid, verifyActId, ev.observed_at);
        addAttrib(evEid, deploymentAgentId);
      }
    }

    // Receipt entity
    const rcptEid = qn("receipt", op.id);
    receiptEntityByOpId.set(op.id, rcptEid);
    const rcptAttrs: ProvAttributes = {
      "prov:type": "vap:Receipt",
      "prov:label": `Receipt ${op.action_id}: ${receipt.outcome}`,
      "vap:stage": "outcome",
      "vap:operation_id": op.id,
      "vap:action_id": op.action_id,
      "vap:outcome": receipt.outcome,
      "vap:execution_status": receipt.execution_status,
      "vap:verification_status": receipt.verification_status,
      "vap:recovery_status": receipt.recovery_status,
      "vap:unresolved": receipt.unresolved,
      "vap:retry_disposition": receipt.retry_guidance.disposition,
      "vap:unverified_effects_count": receipt.unverified_effects.length,
      "vap:generated_at": receipt.generated_at,
    };
    if (op.cost) {
      rcptAttrs["vap:cost_unit"] = op.cost.unit;
      rcptAttrs["vap:cost_reserved"] = op.cost.reserved;
      if (op.cost.actual !== null) rcptAttrs["vap:cost_actual"] = op.cost.actual;
      rcptAttrs["vap:cost_settled"] = op.cost.settled;
    }
    if (op.recovers_operation_id) rcptAttrs["vap:recovers_operation_id"] = op.recovers_operation_id;
    entity[rcptEid] = rcptAttrs;
    addWgb(rcptEid, verifyActId ?? lastExecActId, receipt.generated_at);
    addAttrib(rcptEid, deploymentAgentId);
    for (const efEid of effectEids) addDerived(rcptEid, efEid);
    for (const evEid of evidenceEids) addDerived(rcptEid, evEid);
  }

  // Recovery derivations (second pass so recovery ops link to original op receipts even if ordered arbitrarily)
  for (const ob of ops) {
    const origId = ob.operation.recovers_operation_id;
    if (!origId) continue;
    const origRcpt = receiptEntityByOpId.get(origId);
    const recPlan = planEntityById.get(ob.operation.plan_id);
    const recRcpt = receiptEntityByOpId.get(ob.operation.id);
    if (origRcpt && recPlan) addDerived(recPlan, origRcpt, { "vap:relation": "recovery_plan_of" });
    if (origRcpt && recRcpt) addDerived(recRcpt, origRcpt, { "vap:relation": "recovery_of" });
  }

  // Task outcome entity
  const taskOutcomeEid = qn("outcome", input.task.id);
  entity[taskOutcomeEid] = {
    "prov:type": "vap:TaskOutcome",
    "prov:label": `Task Outcome: ${input.taskOutcome.verified_complete ? "verified complete" : "not verified complete"}`,
    "vap:stage": "outcome",
    "vap:task_id": input.task.id,
    "vap:contract_revision": input.taskOutcome.contract_revision,
    "vap:verified_complete": input.taskOutcome.verified_complete,
    "vap:reasons": input.taskOutcome.reasons.map((r) => safeStr(r, 256)),
    "vap:unresolved_operations": input.taskOutcome.unresolved_operations,
    "vap:evaluated_at": input.taskOutcome.evaluated_at,
  };
  addAttrib(taskOutcomeEid, deploymentAgentId);
  addDerived(taskOutcomeEid, latestTaskEid);
  for (const rcptEid of receiptEntityByOpId.values()) addDerived(taskOutcomeEid, rcptEid);

  // --- Denied Requests & Repeated-Denial Flags ---
  for (const row of chronologicalActivity(input.activity)) {
    if (row.result !== "denied" && !row.flagged) continue;
    const actId = qn("act_denied", row.id);
    const isFlag = row.method === "principal.denials_repeated";
    const dAttrs: ProvAttributes = {
      "prov:type": isFlag ? "vap:RepeatedDenialsFlag" : "vap:DeniedRequest",
      "prov:label": isFlag
        ? `Flagged: repeated denials (${row.denial_reason ?? "threshold reached"})`
        : `Denied ${row.method}${row.action_id ? ` ${row.action_id}` : ""}: ${row.denial_reason ?? row.error_code ?? "denied"}`,
      "prov:startTime": row.at,
      "prov:endTime": row.at,
      "vap:stage": "denied",
      "vap:activity_id": row.id,
      "vap:method": row.method,
      "vap:principal": row.principal,
      "vap:result": row.result,
      "vap:flagged": row.flagged,
    };
    if (row.action_id) dAttrs["vap:action_id"] = row.action_id;
    if (row.error_code) dAttrs["vap:error_code"] = row.error_code;
    if (row.denial_reason) dAttrs["vap:denial_reason"] = row.denial_reason;
    if (row.arguments_digest) dAttrs["vap:arguments_digest"] = row.arguments_digest;
    if (row.arguments_bytes !== null) dAttrs["vap:arguments_bytes"] = row.arguments_bytes;
    if (row.resources.length > 0) dAttrs["vap:resources"] = row.resources.slice(0, 16);
    if (row.detail) dAttrs["vap:detail"] = safeStr(row.detail, 256);
    activity[actId] = dAttrs;

    const reqAgId = row.principal === input.task.owner ? agentPrincipalId : qn("agent", row.principal);
    if (!agent[reqAgId]) {
      agent[reqAgId] = {
        "prov:type": "prov:SoftwareAgent",
        "prov:label": `Principal ${row.principal}`,
        "vap:stage": "denied",
        "vap:role": "caller",
        "vap:principal": row.principal,
      };
    }
    addAssoc(actId, reqAgId, "requester");
    addAssoc(actId, deploymentAgentId, "policy_engine");
    addUsed(actId, latestTaskEid, row.at);
    addUsed(actId, grantEntityId, row.at);
  }

  const doc: ProvDocument = {
    prefix: { vap: VAP_PROV_NS },
    agent,
    entity,
    activity,
  };
  if (Object.keys(wasGeneratedBy).length > 0) doc.wasGeneratedBy = wasGeneratedBy;
  if (Object.keys(used).length > 0) doc.used = used;
  if (Object.keys(wasAssociatedWith).length > 0) doc.wasAssociatedWith = wasAssociatedWith;
  if (Object.keys(wasAttributedTo).length > 0) doc.wasAttributedTo = wasAttributedTo;
  if (Object.keys(actedOnBehalfOf).length > 0) doc.actedOnBehalfOf = actedOnBehalfOf;
  if (Object.keys(wasDerivedFrom).length > 0) doc.wasDerivedFrom = wasDerivedFrom;
  return doc;
}

/**
 * Renders a GitHub-compatible Mermaid flowchart grouped by lifecycle stage
 * (authority, intent, plan, gate, execution, outcome), with denied requests
 * shown apart and repetitive identical denial bursts collapsed into counted nodes.
 */
export function buildMermaidDiagram(input: TaskLineageInput): string {
  const lines: string[] = ["flowchart TB"];
  const edges: string[] = [];

  const opNodeId = mmdId("op", input.grant.issuer);
  const grNodeId = mmdId("grant", input.grant.id);
  const agNodeId = mmdId("agent", input.task.owner);

  // Stage 1: Authority
  lines.push('  subgraph authority["1. Authority"]');
  const capText = input.grant.limits.max_cost ? ` cap ${input.grant.limits.max_cost.amount} ${input.grant.limits.max_cost.unit}` : "";
  const mmdGrantSource = input.grant.source;
  if (mmdGrantSource?.kind === "credential" && mmdGrantSource.links.length > 0) {
    const credLinks = mmdGrantSource.links;
    const seenAuthNodes = new Set<string>();
    let prevCredMmd: string | null = null;
    credLinks.forEach((link, idx) => {
      const authNodeId = idx === 0 ? opNodeId : mmdId("delegator", link.authorized_by);
      if (!seenAuthNodes.has(authNodeId)) {
        seenAuthNodes.add(authNodeId);
        lines.push(`    ${authNodeId}["${idx === 0 ? "Operator" : "Delegator"}: ${mmdLabel(link.authorized_by, 48)}"]`);
      }
      const credNodeId = mmdId("cred", `${link.jti}_${idx}`);
      lines.push(`    ${credNodeId}["Credential hop ${idx + 1}: ${mmdLabel(link.jti, 28)} (${mmdLabel(link.iss, 36)})"]`);
      if (prevCredMmd) {
        edges.push(`  ${prevCredMmd} -->|delegates via ${mmdLabel(link.authorized_by, 24)}| ${credNodeId}`);
      } else {
        edges.push(`  ${authNodeId} -->|issues| ${credNodeId}`);
      }
      if (idx < credLinks.length - 1) {
        const subNodeId = mmdId("delegator", link.sub);
        if (!seenAuthNodes.has(subNodeId)) {
          seenAuthNodes.add(subNodeId);
          lines.push(`    ${subNodeId}["Delegator: ${mmdLabel(link.sub, 48)}"]`);
        }
        edges.push(`  ${credNodeId} -->|authorizes| ${subNodeId}`);
      }
      prevCredMmd = credNodeId;
    });
    lines.push(`    ${grNodeId}["Grant ${mmdLabel(input.grant.id, 32)} tier <= ${input.grant.risk_ceiling}${mmdLabel(capText, 32)}"]`);
    lines.push(`    ${agNodeId}["Agent: ${mmdLabel(input.task.owner, 48)}"]`);
    lines.push("  end");
    if (prevCredMmd) edges.push(`  ${prevCredMmd} -->|accepted as| ${grNodeId}`);
    edges.push(`  ${grNodeId} -->|authorizes| ${agNodeId}`);
  } else {
    lines.push(`    ${opNodeId}["Operator: ${mmdLabel(input.grant.issuer, 48)}"]`);
    lines.push(`    ${grNodeId}["Grant ${mmdLabel(input.grant.id, 32)} tier <= ${input.grant.risk_ceiling}${mmdLabel(capText, 32)}"]`);
    lines.push(`    ${agNodeId}["Agent: ${mmdLabel(input.task.owner, 48)}"]`);
    lines.push("  end");
    edges.push(`  ${opNodeId} --> ${grNodeId}`);
    edges.push(`  ${grNodeId} -->|authorizes| ${agNodeId}`);
  }

  // Stage 2: Intent
  const revisions = input.revisions.length > 0 ? [...input.revisions].sort((a, b) => a.contract_revision - b.contract_revision) : [input.task];
  const taskNodeByRev = new Map<number, string>();
  lines.push('  subgraph intent["2. Intent"]');
  for (const rev of revisions) {
    const tid = mmdId("task", `${rev.id}_r${rev.contract_revision}`);
    taskNodeByRev.set(rev.contract_revision, tid);
    const susp = rev.contract_revision === input.task.contract_revision && input.task.suspended_at ? " SUSPENDED" : "";
    lines.push(`    ${tid}["Task rev ${rev.contract_revision}: ${mmdLabel(rev.goal, 64)}${susp}"]`);
  }
  lines.push("  end");
  let prevTid: string | null = null;
  for (const rev of revisions) {
    const tid = taskNodeByRev.get(rev.contract_revision)!;
    if (!prevTid) edges.push(`  ${agNodeId} --> ${tid}`);
    else edges.push(`  ${prevTid} -->|revise| ${tid}`);
    prevTid = tid;
  }
  const latestTaskNode = taskNodeByRev.get(input.task.contract_revision) ?? prevTid!;

  // Stage 3 & 4: Plan & Gate
  const plans = chronologicalPlans(input.plans);
  const ops = chronologicalOps(input.operations);
  const planNodeById = new Map<string, string>();
  const gateNodeByPlanId = new Map<string, string>();

  lines.push('  subgraph plan["3. Plan"]');
  if (plans.length === 0) lines.push('    plan_empty["No plans prepared"]');
  for (const { plan } of plans) {
    const pid = mmdId("plan", plan.id);
    planNodeById.set(plan.id, pid);
    const costTxt = plan.cost_estimate ? ` est ${plan.cost_estimate.amount} ${plan.cost_estimate.unit}` : "";
    lines.push(`    ${pid}["Plan ${mmdLabel(plan.action_id, 40)} tier ${plan.risk_tier}${mmdLabel(costTxt, 28)}"]`);
    const tNode = taskNodeByRev.get(plan.task_revision) ?? latestTaskNode;
    edges.push(`  ${tNode} --> ${pid}`);
  }
  lines.push("  end");

  lines.push('  subgraph gate["4. Gate"]');
  if (plans.length === 0) lines.push('    gate_empty["No gates evaluated"]');
  for (const { plan, evaluation, approvals } of plans) {
    const gid = mmdId("gate", plan.id);
    gateNodeByPlanId.set(plan.id, gid);
    const decision = !plan.approval_required
      ? "preauthorized"
      : approvals.length > 0
        ? `${approvals.at(-1)!.decision} by ${approvals.at(-1)!.approver}`
        : evaluation.approvalState;
    lines.push(`    ${gid}{"Gate: ${mmdLabel(decision, 56)}"}`);
    edges.push(`  ${planNodeById.get(plan.id)!} --> ${gid}`);
  }
  lines.push("  end");

  // Stage 5: Execution
  const execEndNodeByOpId = new Map<string, string>();
  const rcptNodeByOpId = new Map<string, string>();
  lines.push('  subgraph execution["5. Execution"]');
  if (ops.length === 0) lines.push('    exec_empty["No operations submitted"]');
  for (const { operation: op, attempts, events } of ops) {
    const opNid = mmdId("exec", op.id);
    const costTxt = op.cost ? ` cost ${op.cost.settled ? (op.cost.actual ?? 0) : op.cost.reserved} ${op.cost.unit}` : "";
    const tag = op.recovers_operation_id ? "Recovery" : "Op";
    lines.push(`    ${opNid}["${tag} ${mmdLabel(op.action_id, 36)} ${mmdLabel(op.execution_status, 16)} attempts=${attempts.length}${mmdLabel(costTxt, 24)}"]`);
    const gNode = gateNodeByPlanId.get(op.plan_id);
    if (gNode) edges.push(`  ${gNode} --> ${opNid}`);

    let tail = opNid;
    const recEvents = events.filter((e) => e.type === "reconcile.result");
    recEvents.forEach((ev, idx) => {
      const rnid = mmdId("reconcile", `${op.id}_${idx + 1}`);
      const resName = typeof ev.data.resolution === "string" ? ev.data.resolution : "reconciled";
      lines.push(`    ${rnid}["Reconcile: ${mmdLabel(resName, 40)}"]`);
      edges.push(`  ${tail} --> ${rnid}`);
      tail = rnid;
    });
    execEndNodeByOpId.set(op.id, tail);
  }
  lines.push("  end");

  // Stage 6: Outcome
  lines.push('  subgraph outcome["6. Outcome"]');
  const taskOutNode = mmdId("outcome", input.task.id);
  for (const { operation: op, receipt, evidence } of ops) {
    const rnid = mmdId("rcpt", op.id);
    rcptNodeByOpId.set(op.id, rnid);
    const applied = op.effects.filter((e) => e.status === "applied").length;
    const totalEff = op.effects.length;
    const passed = evidence.filter((e) => e.item_index === null && e.result === "pass").length;
    lines.push(`    ${rnid}["Receipt: ${mmdLabel(receipt.outcome, 24)} effects ${applied}/${totalEff} checks passed ${passed}"]`);
    const tail = execEndNodeByOpId.get(op.id);
    if (tail) edges.push(`  ${tail} --> ${rnid}`);
    edges.push(`  ${rnid} --> ${taskOutNode}`);
  }
  lines.push(`    ${taskOutNode}(["Task: ${input.taskOutcome.verified_complete ? "VERIFIED COMPLETE" : "NOT VERIFIED COMPLETE"}"])`);
  if (ops.length === 0) edges.push(`  ${latestTaskNode} -.-> ${taskOutNode}`);
  lines.push("  end");

  // Recovery cross-links
  for (const { operation: op } of ops) {
    if (!op.recovers_operation_id) continue;
    const origRcpt = rcptNodeByOpId.get(op.recovers_operation_id);
    const recPlan = planNodeById.get(op.plan_id);
    if (origRcpt && recPlan) edges.push(`  ${origRcpt} -.->|recovers| ${recPlan}`);
  }

  // Denied Requests (shown apart; collapse repetitive identical bursts to keep diagrams readable)
  const deniedRows = chronologicalActivity(input.activity).filter((r) => r.result === "denied" || r.flagged);
  if (deniedRows.length > 0) {
    lines.push('  subgraph denied["Denied Requests"]');
    const flags = deniedRows.filter((r) => r.method === "principal.denials_repeated");
    const refusals = deniedRows.filter((r) => r.method !== "principal.denials_repeated");

    const groups = new Map<string, ActivityRecord[]>();
    for (const r of refusals) {
      const k = `${r.method}|${r.action_id ?? ""}|${r.denial_reason ?? r.error_code ?? "denied"}`;
      const list = groups.get(k) ?? [];
      list.push(r);
      groups.set(k, list);
    }

    const collapseAll = refusals.length > 8;
    let gIdx = 0;
    for (const list of groups.values()) {
      gIdx++;
      if (collapseAll || list.length > 2) {
        const sample = list[0];
        const nid = `denied_grp_${gIdx}`;
        const label = `${list.length}x denied ${sample.method}${sample.action_id ? ` ${sample.action_id}` : ""} [${sample.denial_reason ?? sample.error_code ?? "denied"}]`;
        lines.push(`    ${nid}["${mmdLabel(label, 80)}"]`);
        edges.push(`  ${agNodeId} -.-x ${nid}`);
      } else {
        for (const r of list) {
          const nid = mmdId("denied", r.id);
          const label = `Denied ${r.method}${r.action_id ? ` ${r.action_id}` : ""} [${r.denial_reason ?? r.error_code ?? "denied"}]`;
          lines.push(`    ${nid}["${mmdLabel(label, 80)}"]`);
          edges.push(`  ${agNodeId} -.-x ${nid}`);
        }
      }
    }

    for (const f of flags) {
      const nid = mmdId("flag", f.id);
      lines.push(`    ${nid}[/"FLAGGED: repeated denials (${mmdLabel(f.denial_reason ?? "threshold", 32)})"/]`);
      edges.push(`  ${agNodeId} -.-> ${nid}`);
    }
    lines.push("  end");
  }

  lines.push(...edges);
  return lines.join("\n") + "\n";
}
