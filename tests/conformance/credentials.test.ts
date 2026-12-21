import "../../scripts/cloud-guard.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { HttpCredentialResolver } from "@verified-action-protocol/api";
import {
  generateEphemeralSigningKey,
  verifySignedLineage,
  verifySignedReceipt,
  type SigningKey,
} from "@verified-action-protocol/credentials";
import { renderLineageHtml } from "@verified-action-protocol/sdk";
import { AGENT, AGENT2, key, ownerCheck, ROOT, startHarness, type Harness } from "../helpers/harness.ts";
import { assertValidProvJson } from "../helpers/prov-schema.ts";

describe("ADR 0009 conformance: two-deployment credential mint, delegation, execution, signed receipt/lineage and 0.1 compatibility", () => {
  let issuer: Harness;
  let receiver: Harness;
  let issuerKey: SigningKey;
  let receiverKey: SigningKey;
  let resolver: HttpCredentialResolver;

  before(async () => {
    issuerKey = generateEphemeralSigningKey();
    receiverKey = generateEphemeralSigningKey();
    resolver = new HttpCredentialResolver({ isolatedTestMode: true, maxStatusCacheMs: 0 });

    // Boot Issuer deployment first so we know its bound URL.
    let issuerRef: Harness | null = null;
    issuer = await startHarness({
      coordinator: {
        deploymentId: "issuer-dep",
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

    // Boot Receiver deployment trusting Issuer.
    let receiverRef: Harness | null = null;
    receiver = await startHarness({
      coordinator: {
        deploymentId: "receiver-dep",
        credentials: {
          get issuerUrl() {
            return receiverRef?.apiUrl ?? "http://127.0.0.1:1";
          },
          signingKey: receiverKey,
          trustedIssuers: [
            {
              issuer: issuer.apiUrl,
              cap: {
                max_risk_ceiling: 2,
                allowed_actions: ["issues.*"],
                allowed_targets: ["issue://issue-tracker/*"],
                max_items_per_operation: 10,
              },
            },
          ],
          resolver,
        },
      },
    });
    receiverRef = receiver;
  });

  after(async () => {
    await receiver.close();
    await issuer.close();
  });

  test("mint root credential on Issuer -> accept on Receiver -> execute & verify -> verify signed receipt & CLI", async () => {
    const localGrant = await issuer.grant({
      principal: AGENT.id,
      allowed_actions: ["issues.create", "issues.update_owner"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 2,
      preauthorized_actions: ["issues.create", "issues.update_owner"],
    });

    const minted = await issuer.operator.mintCredential(localGrant.id, {
      audience: receiver.apiUrl,
      expires_in_seconds: 1800,
      max_delegation_depth: 1,
    });
    assert.equal(minted.chain.length, 1);
    assert.equal(minted.subject, AGENT.id);
    assert.equal(minted.audience, receiver.apiUrl);

    const accepted = await receiver.agent.acceptCredential(minted.chain);
    assert.equal(accepted.chain_digest, minted.chain_digest);
    assert.equal(accepted.grant.source?.kind, "credential");
    assert.deepEqual(accepted.grant.source?.issuers, [issuer.apiUrl]);
    assert.deepEqual(accepted.grant.source?.jtis, [minted.jti]);

    const task = await receiver.agent.openTask({
      goal: "Create issue under cross-deployment grant credential",
      grant_id: accepted.grant.id,
      scope: { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] },
      required_checks: [ownerCheck("alice")],
    });
    const plan = await receiver.agent.prepare({
      task_id: task.id,
      action_id: "issues.create",
      arguments: { title: "Credentialed issue", owner: "alice" },
    });
    const { operation } = await receiver.agent.execute(plan.id, key("cred"));
    await receiver.drain();

    const op = await receiver.agent.getOperation(operation.id);
    assert.equal(op.outcome, "verified");

    // Fetch signed receipt and verify against Receiver's /.well-known/vap/jwks.json
    const receiverJwks = await receiver.agent.jwks();
    const signed = await receiver.agent.signedReceipt(operation.id);
    const vr = await verifySignedReceipt(signed, receiverJwks, { expectedIssuer: receiver.apiUrl });
    assert.equal(vr.receipt.operation_id, operation.id);
    assert.equal(vr.receipt.authority?.grant_id, accepted.grant.id);
    assert.equal(vr.receipt.authority?.plan_id, plan.id);
    assert.equal(vr.receipt.authority?.principal, AGENT.id);
    assert.deepEqual(vr.receipt.authority?.credential_chain, {
      issuers: [issuer.apiUrl],
      jtis: [minted.jti],
      digest: minted.chain_digest,
    });

    // Verify both CLI commands (`vap credential verify` and `vap receipt verify`)
    const tmp = mkdtempSync(path.join(tmpdir(), "vap-cli-cred-"));
    try {
      const chainFile = path.join(tmp, "chain.json");
      const receiptFile = path.join(tmp, "signed-receipt.json");
      writeFileSync(chainFile, JSON.stringify(minted.chain));
      writeFileSync(receiptFile, JSON.stringify(signed));
      const cli = path.join(ROOT, "packages/sdk/dist/cli.js");

      const { stdout: credOut } = await execFileAsync(
        process.execPath,
        [cli, "credential", "verify", "--chain", chainFile, "--jwks", `${issuer.apiUrl}/.well-known/vap/jwks.json`, "--audience", receiver.apiUrl, "--subject", AGENT.id],
        { encoding: "utf8" },
      );
      const credParsed = JSON.parse(credOut) as { valid: boolean; chain_digest: string };
      assert.equal(credParsed.valid, true);
      assert.equal(credParsed.chain_digest, minted.chain_digest);

      const { stdout: recOut } = await execFileAsync(
        process.execPath,
        [cli, "receipt", "verify", "--receipt", receiptFile, "--jwks", `${receiver.apiUrl}/.well-known/vap/jwks.json`, "--issuer", receiver.apiUrl],
        { encoding: "utf8" },
      );
      const recParsed = JSON.parse(recOut) as { valid: boolean; operation_id: string };
      assert.equal(recParsed.valid, true);
      assert.equal(recParsed.operation_id, operation.id);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("multi-hop delegation chain narrows scope and appears in PROV, Mermaid, signed lineage and offline HTML", async () => {
    const rootGrant = await issuer.grant({
      principal: AGENT.id,
      allowed_actions: ["issues.*"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 2,
      preauthorized_actions: ["issues.create", "issues.update_owner"],
    });

    const root = await issuer.operator.mintCredential(rootGrant.id, {
      audience: receiver.apiUrl,
      expires_in_seconds: 1800,
      max_delegation_depth: 2,
    });

    // demo-agent delegates a narrower credential to demo-agent-2
    const delegated = await issuer.agent.delegate({
      chain: root.chain,
      subject: AGENT2.id,
      audience: receiver.apiUrl,
      expires_in_seconds: 900,
      max_delegation_depth: 0,
      scope: {
        allowed_actions: ["issues.create"],
        preauthorized_actions: ["issues.create"],
        risk_ceiling: 2,
      },
    });
    assert.equal(delegated.chain.length, 2);

    // demo-agent-2 accepts the 2-hop chain on Receiver
    const accepted = await receiver.agent2.acceptCredential(delegated.chain);
    assert.equal(accepted.grant.source?.kind, "credential");
    assert.equal(accepted.grant.source?.links.length, 2);
    assert.deepEqual(accepted.grant.allowed_actions, ["issues.create"]);

    const task = await receiver.agent2.openTask({
      goal: "Delegated agent creates verified issue",
      grant_id: accepted.grant.id,
      scope: { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] },
      required_checks: [ownerCheck("bob")],
    });
    const plan = await receiver.agent2.prepare({
      task_id: task.id,
      action_id: "issues.create",
      arguments: { title: "Delegated issue", owner: "bob" },
    });
    const { operation } = await receiver.agent2.execute(plan.id, key("del"));
    await receiver.drain();
    const op = await receiver.agent2.getOperation(operation.id);
    assert.equal(op.outcome, "verified");

    // Export signed PROV lineage and verify signature + credential chain nodes/edges
    const provRes = await receiver.agent2.taskLineage(task.id, "prov", { signed: true });
    assert.ok(provRes.prov);
    assert.ok(provRes.signature);
    assertValidProvJson(provRes.prov);

    const receiverJwks = await receiver.agent2.jwks();
    const verifiedLineage = await verifySignedLineage(provRes.signature, receiverJwks, provRes.prov);
    assert.equal(verifiedLineage.header.typ, "vap-lineage+jwt");

    // Verify every credential link is represented as a vap:GrantCredential entity and actedOnBehalfOf hop
    const credEntities = Object.values(provRes.prov.entity ?? {}).filter((e) => e["prov:type"] === "vap:GrantCredential");
    assert.equal(credEntities.length, 2);
    assert.deepEqual(
      credEntities.map((e) => e["vap:jti"]).sort(),
      [root.jti, delegated.jti].sort(),
    );
    const behalf = Object.values(provRes.prov.actedOnBehalfOf ?? {});
    assert.ok(behalf.length >= 2, "must emit one actedOnBehalfOf per delegation link");
    assert.ok(behalf.some((r) => r["vap:jti"] === root.jti));
    assert.ok(behalf.some((r) => r["vap:jti"] === delegated.jti));

    // Export Mermaid and offline HTML and confirm credential chain and SIGNED badge appear
    const mmdRes = await receiver.agent2.taskLineage(task.id, "mermaid");
    assert.ok(mmdRes.mermaid?.includes("Credential hop 1"));
    assert.ok(mmdRes.mermaid?.includes("Credential hop 2"));
    assert.ok(mmdRes.mermaid?.includes(root.jti));
    assert.ok(mmdRes.mermaid?.includes(delegated.jti));

    const html = renderLineageHtml({
      taskId: task.id,
      generatedAt: provRes.generated_at,
      prov: provRes.prov,
      mermaid: mmdRes.mermaid!,
      summary: provRes.summary,
      signature: provRes.signature,
    });
    assert.ok(html.includes("SIGNED"));
    assert.ok(html.includes(root.jti));
    assert.ok(html.includes(delegated.jti));
  });

  test("protocol 0.1 clients continue working seamlessly against the 0.2 runtime", async () => {
    const g = await receiver.grant({ principal: AGENT.id });
    const headers = {
      authorization: "Bearer demo:demo-agent",
      "content-type": "application/json",
      accept: "application/json",
    };

    const taskRes = await fetch(`${receiver.apiUrl}/v1/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocol_version: "0.1",
        goal: "Protocol 0.1 compatibility task",
        grant_id: g.id,
        scope: { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] },
        required_checks: [ownerCheck("carol")],
      }),
    });
    assert.equal(taskRes.status, 201);
    const task = (await taskRes.json()) as { id: string };

    const planRes = await fetch(`${receiver.apiUrl}/v1/plans`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocol_version: "0.1",
        task_id: task.id,
        action_id: "issues.create",
        arguments: { title: "Compat 0.1 issue", owner: "carol" },
      }),
    });
    assert.equal(planRes.status, 201);
    const plan = (await planRes.json()) as { id: string };

    const opRes = await fetch(`${receiver.apiUrl}/v1/operations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocol_version: "0.1",
        plan_id: plan.id,
        request_key: key("v01"),
      }),
    });
    assert.equal(opRes.status, 202);
    const op = (await opRes.json()) as { id: string };
    await receiver.drain();

    const recRes = await fetch(`${receiver.apiUrl}/v1/operations/${op.id}/receipt`, { headers });
    assert.equal(recRes.status, 200);
    const receipt = (await recRes.json()) as { outcome: string; authority?: { grant_id: string } };
    assert.equal(receipt.outcome, "verified");
    assert.equal(receipt.authority?.grant_id, g.id);
  });
});
