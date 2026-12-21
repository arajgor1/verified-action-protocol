import type { CostEstimateSpec, CostLimit, SideEffect } from "@verified-action-protocol/protocol";

const SCALE = 1_000_000n;
const SCALE_NUM = 1_000_000;

/** Converts a non-negative finite number to exact integer micro-units (10^-6). */
export function toMicros(amount: number): bigint {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new RangeError(`cost amount must be a finite non-negative number (got ${amount})`);
  }
  return BigInt(Math.round(amount * SCALE_NUM));
}

/** Converts integer micro-units back to a clean decimal number (at most 6 fractional digits). */
export function fromMicros(micros: bigint): number {
  const whole = micros / SCALE;
  const frac = micros % SCALE;
  return Number(whole) + Number(frac) / SCALE_NUM;
}

/** Formats integer micro-units as a fixed 6-decimal string for Postgres numeric(18, 6). */
export function microsToDecimalString(micros: bigint): string {
  const neg = micros < 0n;
  const abs = neg ? -micros : micros;
  const whole = abs / SCALE;
  const frac = (abs % SCALE).toString().padStart(6, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/** Parses a Postgres numeric string (or JS number) into exact integer micro-units. */
export function parseDecimalToMicros(raw: string | number | null | undefined): bigint {
  if (raw === null || raw === undefined) return 0n;
  if (typeof raw === "number") return toMicros(raw);
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new RangeError(`invalid non-negative decimal cost: ${JSON.stringify(raw)}`);
  }
  const [whole, frac = ""] = trimmed.split(".");
  const padded = (frac + "000000").slice(0, 6);
  return BigInt(whole) * SCALE + BigInt(padded);
}

/** Computes the estimated cost of one action call given its spec and item count. */
export function estimateActionCost(spec: CostEstimateSpec, itemCount: number | null): CostLimit {
  const items = BigInt(itemCount ?? 1);
  const total = toMicros(spec.per_call) + toMicros(spec.per_item) * items;
  return { unit: spec.unit, amount: fromMicros(total) };
}

/**
 * Side effects whose item count is unknown before dispatch, when the action charges per item.
 * Their estimate would count one item, so a cost cap cannot be enforced; returns their ids.
 */
export function unboundedPerItemCost(spec: CostEstimateSpec | null | undefined, sideEffects: readonly SideEffect[]): string[] {
  if (!spec || !(spec.per_item > 0)) return [];
  return sideEffects.filter((s) => s.class !== "none" && !s.bounded).map((s) => s.id);
}

/** Returns null when child narrows parent, or a human-readable problem string otherwise. */
export function costWithinLimit(child: CostLimit, parent: CostLimit): string | null {
  if (child.unit !== parent.unit) {
    return `cost unit ${child.unit} does not match parent unit ${parent.unit}`;
  }
  if (toMicros(child.amount) > toMicros(parent.amount)) {
    return `cost cap ${child.amount} ${child.unit} exceeds parent cap ${parent.amount} ${parent.unit}`;
  }
  return null;
}

/** Returns the stricter applicable cost cap (task cap narrows grant cap). */
export function effectiveCostLimit(
  grantLimit: CostLimit | null | undefined,
  taskLimit: CostLimit | null | undefined,
): CostLimit | null {
  if (taskLimit) return taskLimit;
  return grantLimit ?? null;
}
