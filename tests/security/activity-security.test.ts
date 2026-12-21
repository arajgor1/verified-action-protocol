// Security tests for ADR 0010: no secrets/arguments in activity rows, operator-only access,
// repeated-denial flagging, task suspension on repeated denials, and operator resume.
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { VapError } from "@verified-action-protocol/protocol";
import { key, startHarness } from "../helpers/harness.ts";
import type { Harness } from "../helpers/harness.ts";

const harnesses: Harness[] = [];

after(async () => {
  for (const h of harnesses) await h.close().catch(() => {});
});

describe("activity record confidentiality and access control", () => {
  test("raw argument values and secrets never appear in activity rows", async () => {
    const h = await startHarness();
    harnesses.push(h);
    const grant = await h.grant({
      allowed_actions: ["issues.create"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 1, // causes issues.create (tier 2) to be denied!
    });
    const task = await h.task(grant, [], { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] });
    const secretTitle = "VAPCANARY-arg-secret-998877";

    await assert.rejects(
      h.agent.prepare({ task_id: task.id, action_id: "issues.create", arguments: { title: secretTitle, owner: "alice" } }),
      (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN",
    );

    // Agents cannot call operator activity or task resume endpoints
    await assert.rejects(h.agent.listActivity({ task_id: task.id }), (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN");
    await assert.rejects(h.agent.resumeTask(task.id), (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN");

    const rows = await h.operator.listActivity({ task_id: task.id });
    const denied = rows.find((r) => r.method === "plan.prepare" && r.result === "denied");
    assert.ok(denied, "denied prepare must be recorded");
    assert.match(denied.arguments_digest ?? "", /^hmac-sha256:[0-9a-f]{64}$/);
    assert.ok((denied.arguments_bytes ?? 0) > 0);
    assert.ok(!JSON.stringify(rows).includes(secretTitle), "raw argument value must never appear in activity rows");
  });
});

describe("repeated-denial detection, flagging, suspension and resume", () => {
  test("default mode flags repeated denials and exposes Prometheus metrics without suspending the task", async () => {
    const h = await startHarness({
      coordinator: { repeatedDenialsThreshold: 5, repeatedDenialsWindowMs: 600_000, onRepeatedDenials: "flag" },
    });
    harnesses.push(h);
    const grant = await h.grant({
      allowed_actions: ["issues.create"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 2,
      preauthorized_actions: ["issues.create"],
    });
    const task = await h.task(grant, [], { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] });

    for (let i = 0; i < 5; i++) {
      await assert.rejects(
        h.agent.observe({ task_id: task.id, resource_uri: `issue://forbidden-host/issues/${i}` }),
        (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN",
      );
    }

    const flagged = await h.operator.listActivity({ grant_id: grant.id, flagged: true });
    assert.equal(flagged.length, 1);
    assert.equal(flagged[0].method, "principal.denials_repeated");
    assert.equal(flagged[0].flagged, true);

    const t = await h.agent.getTask(task.id);
    assert.equal(t.suspended_at ?? null, null, "flag mode does not suspend the task");

    const metricsRes = await fetch(h.apiUrl + "/metrics", { headers: { authorization: "Bearer demo:demo-operator" } });
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /vap_activity_denials_total\{reason="target_out_of_scope"\} 5/);
    assert.match(metricsText, /vap_repeated_denials_flagged_total 1/);
  });

  test("suspend_task mode suspends the task on repeated denials until an operator resumes it", async () => {
    const h = await startHarness({
      coordinator: { repeatedDenialsThreshold: 5, repeatedDenialsWindowMs: 600_000, onRepeatedDenials: "suspend_task" },
    });
    harnesses.push(h);
    const grant = await h.grant({
      allowed_actions: ["issues.create"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 2,
      preauthorized_actions: ["issues.create"],
    });
    const task = await h.task(grant, [], { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] });

    for (let i = 0; i < 5; i++) {
      await assert.rejects(
        h.agent.observe({ task_id: task.id, resource_uri: `issue://forbidden-host/issues/${i}` }),
        (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN",
      );
    }

    const suspended = await h.agent.getTask(task.id);
    assert.ok(suspended.suspended_at, "task must be suspended after 5 denials");

    // Preparing a normally permitted plan is now refused with task_suspended
    await assert.rejects(
      h.agent.prepare({ task_id: task.id, action_id: "issues.create", arguments: { title: "blocked", owner: "alice" } }),
      (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN" && e.details.denial_reason === "task_suspended",
    );

    // Operator resumes the task
    const resumed = await h.operator.resumeTask(task.id, "reviewed with agent owner");
    assert.equal(resumed.suspended_at ?? null, null);

    // Agent can now prepare and execute again
    const plan = await h.agent.prepare({ task_id: task.id, action_id: "issues.create", arguments: { title: "resumed ok", owner: "alice" } });
    const { operation } = await h.agent.execute(plan.id, key("after-resume"));
    await h.drain();
    const done = await h.agent.getOperation(operation.id);
    assert.equal(done.execution_status, "completed");
  });
});
