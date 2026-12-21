import "../../scripts/cloud-guard.ts";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildJwks,
  checkScopeNarrows,
  computeChainDigest,
  generateEphemeralSigningKey,
  intersectActionPatterns,
  intersectResourcePatterns,
  intersectWithTrustCap,
  jwkThumbprint,
  jwsDigest,
  loadSigningKey,
  mintGrantCredential,
  signJws,
  signLineage,
  signReceipt,
  signStatusList,
  verifyCredentialChain,
  verifyJws,
  verifySignedLineage,
  verifySignedReceipt,
  verifyStatusList,
  type JwksDocument,
  type SigningKey,
  type TrustCap,
  type TrustedIssuerConfig,
} from "@verified-action-protocol/credentials";
import { VapError } from "@verified-action-protocol/protocol";
import type { CredentialScope, GrantCredentialClaims, ProvDocument, Receipt } from "@verified-action-protocol/protocol";

const ISSUER_A = "https://issuer-a.vap.example";
const ISSUER_B = "https://issuer-b.vap.example";
const RECEIVER = "https://receiver.vap.example";

function baseScope(over: Partial<CredentialScope> = {}): CredentialScope {
  return {
    allowed_actions: ["issues.*"],
    allowed_targets: ["issue://proj-a/*"],
    risk_ceiling: 2,
    preauthorized_actions: ["issues.create"],
    max_items_per_operation: 10,
    max_cost: { unit: "usd", amount: 5 },
    ...over,
  };
}

function makeClaims(over: Partial<Omit<GrantCredentialClaims, "vap">> & { vap?: Partial<GrantCredentialClaims["vap"]> } = {}): GrantCredentialClaims {
  const now = Math.floor(Date.now() / 1000);
  const { vap: vapOver, ...rest } = over;
  return {
    iss: ISSUER_A,
    sub: "agent-1",
    aud: RECEIVER,
    iat: now - 5,
    nbf: now - 5,
    exp: now + 3600,
    jti: "crd_root00000001",
    ...rest,
    vap: {
      authorized_by: "operator-alice",
      scope: baseScope(),
      max_delegation_depth: 2,
      parent: null,
      status: `${ISSUER_A}/.well-known/vap/status`,
      ...vapOver,
    },
  };
}

function makeStatus(issuer: string, key: SigningKey, revoked: { jti: string; exp: number }[] = [], now = Math.floor(Date.now() / 1000)): string {
  return signStatusList({ iss: issuer, iat: now - 5, exp: now + 60, revoked }, key);
}

function trustCfg(issuer: string, cap?: Partial<TrustCap>): TrustedIssuerConfig {
  return {
    issuer,
    cap: {
      max_risk_ceiling: 3,
      allowed_actions: ["*"],
      allowed_targets: ["issue://*"],
      ...cap,
    },
  };
}

describe("Ed25519 keys, RFC 7638 thumbprints and strict JWS verification", () => {
  test("key generation, PKCS#8 PEM reload, RFC 7638 kid and JWKS round-trip", () => {
    const key = generateEphemeralSigningKey();
    const pem = key.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const reloaded = loadSigningKey(pem);
    assert.equal(reloaded.kid, key.kid);
    assert.equal(reloaded.kid, jwkThumbprint(key.publicJwk));
    const jwks = buildJwks([key.publicJwk, reloaded.publicJwk]);
    assert.equal(jwks.keys.length, 1);
    assert.equal(jwks.keys[0].alg, "EdDSA");
    assert.equal(jwks.keys[0].crv, "Ed25519");
    assert.equal(jwks.keys[0].kty, "OKP");
  });

  test("rejects alg=none, HS256, missing kid, crit header, injected jwk header, wrong typ and tampered payload/sig", async () => {
    const key = generateEphemeralSigningKey();
    const payload = { hello: "world" };
    const good = signJws(payload, key, "vap-grant+jwt");
    const [hdrSeg, paySeg, sigSeg] = good.split(".");

    const b64u = (obj: unknown) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
    const resolve = (kid: string) => (kid === key.kid ? key.publicKey : null);

    // Valid verifies
    const ok = await verifyJws(good, "vap-grant+jwt", resolve);
    assert.equal(ok.header.kid, key.kid);

    // Wrong typ
    await assert.rejects(() => verifyJws(good, "vap-receipt+jwt", resolve), (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID");

    // alg=none
    const algNone = `${b64u({ alg: "none", typ: "vap-grant+jwt", kid: key.kid })}.${paySeg}.${sigSeg}`;
    await assert.rejects(() => verifyJws(algNone, "vap-grant+jwt", resolve), (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID");

    // alg=HS256
    const algHs = `${b64u({ alg: "HS256", typ: "vap-grant+jwt", kid: key.kid })}.${paySeg}.${sigSeg}`;
    await assert.rejects(() => verifyJws(algHs, "vap-grant+jwt", resolve), (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID");

    // Missing kid
    const noKid = `${b64u({ alg: "EdDSA", typ: "vap-grant+jwt" })}.${paySeg}.${sigSeg}`;
    await assert.rejects(() => verifyJws(noKid, "vap-grant+jwt", resolve), (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID");

    // crit header
    const withCrit = `${b64u({ alg: "EdDSA", typ: "vap-grant+jwt", kid: key.kid, crit: ["exp"] })}.${paySeg}.${sigSeg}`;
    await assert.rejects(() => verifyJws(withCrit, "vap-grant+jwt", resolve), (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID");

    // Injected jwk header
    const withJwk = `${b64u({ alg: "EdDSA", typ: "vap-grant+jwt", kid: key.kid, jwk: key.publicJwk })}.${paySeg}.${sigSeg}`;
    await assert.rejects(() => verifyJws(withJwk, "vap-grant+jwt", resolve), (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID");

    // Tampered payload
    const badPay = `${hdrSeg}.${b64u({ hello: "tampered" })}.${sigSeg}`;
    await assert.rejects(() => verifyJws(badPay, "vap-grant+jwt", resolve), (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID");

    // Tampered signature (flip first char so a signature byte definitely changes)
    const flipped = (sigSeg.startsWith("A") ? "B" : "A") + sigSeg.slice(1);
    await assert.rejects(() => verifyJws(`${hdrSeg}.${paySeg}.${flipped}`, "vap-grant+jwt", resolve), (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID");

    // Unknown kid
    await assert.rejects(() => verifyJws(good, "vap-grant+jwt", () => null), (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID");
  });
});

describe("Scope narrowing and credential ∩ trust-cap pattern intersection", () => {
  test("checkScopeNarrows enforces every narrowing dimension", () => {
    const parent = baseScope();
    assert.deepEqual(checkScopeNarrows(baseScope({ allowed_actions: ["issues.create"], allowed_targets: ["issue://proj-a/1"], risk_ceiling: 1, preauthorized_actions: ["issues.create"], max_items_per_operation: 5, max_cost: { unit: "usd", amount: 2 } }), parent), []);

    // Widening allowed_actions
    assert.ok(checkScopeNarrows(baseScope({ allowed_actions: ["cli.*"] }), parent).length > 0);
    assert.ok(checkScopeNarrows(baseScope({ allowed_actions: ["*"] }), parent).length > 0);

    // Widening allowed_targets
    assert.ok(checkScopeNarrows(baseScope({ allowed_targets: ["issue://proj-b/*"] }), parent).length > 0);
    assert.ok(checkScopeNarrows(baseScope({ allowed_targets: ["issue://*"] }), parent).length > 0);

    // Widening preauthorized_actions
    assert.ok(checkScopeNarrows(baseScope({ preauthorized_actions: ["issues.update"] }), parent).length > 0);

    // Raising risk_ceiling
    assert.ok(checkScopeNarrows(baseScope({ risk_ceiling: 3 }), parent).length > 0);

    // Raising or removing max_items_per_operation
    assert.ok(checkScopeNarrows(baseScope({ max_items_per_operation: 11 }), parent).length > 0);
    assert.ok(checkScopeNarrows(baseScope({ max_items_per_operation: null }), parent).length > 0);

    // Raising, changing unit, or removing max_cost
    assert.ok(checkScopeNarrows(baseScope({ max_cost: { unit: "usd", amount: 5.01 } }), parent).length > 0);
    assert.ok(checkScopeNarrows(baseScope({ max_cost: { unit: "tokens", amount: 1 } }), parent).length > 0);
    assert.ok(checkScopeNarrows(baseScope({ max_cost: null }), parent).length > 0);
  });

  test("intersectActionPatterns, intersectResourcePatterns and intersectWithTrustCap compute exact intersections", () => {
    assert.deepEqual(intersectActionPatterns(["issues.*", "cli.run"], ["issues.create", "issues.update", "browser.*"]), ["issues.create", "issues.update"]);
    assert.deepEqual(intersectActionPatterns(["*"], ["issues.*"]), ["issues.*"]);
    assert.deepEqual(intersectActionPatterns(["issues.*"], ["cli.*"]), []);

    assert.deepEqual(intersectResourcePatterns(["issue://*"], ["issue://proj-a/*"]), ["issue://proj-a/*"]);
    assert.deepEqual(intersectResourcePatterns(["issue://proj-a/*"], ["issue://proj-b/*"]), []);

    const res = intersectWithTrustCap(baseScope({ allowed_actions: ["issues.*", "cli.*"], risk_ceiling: 3, max_cost: { unit: "usd", amount: 10 } }), {
      max_risk_ceiling: 1,
      allowed_actions: ["issues.create"],
      allowed_targets: ["issue://proj-a/sub/*"],
      max_items_per_operation: 4,
      max_cost: { unit: "usd", amount: 3 },
    });
    assert.ok(res.scope);
    assert.equal(res.clamped, true);
    assert.deepEqual(res.scope.allowed_actions, ["issues.create"]);
    assert.deepEqual(res.scope.allowed_targets, ["issue://proj-a/sub/*"]);
    assert.equal(res.scope.risk_ceiling, 1);
    assert.equal(res.scope.max_items_per_operation, 4);
    assert.deepEqual(res.scope.max_cost, { unit: "usd", amount: 3 });

    // Empty intersection yields null scope
    const empty = intersectWithTrustCap(baseScope({ allowed_actions: ["cli.run"] }), {
      max_risk_ceiling: 2,
      allowed_actions: ["issues.*"],
      allowed_targets: ["issue://*"],
    });
    assert.equal(empty.scope, null);
    assert.ok(empty.reasons.length > 0);
  });
});

describe("Credential chain verification, delegation rules, revocation and signed receipts/lineage", () => {
  test("verifies root + delegated multi-hop chains and enforces all delegation invariants", async () => {
    const keyA = generateEphemeralSigningKey();
    const keyB = generateEphemeralSigningKey();
    const jwksMap = new Map<string, JwksDocument>([
      [ISSUER_A, buildJwks([keyA.publicJwk])],
      [ISSUER_B, buildJwks([keyB.publicJwk])],
    ]);
    const statusMap = new Map<string, string>([
      [ISSUER_A, makeStatus(ISSUER_A, keyA)],
      [ISSUER_B, makeStatus(ISSUER_B, keyB)],
    ]);
    const trusted = [trustCfg(ISSUER_A), trustCfg(ISSUER_B)];

    const rootClaims = makeClaims({ iss: ISSUER_A, sub: "agent-1", aud: ISSUER_B, jti: "crd_root00000001", vap: { max_delegation_depth: 2 } });
    const rootJws = mintGrantCredential(rootClaims, keyA);
    const rootDigest = jwsDigest(rootJws);

    const childClaims = makeClaims({
      iss: ISSUER_B,
      sub: "agent-2",
      aud: RECEIVER,
      jti: "crd_child0000002",
      exp: rootClaims.exp - 60,
      vap: {
        authorized_by: "agent-1",
        scope: baseScope({ allowed_actions: ["issues.create"], risk_ceiling: 1, max_items_per_operation: 3, max_cost: { unit: "usd", amount: 2 } }),
        max_delegation_depth: 1,
        parent: { iss: ISSUER_A, jti: rootClaims.jti, digest: rootDigest },
        status: `${ISSUER_B}/.well-known/vap/status`,
      },
    });
    const childJws = mintGrantCredential(childClaims, keyB);

    const verified = await verifyCredentialChain([rootJws, childJws], {
      trustedIssuers: trusted,
      expectedAudience: RECEIVER,
      expectedSubject: "agent-2",
      resolveJwks: async (iss) => jwksMap.get(iss)!,
      resolveStatusList: async (iss) => statusMap.get(iss)!,
    });
    assert.equal(verified.links.length, 2);
    assert.deepEqual(verified.issuers, [ISSUER_A, ISSUER_B]);
    assert.deepEqual(verified.jtis, ["crd_root00000001", "crd_child0000002"]);
    assert.equal(verified.chainDigest, computeChainDigest([rootDigest, jwsDigest(childJws)]));
    assert.equal(verified.effectiveScope.risk_ceiling, 1);

    // Wrong audience rejected
    await assert.rejects(
      () =>
        verifyCredentialChain([rootJws, childJws], {
          trustedIssuers: trusted,
          expectedAudience: "https://other.vap.example",
          resolveJwks: async (iss) => jwksMap.get(iss)!,
          resolveStatusList: async (iss) => statusMap.get(iss)!,
        }),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // Wrong subject rejected
    await assert.rejects(
      () =>
        verifyCredentialChain([rootJws, childJws], {
          trustedIssuers: trusted,
          expectedAudience: RECEIVER,
          expectedSubject: "agent-3",
          resolveJwks: async (iss) => jwksMap.get(iss)!,
          resolveStatusList: async (iss) => statusMap.get(iss)!,
        }),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // Untrusted issuer rejected with ISSUER_UNTRUSTED
    await assert.rejects(
      () =>
        verifyCredentialChain([rootJws, childJws], {
          trustedIssuers: [trustCfg(ISSUER_A)],
          expectedAudience: RECEIVER,
          resolveJwks: async (iss) => jwksMap.get(iss)!,
          resolveStatusList: async (iss) => statusMap.get(iss)!,
        }),
      (e: unknown) => e instanceof VapError && e.code === "ISSUER_UNTRUSTED",
    );

    // Parent digest mismatch rejected
    const badParentChild = mintGrantCredential(
      makeClaims({
        iss: ISSUER_B,
        sub: "agent-2",
        aud: RECEIVER,
        jti: "crd_badparent001",
        exp: rootClaims.exp - 60,
        vap: {
          authorized_by: "agent-1",
          max_delegation_depth: 1,
          parent: { iss: ISSUER_A, jti: rootClaims.jti, digest: "sha256:" + "0".repeat(64) },
          status: `${ISSUER_B}/.well-known/vap/status`,
        },
      }),
      keyB,
    );
    await assert.rejects(
      () =>
        verifyCredentialChain([rootJws, badParentChild], {
          trustedIssuers: trusted,
          expectedAudience: RECEIVER,
          resolveJwks: async (iss) => jwksMap.get(iss)!,
          resolveStatusList: async (iss) => statusMap.get(iss)!,
        }),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // authorized_by !== prev.sub rejected
    const badAuthChild = mintGrantCredential(
      makeClaims({
        iss: ISSUER_B,
        sub: "agent-2",
        aud: RECEIVER,
        jti: "crd_badauth00001",
        exp: rootClaims.exp - 60,
        vap: {
          authorized_by: "someone-else",
          max_delegation_depth: 1,
          parent: { iss: ISSUER_A, jti: rootClaims.jti, digest: rootDigest },
          status: `${ISSUER_B}/.well-known/vap/status`,
        },
      }),
      keyB,
    );
    await assert.rejects(
      () =>
        verifyCredentialChain([rootJws, badAuthChild], {
          trustedIssuers: trusted,
          expectedAudience: RECEIVER,
          resolveJwks: async (iss) => jwksMap.get(iss)!,
          resolveStatusList: async (iss) => statusMap.get(iss)!,
        }),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // Child exp > parent exp rejected
    const laterExpChild = mintGrantCredential(
      makeClaims({
        iss: ISSUER_B,
        sub: "agent-2",
        aud: RECEIVER,
        jti: "crd_laterexp0001",
        exp: rootClaims.exp + 100,
        vap: {
          authorized_by: "agent-1",
          max_delegation_depth: 1,
          parent: { iss: ISSUER_A, jti: rootClaims.jti, digest: rootDigest },
          status: `${ISSUER_B}/.well-known/vap/status`,
        },
      }),
      keyB,
    );
    await assert.rejects(
      () =>
        verifyCredentialChain([rootJws, laterExpChild], {
          trustedIssuers: trusted,
          expectedAudience: RECEIVER,
          resolveJwks: async (iss) => jwksMap.get(iss)!,
          resolveStatusList: async (iss) => statusMap.get(iss)!,
        }),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // Non-decreasing max_delegation_depth rejected
    const sameDepthChild = mintGrantCredential(
      makeClaims({
        iss: ISSUER_B,
        sub: "agent-2",
        aud: RECEIVER,
        jti: "crd_samedepth001",
        exp: rootClaims.exp - 60,
        vap: {
          authorized_by: "agent-1",
          max_delegation_depth: 2,
          parent: { iss: ISSUER_A, jti: rootClaims.jti, digest: rootDigest },
          status: `${ISSUER_B}/.well-known/vap/status`,
        },
      }),
      keyB,
    );
    await assert.rejects(
      () =>
        verifyCredentialChain([rootJws, sameDepthChild], {
          trustedIssuers: trusted,
          expectedAudience: RECEIVER,
          resolveJwks: async (iss) => jwksMap.get(iss)!,
          resolveStatusList: async (iss) => statusMap.get(iss)!,
        }),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // Chain length > 4 rejected
    await assert.rejects(
      () =>
        verifyCredentialChain([rootJws, childJws, childJws, childJws, childJws], {
          trustedIssuers: trusted,
          expectedAudience: RECEIVER,
          resolveJwks: async (iss) => jwksMap.get(iss)!,
          resolveStatusList: async (iss) => statusMap.get(iss)!,
        }),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // Expired credential rejected (past 30s tolerance)
    const expiredNow = childClaims.exp + 31;
    await assert.rejects(
      () =>
        verifyCredentialChain([rootJws, childJws], {
          trustedIssuers: trusted,
          expectedAudience: RECEIVER,
          nowSec: expiredNow,
          resolveJwks: async (iss) => jwksMap.get(iss)!,
          resolveStatusList: async (iss) => makeStatus(iss, iss === ISSUER_A ? keyA : keyB, [], expiredNow),
        }),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // Not-yet-valid credential rejected
    await assert.rejects(
      () =>
        verifyCredentialChain([rootJws, childJws], {
          trustedIssuers: trusted,
          expectedAudience: RECEIVER,
          nowSec: rootClaims.nbf - 60,
          resolveJwks: async (iss) => jwksMap.get(iss)!,
          resolveStatusList: async (iss) => statusMap.get(iss)!,
        }),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // Revoked root invalidates chain
    statusMap.set(ISSUER_A, makeStatus(ISSUER_A, keyA, [{ jti: rootClaims.jti, exp: rootClaims.exp }]));
    await assert.rejects(
      () =>
        verifyCredentialChain([rootJws, childJws], {
          trustedIssuers: trusted,
          expectedAudience: RECEIVER,
          resolveJwks: async (iss) => jwksMap.get(iss)!,
          resolveStatusList: async (iss) => statusMap.get(iss)!,
        }),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_REVOKED",
    );

    // Expired status list fails closed with CREDENTIAL_STATUS_UNAVAILABLE
    const expiredStatus = makeStatus(ISSUER_A, keyA, [], Math.floor(Date.now() / 1000) - 300);
    await assert.rejects(
      () => verifyStatusList(expiredStatus, ISSUER_A, jwksMap.get(ISSUER_A)!),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_STATUS_UNAVAILABLE",
    );
  });

  test("signed receipt and signed lineage verify and reject tampering", async () => {
    const key = generateEphemeralSigningKey();
    const jwks = buildJwks([key.publicJwk]);
    const receipt: Receipt = {
      protocol_version: "0.2",
      operation_id: "op_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      action_id: "issues.create",
      outcome: "verified",
      execution_status: "completed",
      verification_status: "passed",
      recovery_status: "none",
      unresolved: false,
      effects: [],
      checks: [],
      unverified_effects: [],
      recovery: { modes: [], available: false, status: "none", recovery_operation_ids: [] },
      retry_guidance: { disposition: "do_not_retry", explanation: "done" },
      authority: {
        grant_id: "grt_0123456789abcdef",
        plan_id: "pln_0123456789abcdef",
        approval_id: null,
        principal: "agent-1",
        credential_chain: null,
      },
      generated_at: "2026-01-01T00:00:00.000Z",
    };

    const signed = signReceipt(receipt, key, RECEIVER);
    const vr = await verifySignedReceipt(signed, jwks, { expectedIssuer: RECEIVER });
    assert.equal(vr.receipt.operation_id, receipt.operation_id);

    // Tampered attached receipt fails verification
    await assert.rejects(
      () => verifySignedReceipt({ ...signed, receipt: { ...receipt, outcome: "failed" } }, jwks),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );

    // Signed lineage
    const prov: ProvDocument = {
      prefix: { vap: "https://verifiedactionprotocol.org/ns/0.2#" },
      agent: { "vap:agent_a": { "prov:type": "prov:SoftwareAgent" } },
      entity: {},
      activity: {},
    };
    const sl = signLineage(prov, key);
    const vl = await verifySignedLineage(sl.signature, jwks, prov);
    assert.equal(vl.header.kid, key.kid);
    await assert.rejects(
      () => verifySignedLineage(sl.signature, jwks, { ...prov, agent: {} }),
      (e: unknown) => e instanceof VapError && e.code === "CREDENTIAL_INVALID",
    );
  });
});
