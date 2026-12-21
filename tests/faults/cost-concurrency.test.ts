// Fault test for ADR 0010: concurrent acceptances never exceed a cost cap.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { VapError } from "@verified-action-protocol/protocol";
import { key, startHarness } from "../helpers/harness.ts";
import type { Harness } from "../helpers/harness.ts";

let h: Harness;

before(async () => {
  h = await startHarness({
    mutateConfig: (cfg) => {
      const createAction = cfg.http![0].actions.find((a) => a.id === "issues.create")!;
      createAction.cost = { unit: "USD", per_call: 0.1, per_item: 0 };
    },
  });
});

after(async () => {
  await h?.close();
});

test("concurrent acceptances under a grant cost cap never exceed the cap", async () => {
  const grant = await h.grant({
    limits: {
      max_operations: null,
      max_items_per_operation: null,
      max_concurrent_operations: null,
      max_cost: { unit: "USD", amount: 0.3 },
    },
  });
  const task = await h.task(grant, []);

  // Prepare 8 valid plans (each costs 0.10 USD; cap is 0.30 USD so at most 3 can be accepted).
  const plans = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      h.agent.prepare({
        task_id: task.id,
        action_id: "issues.create",
        arguments: { title: `concurrent-${i}`, owner: "alice" },
      }),
    ),
  );

  const results = await Promise.allSettled(plans.map((p, i) => h.agent.execute(p.id, key(`cc-${i}`))));
  const accepted = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");

  assert.equal(accepted.length, 3, `expected exactly 3 accepted operations, got ${accepted.length}`);
  assert.equal(rejected.length, 5, `expected 5 rejected operations, got ${rejected.length}`);
  for (const r of rejected) {
    assert.ok(r.reason instanceof VapError && r.reason.code === "LIMIT_EXCEEDED" && r.reason.details.denial_reason === "cost_budget_exceeded");
  }

  const totalMicros = await h.journal.transaction((tx) => tx.sumCostForGrant(grant.id, "USD"));
  assert.equal(totalMicros, 300_000n, "reserved cost must exactly equal 0.30 USD");
});
