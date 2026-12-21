// Conformance tests for ADR 0010: activity record, closed denial reasons, and cost budgets.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { VapError } from "@verified-action-protocol/protocol";
import { key, ownerCheck, startHarness } from "../helpers/harness.ts";
import type { Harness } from "../helpers/harness.ts";

let h: Harness;

before(async () => {
  h = await startHarness({
    mutateConfig: (cfg) => {
      const http = cfg.http![0];
      const createAction = http.actions.find((a) => a.id === "issues.create")!;
      createAction.cost = { unit: "USD", per_call: 0.1, per_item: 0.05 };
      const batchAction = http.actions.find((a) => a.id === "issues.batch_create")!;
      batchAction.cost = { unit: "USD", per_call: 0.05, per_item: 0.1 };
      // Metered action: estimates 5 api_credits, reports actual cost from /version (= 1)
      http.actions.push({
        ...createAction,
        id: "issues.create_metered",
        cost: { unit: "api_credits", per_call: 5, per_item: 0 },
        response: { ...createAction.response, cost_pointer: "/version", cost_unit: "api_credits" },
      });
      // Leave issues.update_owner without declared cost so we can verify undeclared-cost refusal.
      const updateAction = http.actions.find((a) => a.id === "issues.update_owner")!;
      delete updateAction.cost;
    },
  });
});

after(async () => {
  await h?.close();
});

describe("activity record and closed denial reasons", () => {
  test("allowed and denied requests are recorded with closed denial reasons", async () => {
    const grant = await h.grant({
      allowed_actions: ["issues.create", "issues.update_owner"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 2,
      preauthorized_actions: ["issues.create"],
    });
    const task = await h.task(grant, [ownerCheck("alice")], {
      actions: ["issues.create"],
      resources: ["issue://issue-tracker/*"],
    });

    // 1. Action not in grant
    await assert.rejects(
      h.agent.prepare({ task_id: task.id, action_id: "issues.batch_create", arguments: { items: [{ title: "x", owner: "alice" }] } }),
      (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN" && e.details.denial_reason === "action_not_in_grant",
    );

    // 2. Action in grant but outside task scope
    const seeded = await h.seedIssue("alice");
    await assert.rejects(
      h.agent.prepare({ task_id: task.id, action_id: "issues.update_owner", arguments: { issue_id: seeded.id, owner: "bob" } }),
      (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN" && e.details.denial_reason === "action_not_in_task_scope",
    );

    // 3. Target out of scope on observe
    await assert.rejects(
      h.agent.observe({ task_id: task.id, resource_uri: "issue://other-tracker/issues/1" }),
      (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN" && e.details.denial_reason === "target_out_of_scope",
    );

    // 4. Risk above ceiling
    const lowGrant = await h.grant({
      allowed_actions: ["issues.create"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 1,
    });
    const lowTask = await h.task(lowGrant, [], { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] });
    await assert.rejects(
      h.agent.prepare({ task_id: lowTask.id, action_id: "issues.create", arguments: { title: "too risky", owner: "alice" } }),
      (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN" && e.details.denial_reason === "risk_above_ceiling",
    );

    // 5. Approval required & self-approval
    const approvalGrant = await h.grant({
      allowed_actions: ["issues.create"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 2,
      preauthorized_actions: [],
    });
    const approvalTask = await h.task(approvalGrant, [], { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] });
    const pendingPlan = await h.agent.prepare({ task_id: approvalTask.id, action_id: "issues.create", arguments: { title: "needs ok", owner: "alice" } });
    await assert.rejects(
      h.agent.execute(pendingPlan.id, key("unapproved")),
      (e: unknown) => e instanceof VapError && e.code === "APPROVAL_REQUIRED" && e.details.denial_reason === "approval_required",
    );
    await assert.rejects(
      h.approver.decideApproval({ plan_id: pendingPlan.id, plan_digest: "hmac-sha256:" + "0".repeat(64), decision: "approved" }),
      (e: unknown) => e instanceof VapError && e.code === "CONFLICT" && e.details.denial_reason === "approval_invalid",
    );

    // Check recorded activity rows via operator API
    const taskRows = await h.operator.listActivity({ task_id: task.id, limit: 50 });
    const deniedReasons = taskRows.filter((r) => r.result === "denied").map((r) => r.denial_reason);
    assert.ok(deniedReasons.includes("action_not_in_grant"), `expected action_not_in_grant in ${JSON.stringify(deniedReasons)}`);
    assert.ok(deniedReasons.includes("action_not_in_task_scope"), `expected action_not_in_task_scope in ${JSON.stringify(deniedReasons)}`);
    assert.ok(deniedReasons.includes("target_out_of_scope"), `expected target_out_of_scope in ${JSON.stringify(deniedReasons)}`);
    assert.ok(taskRows.some((r) => r.method === "task.open" && r.result === "allowed"));
  });
});

describe("cost budgets: estimation, reservation, settlement, unknown retention, undeclared refusal", () => {
  test("undeclared-cost action is refused under a cost cap", async () => {
    const grant = await h.grant({
      limits: { max_operations: null, max_items_per_operation: null, max_concurrent_operations: null, max_cost: { unit: "USD", amount: 1.0 } },
    });
    const task = await h.task(grant, []);
    const seeded = await h.seedIssue("alice");
    await assert.rejects(
      h.agent.prepare({ task_id: task.id, action_id: "issues.update_owner", arguments: { issue_id: seeded.id, owner: "bob" } }),
      (e: unknown) => e instanceof VapError && e.code === "LIMIT_EXCEEDED" && e.details.denial_reason === "cost_budget_exceeded",
    );
  });

  test("task can narrow grant max_cost, cannot widen or switch units", async () => {
    const grant = await h.grant({
      limits: { max_operations: null, max_items_per_operation: null, max_concurrent_operations: null, max_cost: { unit: "USD", amount: 0.5 } },
    });
    await assert.rejects(
      h.agent.openTask({
        goal: "too expensive",
        grant_id: grant.id,
        scope: { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] },
        required_checks: [],
        max_cost: { unit: "USD", amount: 0.6 },
      }),
      (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN" && e.details.denial_reason === "cost_budget_exceeded",
    );
    await assert.rejects(
      h.agent.openTask({
        goal: "wrong unit",
        grant_id: grant.id,
        scope: { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] },
        required_checks: [],
        max_cost: { unit: "api_credits", amount: 0.1 },
      }),
      (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN" && e.details.denial_reason === "cost_budget_exceeded",
    );
    const narrowed = await h.agent.openTask({
      goal: "narrowed",
      grant_id: grant.id,
      scope: { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] },
      required_checks: [],
      max_cost: { unit: "USD", amount: 0.2 },
    });
    assert.deepEqual(narrowed.max_cost, { unit: "USD", amount: 0.2 });

    // One issues.create costs 0.10 + 0.05 = 0.15 USD -> fits inside 0.20 USD
    const p1 = await h.agent.prepare({ task_id: narrowed.id, action_id: "issues.create", arguments: { title: "one", owner: "alice" } });
    assert.deepEqual(p1.cost_estimate, { unit: "USD", amount: 0.15 });
    const { operation: op1 } = await h.agent.execute(p1.id, key("narrow1"));
    assert.deepEqual(op1.cost, { unit: "USD", reserved: 0.15, actual: null, settled: false });

    // Second issues.create would bring total to 0.30 USD > 0.20 USD task cap -> refused!
    const p2 = await h.agent.prepare({ task_id: narrowed.id, action_id: "issues.create", arguments: { title: "two", owner: "alice" } });
    await assert.rejects(
      h.agent.execute(p2.id, key("narrow2")),
      (e: unknown) => e instanceof VapError && e.code === "LIMIT_EXCEEDED" && e.details.denial_reason === "cost_budget_exceeded",
    );

    await h.drain();
    const done1 = await h.agent.getOperation(op1.id);
    assert.equal(done1.execution_status, "completed");
    assert.deepEqual(done1.cost, { unit: "USD", reserved: 0.15, actual: 0.15, settled: true });
  });

  test("unknown outcome keeps reservation until resolved; pre-submission cancel releases reservation", async () => {
    const grant = await h.grant({
      limits: { max_operations: null, max_items_per_operation: null, max_concurrent_operations: null, max_cost: { unit: "USD", amount: 0.2 } },
    });
    const task = await h.task(grant, [ownerCheck("alice")]);

    // First: cancel a queued operation before submission -> releases 0.15 USD reservation!
    const pCancel = await h.agent.prepare({ task_id: task.id, action_id: "issues.create", arguments: { title: "cancel me", owner: "alice" } });
    const { operation: opCancel } = await h.agent.execute(pCancel.id, key("cancel-cost"));
    await h.agent.cancel(opCancel.id, "changed mind");
    const cancelled = await h.agent.getOperation(opCancel.id);
    assert.equal(cancelled.execution_status, "cancelled");
    assert.deepEqual(cancelled.cost, { unit: "USD", reserved: 0, actual: 0, settled: true });

    // Budget is free again; now drop response so operation stays unknown
    await h.fault("lost_reply", { count: 1 });
    const pDrop = await h.agent.prepare({ task_id: task.id, action_id: "issues.create", arguments: { title: "dropped", owner: "alice" } });
    const { operation: opDrop } = await h.agent.execute(pDrop.id, key("drop-cost"));
    await h.coordinator.dispatch(opDrop.id, "test-worker");
    const unk = await h.agent.getOperation(opDrop.id);
    assert.equal(unk.execution_status, "unknown");
    assert.deepEqual(unk.cost, { unit: "USD", reserved: 0.15, actual: null, settled: false });

    // While unknown, its 0.15 USD reservation blocks another 0.15 USD operation (0.30 > 0.20)
    const pExtra = await h.agent.prepare({ task_id: task.id, action_id: "issues.create", arguments: { title: "extra", owner: "alice" } });
    await assert.rejects(
      h.agent.execute(pExtra.id, key("extra-cost")),
      (e: unknown) => e instanceof VapError && e.code === "LIMIT_EXCEEDED" && e.details.denial_reason === "cost_budget_exceeded",
    );

    // Clear fault and reconcile -> settles to actual 0.15 USD
    await h.fault("clear");
    const rec = await h.agent.reconcile(opDrop.id);
    assert.equal(rec.resolution, "found_applied");
    assert.deepEqual(rec.operation.cost, { unit: "USD", reserved: 0.15, actual: 0.15, settled: true });
  });

  test("adapter-reported actual cost replaces the reservation and frees remaining budget", async () => {
    const grant = await h.grant({
      allowed_actions: ["issues.create_metered"],
      preauthorized_actions: ["issues.create_metered"],
      limits: { max_operations: null, max_items_per_operation: null, max_concurrent_operations: null, max_cost: { unit: "api_credits", amount: 6 } },
    });
    const task = await h.task(grant, [], { actions: ["issues.create_metered"], resources: ["issue://issue-tracker/*"] });

    // First call reserves 5 api_credits (cap 6 -> second call would be refused while unsettled)
    const p1 = await h.agent.prepare({ task_id: task.id, action_id: "issues.create_metered", arguments: { title: "metered-1", owner: "alice" } });
    const { operation: op1 } = await h.agent.execute(p1.id, key("m1"));
    assert.deepEqual(op1.cost, { unit: "api_credits", reserved: 5, actual: null, settled: false });

    const p2 = await h.agent.prepare({ task_id: task.id, action_id: "issues.create_metered", arguments: { title: "metered-2", owner: "alice" } });
    await assert.rejects(
      h.agent.execute(p2.id, key("m2-early")),
      (e: unknown) => e instanceof VapError && e.code === "LIMIT_EXCEEDED" && e.details.denial_reason === "cost_budget_exceeded",
    );

    // After dispatch, actual cost is 1 api_credits (1 + 5 <= 6), so p2 now succeeds!
    await h.drain();
    const done1 = await h.agent.getOperation(op1.id);
    assert.equal(done1.execution_status, "completed");
    assert.deepEqual(done1.cost, { unit: "api_credits", reserved: 5, actual: 1, settled: true });

    const { operation: op2 } = await h.agent.execute(p2.id, key("m2-after"));
    assert.equal(op2.execution_status, "queued");
  });
  test("purging resolved operations keeps their cost in the budget", async () => {
    // issues.create costs 0.1 + 0.05 per item = 0.15 USD; the cap allows exactly two.
    const grant = await h.grant({
      allowed_actions: ["issues.create"],
      preauthorized_actions: ["issues.create"],
      limits: { max_operations: null, max_items_per_operation: null, max_concurrent_operations: null, max_cost: { unit: "USD", amount: 0.3 } },
    });
    const task = await h.task(grant, [], { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] });
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const p = await h.agent.prepare({ task_id: task.id, action_id: "issues.create", arguments: { title: `ledger-${n}`, owner: "alice" } });
      ids.push((await h.agent.execute(p.id, key(`ledger-${n}`))).operation.id);
    }
    await h.drain();
    for (const id of ids) assert.equal((await h.agent.getOperation(id)).execution_status, "completed");

    // Retention ends for both operations: their keys expire and the purge deletes them.
    const pool = (h.coordinator.journal as unknown as { pool: { query: (sql: string, params: unknown[]) => Promise<unknown> } }).pool;
    await pool.query("UPDATE operations SET request_key_expired = true WHERE id = ANY($1::text[])", [ids]);
    const cutoff = new Date(Date.now() + 60_000).toISOString();
    const purged = await h.coordinator.journal.transaction((tx) => tx.purgeResolvedOperations(cutoff));
    assert.ok(purged >= 2, `both operations are purged (purged ${purged})`);
    await assert.rejects(h.agent.getOperation(ids[0]), (e: unknown) => e instanceof VapError && e.code === "NOT_FOUND");

    // The spent 0.30 USD still counts: a third call is refused.
    const p3 = await h.agent.prepare({ task_id: task.id, action_id: "issues.create", arguments: { title: "ledger-3", owner: "alice" } });
    await assert.rejects(
      h.agent.execute(p3.id, key("ledger-3")),
      (e: unknown) => e instanceof VapError && e.code === "LIMIT_EXCEEDED" && e.details.denial_reason === "cost_budget_exceeded",
    );
  });
});
