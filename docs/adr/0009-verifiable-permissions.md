# ADR 0009: Verifiable permissions: signed grant credentials, delegation and signed receipts

Status: accepted (protocol 0.2)

## Context

In 0.1 a grant is a mutable row in one deployment's database. Only that deployment can check it,
and nothing VAP produces is signed: plan digests are HMACs under a secret key, receipts are
computed on read and carry no grant, plan or principal. Another organization that receives an
agent's request cannot check who authorized the agent, what it may do, or whether that authority
has ended, and cannot check a receipt without trusting the deployment that produced it.

## Decision

### Keys and issuer identity

- Each deployment that issues credentials or signs receipts has an Ed25519 signing key
  (`VAP_SIGNING_KEY`, PKCS#8 PEM, from a secret). It is separate from `VAP_DIGEST_KEY`. In
  development an ephemeral key is generated; production refuses to issue or sign without one.
- The issuer identifier is the deployment's public base URL (`VAP_ISSUER_URL`, `https` in
  production). The key id (`kid`) is the RFC 7638 JWK thumbprint.
- Public keys are served unauthenticated at `GET /.well-known/vap/jwks.json`, including retired
  keys (`VAP_SIGNING_KEYS_RETIRED`) until every credential they signed has expired.
- Signing and verification use `node:crypto` only. No new runtime dependency in protocol or core.

### Grant credential

A grant credential is a compact JWS: header `{alg: "EdDSA", typ: "vap-grant+jwt", kid}`. Any other
`alg` (including `none`), a missing `kid` or a `crit` header is rejected. Claims:

| Claim | Meaning |
|---|---|
| `iss` | issuing deployment |
| `sub` | the agent principal, as the audience authenticates it |
| `aud` | the one deployment allowed to accept it (no wildcards) |
| `iat`, `nbf`, `exp` | lifetime; default 1 hour, maximum 24 hours, clock tolerance 30 s |
| `jti` | the grant id at the issuer; unique per issuer |
| `vap.authorized_by` | the principal who authorized this link (the issuing operator, or the delegating agent) |
| `vap.scope` | `allowed_actions`, `allowed_targets`, `risk_ceiling`, `preauthorized_actions`, `max_items_per_operation` |
| `vap.max_delegation_depth` | how many further links may follow (root default 0: no delegation) |
| `vap.parent` | `null` for a root, else `{iss, jti, digest}` of the previous link (`digest` = SHA-256 of its compact JWS) |
| `vap.status` | URL of the issuer's revocation status list |

Counting limits (`max_operations`, concurrency) are not portable: the receiving deployment
enforces its own.

### Delegation chains

An agent holding a credential may ask a deployment that trusts the credential's issuer to issue a
narrower child credential for another subject and audience. A chain is presented root first, at
most 4 links. A verifier accepts it only when every link:

1. has a valid signature from an issuer in the verifier's trust store, under a `kid` that issuer
   publishes;
2. is within its lifetime at the time of the check;
3. after the root, names the previous link in `vap.parent` (matching `iss`, `jti` and `digest`),
   has `authorized_by` equal to the previous link's `sub`, and narrows it: actions, targets and
   preauthorized actions are subsets, `risk_ceiling` and `max_items_per_operation` are no higher,
   `exp` is no later and `max_delegation_depth` is lower;
4. is not revoked (status list below).

The last link's `aud` must be the verifying deployment and its `sub` the authenticated caller.
Revoking any link invalidates every chain that contains it.

### Revocation status

Each issuer serves `GET /.well-known/vap/status`: a JWS (`typ: "vap-status+jwt"`) whose payload is
`{iss, iat, exp, revoked: [{jti, exp}]}`. `exp` is `iat + 60 s`; entries leave the list once the
credential they revoke has expired, so the list stays small. Revoking a local grant revokes every
credential minted from it. A verifier caches a list until its `exp` and checks every issuer in the
chain when a task opens, a plan is prepared, an operation is accepted and again just before
dispatch. Status and JWKS URLs are anchored to the trusted issuer's entry in `VAP_TRUSTED_ISSUERS`
(never fetched from an untrusted origin) and fetched through VAP's SSRF-guarded HTTP client
*outside* any database transaction so locks are never held across external calls. If a list cannot
be obtained and the cached one has expired, the check fails closed (`CREDENTIAL_STATUS_UNAVAILABLE`,
retry later), whatever the risk tier.

### Receiving side

- Trust is explicit: `VAP_TRUSTED_ISSUERS` lists each accepted issuer with its JWKS URL, status URL
  (defaulting to `${issuer}/.well-known/vap/status`) and a cap (`max_risk_ceiling`, allowed action
  and target patterns). The local grant is the pattern intersection of the credential's scope and
  the cap; a foreign issuer can never grant more than the receiving operator allowed.
- `POST /v1/credentials/accept` (agent role): verifies the chain and creates a local grant whose
  `source` records the chain's issuers, `jti`s and its digest. Tasks, plans and operations use it
  like any grant. The plan digest covers the chain digest, so a plan is stale when the chain
  changes.
- Revalidation at dispatch (`dispatchDenial`) re-runs lifetime and status checks for
  credential-backed grants. A revoked or expired chain denies dispatch exactly like a revoked
  local grant.

### Issuing side

- `POST /v1/operator/grants/{id}/credentials` (operator): mints a root credential for an existing
  grant, for one audience and lifetime, with an explicit `max_delegation_depth`.
- `POST /v1/credentials/delegate` (agent): from a chain the caller holds (or a local grant), mints
  a child link for another subject and audience; refused unless it narrows as above.
- Issued credentials are recorded (append-only table) so they can be listed and revoked.

### Signed receipts

- The receipt gains an `authority` object: `grant_id`, `plan_id`, `approval_id`, `principal`,
  and for credential-backed grants the chain's issuers, `jti`s and digest.
- `GET /v1/operations/{id}/receipt?signed=true` also returns a JWS (`typ: "vap-receipt+jwt"`)
  over the canonical receipt. It states what this deployment recorded at `generated_at`; it is not
  independent attestation, and the evidence `independence` values are unchanged.
- Credentials and signatures are never written to logs, `activity`, events, evidence facts or
  diagnostics (only issuer, `jti` and chain digest are stored); the redaction rules for JWT-shaped
  values stay in force on those paths, while signed API responses bypass redaction.

### Protocol and packages

- Protocol 0.2. The server accepts 0.1 and 0.2 requests; 0.1 clients never see credential
  features. New schemas: `grant_credential` (claims), `status_list`, `signed_receipt`, request
  and response messages; `receipt.authority` is added.
- New error codes: `CREDENTIAL_INVALID` (403), `ISSUER_UNTRUSTED` (403), `CREDENTIAL_REVOKED`
  (403), `CREDENTIAL_STATUS_UNAVAILABLE` (503, retry later).
- A new package, `@verified-action-protocol/credentials`, holds signing, chain verification,
  status lists and receipt verification, with no dependency beyond `node:crypto` and the protocol
  package, so another organization can verify without running VAP.
- SDK: `acceptCredential`, `delegate`, `mintCredential`, `signedReceipt`; CLI: `vap credential
  verify`, `vap receipt verify`. The MCP bridge is unchanged in this release.

## Consequences

- An issuer must be reachable for its status list; its outage blocks dispatch under its
  credentials. This is deliberate: authority that cannot be checked is not used.
- Subjects are identified by the receiver's authentication (verified email under OIDC). The
  receiver still assigns local roles; a credential alone does not create a principal.
- Credentials carry `authorized_by` principal ids to the audience. Operators should know that the
  identifier they authenticate with is disclosed to the organizations they authorize.
- Out of scope: W3C Verifiable Credentials and DIDs, hardware-backed keys, cross-deployment
  exactly-once, and portable counting limits.

## Tests

Unit: signing and verification, rejection of other `alg` values, `none`, `kid` mismatch, tampered
payload or signature, wrong `aud` or `sub`, expired or not-yet-valid links, every narrowing rule,
depth, chain length and parent digest. Conformance: an issuer and a receiver deployment in one
harness, with credential acceptance, delegation and signed receipts end to end. Faults: revocation
before acceptance and between acceptance and dispatch, a revoked middle link, an unreachable
status list. Security: scope above the trust cap, replay to another audience or subject, signature
stripping, credentials kept out of logs and evidence.
