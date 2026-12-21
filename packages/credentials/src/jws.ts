import { createHash, sign, verify, type KeyObject } from "node:crypto";
import { canonicalize, VapError } from "@verified-action-protocol/protocol";
import type { SigningKey } from "./keys.js";

export type VapJwsTyp = "vap-grant+jwt" | "vap-status+jwt" | "vap-receipt+jwt" | "vap-lineage+jwt";

export interface JwsHeader {
  alg: "EdDSA";
  typ: VapJwsTyp;
  kid: string;
}

const COMPACT_JWS_RE = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;
const ALLOWED_HEADER_KEYS = new Set(["alg", "typ", "kid"]);

/** SHA-256 digest of a compact JWS string, formatted as sha256:<hex>. */
export function jwsDigest(token: string): string {
  return "sha256:" + createHash("sha256").update(token, "utf8").digest("hex");
}

function decodeBase64UrlJson(segment: string, label: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = Buffer.from(segment, "base64url").toString("utf8");
  } catch {
    throw new VapError("CREDENTIAL_INVALID", `invalid base64url encoding in JWS ${label}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new VapError("CREDENTIAL_INVALID", `invalid JSON in JWS ${label}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new VapError("CREDENTIAL_INVALID", `JWS ${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/** Signs a JSON payload as a compact EdDSA (Ed25519) JWS using canonical JSON encoding. */
export function signJws(payload: unknown, key: SigningKey, typ: VapJwsTyp): string {
  const headerObj: JwsHeader = { alg: "EdDSA", typ, kid: key.kid };
  const headerSeg = Buffer.from(canonicalize(headerObj), "utf8").toString("base64url");
  const payloadSeg = Buffer.from(canonicalize(payload), "utf8").toString("base64url");
  const signingInput = `${headerSeg}.${payloadSeg}`;
  const sig = sign(null, Buffer.from(signingInput, "ascii"), key.privateKey);
  return `${signingInput}.${sig.toString("base64url")}`;
}

export interface DecodedJwsParts {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: string;
  signature: Buffer;
}

/** Parses compact JWS structure without trusting its signature. Validates strict 3-segment format. */
export function decodeJwsParts(token: string, maxBytes = 524_288): DecodedJwsParts {
  if (typeof token !== "string" || token.length === 0 || token.length > maxBytes) {
    throw new VapError("CREDENTIAL_INVALID", "JWS must be a non-empty string within size bounds");
  }
  const m = COMPACT_JWS_RE.exec(token);
  if (!m) {
    throw new VapError("CREDENTIAL_INVALID", "JWS must be a three-segment compact serialization");
  }
  const [, headerSeg, payloadSeg, sigSeg] = m;
  const header = decodeBase64UrlJson(headerSeg, "header");
  const payload = decodeBase64UrlJson(payloadSeg, "payload");
  const signature = Buffer.from(sigSeg, "base64url");
  if (signature.toString("base64url") !== sigSeg) {
    throw new VapError("CREDENTIAL_INVALID", "JWS signature is not canonical base64url");
  }
  return {
    header,
    payload,
    signingInput: `${headerSeg}.${payloadSeg}`,
    signature,
  };
}

/**
 * Verifies a compact Ed25519 JWS strictly per ADR 0009:
 * - alg MUST be "EdDSA" (rejects "none", RS256, HS256, etc.)
 * - typ MUST match expectedTyp
 * - kid MUST be a non-empty string
 * - crit and any unknown header parameters (jwk, jku, x5u, x5c, ...) are rejected
 * - Ed25519 signature must be 64 bytes and verify under the resolved public key.
 */
export async function verifyJws<T>(
  token: string,
  expectedTyp: VapJwsTyp,
  resolveKey: (kid: string, payload: Record<string, unknown>) => KeyObject | null | Promise<KeyObject | null>,
): Promise<{ header: JwsHeader; payload: T; digest: string }> {
  const maxBytes = expectedTyp === "vap-lineage+jwt" ? 524_288 : 16_384;
  const { header, payload, signingInput, signature } = decodeJwsParts(token, maxBytes);

  if ("crit" in header) {
    throw new VapError("CREDENTIAL_INVALID", "JWS crit header is not permitted");
  }
  for (const k of Object.keys(header)) {
    if (!ALLOWED_HEADER_KEYS.has(k)) {
      throw new VapError("CREDENTIAL_INVALID", `unsupported JWS header parameter: ${k}`);
    }
  }
  if (header.alg !== "EdDSA") {
    throw new VapError("CREDENTIAL_INVALID", `JWS alg must be EdDSA, got ${String(header.alg)}`);
  }
  if (header.typ !== expectedTyp) {
    throw new VapError("CREDENTIAL_INVALID", `JWS typ must be ${expectedTyp}, got ${String(header.typ)}`);
  }
  if (typeof header.kid !== "string" || header.kid.length === 0 || header.kid.length > 128) {
    throw new VapError("CREDENTIAL_INVALID", "JWS header must include a non-empty kid");
  }
  if (signature.length !== 64) {
    throw new VapError("CREDENTIAL_INVALID", "Ed25519 signature must be 64 bytes");
  }

  const publicKey = await resolveKey(header.kid, payload);
  if (!publicKey) {
    throw new VapError("CREDENTIAL_INVALID", "unknown signing key id");
  }
  const ok = verify(null, Buffer.from(signingInput, "ascii"), publicKey, signature);
  if (!ok) {
    throw new VapError("CREDENTIAL_INVALID", "Ed25519 signature verification failed");
  }

  return {
    header: { alg: "EdDSA", typ: expectedTyp, kid: header.kid },
    payload: payload as T,
    digest: jwsDigest(token),
  };
}
