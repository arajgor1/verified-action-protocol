import assert from "node:assert/strict";
import { test } from "node:test";
import {
  costWithinLimit,
  effectiveCostLimit,
  estimateActionCost,
  fromMicros,
  microsToDecimalString,
  parseDecimalToMicros,
  toMicros,
} from "@verified-action-protocol/core";

test("micro-unit cost arithmetic avoids floating-point drift", () => {
  const sum = toMicros(0.1) + toMicros(0.2);
  assert.equal(sum, 300_000n);
  assert.equal(fromMicros(sum), 0.3);
  assert.equal(microsToDecimalString(sum), "0.300000");
  assert.equal(parseDecimalToMicros("0.300000"), 300_000n);
  assert.equal(parseDecimalToMicros("12.5"), 12_500_000n);
  assert.equal(parseDecimalToMicros(null), 0n);
  assert.throws(() => toMicros(-0.01));
  assert.throws(() => toMicros(Number.NaN));
  assert.throws(() => parseDecimalToMicros("-1.0"));
});

test("estimateActionCost calculates per_call + per_item * items accurately", () => {
  const spec = { unit: "USD", per_call: 0.05, per_item: 0.02 };
  assert.deepEqual(estimateActionCost(spec, null), { unit: "USD", amount: 0.07 });
  assert.deepEqual(estimateActionCost(spec, 1), { unit: "USD", amount: 0.07 });
  assert.deepEqual(estimateActionCost(spec, 10), { unit: "USD", amount: 0.25 });
  assert.deepEqual(estimateActionCost({ unit: "api_credits", per_call: 2, per_item: 0 }, 5), { unit: "api_credits", amount: 2 });
});

test("costWithinLimit enforces unit equality and non-increasing amount", () => {
  assert.equal(costWithinLimit({ unit: "USD", amount: 5 }, { unit: "USD", amount: 10 }), null);
  assert.equal(costWithinLimit({ unit: "USD", amount: 10 }, { unit: "USD", amount: 10 }), null);
  assert.ok(costWithinLimit({ unit: "USD", amount: 10.000001 }, { unit: "USD", amount: 10 }) !== null);
  assert.ok(costWithinLimit({ unit: "api_credits", amount: 1 }, { unit: "USD", amount: 10 }) !== null);
});

test("effectiveCostLimit prefers task cap when present", () => {
  const g = { unit: "USD", amount: 10 };
  const t = { unit: "USD", amount: 3 };
  assert.deepEqual(effectiveCostLimit(g, t), t);
  assert.deepEqual(effectiveCostLimit(g, null), g);
  assert.deepEqual(effectiveCostLimit(null, t), t);
  assert.equal(effectiveCostLimit(null, null), null);
});
