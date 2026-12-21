// Conformance tests for ADR 0010 task lineage export: lost-reply and partial-batch
// tasks export complete PROV-JSON (schema-validated), Mermaid and offline HTML via CLI.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { renderLineageHtml } from "@verified-action-protocol/sdk";
import { key, ownerCheck, ROOT, startHarness } from "../helpers/harness.ts";
import type { Harness } from "../helpers/harness.ts";
import { assertValidProvJson } from "../helpers/prov-schema.ts";

let h: Harness;

before(async () => {
  h = await startHarness({
    mutateConfig: (cfg) => {
      const http = cfg.http![0];
      http.actions.find((a) => a.id === "issues.create")!.cost = { unit: "USD", per_call: 0.1, per_item: 0.05 };
      http.actions.find((a) => a.id === "issues.batch_create")!.cost = { unit: "USD", per_call: 0.05, per_item: 0.1 };
      http.actions.find((a) => a.id === "issues.close")!.cost = { unit: "USD", per_call: 0.02, per_item: 0 };
    },
  });
});

after(async () => {
  await h?.close();
});

function runCli(args: string[], env: Record<string, string>): Promise<string> {
  const cli = path.join(ROOT, "packages/sdk/dist/cli.js");
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, ...args], { env: { ...process.env, ...env }, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`cli failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

describe("ADR 0010 task lineage export", () => {
  test("lost-reply task exports valid PROV-JSON, Mermaid, and offline HTML via vap lineage export CLI", async () => {
    const grant = await h.grant({
      limits: { max_operations: 10, max_items_per_operation: 10, max_concurrent_operations: 2, max_cost: { unit: "USD", amount: 1.0 } },
    });
    const task = await h.task(grant, [ownerCheck("carol")], { actions: ["issues.*"], resources: ["issue://issue-tracker/*"] });

    // Record one denied request under this task too so lineage shows both accepted and denied paths
    await assert.rejects(h.agent.observe({ task_id: task.id, resource_uri: "issue://other-tracker/issues/1" }));

    // Lost-reply flow (exact quickstart scenario 2)
    const plan = await h.agent.prepare({ task_id: task.id, action_id: "issues.create", arguments: { title: "Payment webhook retries", owner: "carol" } });
    await h.fault("lost_reply", { count: 1 });
    const { operation: op } = await h.agent.execute(plan.id, key("lineage-lost"));
    await h.coordinator.dispatch(op.id, "test-worker");
    const unk = await h.agent.getOperation(op.id);
    assert.equal(unk.outcome, "unknown");

    await h.fault("clear");
    const rec = await h.agent.reconcile(op.id);
    assert.equal(rec.resolution, "found_applied");
    await h.drain();
    const verified = await h.agent.getOperation(op.id);
    assert.equal(verified.outcome, "verified");

    // 1. Export PROV via SDK
    const provRes = await h.agent.taskLineage(task.id, "prov");
    assert.equal(provRes.format, "prov");
    assert.ok(provRes.prov);
    assertValidProvJson(provRes.prov);
    assert.equal(provRes.summary.verified_complete, true);
    assert.equal(provRes.summary.operations.verified, 1);
    assert.equal(provRes.summary.denials.total, 1);
    assert.equal(provRes.summary.denials.by_reason.target_out_of_scope, 1);
    assert.deepEqual(provRes.summary.cost, { unit: "USD", cap: 1, reserved: 0, spent: 0.15 });

    const actTypes = Object.values(provRes.prov.activity ?? {}).map((a) => a["prov:type"]);
    assert.ok(actTypes.includes("vap:PlanPrepare"));
    assert.ok(actTypes.includes("vap:DecisionGate"));
    assert.ok(actTypes.includes("vap:Dispatch"));
    assert.ok(actTypes.includes("vap:Reconciliation"));
    assert.ok(actTypes.includes("vap:Verification"));
    assert.ok(actTypes.includes("vap:DeniedRequest"));

    // 2. Export Mermaid via SDK (also verify operator can read it)
    const mmdRes = await h.operator.taskLineage(task.id, "mermaid");
    assert.equal(mmdRes.format, "mermaid");
    assert.ok(mmdRes.mermaid?.includes('subgraph authority["1. Authority"]'));
    assert.ok(mmdRes.mermaid?.includes("Reconcile: found_applied"));
    assert.ok(mmdRes.mermaid?.includes("VERIFIED COMPLETE"));
    assert.ok(mmdRes.mermaid?.includes('subgraph denied["Denied Requests"]'));

    // 3. Export offline HTML via vap lineage export CLI
    const tmp = mkdtempSync(path.join(tmpdir(), "vap-lineage-cli-"));
    try {
      const htmlPath = path.join(tmp, "lost-reply.html");
      const provPath = path.join(tmp, "lost-reply.prov.json");
      await runCli(["lineage", "export", "--task", task.id, "--html", htmlPath, "--format", "prov", "--out", provPath], {
        VAP_URL: h.apiUrl,
        VAP_TOKEN_SOURCE: "demo:demo-agent",
      });
      assert.ok(existsSync(htmlPath), "CLI must write offline HTML file");
      assert.ok(existsSync(provPath), "CLI must write PROV-JSON file");
      const html = readFileSync(htmlPath, "utf8");
      assert.ok(html.startsWith("<!doctype html>"));
      assert.ok(html.includes(task.id));
      assert.ok(html.includes("default-src 'none'"));
      assert.ok(!/<script[^>]+src=/i.test(html));
      const parsedProv = JSON.parse(readFileSync(provPath, "utf8"));
      assertValidProvJson(parsedProv);
      const reportDir = process.env.VAP_REPORT_DIR;
      if (reportDir) {
        mkdirSync(reportDir, { recursive: true });
        writeFileSync(path.join(reportDir, "lost-reply-lineage.prov.json"), readFileSync(provPath, "utf8"), "utf8");
        writeFileSync(path.join(reportDir, "lost-reply-lineage.html"), html, "utf8");
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("partial-batch task with compensation exports complete lineage including recovery link", async () => {
    const grant = await h.grant();
    const task = await h.task(
      grant,
      [{ ...ownerCheck("dave", "{effect.resource_uri}"), scope: "each_effect" }],
      { actions: ["issues.*"], resources: ["issue://issue-tracker/*"] },
    );
    const plan = await h.agent.prepare({
      task_id: task.id,
      action_id: "issues.batch_create",
      arguments: { items: [1, 2, 3, 4].map((i) => ({ title: `Batch item ${i}`, owner: "dave" })) },
    });
    await h.fault("partial_batch", { count: 1, fail_after: 2 });
    const { operation: orig } = await h.agent.execute(plan.id, key("lineage-batch"));
    await h.drain();
    await h.fault("clear");
    const afterBatch = await h.agent.getOperation(orig.id);
    assert.equal(afterBatch.execution_status, "partial");

    const comp = await h.agent.recover(orig.id, "compensate", key("lineage-comp"));
    assert.ok(comp.recovery_operation);
    await h.drain();

    const provRes = await h.agent.taskLineage(task.id, "prov");
    assert.ok(provRes.prov);
    assertValidProvJson(provRes.prov);
    assert.equal(provRes.summary.operations.total, 2);

    // Verify recovery derivation links exist in PROV
    const recoveryLinks = Object.values(provRes.prov.wasDerivedFrom ?? {}).filter(
      (r) => r["vap:relation"] === "recovery_of" || r["vap:relation"] === "recovery_plan_of",
    );
    assert.ok(recoveryLinks.length >= 2, `expected recovery links in PROV, got ${JSON.stringify(recoveryLinks)}`);

    // Verify per-item effects and evidence are present
    const effects = Object.values(provRes.prov.entity ?? {}).filter((e) => e["prov:type"] === "vap:Effect");
    assert.ok(effects.length >= 4, "batch effects must appear in PROV");

    // Verify Mermaid shows recovery cross-link
    const mmdRes = await h.agent.taskLineage(task.id, "mermaid");
    assert.ok(mmdRes.mermaid?.includes("-.->|recovers|"), "Mermaid must link original receipt to recovery plan");
    assert.ok(mmdRes.mermaid?.includes("Recovery issues.close"), "Mermaid must include compensation operation");

    // Verify SDK HTML renderer produces clean offline HTML for the partial-batch task
    const html = renderLineageHtml({
      taskId: task.id,
      generatedAt: provRes.generated_at,
      prov: provRes.prov,
      mermaid: mmdRes.mermaid!,
      summary: provRes.summary,
    });
    assert.ok(html.includes(orig.id));
    assert.ok(html.includes(comp.recovery_operation.id));
  });
});
