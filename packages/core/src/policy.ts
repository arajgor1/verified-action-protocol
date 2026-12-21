import { TIER_BY_SIDE_EFFECT_CLASS } from "@verified-action-protocol/protocol";
import type { DenialReason, Grant, RiskTier, SideEffect, TaskScope } from "@verified-action-protocol/protocol";

/** An action inherits the strictest tier implied by any of its side effects. */
export function strictestTier(sideEffects: SideEffect[]): RiskTier {
  let tier: RiskTier = 0;
  for (const se of sideEffects) {
    const t = TIER_BY_SIDE_EFFECT_CLASS[se.class];
    if (t > tier) tier = t;
  }
  return tier;
}

/** "*" matches everything; "a.b.*" matches "a.b.<anything>"; otherwise exact. */
export function matchesActionPattern(pattern: string, actionId: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith(".*")) return actionId.startsWith(pattern.slice(0, -1));
  return pattern === actionId;
}

/** A trailing "*" is a prefix match; otherwise the URI must match exactly. */
export function matchesResourcePattern(pattern: string, uri: string): boolean {
  if (pattern.endsWith("*")) return uri.startsWith(pattern.slice(0, -1));
  return pattern === uri;
}

export function anyActionMatch(patterns: string[], actionId: string): boolean {
  return patterns.some((p) => matchesActionPattern(p, actionId));
}

export function anyResourceMatch(patterns: string[], uri: string): boolean {
  return patterns.some((p) => matchesResourcePattern(p, uri));
}

export interface GrantEvaluation {
  permitted: boolean;
  blockers: string[];
  denialReasons: DenialReason[];
  requiresApproval: boolean;
  approvalReason: string | null;
}

export interface GrantEvaluationInput {
  grant: Grant;
  principalId: string;
  actionId: string;
  tier: RiskTier;
  resources: string[];
  taskScope: TaskScope;
  now: number;
}

/**
 * Evaluates a grant for one action against one set of affected resources. Enforcement
 * happens here, outside any model, so that observations and application content cannot
 * widen scope (confused-deputy control).
 */
export function evaluateGrant(input: GrantEvaluationInput): GrantEvaluation {
  const { grant, principalId, actionId, tier, resources, taskScope, now } = input;
  const blockers: string[] = [];
  const denialReasons: DenialReason[] = [];
  const deny = (reason: DenialReason, msg: string) => {
    blockers.push(msg);
    if (!denialReasons.includes(reason)) denialReasons.push(reason);
  };
  if (grant.principal !== principalId) deny("principal_mismatch", "grant belongs to a different principal");
  if (grant.revoked_at !== null) deny("grant_revoked", "grant has been revoked");
  if (Date.parse(grant.expires_at) <= now) deny("grant_expired", "grant has expired");
  if (!anyActionMatch(grant.allowed_actions, actionId)) deny("action_not_in_grant", `action ${actionId} is not allowed by the grant`);
  if (!anyActionMatch(taskScope.actions, actionId)) deny("action_not_in_task_scope", `action ${actionId} is outside the task scope`);
  if (tier > grant.risk_ceiling) deny("risk_above_ceiling", `action risk tier ${tier} exceeds the grant ceiling ${grant.risk_ceiling}`);
  for (const uri of resources) {
    if (!anyResourceMatch(grant.allowed_targets, uri)) deny("target_out_of_scope", `resource ${uri} is not an allowed target of the grant`);
    if (!anyResourceMatch(taskScope.resources, uri)) deny("target_out_of_scope", `resource ${uri} is outside the task scope`);
  }
  let requiresApproval = false;
  let approvalReason: string | null = null;
  if (tier === 3) {
    requiresApproval = true;
    approvalReason = "tier 3 (sensitive or irreversible) always requires plan-bound human approval";
  } else if (tier === 2 && !anyActionMatch(grant.preauthorized_actions, actionId)) {
    requiresApproval = true;
    approvalReason = "tier 2 (compensable or hard to reverse) requires plan-bound approval unless preauthorized by the grant";
  }
  return { permitted: blockers.length === 0, blockers, denialReasons, requiresApproval, approvalReason };
}

export interface ScopeCheckResult {
  problems: string[];
  denialReasons: DenialReason[];
}

/** Task scope must stay within the grant: a task can narrow authority, never widen it. */
export function checkScopeWithinGrant(scope: TaskScope, grant: Grant): ScopeCheckResult {
  const problems: string[] = [];
  const denialReasons: DenialReason[] = [];
  const add = (reason: DenialReason, msg: string) => {
    problems.push(msg);
    if (!denialReasons.includes(reason)) denialReasons.push(reason);
  };
  for (const a of scope.actions) {
    const probe = a.endsWith(".*") ? a.slice(0, -2) + ".x" : a === "*" ? null : a;
    if (probe === null) {
      if (!grant.allowed_actions.includes("*")) add("action_not_in_grant", `task action pattern * is wider than the grant`);
    } else if (!anyActionMatch(grant.allowed_actions, probe)) {
      add("action_not_in_grant", `task action pattern ${a} is not covered by the grant`);
    }
  }
  for (const r of scope.resources) {
    const prefix = r.endsWith("*") ? r.slice(0, -1) : r;
    const covered = grant.allowed_targets.some((g) => (g.endsWith("*") ? prefix.startsWith(g.slice(0, -1)) : g === r));
    if (!covered) add("target_out_of_scope", `task resource pattern ${r} is not covered by the grant`);
  }
  return { problems, denialReasons };
}

/** Task scope must stay within the grant: a task can narrow authority, never widen it. */
export function scopeWithinGrant(scope: TaskScope, grant: Grant): string[] {
  return checkScopeWithinGrant(scope, grant).problems;
}
