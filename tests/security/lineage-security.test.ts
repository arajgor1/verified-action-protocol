// Security tests for ADR 0010 task lineage export: cross-principal refusal and
// confidentiality (no raw argument values or secret canaries in PROV, Mermaid or HTML).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { VapError } from "@verified-action-protocol/protocol";
import { renderLineageHtml } from "@verified-action-protocol/sdk";
import { key, ownerCheck, startHarness } from "../helpers/harness.ts";
import type { Harness } from "../helpers/harness.ts";

let h: Harness;

before(async () => {
  h = await startHarness();
});

after(async () => {
  await h?.close();
});

describe("task lineage security", () => {
  test("another principal cannot read a task's lineage (NOT_FOUND) and exports contain no raw arguments or secrets", async () => {
    const grant = await h.grant();
    const argCanary = "LINEAGE-ARG-CANARY-7f9a2c4e";
    const secretCanary = ["sk", "ant", "lineagecanary0123456789abcdef0123456789"].join("-");

    const task = await h.task(grant, [ownerCheck("alice")]);
    const plan = await h.agent.prepare({
      task_id: task.id,
      action_id: "issues.create",
      arguments: { title: `Issue ${argCanary} ${secretCanary}`, owner: "alice" },
    });
    const { operation: op } = await h.agent.execute(plan.id, key("lin-sec"));
    await h.drain();
    assert.equal((await h.agent.getOperation(op.id)).outcome, "verified");

    // Another principal is refused with NOT_FOUND (not FORBIDDEN, preventing ID enumeration)
    await assert.rejects(
      h.agent2.taskLineage(task.id, "prov"),
      (e: unknown) => e instanceof VapError && e.code === "NOT_FOUND",
    );
    await assert.rejects(
      h.agent2.taskLineage(task.id, "mermaid"),
      (e: unknown) => e instanceof VapError && e.code === "NOT_FOUND",
    );

    // Export as owner and verify neither raw argument value nor secret canary nor agent2's probe appears
    const provRes = await h.agent.taskLineage(task.id, "prov");
    const mmdRes = await h.agent.taskLineage(task.id, "mermaid");
    const html = renderLineageHtml({
      taskId: task.id,
      generatedAt: provRes.generated_at,
      prov: provRes.prov!,
      mermaid: mmdRes.mermaid!,
      summary: provRes.summary,
    });

    for (const [label, text] of [
      ["PROV-JSON", JSON.stringify(provRes)],
      ["Mermaid", JSON.stringify(mmdRes)],
      ["HTML", html],
    ]) {
      assert.ok(!text.includes(argCanary), `${label} must not contain raw argument values`);
      assert.ok(!text.includes(secretCanary), `${label} must not contain secret values`);
      assert.ok(!text.includes("demo-agent-2"), `${label} for task owner must not reveal another principal's probe`);
    }

    // Operator activity DOES record agent2's denied probe with principal_mismatch
    const opRows = await h.operator.listActivity({ task_id: task.id, principal: "demo-agent-2", limit: 20 });
    assert.ok(opRows.some((r) => r.method === "task.lineage" && r.result === "denied" && r.denial_reason === "principal_mismatch"));
  });
});
