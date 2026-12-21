import { safeRequest, type NetworkPolicy } from "@verified-action-protocol/adapters";
import { decodeJwsParts, type JwksDocument } from "@verified-action-protocol/credentials";
import type { CredentialRemoteResolver } from "@verified-action-protocol/core";
import { VapError } from "@verified-action-protocol/protocol";

export interface HttpCredentialResolverOptions {
  isolatedTestMode: boolean;
  clock?: () => number;
  timeoutMs?: number;
  jwksCacheMs?: number;
  /** Optional upper bound on status list caching (still never exceeds the status list's own exp). */
  maxStatusCacheMs?: number;
}

interface CachedJwks {
  jwks: JwksDocument;
  fetchedAt: number;
  expiresAt: number;
}

interface CachedStatus {
  jws: string;
  expiresAt: number;
}

/**
 * SSRF-guarded HTTP resolver for external VAP issuer JWKS and revocation status lists.
 * Always executes outside database transactions and fails closed with CREDENTIAL_STATUS_UNAVAILABLE.
 */
export class HttpCredentialResolver implements CredentialRemoteResolver {
  private readonly policy: NetworkPolicy;
  private readonly clock: () => number;
  private readonly timeoutMs: number;
  private readonly jwksCacheMs: number;
  private readonly maxStatusCacheMs: number;
  private readonly jwksCache = new Map<string, CachedJwks>();
  private readonly statusCache = new Map<string, CachedStatus>();

  constructor(opts: HttpCredentialResolverOptions) {
    this.policy = { allowPrivateNetwork: opts.isolatedTestMode, isolatedTestMode: opts.isolatedTestMode };
    this.clock = opts.clock ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 5_000;
    this.jwksCacheMs = opts.jwksCacheMs ?? 5 * 60_000;
    this.maxStatusCacheMs = opts.maxStatusCacheMs ?? 60_000;
  }

  clearCache(): void {
    this.jwksCache.clear();
    this.statusCache.clear();
  }

  private splitUrl(rawUrl: string, label: string): { origin: string; path: string } {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `invalid ${label} URL`);
    }
    if (parsed.protocol !== "https:" && !(this.policy.isolatedTestMode && parsed.protocol === "http:")) {
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `${label} URL must use https`);
    }
    if (parsed.username || parsed.password) {
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `${label} URL must not contain credentials`);
    }
    return {
      origin: `${parsed.protocol}//${parsed.host}`,
      path: `${parsed.pathname}${parsed.search}`,
    };
  }

  async fetchJwks(issuer: string, jwksUrl: string, kid: string): Promise<JwksDocument> {
    const now = this.clock();
    const key = `${issuer}|${jwksUrl}`;
    const cached = this.jwksCache.get(key);
    if (cached && cached.expiresAt > now) {
      const hasKid = !kid || cached.jwks.keys.some((k) => k.kid === kid);
      // Avoid hammering an issuer for an unknown kid more than once every 5s.
      if (hasKid || now - cached.fetchedAt < 5_000) {
        return cached.jwks;
      }
    }

    const { origin, path } = this.splitUrl(jwksUrl, "JWKS");
    let res;
    try {
      res = await safeRequest({
        origin,
        path,
        method: "GET",
        headers: { accept: "application/json" },
        timeoutMs: this.timeoutMs,
        maxResponseBytes: 256 * 1024,
        policy: this.policy,
      });
    } catch (e) {
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `failed to fetch JWKS for ${issuer}`, { cause: e });
    }
    if (res.status !== 200 || res.truncated) {
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `JWKS endpoint for ${issuer} returned HTTP ${res.status}`);
    }
    let parsed: unknown = res.json;
    if (!parsed) {
      try {
        parsed = JSON.parse(res.text);
      } catch {
        throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `JWKS endpoint for ${issuer} returned invalid JSON`);
      }
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { keys?: unknown }).keys)) {
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `JWKS endpoint for ${issuer} did not return a keys array`);
    }
    const jwks = parsed as JwksDocument;
    this.jwksCache.set(key, { jwks, fetchedAt: now, expiresAt: now + this.jwksCacheMs });
    return jwks;
  }

  async fetchStatusList(issuer: string, statusUrl: string): Promise<string> {
    const now = this.clock();
    const key = `${issuer}|${statusUrl}`;
    const cached = this.statusCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.jws;
    }

    const { origin, path } = this.splitUrl(statusUrl, "status list");
    let res;
    try {
      res = await safeRequest({
        origin,
        path,
        method: "GET",
        headers: { accept: "application/vap-status+jwt, text/plain" },
        timeoutMs: this.timeoutMs,
        maxResponseBytes: 512 * 1024,
        policy: this.policy,
      });
    } catch (e) {
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `issuer status list for ${issuer} is unreachable`, { cause: e });
    }
    if (res.status !== 200 || res.truncated) {
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `issuer status list for ${issuer} returned HTTP ${res.status}`);
    }
    const jws = res.text.trim();
    if (!jws) {
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `issuer status list for ${issuer} was empty`);
    }

    let expiresAt = now + Math.min(this.maxStatusCacheMs, 30_000);
    try {
      const parts = decodeJwsParts(jws);
      if (typeof parts.payload.exp === "number" && Number.isFinite(parts.payload.exp)) {
        expiresAt = Math.min(parts.payload.exp * 1000, now + this.maxStatusCacheMs);
      }
    } catch {
      // Let verifyStatusList report the exact failure.
    }

    if (expiresAt > now) {
      this.statusCache.set(key, { jws, expiresAt });
    } else {
      this.statusCache.delete(key);
    }
    return jws;
  }
}
