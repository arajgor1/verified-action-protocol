import { createHash } from "node:crypto";
import {
  canonicalize,
  schemaValidator,
  VapError,
  type CredentialLinkSummary,
  type CredentialScope,
  type GrantCredentialClaims,
  type StatusListPayload,
} from "@verified-action-protocol/protocol";
import { decodeJwsParts, jwsDigest, signJws, verifyJws } from "./jws.js";
import { findPublicKeyInJwks, type JwksDocument, type SigningKey } from "./keys.js";
import { checkScopeNarrows, intersectWithTrustCap, type TrustCap } from "./scope.js";

export const DEFAULT_CREDENTIAL_TTL_SECONDS = 3_600;
export const MAX_CREDENTIAL_TTL_SECONDS = 86_400;
export const DEFAULT_STATUS_TTL_SECONDS = 60;
export const DEFAULT_CLOCK_TOLERANCE_SECONDS = 30;
export const MAX_DELEGATION_DEPTH = 3;
export const MAX_CHAIN_LENGTH = MAX_DELEGATION_DEPTH + 1;

export interface TrustedIssuerConfig {
  issuer: string;
  jwks_url?: string;
  status_url?: string;
  cap: TrustCap;
}

export interface VerifiedLink {
  claims: GrantCredentialClaims;
  digest: string;
  kid: string;
  summary: CredentialLinkSummary;
}

export interface VerifiedChain {
  links: VerifiedLink[];
  leaf: VerifiedLink;
  effectiveScope: CredentialScope;
  chainDigest: string;
  issuers: string[];
  jtis: string[];
  expiresAt: string;
}

export interface VerifyChainOptions {
  trustedIssuers: ReadonlyMap<string, TrustedIssuerConfig> | readonly TrustedIssuerConfig[];
  expectedAudience: string;
  expectedSubject?: string;
  resolveJwks: (issuer: string, jwksUrl: string, kid: string) => Promise<JwksDocument>;
  resolveStatusList: (issuer: string, statusUrl: string) => Promise<string>;
  nowSec?: number;
  clockToleranceSec?: number;
}

/** Normalizes an issuer or audience URL by stripping trailing slashes. */
export function normalizeIssuerUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** Default well-known JWKS URL for an issuer. */
export function defaultJwksUrl(issuer: string): string {
  return `${normalizeIssuerUrl(issuer)}/.well-known/vap/jwks.json`;
}

/** Default well-known status list URL for an issuer. */
export function defaultStatusUrl(issuer: string): string {
  return `${normalizeIssuerUrl(issuer)}/.well-known/vap/status`;
}

/** Computes the deterministic SHA-256 digest of a credential chain from its link digests. */
export function computeChainDigest(linkDigests: readonly string[]): string {
  return "sha256:" + createHash("sha256").update(canonicalize([...linkDigests]), "utf8").digest("hex");
}

/** Computes the chain digest directly from an array of compact JWS links. */
export function computeChainDigestFromTokens(chain: readonly string[]): string {
  return computeChainDigest(chain.map(jwsDigest));
}

/** Validates grant credential claims and signs them as a compact Ed25519 JWS (`typ: vap-grant+jwt`). */
export function mintGrantCredential(claims: GrantCredentialClaims, key: SigningKey): string {
  const issues = schemaValidator().check("grant_credential", claims);
  if (issues.length > 0) {
    throw new VapError("INVALID_ARGUMENT", "grant credential claims failed schema validation", { details: { issues } });
  }
  if (claims.aud.includes("*")) {
    throw new VapError("INVALID_ARGUMENT", "grant credential audience must not contain wildcards");
  }
  const ttl = claims.exp - claims.iat;
  if (ttl <= 0 || ttl > MAX_CREDENTIAL_TTL_SECONDS) {
    throw new VapError("INVALID_ARGUMENT", `grant credential lifetime must be between 1 and ${MAX_CREDENTIAL_TTL_SECONDS} seconds`);
  }
  if (claims.nbf > claims.exp) {
    throw new VapError("INVALID_ARGUMENT", "grant credential nbf must not exceed exp");
  }
  return signJws(claims, key, "vap-grant+jwt");
}

/** Validates and signs an issuer revocation status list (`typ: vap-status+jwt`). */
export function signStatusList(payload: StatusListPayload, key: SigningKey): string {
  const issues = schemaValidator().check("status_list", payload);
  if (issues.length > 0) {
    throw new VapError("INTERNAL", "status list payload failed schema validation", { details: { issues } });
  }
  return signJws(payload, key, "vap-status+jwt");
}

/** Verifies an issuer revocation status list JWS and returns the set of revoked JTIs. */
export async function verifyStatusList(
  jws: string,
  expectedIssuer: string,
  jwks: JwksDocument,
  nowSec = Math.floor(Date.now() / 1000),
  clockToleranceSec = DEFAULT_CLOCK_TOLERANCE_SECONDS,
): Promise<{ payload: StatusListPayload; revokedJtis: Set<string>; digest: string }> {
  let verified: { payload: StatusListPayload; digest: string };
  try {
    verified = await verifyJws<StatusListPayload>(jws, "vap-status+jwt", (kid) => findPublicKeyInJwks(jwks, kid));
  } catch (e) {
    throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", "issuer status list signature verification failed", { cause: e });
  }
  const issues = schemaValidator().check("status_list", verified.payload);
  if (issues.length > 0) {
    throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", "issuer status list failed schema validation", { details: { issues } });
  }
  if (normalizeIssuerUrl(verified.payload.iss) !== normalizeIssuerUrl(expectedIssuer)) {
    throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", "issuer status list iss does not match expected issuer");
  }
  if (verified.payload.exp + clockToleranceSec < nowSec) {
    throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", "issuer status list has expired");
  }
  if (verified.payload.iat - clockToleranceSec > nowSec) {
    throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", "issuer status list iat is in the future");
  }
  const revokedJtis = new Set<string>();
  for (const entry of verified.payload.revoked) {
    revokedJtis.add(entry.jti);
  }
  return { payload: verified.payload, revokedJtis, digest: verified.digest };
}

function toTrustMap(input: ReadonlyMap<string, TrustedIssuerConfig> | readonly TrustedIssuerConfig[]): Map<string, TrustedIssuerConfig> {
  const map = new Map<string, TrustedIssuerConfig>();
  if (Array.isArray(input)) {
    for (const cfg of input) {
      map.set(normalizeIssuerUrl(cfg.issuer), cfg);
    }
  } else {
    for (const [k, v] of (input as ReadonlyMap<string, TrustedIssuerConfig>).entries()) {
      map.set(normalizeIssuerUrl(k), v);
    }
  }
  return map;
}

/**
 * Verifies a root-first VAP grant credential chain (1..4 links) per ADR 0009:
 * 1. Each link has valid Ed25519 signature under a trusted issuer's published kid (no crit, alg=EdDSA, typ=vap-grant+jwt).
 * 2. Each link's claims match grant_credential.schema.json, lifetime <= 24h, nbf <= now < exp (with clock skew tolerance).
 * 3. Root link has parent=null; each child links to parent {iss, jti, digest}, has authorized_by === prev.sub,
 *    strictly decreasing max_delegation_depth, exp <= prev.exp, and strictly narrower-or-equal scope.
 * 4. Every link is checked against its issuer's signed status list (fail closed with CREDENTIAL_STATUS_UNAVAILABLE if unreachable).
 * 5. Leaf aud matches expectedAudience (and leaf sub matches expectedSubject if provided).
 * 6. Effective scope is intersected with the trust cap of every trusted issuer in the chain.
 */
export async function verifyCredentialChain(chain: readonly string[], opts: VerifyChainOptions): Promise<VerifiedChain> {
  if (!Array.isArray(chain) || chain.length === 0 || chain.length > MAX_CHAIN_LENGTH) {
    throw new VapError("CREDENTIAL_INVALID", `credential chain must contain between 1 and ${MAX_CHAIN_LENGTH} links`);
  }

  const trustMap = toTrustMap(opts.trustedIssuers);
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const tol = opts.clockToleranceSec ?? DEFAULT_CLOCK_TOLERANCE_SECONDS;
  const expectedAud = normalizeIssuerUrl(opts.expectedAudience);

  const links: VerifiedLink[] = [];
  const capsInChain: TrustCap[] = [];

  for (let i = 0; i < chain.length; i++) {
    const token = chain[i];
    const unverified = decodeJwsParts(token);
    const rawIss = unverified.payload.iss;
    if (typeof rawIss !== "string" || rawIss.length === 0) {
      throw new VapError("CREDENTIAL_INVALID", `credential link ${i} is missing iss`);
    }
    const normIss = normalizeIssuerUrl(rawIss);
    const issuerCfg = trustMap.get(normIss);
    if (!issuerCfg) {
      throw new VapError("ISSUER_UNTRUSTED", `credential issuer ${normIss} is not in the receiver's trust store`);
    }
    capsInChain.push(issuerCfg.cap);

    const jwksUrl = issuerCfg.jwks_url ?? defaultJwksUrl(normIss);
    const statusUrl = issuerCfg.status_url ?? defaultStatusUrl(normIss);

    let jwksForLink: JwksDocument | undefined;
    const verified = await verifyJws<GrantCredentialClaims>(token, "vap-grant+jwt", async (kid) => {
      try {
        jwksForLink = await opts.resolveJwks(normIss, jwksUrl, kid);
      } catch (e) {
        if (e instanceof VapError) throw e;
        throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `unable to fetch JWKS for ${normIss}`, { cause: e });
      }
      return findPublicKeyInJwks(jwksForLink, kid);
    });

    const claims = verified.payload;
    const issues = schemaValidator().check("grant_credential", claims);
    if (issues.length > 0) {
      throw new VapError("CREDENTIAL_INVALID", `credential link ${i} failed schema validation`, { details: { issues } });
    }
    if (normalizeIssuerUrl(claims.iss) !== normIss) {
      throw new VapError("CREDENTIAL_INVALID", `credential link ${i} issuer mismatch`);
    }
    if (claims.aud.includes("*")) {
      throw new VapError("CREDENTIAL_INVALID", `credential link ${i} audience must not contain wildcards`);
    }

    const ttl = claims.exp - claims.iat;
    if (ttl <= 0 || ttl > MAX_CREDENTIAL_TTL_SECONDS) {
      throw new VapError("CREDENTIAL_INVALID", `credential link ${i} lifetime exceeds maximum of ${MAX_CREDENTIAL_TTL_SECONDS}s`);
    }
    if (claims.nbf > claims.exp) {
      throw new VapError("CREDENTIAL_INVALID", `credential link ${i} has nbf after exp`);
    }
    if (nowSec + tol < claims.nbf) {
      throw new VapError("CREDENTIAL_INVALID", `credential link ${i} is not yet valid`);
    }
    if (nowSec - tol >= claims.exp) {
      throw new VapError("CREDENTIAL_INVALID", `credential link ${i} has expired`);
    }

    if (i === 0) {
      if (claims.vap.parent !== null) {
        throw new VapError("CREDENTIAL_INVALID", "root credential link must have parent=null");
      }
    } else {
      const prev = links[i - 1];
      const parent = claims.vap.parent;
      if (!parent) {
        throw new VapError("CREDENTIAL_INVALID", `delegated link ${i} must reference its parent credential`);
      }
      if (
        normalizeIssuerUrl(parent.iss) !== normalizeIssuerUrl(prev.claims.iss) ||
        parent.jti !== prev.claims.jti ||
        parent.digest !== prev.digest
      ) {
        throw new VapError("CREDENTIAL_INVALID", `delegated link ${i} parent reference does not match preceding link`);
      }
      if (claims.vap.authorized_by !== prev.claims.sub) {
        throw new VapError("CREDENTIAL_INVALID", `delegated link ${i} authorized_by must equal preceding link sub`);
      }
      if (prev.claims.vap.max_delegation_depth < 1) {
        throw new VapError("CREDENTIAL_INVALID", `preceding link ${i - 1} does not permit further delegation`);
      }
      if (claims.vap.max_delegation_depth >= prev.claims.vap.max_delegation_depth) {
        throw new VapError("CREDENTIAL_INVALID", `delegated link ${i} max_delegation_depth must strictly decrease`);
      }
      if (claims.exp > prev.claims.exp) {
        throw new VapError("CREDENTIAL_INVALID", `delegated link ${i} exp must not exceed parent exp`);
      }
      const narrowingViolations = checkScopeNarrows(claims.vap.scope, prev.claims.vap.scope);
      if (narrowingViolations.length > 0) {
        throw new VapError("CREDENTIAL_INVALID", `delegated link ${i} widens parent scope: ${narrowingViolations.join("; ")}`);
      }
    }

    // Revocation check against the issuer's signed status list (fail closed).
    const linkStatusUrl = claims.vap.status ? claims.vap.status : statusUrl;
    if (normalizeIssuerUrl(linkStatusUrl) !== normalizeIssuerUrl(statusUrl)) {
      // Status URL is anchored to the trusted issuer's configured status endpoint to prevent SSRF redirection.
      throw new VapError("CREDENTIAL_INVALID", `credential link ${i} status URL does not match trusted issuer status endpoint`);
    }
    let statusJws: string;
    try {
      statusJws = await opts.resolveStatusList(normIss, statusUrl);
    } catch (e) {
      if (e instanceof VapError) throw e;
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `unable to fetch status list for ${normIss}`, { cause: e });
    }
    const statusHeader = decodeJwsParts(statusJws).header;
    const statusKid = typeof statusHeader.kid === "string" ? statusHeader.kid : "";
    let statusJwks = jwksForLink;
    if (!statusJwks || (statusKid && !findPublicKeyInJwks(statusJwks, statusKid))) {
      try {
        statusJwks = await opts.resolveJwks(normIss, jwksUrl, statusKid);
      } catch (e) {
        if (e instanceof VapError) throw e;
        throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `unable to fetch JWKS for status list of ${normIss}`, { cause: e });
      }
    }
    const { revokedJtis } = await verifyStatusList(statusJws, normIss, statusJwks, nowSec, tol);
    if (revokedJtis.has(claims.jti)) {
      throw new VapError("CREDENTIAL_REVOKED", `credential ${claims.jti} from ${normIss} has been revoked`);
    }

    const summary: CredentialLinkSummary = {
      iss: normIss,
      sub: claims.sub,
      aud: normalizeIssuerUrl(claims.aud),
      jti: claims.jti,
      authorized_by: claims.vap.authorized_by,
      digest: verified.digest,
      exp: claims.exp,
      max_delegation_depth: claims.vap.max_delegation_depth,
      status: statusUrl,
    };
    links.push({ claims, digest: verified.digest, kid: verified.header.kid, summary });
  }

  const leaf = links[links.length - 1];
  if (normalizeIssuerUrl(leaf.claims.aud) !== expectedAud) {
    throw new VapError("CREDENTIAL_INVALID", `credential audience ${leaf.claims.aud} does not match this receiver ${expectedAud}`);
  }
  if (opts.expectedSubject !== undefined && leaf.claims.sub !== opts.expectedSubject) {
    throw new VapError("CREDENTIAL_INVALID", "credential subject does not match authenticated caller");
  }

  // Intersect leaf scope with every trusted issuer's cap in the chain.
  let effectiveScope: CredentialScope = leaf.claims.vap.scope;
  for (const cap of capsInChain) {
    const intersected = intersectWithTrustCap(effectiveScope, cap);
    if (!intersected.scope) {
      throw new VapError("CREDENTIAL_INVALID", `credential scope exceeds receiver trust cap: ${intersected.reasons.join("; ")}`);
    }
    effectiveScope = intersected.scope;
  }

  const chainDigest = computeChainDigest(links.map((l) => l.digest));
  return {
    links,
    leaf,
    effectiveScope,
    chainDigest,
    issuers: links.map((l) => l.summary.iss),
    jtis: links.map((l) => l.summary.jti),
    expiresAt: new Date(leaf.claims.exp * 1000).toISOString(),
  };
}
