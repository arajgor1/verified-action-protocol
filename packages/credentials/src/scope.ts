import type { CostLimit, CredentialScope, RiskTier } from "@verified-action-protocol/protocol";

export interface TrustCap {
  max_risk_ceiling: RiskTier;
  allowed_actions: string[];
  allowed_targets: string[];
  max_items_per_operation?: number | null;
  max_cost?: CostLimit | null;
}

const MICRO_SCALE = 1_000_000n;

function toMicroUnits(amount: number): bigint {
  if (!Number.isFinite(amount) || amount < 0) return -1n;
  const fixed = amount.toFixed(6);
  const [whole, frac = ""] = fixed.split(".");
  return BigInt(whole) * MICRO_SCALE + BigInt(frac.padEnd(6, "0").slice(0, 6));
}

function dedupe(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * True when every concrete action matched by `child` is also matched by `parent`.
 * Patterns follow VAP's action_pattern grammar: exact (`issues.create`), namespace wildcard
 * (`issues.*`), or global wildcard (`*`).
 */
export function actionPatternCoveredBy(child: string, parent: string): boolean {
  if (parent === "*") return true;
  if (child === "*") return false;
  if (parent === child) return true;
  if (parent.endsWith(".*")) {
    const prefix = parent.slice(0, -1); // keeps trailing "."
    return child.startsWith(prefix);
  }
  return false;
}

/**
 * True when every concrete resource URI matched by `child` is also matched by `parent`.
 * Patterns follow VAP's resource_pattern grammar: trailing `*` matches any suffix, else exact.
 */
export function resourcePatternCoveredBy(child: string, parent: string): boolean {
  if (parent === child) return true;
  if (parent.endsWith("*")) {
    const parentPrefix = parent.slice(0, -1);
    const childBase = child.endsWith("*") ? child.slice(0, -1) : child;
    return childBase.startsWith(parentPrefix);
  }
  return false;
}

export function actionCoveredByAny(child: string, parents: readonly string[]): boolean {
  return parents.some((p) => actionPatternCoveredBy(child, p));
}

export function resourceCoveredByAny(child: string, parents: readonly string[]): boolean {
  return parents.some((p) => resourcePatternCoveredBy(child, p));
}

/**
 * Exact pattern-set intersection for VAP action patterns.
 * Because VAP action patterns form a prefix tree (`*` -> `ns.*` -> `ns.sub.*` -> `ns.sub.act`),
 * two patterns overlap iff one covers the other, and their intersection is the narrower pattern.
 */
export function intersectActionPatterns(a: readonly string[], b: readonly string[]): string[] {
  const candidates: string[] = [];
  for (const pa of a) {
    for (const pb of b) {
      if (actionPatternCoveredBy(pa, pb)) candidates.push(pa);
      else if (actionPatternCoveredBy(pb, pa)) candidates.push(pb);
    }
  }
  const unique = dedupe(candidates);
  // Drop patterns already subsumed by a broader pattern in the intersection.
  return unique.filter((p, i) => !unique.some((other, j) => i !== j && actionPatternCoveredBy(p, other)));
}

/**
 * Exact pattern-set intersection for VAP resource URI prefix patterns.
 * Two prefix/exact patterns overlap iff one covers the other, and their intersection is the narrower one.
 */
export function intersectResourcePatterns(a: readonly string[], b: readonly string[]): string[] {
  const candidates: string[] = [];
  for (const ra of a) {
    for (const rb of b) {
      if (resourcePatternCoveredBy(ra, rb)) candidates.push(ra);
      else if (resourcePatternCoveredBy(rb, ra)) candidates.push(rb);
    }
  }
  const unique = dedupe(candidates);
  return unique.filter((p, i) => !unique.some((other, j) => i !== j && resourcePatternCoveredBy(p, other)));
}

/**
 * Verifies that `child` is a strict-or-equal subset of `parent` along every scope dimension.
 * Returns an empty array when valid, or human-readable violation descriptions otherwise.
 */
export function checkScopeNarrows(child: CredentialScope, parent: CredentialScope): string[] {
  const violations: string[] = [];

  if (child.allowed_actions.length === 0) {
    violations.push("allowed_actions must be non-empty");
  } else {
    for (const a of child.allowed_actions) {
      if (!actionCoveredByAny(a, parent.allowed_actions)) {
        violations.push(`action pattern ${a} is not covered by parent allowed_actions`);
      }
    }
  }

  if (child.allowed_targets.length === 0) {
    violations.push("allowed_targets must be non-empty");
  } else {
    for (const t of child.allowed_targets) {
      if (!resourceCoveredByAny(t, parent.allowed_targets)) {
        violations.push(`target pattern ${t} is not covered by parent allowed_targets`);
      }
    }
  }

  for (const pa of child.preauthorized_actions) {
    if (!actionCoveredByAny(pa, parent.preauthorized_actions)) {
      violations.push(`preauthorized action ${pa} is not covered by parent preauthorized_actions`);
    }
    if (!actionCoveredByAny(pa, child.allowed_actions)) {
      violations.push(`preauthorized action ${pa} is not covered by child allowed_actions`);
    }
  }

  if (child.risk_ceiling > parent.risk_ceiling) {
    violations.push(`risk_ceiling ${child.risk_ceiling} exceeds parent risk_ceiling ${parent.risk_ceiling}`);
  }

  if (parent.max_items_per_operation !== null) {
    if (child.max_items_per_operation === null || child.max_items_per_operation > parent.max_items_per_operation) {
      violations.push(
        `max_items_per_operation ${String(child.max_items_per_operation)} exceeds parent limit ${parent.max_items_per_operation}`,
      );
    }
  }

  if (parent.max_cost) {
    if (!child.max_cost) {
      violations.push(`max_cost cannot be removed when parent enforces a ${parent.max_cost.unit} cap`);
    } else if (child.max_cost.unit !== parent.max_cost.unit) {
      violations.push(`max_cost unit ${child.max_cost.unit} does not match parent unit ${parent.max_cost.unit}`);
    } else if (toMicroUnits(child.max_cost.amount) > toMicroUnits(parent.max_cost.amount)) {
      violations.push(`max_cost amount ${child.max_cost.amount} exceeds parent limit ${parent.max_cost.amount}`);
    }
  }

  return violations;
}

export interface TrustCapIntersectionResult {
  scope: CredentialScope | null;
  clamped: boolean;
  reasons: string[];
}

/**
 * Intersects a credential's scope with a receiver's per-issuer TrustCap.
 * Returns `scope: null` when the intersection leaves no permitted actions, no permitted
 * targets, or incompatible cost units.
 */
export function intersectWithTrustCap(scope: CredentialScope, cap: TrustCap): TrustCapIntersectionResult {
  const reasons: string[] = [];
  const allowed_actions = intersectActionPatterns(scope.allowed_actions, cap.allowed_actions);
  if (allowed_actions.length === 0) {
    reasons.push("no allowed_actions remain after intersecting with trusted issuer cap");
  }
  const allowed_targets = intersectResourcePatterns(scope.allowed_targets, cap.allowed_targets);
  if (allowed_targets.length === 0) {
    reasons.push("no allowed_targets remain after intersecting with trusted issuer cap");
  }

  const preauthorized_actions = intersectActionPatterns(scope.preauthorized_actions, allowed_actions);
  const risk_ceiling = Math.min(scope.risk_ceiling, cap.max_risk_ceiling) as RiskTier;

  let max_items_per_operation = scope.max_items_per_operation;
  if (cap.max_items_per_operation !== undefined && cap.max_items_per_operation !== null) {
    max_items_per_operation =
      max_items_per_operation === null
        ? cap.max_items_per_operation
        : Math.min(max_items_per_operation, cap.max_items_per_operation);
  }

  let max_cost: CostLimit | null = scope.max_cost ?? null;
  if (cap.max_cost) {
    if (!max_cost) {
      max_cost = { unit: cap.max_cost.unit, amount: cap.max_cost.amount };
    } else if (max_cost.unit !== cap.max_cost.unit) {
      reasons.push(`credential max_cost unit ${max_cost.unit} is incompatible with trusted issuer cap unit ${cap.max_cost.unit}`);
    } else if (toMicroUnits(cap.max_cost.amount) < toMicroUnits(max_cost.amount)) {
      max_cost = { unit: cap.max_cost.unit, amount: cap.max_cost.amount };
    }
  }

  if (reasons.length > 0) {
    return { scope: null, clamped: true, reasons };
  }

  const clamped =
    risk_ceiling < scope.risk_ceiling ||
    allowed_actions.length !== scope.allowed_actions.length ||
    allowed_targets.length !== scope.allowed_targets.length ||
    preauthorized_actions.length !== scope.preauthorized_actions.length ||
    max_items_per_operation !== scope.max_items_per_operation ||
    (max_cost?.amount ?? null) !== (scope.max_cost?.amount ?? null) ||
    !scope.allowed_actions.every((a) => actionCoveredByAny(a, allowed_actions)) ||
    !scope.allowed_targets.every((t) => resourceCoveredByAny(t, allowed_targets));

  return {
    scope: {
      allowed_actions,
      allowed_targets,
      risk_ceiling,
      preauthorized_actions,
      max_items_per_operation,
      ...(max_cost ? { max_cost } : { max_cost: null }),
    },
    clamped,
    reasons: [],
  };
}
