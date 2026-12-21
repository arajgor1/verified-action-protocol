import "../../scripts/cloud-guard.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { HttpCredentialResolver } from "@verified-action-protocol/api";
import { generateEphemeralSigningKey, type PublicJwk, type SigningKey } from "@verified-action-protocol/credentials";
import { VapError } from "@verified-action-protocol/protocol";
import { AGENT, AGENT2, key, OPERATOR, ownerCheck, sleep, startHarness, type Harness } from "../helpers/harness.ts";

describe("ADR 0009 fault tests: revocation and unreachable status list fail closed", () => {
  let issuer: Harness;
  let receiver: Harness;
  let issuerKey: SigningKey;
  let issuerRetired: PublicJwk[] = [];
  let receiverKey: SigningKey;
  let resolver: HttpCredentialResolver;
  let failStatus = false;

  before(async () => {
    issuerKey = generateEphemeralSigningKey();
    receiverKey = generateEphemeralSigningKey();
    const baseResolver = new HttpCredentialResolver({ isolatedTestMode: true, maxStatusCacheMs: 0 });
    resolver = {
      clearCache: () => baseResolver.clearCache(),
      fetchJwks: (iss, url, kid) => baseResolver.fetchJwks(iss, url, kid),
      fetchStatusList: async (iss, url) => {
        if (failStatus) throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", "simulated issuer status outage");
        return baseResolver.fetchStatusList(iss, url);
      },
    } as HttpCredentialResolver;

    let issuerRef: Harness | null = null;
    issuer = await startHarness({
      coordinator: {
        deploymentId: "issuer-fault",
        credentials: {
          get issuerUrl() {
            return issuerRef?.apiUrl ?? "http://127.0.0.1:1";
          },
          // Getters so the last test can rotate the issuer's key while it runs.
          get signingKey() {
            return issuerKey;
          },
          get retiredPublicKeys() {
            return issuerRetired;
          },
          resolver,
        },
      },
    });
    issuerRef = issuer;

    let receiverRef: Harness | null = null;
    receiver = await startHarness({
      mutateConfig: (cfg) => {
        const http = cfg.http![0];
        const createAction = http.actions.find((a) => a.id === "issues.create")!;
        createAction.cost = { unit: "usd", per_call: 1, per_item: 0 };
      },
      coordinator: {
        deploymentId: "receiver-fault",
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

  test("revocation before acceptance rejects POST /v1/credentials/accept with CREDENTIAL_REVOKED", async () => {
    failStatus = false;
    const g = await issuer.grant({ principal: AGENT.id });
    const minted = await issuer.operator.mintCredential(g.id, { audience: receiver.apiUrl });

    // Revoke the local grant on Issuer (which automatically revokes minted credentials on /.well-known/vap/status)
    await issuer.operator.revokeGrant(g.id);

    await assert.rejects(
      () => receiver.agent.acceptCredential(minted.chain),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_REVOKED" && e.httpStatus === 403,
    );
  });

  test("revocation between acceptance and dispatch denies dispatch before destination submission", async () => {
    failStatus = false;
    const g = await issuer.grant({
      principal: AGENT.id,
      allowed_actions: ["issues.create"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 2,
      preauthorized_actions: ["issues.create"],
      limits: { max_operations: null, max_items_per_operation: null, max_concurrent_operations: null, max_cost: { unit: "usd", amount: 5 } },
    });
    const minted = await issuer.operator.mintCredential(g.id, { audience: receiver.apiUrl });
    const accepted = await receiver.agent.acceptCredential(minted.chain);

    const task = await receiver.agent.openTask({
      goal: "Revoke between submit and dispatch",
      grant_id: accepted.grant.id,
      scope: { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] },
      required_checks: [ownerCheck("alice")],
    });
    const plan = await receiver.agent.prepare({
      task_id: task.id,
      action_id: "issues.create",
      arguments: { title: "Should never be created", owner: "alice" },
    });
    const { operation } = await receiver.agent.execute(plan.id, key("rev-disp"));
    assert.equal(operation.execution_status, "queued");

    // Revoke the credential on Issuer BEFORE draining the worker outbox
    await issuer.operator.revokeGrant(g.id);

    // Count writes before dispatch
    const before = (await receiver.control("/stats")) as { writes: number };
    await receiver.drain();
    const after = (await receiver.control("/stats")) as { writes: number };

    assert.equal(after.writes, before.writes, "revoked credential must never call destination");
    const op = await receiver.agent.getOperation(operation.id);
    assert.equal(op.execution_status, "failed");
    assert.equal(op.error?.code, "CREDENTIAL_REVOKED");
    if (op.cost) {
      assert.equal(op.cost.settled, true);
      assert.equal(op.cost.actual, 0);
    }
  });

  test("revoked middle link in a multi-hop chain invalidates the entire chain", async () => {
    failStatus = false;
    const g = await issuer.grant({ principal: AGENT.id, risk_ceiling: 2 });
    const hop1 = await issuer.operator.mintCredential(g.id, { audience: receiver.apiUrl, max_delegation_depth: 2 });
    const hop2 = await issuer.agent.delegate({
      chain: hop1.chain,
      subject: AGENT2.id,
      audience: receiver.apiUrl,
      max_delegation_depth: 1,
    });
    const hop3 = await issuer.agent2.delegate({
      chain: hop2.chain,
      subject: AGENT.id,
      audience: receiver.apiUrl,
      max_delegation_depth: 0,
    });

    // Revoke middle link (hop2) directly on Issuer
    const revoked = await issuer.coordinator.revokeIssuedCredential(OPERATOR, hop2.jti);
    assert.equal(revoked, true);

    await assert.rejects(
      () => receiver.agent.acceptCredential(hop3.chain),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_REVOKED",
    );
  });

  test("unreachable status list fails closed at accept and defers dispatch until the list is reachable again", async () => {
    failStatus = false;
    const g = await issuer.grant({
      principal: AGENT.id,
      allowed_actions: ["issues.create"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 2,
      preauthorized_actions: ["issues.create"],
    });
    const minted = await issuer.operator.mintCredential(g.id, { audience: receiver.apiUrl });

    // Outage during accept -> fails closed with 503 CREDENTIAL_STATUS_UNAVAILABLE
    failStatus = true;
    await assert.rejects(
      () => receiver.agent.acceptCredential(minted.chain),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_STATUS_UNAVAILABLE" && e.httpStatus === 503,
    );

    // Restore status, accept & queue an operation, then drop status before dispatch
    failStatus = false;
    const accepted = await receiver.agent.acceptCredential(minted.chain);
    const task = await receiver.agent.openTask({
      goal: "Status outage before dispatch",
      grant_id: accepted.grant.id,
      scope: { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] },
      required_checks: [ownerCheck("alice")],
    });
    const plan = await receiver.agent.prepare({
      task_id: task.id,
      action_id: "issues.create",
      arguments: { title: "Blocked by status outage", owner: "alice" },
    });
    const { operation } = await receiver.agent.execute(plan.id, key("outage"));

    failStatus = true;
    const before = (await receiver.control("/stats")) as { writes: number };
    await receiver.drain();
    const after = (await receiver.control("/stats")) as { writes: number };
    assert.equal(after.writes, before.writes, "status outage must fail closed before destination call");

    let op = await receiver.agent.getOperation(operation.id);
    assert.equal(op.execution_status, "queued", "an unreachable status list defers dispatch; it is not a revocation");

    // The list is reachable again: the deferred dispatch is retried and writes exactly once.
    failStatus = false;
    await sleep(2_500);
    await receiver.drain();
    op = await receiver.agent.getOperation(operation.id);
    assert.equal(op.execution_status, "completed");
    const final = (await receiver.control("/stats")) as { writes: number };
    assert.equal(final.writes, before.writes + 1, "the deferred operation reaches the destination once");
  });

  test("after the issuer rotates its key, dispatch fetches the new key instead of failing on a cached JWKS", async () => {
    failStatus = false;
    const g = await issuer.grant({
      principal: AGENT.id,
      allowed_actions: ["issues.create"],
      allowed_targets: ["issue://issue-tracker/*"],
      risk_ceiling: 2,
      preauthorized_actions: ["issues.create"],
    });
    const minted = await issuer.operator.mintCredential(g.id, { audience: receiver.apiUrl });
    const accepted = await receiver.agent.acceptCredential(minted.chain);
    const task = await receiver.agent.openTask({
      goal: "Issuer key rotation before dispatch",
      grant_id: accepted.grant.id,
      scope: { actions: ["issues.create"], resources: ["issue://issue-tracker/*"] },
      required_checks: [ownerCheck("alice")],
    });
    const plan = await receiver.agent.prepare({
      task_id: task.id,
      action_id: "issues.create",
      arguments: { title: "Created after key rotation", owner: "alice" },
    });
    const { operation } = await receiver.agent.execute(plan.id, key("rotate"));

    // Rotate: new status lists are signed with a key the receiver's cached JWKS does not have.
    // The old key stays published as retired, so the already-issued credential remains valid.
    issuerRetired = [issuerKey.publicJwk];
    issuerKey = generateEphemeralSigningKey();
    await sleep(5_200); // past the resolver's 5 s guard against refetching for an unknown kid

    const before = (await receiver.control("/stats")) as { writes: number };
    await receiver.drain();
    const op = await receiver.agent.getOperation(operation.id);
    assert.equal(op.execution_status, "completed", `dispatch must verify the rotated status list (got ${op.execution_status} ${op.error?.code ?? ""})`);
    const after = (await receiver.control("/stats")) as { writes: number };
    assert.equal(after.writes, before.writes + 1);
  });
});
