import {
  canonicalize,
  PROTOCOL_VERSION,
  schemaValidator,
  VapError,
  type ProvDocument,
  type Receipt,
  type SignedReceipt,
} from "@verified-action-protocol/protocol";
import { signJws, verifyJws, type JwsHeader } from "./jws.js";
import { findPublicKeyInJwks, type JwksDocument, type SigningKey } from "./keys.js";
import { normalizeIssuerUrl } from "./chain.js";

/** Signs a canonical VAP operation receipt as a compact Ed25519 JWS (`typ: vap-receipt+jwt`). */
export function signReceipt(receipt: Receipt, key: SigningKey, issuer: string): SignedReceipt {
  const signature = signJws(receipt, key, "vap-receipt+jwt");
  const signed: SignedReceipt = {
    protocol_version: PROTOCOL_VERSION,
    receipt,
    signature,
    issuer: normalizeIssuerUrl(issuer),
    kid: key.kid,
  };
  return schemaValidator().assertResponse("signed_receipt", signed);
}

/**
 * Verifies a signed receipt (either the SignedReceipt envelope or its bare compact JWS)
 * against an issuer's JWKS document.
 */
export async function verifySignedReceipt(
  signedOrJws: SignedReceipt | string,
  jwks: JwksDocument,
  opts: { expectedIssuer?: string } = {},
): Promise<{ receipt: Receipt; header: JwsHeader; digest: string }> {
  const jws = typeof signedOrJws === "string" ? signedOrJws : signedOrJws.signature;
  const verified = await verifyJws<Receipt>(jws, "vap-receipt+jwt", (kid) => findPublicKeyInJwks(jwks, kid));

  const issues = schemaValidator().check("messages#receipt", verified.payload);
  if (issues.length > 0) {
    throw new VapError("CREDENTIAL_INVALID", "signed receipt payload failed schema validation", { details: { issues } });
  }

  if (typeof signedOrJws !== "string") {
    if (verified.header.kid !== signedOrJws.kid) {
      throw new VapError("CREDENTIAL_INVALID", "signed receipt kid does not match JWS header kid");
    }
    if (opts.expectedIssuer && normalizeIssuerUrl(signedOrJws.issuer) !== normalizeIssuerUrl(opts.expectedIssuer)) {
      throw new VapError("CREDENTIAL_INVALID", "signed receipt issuer does not match expected issuer");
    }
    if (canonicalize(verified.payload) !== canonicalize(signedOrJws.receipt)) {
      throw new VapError("CREDENTIAL_INVALID", "signed receipt payload does not match attached receipt object");
    }
  }

  return { receipt: verified.payload, header: verified.header, digest: verified.digest };
}

/** Signs a canonical W3C PROV-JSON lineage document as a compact Ed25519 JWS (`typ: vap-lineage+jwt`). */
export function signLineage(prov: ProvDocument, key: SigningKey): { signature: string; kid: string } {
  const signature = signJws(prov, key, "vap-lineage+jwt");
  return { signature, kid: key.kid };
}

/**
 * Verifies a signed PROV-JSON lineage JWS against an issuer's JWKS document.
 * When `expectedProv` is supplied, also asserts canonical equality with the signed payload.
 */
export async function verifySignedLineage(
  jws: string,
  jwks: JwksDocument,
  expectedProv?: ProvDocument,
): Promise<{ prov: ProvDocument; header: JwsHeader; digest: string }> {
  const verified = await verifyJws<ProvDocument>(jws, "vap-lineage+jwt", (kid) => findPublicKeyInJwks(jwks, kid));
  if (!verified.payload || typeof verified.payload !== "object" || !verified.payload.prefix) {
    throw new VapError("CREDENTIAL_INVALID", "signed lineage payload is not a PROV-JSON document");
  }
  if (expectedProv && canonicalize(verified.payload) !== canonicalize(expectedProv)) {
    throw new VapError("CREDENTIAL_INVALID", "signed lineage payload does not match attached PROV document");
  }
  return { prov: verified.payload, header: verified.header, digest: verified.digest };
}
