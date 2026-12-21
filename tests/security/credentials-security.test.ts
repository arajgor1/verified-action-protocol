import "../../scripts/cloud-guard.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { HttpCredentialResolver } from "@verified-action-protocol/api";
import { generateEphemeralSigningKey, type SigningKey } from "@verified-action-protocol/credentials";
import type { Principal } from "@verified-action-protocol/core";
import { PROTOCOL_VERSION, VapError } from "@verified-action-protocol/protocol";
import { renderLineageHtml } from "@verified-action-protocol/sdk";
import { AGENT, key, OPERATOR, ownerCheck, startHarness, type Harness } from "../helpers/harness.ts";

describe("ADR 0009 security: trust-cap clamping, replay resistance, signature stripping and confidentiality", () => {
  let issuer: Harness;
  let receiverB: Harness;
  let receiverC: Harness;
  let issuerKey: SigningKey;
  let receiverBKey: SigningKey;
  let receiverCKey: SigningKey;
  const issuerLogs: string[] = [];
  const receiverBLogs: string[] = [];

  before(async () => {
    issuerKey = generateEphemeralSigningKey();
    receiverBKey = generateEphemeralSigningKey();
    receiverCKey = generateEphemeralSigningKey();
    const resolver = new HttpCredentialResolver({ isolatedTestMode: true, maxStatusCacheMs: 0 });

    let issuerRef: Harness | null = null;
    issuer = await startHarness({
      logSink: (l) => issuerLogs.push(l),
      coordinator: {
        deploymentId: "sec-issuer",
        credentials: {
          get issuerUrl() {
            return issuerRef?.apiUrl ?? "http://127.0.0.1:1";
          },
          signingKey: issuerKey,
          resolver,
        },
      },
    });
    issuerRef = issuer;

    // Receiver B caps Issuer at risk_ceiling=1 and only issues.create
    let recBRef: Harness | null = null;
    receiverB = await startHarness({
      logSink: (l) => receiverBLogs.push(l),
      coordinator: {
        deploymentId: "sec-receiver-b",
        credentials: {
          get issuerUrl() {
            return recBRef?.apiUrl ?? "http://127.0.0.1:1";
          },
          signingKey: receiverBKey,
          trustedIssuers: [
            {
              issuer: issuer.apiUrl,
              cap: {
                max_risk_ceiling: 1,
                allowed_actions: ["issues.update_owner"],
                allowed_targets: ["issue://issue-tracker/*"],
                max_items_per_operation: 2,
              },
            },
          ],
          resolver,
        },
      },
    });
    recBRef = receiverB;

    // Receiver C also trusts Issuer, used to verify audience replay rejection
    let recCRef: Harness | null = null;
    receiverC = await startHarness({
      coordinator: {
        deploymentId: "sec-receiver-c",
        credentials: {
          get issuerUrl() {
            return recCRef?.apiUrl ?? "http://127.0.0.1:1";
          },
          signingKey: receiverCKey,
          trustedIssuers: [
            {
              issuer: issuer.apiUrl,
              cap: {
                max_risk_ceiling: 3,
                allowed_actions: ["*"],
                allowed_targets: ["issue://issue-tracker/*"],
              },
            },
          ],
          resolver,
        },
      },
    });
    recCRef = receiverC;
  });

  after(async () => {
    await receiverC.close();
    await receiverB.close();
    await issuer.close();
  });

  test("scope above receiver trust cap is clamped; disjoint scope is refused", async () => {
    // Broad grant on Issuer (risk 3, issues.* + cli.*)
    const broad = await issuer.grant({
      principal: AGENT.id,
      allowed_actions: ["issues.*", "cli.*"],
      allowed_targets: ["issue://issue-tracker/*", "workspace://*"],
      risk_ceiling: 3,
      preauthorized_actions: ["issues.create", "issues.update_owner"],
    });
    const minted = await issuer.operator.mintCredential(broad.id, { audience: receiverB.apiUrl });
    const accepted = await receiverB.agent.acceptCredential(minted.chain);

    // Clamped strictly to Receiver B's trust cap
    assert.equal(accepted.grant.risk_ceiling, 1);
    assert.deepEqual(accepted.grant.allowed_actions, ["issues.update_owner"]);
    assert.deepEqual(accepted.grant.allowed_targets, ["issue://issue-tracker/*"]);
    assert.equal(accepted.grant.limits.max_items_per_operation, 2);

    // Disjoint scope (only cli.*) is refused entirely
    const disjoint = await issuer.grant({
      principal: AGENT.id,
      allowed_actions: ["cli.*"],
      allowed_targets: ["workspace://*"],
      risk_ceiling: 1,
      preauthorized_actions: [],
    });
    const mintedDisjoint = await issuer.operator.mintCredential(disjoint.id, { audience: receiverB.apiUrl });
    await assert.rejects(
      () => receiverB.agent.acceptCredential(mintedDisjoint.chain),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );
  });

  test("replay to wrong audience, replay by wrong subject, and signature stripping are rejected", async () => {
    const g = await issuer.grant({
      principal: AGENT.id,
      allowed_actions: ["issues.update_owner"],
      preauthorized_actions: ["issues.update_owner"],
      risk_ceiling: 1,
    });
    const minted = await issuer.operator.mintCredential(g.id, { audience: receiverB.apiUrl });

    // Wrong audience (presenting Receiver B's credential to Receiver C)
    await assert.rejects(
      () => receiverC.agent.acceptCredential(minted.chain),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // Wrong subject (demo-agent-2 presenting demo-agent's credential)
    await assert.rejects(
      () => receiverB.agent2.acceptCredential(minted.chain),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // Signature stripping (alg=none + empty/dummy sig)
    const [, paySeg] = minted.credential.split(".");
    const noneHdr = Buffer.from(JSON.stringify({ alg: "none", typ: "vap-grant+jwt", kid: issuerKey.kid }), "utf8").toString("base64url");
    const stripped = `${noneHdr}.${paySeg}.AAAA`;
    await assert.rejects(
      () => receiverB.agent.acceptCredential([stripped]),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );
  });

  test("a principal without the agent role can neither accept nor delegate a credential", async () => {
    const viewer: Principal = { id: "demo-viewer", roles: ["viewer"], authMethod: "demo" };
    const g = await issuer.grant({
      principal: viewer.id,
      allowed_actions: ["issues.update_owner"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 1,
      preauthorized_actions: [],
    });
    const minted = await issuer.operator.mintCredential(g.id, { audience: receiverB.apiUrl, max_delegation_depth: 1 });
    const forbidden = (e: unknown) => e instanceof VapError && e.code === "FORBIDDEN";

    await assert.rejects(() => receiverB.coordinator.acceptCredential(viewer, { protocol_version: PROTOCOL_VERSION, chain: minted.chain }), forbidden);
    await assert.rejects(
      () =>
        issuer.coordinator.delegateCredential(viewer, {
          protocol_version: PROTOCOL_VERSION,
          chain: minted.chain,
          subject: AGENT.id,
          audience: receiverB.apiUrl,
          max_delegation_depth: 0,
        }),
      forbidden,
    );

    const grants = await receiverB.coordinator.listGrants(OPERATOR);
    assert.ok(!grants.some((gr) => gr.principal === viewer.id), "no grant may be created for a principal without the agent role");
    const denied = await receiverB.coordinator.listActivity(OPERATOR, { principal: viewer.id, result: "denied" });
    assert.ok(denied.some((r) => r.method === "credential.accept"), "the refused accept is recorded as a denial");
  });

  test("raw JWS credentials never appear in logs, activity, grants, events, evidence or lineage exports", async () => {
    const g = await issuer.grant({
      principal: AGENT.id,
      allowed_actions: ["issues.update_owner"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 1,
      preauthorized_actions: ["issues.update_owner"],
    });
    const minted = await issuer.operator.mintCredential(g.id, { audience: receiverB.apiUrl });
    const rawJws = minted.credential;
    const rawSig = rawJws.split(".")[2];

    const accepted = await receiverB.agent.acceptCredential(minted.chain);
    const issue = await receiverB.seedIssue("alice", "Confidentiality test");
    const task = await receiverB.agent.openTask({
      goal: "Update owner under credential without leaking JWS",
      grant_id: accepted.grant.id,
      scope: { actions: ["issues.update_owner"], resources: ["issue://issue-tracker/*"] },
      required_checks: [ownerCheck("dana", `issue://issue-tracker/issues/${issue.id}`)],
    });
    const plan = await receiverB.agent.prepare({
      task_id: task.id,
      action_id: "issues.update_owner",
      arguments: { issue_id: issue.id, owner: "dana" },
    });
    const { operation } = await receiverB.agent.execute(plan.id, key("conf"));
    await receiverB.drain();

    const activityIssuer = await issuer.operator.listActivity({ limit: 200 });
    const activityRec = await receiverB.operator.listActivity({ limit: 200 });
    const grantsRec = await receiverB.agent.listGrants();
    const eventsRec = await receiverB.agent.events(operation.id);
    const evidenceRec = await receiverB.agent.evidence(operation.id);
    const provRes = await receiverB.agent.taskLineage(task.id, "prov");
    const mmdRes = await receiverB.agent.taskLineage(task.id, "mermaid");
    const html = renderLineageHtml({
      taskId: task.id,
      generatedAt: provRes.generated_at,
      prov: provRes.prov!,
      mermaid: mmdRes.mermaid!,
      summary: provRes.summary,
    });

    const surfaces = [
      ["issuer logs", issuerLogs.join("\n")],
      ["receiver logs", receiverBLogs.join("\n")],
      ["issuer activity", JSON.stringify(activityIssuer)],
      ["receiver activity", JSON.stringify(activityRec)],
      ["receiver grants", JSON.stringify(grantsRec)],
      ["receiver events", JSON.stringify(eventsRec)],
      ["receiver evidence", JSON.stringify(evidenceRec)],
      ["PROV lineage", JSON.stringify(provRes)],
      ["Mermaid lineage", mmdRes.mermaid ?? ""],
      ["HTML lineage", html],
    ] as const;

    for (const [label, blob] of surfaces) {
      assert.ok(!blob.includes(rawJws), `${label} must never contain raw JWS credential`);
      assert.ok(!blob.includes(rawSig), `${label} must never contain raw JWS signature segment`);
    }
  });
});
