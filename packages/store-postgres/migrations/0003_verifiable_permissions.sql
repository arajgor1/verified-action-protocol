-- VAP 0.2 (ADR 0009): issued grant credential registry and revocation tracking.
-- Never stores raw signed JWS strings; only metadata (jti, issuer, subject, audience, digests, expiry, revocation).

CREATE TABLE issued_credentials (
  jti                   text PRIMARY KEY,
  grant_id              text REFERENCES grants (id),
  issuer                text NOT NULL,
  subject               text NOT NULL,
  audience              text NOT NULL,
  authorized_by         text NOT NULL,
  parent_jti            text,
  parent_issuer         text,
  parent_digest         text,
  chain_digest          text NOT NULL,
  max_delegation_depth  integer NOT NULL CHECK (max_delegation_depth >= 0 AND max_delegation_depth <= 3),
  expires_at            timestamptz NOT NULL,
  revoked_at            timestamptz,
  created_at            timestamptz NOT NULL
);

CREATE INDEX issued_credentials_grant_idx ON issued_credentials (grant_id) WHERE grant_id IS NOT NULL;
CREATE INDEX issued_credentials_revoked_idx ON issued_credentials (expires_at) WHERE revoked_at IS NOT NULL;
CREATE INDEX issued_credentials_subject_idx ON issued_credentials (subject, created_at DESC);
