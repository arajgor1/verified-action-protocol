// The public revocation status list is reused for a few seconds, but a revocation shows at once.
import "../../scripts/cloud-guard.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { decodeJwsParts, generateEphemeralSigningKey } from "@verified-action-protocol/credentials";
import { AGENT, OPERATOR, startHarness, type Harness } from "../helpers/harness.ts";

describe("signed status list cache", () => {
  let now = Date.now();
  let h: Harness;

  before(async () => {
    h = await startHarness({
      coordinator: {
        deploymentId: "status-cache",
        clock: () => now,
        credentials: { issuerUrl: "http://issuer.test", signingKey: generateEphemeralSigningKey() },
      },
    });
  });

  after(async () => {
    await h?.close();
  });

  const payload = (jws: string) => decodeJwsParts(jws).payload as { iat: number; revoked: { jti: string }[] };

  test("reuses the list within the cache age, rebuilds after a revocation and after the cache age", async () => {
    const g = await h.grant({ principal: AGENT.id });
    const minted = await h.operator.mintCredential(g.id, { audience: "http://receiver.test" });

    const first = await h.coordinator.signedStatusList();
    now += 2_000;
    assert.equal(await h.coordinator.signedStatusList(), first, "served from the cache within 5 s");

    assert.equal(await h.coordinator.revokeIssuedCredential(OPERATOR, minted.jti), true);
    const afterRevoke = await h.coordinator.signedStatusList();
    assert.ok(payload(afterRevoke).revoked.some((r) => r.jti === minted.jti), "a revocation is published at once");

    const concurrent = await Promise.all(Array.from({ length: 5 }, () => h.coordinator.signedStatusList()));
    assert.ok(concurrent.every((j) => j === afterRevoke), "concurrent requests share one list");

    now += 6_000;
    const rebuilt = await h.coordinator.signedStatusList();
    assert.ok(payload(rebuilt).iat > payload(afterRevoke).iat, "rebuilt once the cache age has passed");
    assert.ok(payload(rebuilt).revoked.some((r) => r.jti === minted.jti));
  });
});
