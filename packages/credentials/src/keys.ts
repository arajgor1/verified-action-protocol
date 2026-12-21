import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type JsonWebKey, type KeyObject } from "node:crypto";
import { VapError } from "@verified-action-protocol/protocol";

export interface PublicJwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid: string;
  use: "sig";
  alg: "EdDSA";
}

export interface JwksDocument {
  keys: PublicJwk[];
}

export interface SigningKey {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicJwk: PublicJwk;
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/** RFC 7638 canonical JWK SHA-256 thumbprint for an Ed25519 OKP key, encoded as base64url. */
export function jwkThumbprint(jwk: { kty: string; crv: string; x: string }): string {
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string" || !BASE64URL_RE.test(jwk.x)) {
    throw new VapError("CREDENTIAL_INVALID", "JWK must be an Ed25519 OKP key");
  }
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x });
  return createHash("sha256").update(canonical, "utf8").digest("base64url");
}

function publicKeyToJwk(publicKey: KeyObject, explicitKid?: string): PublicJwk {
  const exported = publicKey.export({ format: "jwk" }) as JsonWebKey;
  if (exported.kty !== "OKP" || exported.crv !== "Ed25519" || typeof exported.x !== "string") {
    throw new VapError("CREDENTIAL_INVALID", "signing key must be Ed25519");
  }
  const kid = explicitKid ?? jwkThumbprint({ kty: "OKP", crv: "Ed25519", x: exported.x });
  return { kty: "OKP", crv: "Ed25519", x: exported.x, kid, use: "sig", alg: "EdDSA" };
}

/** Loads an Ed25519 signing key from a PKCS#8 PEM string. */
export function loadSigningKey(pkcs8Pem: string): SigningKey {
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: pkcs8Pem, format: "pem" });
  } catch (e) {
    throw new VapError("INVALID_ARGUMENT", "failed to parse Ed25519 PKCS#8 signing key", { cause: e });
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new VapError("INVALID_ARGUMENT", `signing key must be Ed25519, got ${String(privateKey.asymmetricKeyType)}`);
  }
  const publicKey = createPublicKey(privateKey);
  const publicJwk = publicKeyToJwk(publicKey);
  return { kid: publicJwk.kid, privateKey, publicKey, publicJwk };
}

/** Generates a fresh ephemeral Ed25519 signing key pair (for development and test environments). */
export function generateEphemeralSigningKey(): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicJwk = publicKeyToJwk(publicKey);
  return { kid: publicJwk.kid, privateKey, publicKey, publicJwk };
}

/** Imports an Ed25519 public key from a JWK object (validating key type, curve, and 32-byte coordinate). */
export function publicKeyFromJwk(raw: unknown): { publicKey: KeyObject; publicJwk: PublicJwk } {
  if (!raw || typeof raw !== "object") {
    throw new VapError("CREDENTIAL_INVALID", "JWK must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.kty !== "OKP" || obj.crv !== "Ed25519" || typeof obj.x !== "string" || !BASE64URL_RE.test(obj.x)) {
    throw new VapError("CREDENTIAL_INVALID", "JWK must be an Ed25519 OKP public key");
  }
  if ("d" in obj && obj.d !== undefined) {
    throw new VapError("CREDENTIAL_INVALID", "JWKS entry must not contain private key material");
  }
  const xBytes = Buffer.from(obj.x, "base64url");
  if (xBytes.length !== 32) {
    throw new VapError("CREDENTIAL_INVALID", "Ed25519 public key x coordinate must be 32 bytes");
  }
  const thumbprint = jwkThumbprint({ kty: "OKP", crv: "Ed25519", x: obj.x });
  const kid = typeof obj.kid === "string" && obj.kid.length > 0 ? obj.kid : thumbprint;
  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: obj.x },
      format: "jwk",
    });
  } catch (e) {
    throw new VapError("CREDENTIAL_INVALID", "failed to import Ed25519 JWK", { cause: e });
  }
  const publicJwk: PublicJwk = { kty: "OKP", crv: "Ed25519", x: obj.x, kid, use: "sig", alg: "EdDSA" };
  return { publicKey, publicJwk };
}

/** Imports an Ed25519 public key from either an SPKI PEM string or a PublicJwk object. */
export function loadRetiredPublicKey(entry: string | PublicJwk): PublicJwk {
  if (typeof entry === "string") {
    let pub: KeyObject;
    try {
      pub = createPublicKey({ key: entry, format: "pem" });
    } catch (e) {
      throw new VapError("INVALID_ARGUMENT", "failed to parse retired Ed25519 public key PEM", { cause: e });
    }
    if (pub.asymmetricKeyType !== "ed25519") {
      throw new VapError("INVALID_ARGUMENT", `retired key must be Ed25519, got ${String(pub.asymmetricKeyType)}`);
    }
    return publicKeyToJwk(pub);
  }
  return publicKeyFromJwk(entry).publicJwk;
}

/** Builds a deduplicated JWKS document from active and retired public keys. */
export function buildJwks(keys: readonly PublicJwk[]): JwksDocument {
  const seen = new Set<string>();
  const out: PublicJwk[] = [];
  for (const k of keys) {
    if (seen.has(k.kid)) continue;
    seen.add(k.kid);
    out.push({ kty: "OKP", crv: "Ed25519", x: k.x, kid: k.kid, use: "sig", alg: "EdDSA" });
  }
  return { keys: out };
}

/** Finds an Ed25519 public key by kid in a JWKS document. Returns null if not present. */
export function findPublicKeyInJwks(jwks: JwksDocument, kid: string): KeyObject | null {
  if (!jwks || !Array.isArray(jwks.keys)) return null;
  for (const entry of jwks.keys) {
    if (!entry || typeof entry !== "object") continue;
    if ((entry as { kid?: unknown }).kid !== kid) continue;
    if ((entry as { kty?: unknown }).kty !== "OKP" || (entry as { crv?: unknown }).crv !== "Ed25519") continue;
    if ((entry as { alg?: unknown }).alg !== undefined && (entry as { alg?: unknown }).alg !== "EdDSA") continue;
    return publicKeyFromJwk(entry).publicKey;
  }
  return null;
}
