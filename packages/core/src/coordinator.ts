import {
  buildJwks,
  checkScopeNarrows,
  computeChainDigest,
  computeChainDigestFromTokens,
  decodeJwsParts,
  DEFAULT_CLOCK_TOLERANCE_SECONDS,
  DEFAULT_CREDENTIAL_TTL_SECONDS,
  DEFAULT_STATUS_TTL_SECONDS,
  defaultJwksUrl,
  defaultStatusUrl,
  jwsDigest,
  MAX_CREDENTIAL_TTL_SECONDS,
  mintGrantCredential,
  normalizeIssuerUrl,
  signLineage,
  signReceipt,
  signStatusList,
  verifyCredentialChain,
  verifyStatusList,
  type JwksDocument,
  type PublicJwk,
  type SigningKey,
  type TrustedIssuerConfig,
} from "@verified-action-protocol/credentials";
import {
  canonicalize,
  DENIAL_REASONS,
  keyedDigest,
  newId,
  PROTOCOL_VERSION,
  schemaValidator,
  VapError,
} from "@verified-action-protocol/protocol";
import type {
  ActionDescriptor,
  ActionListEntry,
  ActivityRecord,
  ActivityResult,
  Approval,
  ApprovalCreateRequest,
  Check,
  CostLimit,
  CredentialAcceptRequest,
  CredentialAcceptResponse,
  CredentialDelegateRequest,
  CredentialDelegateResponse,
  CredentialMintRequest,
  CredentialMintResponse,
  CredentialScope,
  DenialReason,
  Effect,
  ErrorCode,
  Evidence,
  Grant,
  GrantCreateRequest,
  GrantCredentialClaims,
  HumanEvidenceRequest,
  LineageFormat,
  LineageResponse,
  Observation,
  ObservationRequest,
  Operation,
  OperationCreateRequest,
  OperationEvent,
  OperatorResolutionRequest,
  Plan,
  PlanCreateRequest,
  Receipt,
  RecoverRequest,
  ReconcileResolution,
  SignedReceipt,
  Task,
  TaskCreateRequest,
  TaskOutcome,
  TaskReviseRequest,
} from "@verified-action-protocol/protocol";
import type { Adapter, AdapterContext, AdapterResult, ExecuteContext, LookupResult } from "./adapter.js";
import type { ArtifactStore } from "./artifacts.js";
import { costWithinLimit, effectiveCostLimit, estimateActionCost, fromMicros, toMicros, unboundedPerItemCost } from "./cost.js";
import type { CloudExecutor } from "./executor.js";
import type { ActivityFilter, Journal, JournalTx, OutboxItem, StoredOperation, StoredPlan } from "./journal.js";
import { buildLineageSummary, buildMermaidDiagram, buildProvDocument } from "./lineage.js";
import type { LineageOperationBundle, LineagePlanBundle, TaskLineageInput } from "./lineage.js";
import type { Logger } from "./log.js";
import { silentLogger } from "./log.js";
import { checkScopeWithinGrant, evaluateGrant, anyResourceMatch } from "./policy.js";
import { evaluatePredicate, PredicateError, predicatePaths, validatePredicate, jsonPointerGet } from "./predicate.js";
import type { Principal } from "./principal.js";
import { hasRole } from "./principal.js";
import { redact, redactString } from "./redact.js";
import type { AdapterRegistry } from "./registry.js";
import { expandTemplate } from "./template.js";
import { buildReceipt, evaluatePlan, evaluateTaskOutcome, latestAggregateEvidence, operationView, planView } from "./views.js";
import type { PlanEvaluation } from "./views.js";

export interface CredentialRemoteResolver {
  fetchJwks(issuer: string, jwksUrl: string, kid: string): Promise<JwksDocument>;
  fetchStatusList(issuer: string, statusUrl: string): Promise<string>;
}

export interface CoordinatorCredentialsConfig {
  issuerUrl: string | null;
  signingKey: SigningKey | null;
  retiredPublicKeys?: PublicJwk[];
  trustedIssuers?: TrustedIssuerConfig[];
  resolver?: CredentialRemoteResolver;
  statusTtlSeconds?: number;
  clockToleranceSeconds?: number;
}

export interface CoordinatorOptions {
  /** Deployment secret for keyed digests (plan digests, request-key digests). */
  digestKey: string | Uint8Array;
  /** Stable deployment identifier; part of every request-key scope. */
  deploymentId: string;
  clock?: () => number;
  log?: Logger;
  executor?: CloudExecutor | null;
  artifacts?: ArtifactStore | null;
  credentials?: CoordinatorCredentialsConfig | null;
  claimLeaseMs?: number;
  defaultPlanTtlSeconds?: number;
  requestKeyRetentionMs?: number;
  operationRetentionMs?: number;
  maxReconcileAttempts?: number;
  maxDispatchAttempts?: number;
  maxObservationBytes?: number;
  defaultExecutionTimeoutMs?: number;
  maxExecutionTimeoutMs?: number;
  cancelPollMs?: number;
  /** Number of denials by one principal under one grant within repeatedDenialsWindowMs before flagging (ADR 0010). */
  repeatedDenialsThreshold?: number;
  /** Sliding window in milliseconds for repeated-denial detection (default 10 minutes). */
  repeatedDenialsWindowMs?: number;
  /** Action taken when repeated denials trip: "flag" (default) or "suspend_task". */
  onRepeatedDenials?: "flag" | "suspend_task";
}

export interface RecordActivityInput {
  principal: string;
  method: string;
  grant_id?: string | null;
  task_id?: string | null;
  plan_id?: string | null;
  operation_id?: string | null;
  action_id?: string | null;
  resources?: string[];
  arguments?: unknown;
  result: ActivityResult;
  error_code?: ErrorCode | null;
  denial_reason?: DenialReason | null;
  flagged?: boolean;
  detail?: string | null;
}

interface ActivityCtx {
  grant_id: string | null;
  task_id: string | null;
  plan_id: string | null;
  operation_id: string | null;
  action_id: string | null;
  resources: string[];
  arguments?: unknown;
  /** Internal denial reason override (used when the wire error stays opaque, e.g. NOT_FOUND for cross-principal access). */
  denial_reason?: DenialReason | null;
}

/** Longest check deadline the API runs synchronously; longer checks go to a worker. */
export const SYNC_VERIFY_MAX_SECONDS = 20;

const VERIFIER_LIMITATION = "verifier runs inside the VAP runtime process; this is a distinct read of persisted state, not organizational or cryptographic independence";

class AcceptRace extends Error {}
class RecheckDenied extends Error {
  constructor(readonly error: VapError) {
    super(error.message);
  }
}

/** Matches the status_list schema's maxItems: a longer list is refused, never truncated. */
const STATUS_LIST_MAX_ENTRIES = 10_000;
/** How long a signed status list is reused before it is rebuilt (well under its 60 s lifetime). */
const STATUS_LIST_CACHE_MS = 5_000;

type DispatchStep =
  | { kind: "lost" }
  | { kind: "final"; op: StoredOperation }
  | { kind: "reconcile" }
  | { kind: "deferred"; reason: string }
  | { kind: "execute"; op: StoredOperation; plan: StoredPlan; attempt: number };

export interface DispatchSummary {
  operation_id: string;
  result: "claimed_elsewhere" | "claim_lost" | "already_final" | "denied" | "deferred" | "executed" | "reconciled" | "cancelled";
  execution_status?: string;
}

export class Coordinator {
  readonly journal: Journal;
  readonly registry: AdapterRegistry;
  readonly log: Logger;
  private readonly key: string | Uint8Array;
  private readonly deploymentId: string;
  private readonly clock: () => number;
  private readonly executor: CloudExecutor | null;
  private readonly artifacts: ArtifactStore | null;
  private readonly credCfg: CoordinatorCredentialsConfig | null;
  private statusListGeneration = 0;
  private statusListCache: { jws: string; at: number; gen: number; kid: string } | null = null;
  private statusListPending: { promise: Promise<string>; gen: number; kid: string } | null = null;
  private readonly syncVerifications = new Map<string, number>();
  readonly opts: Required<Omit<CoordinatorOptions, "digestKey" | "deploymentId" | "clock" | "log" | "executor" | "artifacts" | "credentials">>;

  constructor(journal: Journal, registry: AdapterRegistry, options: CoordinatorOptions) {
    if (typeof options.digestKey === "string" ? options.digestKey.length < 32 : options.digestKey.byteLength < 32) {
      throw new Error("digestKey must be at least 32 bytes");
    }
    this.journal = journal;
    this.registry = registry;
    this.key = options.digestKey;
    this.deploymentId = options.deploymentId;
    this.clock = options.clock ?? Date.now;
    this.log = options.log ?? silentLogger;
    this.executor = options.executor ?? null;
    this.artifacts = options.artifacts ?? null;
    this.credCfg = options.credentials ?? null;
    this.opts = {
      claimLeaseMs: options.claimLeaseMs ?? 30_000,
      defaultPlanTtlSeconds: options.defaultPlanTtlSeconds ?? 300,
      requestKeyRetentionMs: options.requestKeyRetentionMs ?? 7 * 24 * 3600_000,
      operationRetentionMs: options.operationRetentionMs ?? 30 * 24 * 3600_000,
      maxReconcileAttempts: options.maxReconcileAttempts ?? 5,
      maxDispatchAttempts: options.maxDispatchAttempts ?? 3,
      maxObservationBytes: options.maxObservationBytes ?? 64 * 1024,
      defaultExecutionTimeoutMs: options.defaultExecutionTimeoutMs ?? 60_000,
      maxExecutionTimeoutMs: options.maxExecutionTimeoutMs ?? 15 * 60_000,
      cancelPollMs: options.cancelPollMs ?? 500,
      repeatedDenialsThreshold: options.repeatedDenialsThreshold ?? 5,
      repeatedDenialsWindowMs: options.repeatedDenialsWindowMs ?? 10 * 60_000,
      onRepeatedDenials: options.onRepeatedDenials ?? "flag",
    };
  }

  now(): number {
    return this.clock();
  }

  private iso(ms = this.clock()): string {
    return new Date(ms).toISOString();
  }

  private tx<T>(fn: (tx: JournalTx) => Promise<T>): Promise<T> {
    return this.journal.transaction(fn);
  }

  /**
   * Appends one activity row in its own transaction so a rolled-back policy check
   * never drops a denied request (ADR 0010). Raw argument values are never persisted.
   */
  async recordActivity(input: RecordActivityInput): Promise<void> {
    const nowMs = this.clock();
    const at = this.iso(nowMs);
    let arguments_digest: string | null = null;
    let arguments_bytes: number | null = null;
    if (input.arguments !== undefined) {
      let serialized = "";
      try {
        serialized = JSON.stringify(input.arguments) ?? "";
      } catch {
        serialized = "[unserializable]";
      }
      arguments_bytes = Buffer.byteLength(serialized, "utf8");
      try {
        arguments_digest = keyedDigest(this.key, { v: 1, method: input.method, arguments: input.arguments });
      } catch {
        arguments_digest = keyedDigest(this.key, { v: 1, method: input.method, raw: serialized });
      }
    }
    const resources = [...new Set((input.resources ?? []).filter((r): r is string => typeof r === "string" && r.length > 0))]
      .slice(0, 16)
      .map((r) => redactString(r, 2048));
    const record: ActivityRecord = {
      protocol_version: PROTOCOL_VERSION,
      id: newId("act"),
      at,
      principal: input.principal,
      method: input.method,
      grant_id: input.grant_id ?? null,
      task_id: input.task_id ?? null,
      plan_id: input.plan_id ?? null,
      operation_id: input.operation_id ?? null,
      action_id: input.action_id ?? null,
      resources,
      arguments_digest,
      arguments_bytes,
      result: input.result,
      error_code: input.error_code ?? null,
      denial_reason: input.denial_reason ?? null,
      flagged: input.flagged === true,
      detail: input.detail ? redactString(input.detail, 512) : null,
    };
    try {
      await this.tx(async (tx) => {
        await tx.insertActivity(record);
        if (record.result === "denied" && record.grant_id && record.method !== "principal.denials_repeated") {
          const threshold = this.opts.repeatedDenialsThreshold;
          const windowStart = this.iso(nowMs - this.opts.repeatedDenialsWindowMs);
          const count = await tx.countRecentDenials(record.grant_id, record.principal, windowStart);
          if (threshold > 0 && count >= threshold && count % threshold === 0) {
            const flagDetail = `principal collected ${count} denials under grant ${record.grant_id} within ${Math.round(this.opts.repeatedDenialsWindowMs / 1000)}s`;
            await tx.insertActivity({
              protocol_version: PROTOCOL_VERSION,
              id: newId("act"),
              at,
              principal: record.principal,
              method: "principal.denials_repeated",
              grant_id: record.grant_id,
              task_id: record.task_id,
              plan_id: null,
              operation_id: null,
              action_id: record.action_id,
              resources: [],
              arguments_digest: null,
              arguments_bytes: null,
              result: "denied",
              error_code: record.error_code,
              denial_reason: record.denial_reason,
              flagged: true,
              detail: redactString(flagDetail, 512),
            });
            this.log.warn("repeated denials detected", {
              principal: record.principal,
              grant_id: record.grant_id,
              task_id: record.task_id,
              count,
              window_ms: this.opts.repeatedDenialsWindowMs,
              action: this.opts.onRepeatedDenials,
            });
            if (this.opts.onRepeatedDenials === "suspend_task" && record.task_id) {
              await tx.suspendTask(record.task_id, at, flagDetail);
            }
          }
        }
      });
    } catch (e) {
      this.log.warn("activity record write failed", { method: input.method, error: e instanceof Error ? e.message : String(e) });
    }
  }

  private async withActivity<T>(
    principal: Principal,
    method: string,
    init: Partial<ActivityCtx>,
    fn: (act: ActivityCtx) => Promise<T>,
  ): Promise<T> {
    const act: ActivityCtx = {
      grant_id: init.grant_id ?? null,
      task_id: init.task_id ?? null,
      plan_id: init.plan_id ?? null,
      operation_id: init.operation_id ?? null,
      action_id: init.action_id ?? null,
      resources: init.resources ? [...init.resources] : [],
      arguments: init.arguments,
    };
    try {
      const res = await fn(act);
      await this.recordActivity({
        principal: principal.id,
        method,
        grant_id: act.grant_id,
        task_id: act.task_id,
        plan_id: act.plan_id,
        operation_id: act.operation_id,
        action_id: act.action_id,
        resources: act.resources,
        arguments: act.arguments,
        result: "allowed",
      });
      return res;
    } catch (e) {
      const err = e instanceof VapError ? e : null;
      const rawReason = act.denial_reason ?? err?.details?.denial_reason;
      const inferredReason: DenialReason | null =
        typeof rawReason === "string" && (DENIAL_REASONS as readonly string[]).includes(rawReason)
          ? (rawReason as DenialReason)
          : err?.code === "CREDENTIAL_REVOKED"
            ? "credential_revoked"
            : err?.code === "CREDENTIAL_INVALID" || err?.code === "ISSUER_UNTRUSTED"
              ? "credential_invalid"
              : null;
      const isDenied =
        inferredReason !== null ||
        err?.code === "FORBIDDEN" ||
        err?.code === "APPROVAL_REQUIRED" ||
        err?.code === "LIMIT_EXCEEDED" ||
        err?.code === "CREDENTIAL_INVALID" ||
        err?.code === "ISSUER_UNTRUSTED" ||
        err?.code === "CREDENTIAL_REVOKED";
      await this.recordActivity({
        principal: principal.id,
        method,
        grant_id: act.grant_id,
        task_id: act.task_id,
        plan_id: act.plan_id,
        operation_id: act.operation_id,
        action_id: act.action_id,
        resources: act.resources,
        arguments: act.arguments,
        result: isDenied ? "denied" : "error",
        error_code: err?.code ?? "INTERNAL",
        denial_reason: inferredReason,
        detail: err ? err.message : "internal error",
      });
      throw e;
    }
  }

  async listActivity(
    p: Principal,
    filter: { task_id?: string; grant_id?: string; principal?: string; flagged?: boolean; result?: ActivityResult; limit?: number } = {},
  ): Promise<ActivityRecord[]> {
    const privileged = hasRole(p, "operator") || hasRole(p, "viewer");
    if (!privileged && filter.principal && filter.principal !== p.id) {
      throw new VapError("FORBIDDEN", "operator or viewer role required to view another principal's activity");
    }
    return this.tx(async (tx) => {
      if (!privileged && filter.task_id) {
        const task = await tx.getTask(filter.task_id);
        if (!task || task.owner !== p.id) throw new VapError("NOT_FOUND", "task not found");
      }
      const q: ActivityFilter = {
        principal: privileged ? filter.principal : p.id,
        grant_id: filter.grant_id,
        task_id: filter.task_id,
        flagged: filter.flagged,
        result: filter.result,
        limit: Math.min(Math.max(filter.limit ?? 100, 1), 500),
      };
      return tx.listActivity(q);
    });
  }

  private ctx(principal: string, taskId: string, operationId: string | null, deadlineMs: number, allowedTargets: string[], signal?: AbortSignal): AdapterContext {
    return {
      principal,
      taskId,
      operationId,
      deadline: this.clock() + deadlineMs,
      signal: signal ?? AbortSignal.timeout(deadlineMs),
      allowedTargets,
      log: this.log.child({ operation_id: operationId, task_id: taskId }),
    };
  }

  // ---------------------------------------------------------------- verifiable permissions (ADR 0009)

  get issuerUrl(): string | null {
    return this.credCfg?.issuerUrl ? normalizeIssuerUrl(this.credCfg.issuerUrl) : null;
  }

  get jwksUri(): string | null {
    return this.issuerUrl ? defaultJwksUrl(this.issuerUrl) : null;
  }

  get statusUri(): string | null {
    return this.issuerUrl ? defaultStatusUrl(this.issuerUrl) : null;
  }

  jwks(): JwksDocument {
    const keys: PublicJwk[] = [];
    if (this.credCfg?.signingKey) keys.push(this.credCfg.signingKey.publicJwk);
    if (this.credCfg?.retiredPublicKeys) keys.push(...this.credCfg.retiredPublicKeys);
    return buildJwks(keys);
  }

  private requireSigning(): { signingKey: SigningKey; issuerUrl: string } {
    if (!this.credCfg?.signingKey || !this.credCfg.issuerUrl) {
      throw new VapError("CAPABILITY_UNAVAILABLE", "deployment signing key and VAP_ISSUER_URL are not configured");
    }
    return { signingKey: this.credCfg.signingKey, issuerUrl: normalizeIssuerUrl(this.credCfg.issuerUrl) };
  }

  private trustedIssuersMap(includeSelfForDelegate = false): Map<string, TrustedIssuerConfig> {
    const map = new Map<string, TrustedIssuerConfig>();
    for (const cfg of this.credCfg?.trustedIssuers ?? []) {
      map.set(normalizeIssuerUrl(cfg.issuer), cfg);
    }
    if (includeSelfForDelegate && this.credCfg?.issuerUrl && this.credCfg.signingKey) {
      const selfIss = normalizeIssuerUrl(this.credCfg.issuerUrl);
      if (!map.has(selfIss)) {
        map.set(selfIss, {
          issuer: selfIss,
          jwks_url: defaultJwksUrl(selfIss),
          status_url: defaultStatusUrl(selfIss),
          cap: {
            max_risk_ceiling: 3,
            allowed_actions: ["*"],
            allowed_targets: ["issue://*", "cli://*", "workspace://*", "http://*", "https://*", "browser://*"],
          },
        });
      }
    }
    return map;
  }

  private async resolveIssuerJwks(issuer: string, jwksUrl: string, kid: string): Promise<JwksDocument> {
    const normIss = normalizeIssuerUrl(issuer);
    if (this.issuerUrl && normIss === this.issuerUrl) {
      return this.jwks();
    }
    if (!this.credCfg?.resolver) {
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `no credential resolver configured to fetch JWKS for ${normIss}`);
    }
    return this.credCfg.resolver.fetchJwks(normIss, jwksUrl, kid);
  }

  private async resolveIssuerStatusList(issuer: string, statusUrl: string): Promise<string> {
    const normIss = normalizeIssuerUrl(issuer);
    if (this.issuerUrl && normIss === this.issuerUrl) {
      return this.signedStatusList();
    }
    if (!this.credCfg?.resolver) {
      throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `no credential resolver configured to fetch status list for ${normIss}`);
    }
    return this.credCfg.resolver.fetchStatusList(normIss, statusUrl);
  }

  /**
   * The signed revocation status list (`typ: vap-status+jwt`). The list is served without
   * authentication, so it is reused for up to STATUS_LIST_CACHE_MS and built at most once at a
   * time; a revocation in this process invalidates it at once. Other processes (another API
   * replica, the worker) see a revocation within the cache age; receivers cache longer anyway.
   */
  async signedStatusList(): Promise<string> {
    const { signingKey } = this.requireSigning();
    const nowMs = this.clock();
    const gen = this.statusListGeneration;
    const cached = this.statusListCache;
    if (cached && cached.gen === gen && cached.kid === signingKey.kid && nowMs >= cached.at && nowMs - cached.at < STATUS_LIST_CACHE_MS) {
      return cached.jws;
    }
    const pending = this.statusListPending;
    if (pending && pending.gen === gen && pending.kid === signingKey.kid) return pending.promise;
    const promise = this.buildStatusList(signingKey, nowMs).then((jws) => {
      if (this.statusListGeneration === gen) this.statusListCache = { jws, at: nowMs, gen, kid: signingKey.kid };
      return jws;
    });
    this.statusListPending = { promise, gen, kid: signingKey.kid };
    try {
      return await promise;
    } finally {
      if (this.statusListPending?.promise === promise) this.statusListPending = null;
    }
  }

  /** Drops the cached status list so the next request reflects a revocation made here. */
  private invalidateStatusList(): void {
    this.statusListGeneration++;
    this.statusListCache = null;
  }

  private async buildStatusList(signingKey: SigningKey, nowMs: number): Promise<string> {
    const issuerUrl = this.requireSigning().issuerUrl;
    const nowSec = Math.floor(nowMs / 1000);
    const ttl = this.credCfg?.statusTtlSeconds ?? DEFAULT_STATUS_TTL_SECONDS;
    const rows = await this.tx((tx) => tx.listActiveRevokedCredentials(this.iso(nowMs), STATUS_LIST_MAX_ENTRIES + 1));
    if (rows.length > STATUS_LIST_MAX_ENTRIES) {
      // A truncated list would silently un-revoke credentials; publish nothing so verifiers fail closed.
      this.log.error("revocation status list exceeds its maximum size; refusing to publish a truncated list", {
        max_entries: STATUS_LIST_MAX_ENTRIES,
      });
      throw new VapError("UNAVAILABLE", `more than ${STATUS_LIST_MAX_ENTRIES} unexpired credentials are revoked; the status list cannot be published`);
    }
    return signStatusList(
      {
        iss: issuerUrl,
        iat: nowSec,
        exp: nowSec + ttl,
        revoked: rows.map((r) => ({ jti: r.jti, exp: Math.floor(Date.parse(r.expires_at) / 1000) })),
      },
      signingKey,
    );
  }

  /**
   * Checks live/cached revocation status and expiry for every link backing a credential grant.
   * MUST always be called OUTSIDE any database transaction.
   */
  async checkGrantCredentialStatus(grant: Grant): Promise<void> {
    if (grant.source?.kind !== "credential") return;
    const nowSec = Math.floor(this.clock() / 1000);
    const tol = this.credCfg?.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS;
    const trustMap = this.trustedIssuersMap(false);
    for (const link of grant.source.links) {
      if (nowSec - tol >= link.exp) {
        throw new VapError("CREDENTIAL_INVALID", `backing credential ${link.jti} has expired`, {
          details: { denial_reason: "credential_invalid", jti: link.jti },
        });
      }
      const normIss = normalizeIssuerUrl(link.iss);
      const cfg = trustMap.get(normIss);
      if (!cfg) {
        throw new VapError("ISSUER_UNTRUSTED", `backing credential issuer ${normIss} is no longer trusted`, {
          details: { denial_reason: "credential_invalid", issuer: normIss },
        });
      }
      const jwksUrl = cfg.jwks_url ?? defaultJwksUrl(normIss);
      const statusUrl = cfg.status_url ?? defaultStatusUrl(normIss);
      let statusJws: string;
      try {
        statusJws = await this.resolveIssuerStatusList(normIss, statusUrl);
      } catch (e) {
        if (e instanceof VapError) throw e;
        throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `unable to verify revocation status for ${normIss}`, { cause: e });
      }
      // Pass the status list's kid so a key the cached JWKS lacks (after rotation) is refetched.
      let statusKid = "";
      try {
        const kid = decodeJwsParts(statusJws).header.kid;
        if (typeof kid === "string") statusKid = kid;
      } catch {
        // verifyStatusList reports the malformed list below.
      }
      let jwks: JwksDocument;
      try {
        jwks = await this.resolveIssuerJwks(normIss, jwksUrl, statusKid);
      } catch (e) {
        if (e instanceof VapError) throw e;
        throw new VapError("CREDENTIAL_STATUS_UNAVAILABLE", `unable to fetch JWKS for ${normIss}`, { cause: e });
      }
      const { revokedJtis } = await verifyStatusList(statusJws, normIss, jwks, nowSec, tol);
      if (revokedJtis.has(link.jti)) {
        throw new VapError("CREDENTIAL_REVOKED", `backing credential ${link.jti} from ${normIss} has been revoked`, {
          details: { denial_reason: "credential_revoked", jti: link.jti, issuer: normIss },
        });
      }
    }
  }

  /** Operator-only: mints a root Ed25519 grant credential from an existing local grant. */
  async mintCredential(operator: Principal, grantId: string, req: CredentialMintRequest): Promise<CredentialMintResponse> {
    return this.withActivity(operator, "credential.mint", { grant_id: grantId }, async () => {
      this.requireRole(operator, "operator");
      const { signingKey, issuerUrl } = this.requireSigning();
      const nowMs = this.clock();
      const nowSec = Math.floor(nowMs / 1000);
      const nowIso = this.iso(nowMs);

      const grant = await this.tx((tx) => tx.getGrant(grantId));
      if (!grant) throw new VapError("NOT_FOUND", "grant not found");
      if (grant.revoked_at !== null) {
        throw new VapError("FORBIDDEN", "cannot mint credential from a revoked grant", { details: { denial_reason: "grant_revoked" } });
      }
      const grantExpSec = Math.floor(Date.parse(grant.expires_at) / 1000);
      if (grantExpSec <= nowSec) {
        throw new VapError("FORBIDDEN", "cannot mint credential from an expired grant", { details: { denial_reason: "grant_expired" } });
      }

      const grantScope: CredentialScope = {
        allowed_actions: [...grant.allowed_actions],
        allowed_targets: [...grant.allowed_targets],
        risk_ceiling: grant.risk_ceiling,
        preauthorized_actions: [...grant.preauthorized_actions],
        max_items_per_operation: grant.limits.max_items_per_operation,
        max_cost: grant.limits.max_cost ?? null,
      };
      const requestedScope: CredentialScope = req.scope
        ? {
            allowed_actions: req.scope.allowed_actions ?? grantScope.allowed_actions,
            allowed_targets: req.scope.allowed_targets ?? grantScope.allowed_targets,
            risk_ceiling: req.scope.risk_ceiling ?? grantScope.risk_ceiling,
            preauthorized_actions: req.scope.preauthorized_actions ?? grantScope.preauthorized_actions,
            max_items_per_operation:
              req.scope.max_items_per_operation !== undefined ? req.scope.max_items_per_operation : grantScope.max_items_per_operation,
            max_cost: req.scope.max_cost !== undefined ? req.scope.max_cost : grantScope.max_cost,
          }
        : grantScope;

      const violations = checkScopeNarrows(requestedScope, grantScope);
      if (violations.length > 0) {
        throw new VapError("CREDENTIAL_INVALID", `credential scope exceeds grant: ${violations.join("; ")}`);
      }

      const ttl = Math.min(req.expires_in_seconds ?? DEFAULT_CREDENTIAL_TTL_SECONDS, MAX_CREDENTIAL_TTL_SECONDS);
      const expSec = Math.min(nowSec + ttl, grantExpSec);
      if (expSec <= nowSec) {
        throw new VapError("FORBIDDEN", "grant expires too soon to mint a credential", { details: { denial_reason: "grant_expired" } });
      }

      const maxDepth = req.max_delegation_depth ?? 0;
      const audience = normalizeIssuerUrl(req.audience);
      const jti = newId("crd");
      const claims: GrantCredentialClaims = {
        iss: issuerUrl,
        sub: grant.principal,
        aud: audience,
        iat: nowSec,
        nbf: nowSec,
        exp: expSec,
        jti,
        vap: {
          authorized_by: operator.id,
          scope: requestedScope,
          max_delegation_depth: maxDepth,
          parent: null,
          status: defaultStatusUrl(issuerUrl),
        },
      };

      const token = mintGrantCredential(claims, signingKey);
      const digest = jwsDigest(token);
      const chainDigest = computeChainDigest([digest]);
      const expiresAt = new Date(expSec * 1000).toISOString();

      await this.tx((tx) =>
        tx.insertIssuedCredential({
          jti,
          grant_id: grant.id,
          issuer: issuerUrl,
          subject: grant.principal,
          audience,
          authorized_by: operator.id,
          parent_jti: null,
          parent_issuer: null,
          parent_digest: null,
          chain_digest: chainDigest,
          max_delegation_depth: maxDepth,
          expires_at: expiresAt,
          revoked_at: null,
          created_at: nowIso,
        }),
      );

      return {
        protocol_version: PROTOCOL_VERSION,
        jti,
        grant_id: grant.id,
        issuer: issuerUrl,
        subject: grant.principal,
        audience,
        expires_at: expiresAt,
        max_delegation_depth: maxDepth,
        credential: token,
        chain: [token],
        chain_digest: chainDigest,
      };
    });
  }

  /**
   * Verifies a presented credential chain (outside any DB transaction), intersects its scope with
   * configured trust caps, and creates a local credential-backed grant for the caller.
   */
  async acceptCredential(caller: Principal, req: CredentialAcceptRequest): Promise<CredentialAcceptResponse> {
    return this.withActivity(caller, "credential.accept", {}, async (act) => {
      // A credential grants authority to an existing agent; it never confers the agent role.
      this.requireRole(caller, "agent");
      if (!this.issuerUrl) {
        throw new VapError("CAPABILITY_UNAVAILABLE", "VAP_ISSUER_URL is not configured for accepting credentials");
      }
      const nowSec = Math.floor(this.clock() / 1000);
      const verified = await verifyCredentialChain(req.chain, {
        trustedIssuers: this.trustedIssuersMap(false),
        expectedAudience: this.issuerUrl,
        expectedSubject: caller.id,
        resolveJwks: (issuer, jwksUrl, kid) => this.resolveIssuerJwks(issuer, jwksUrl, kid),
        resolveStatusList: (issuer, statusUrl) => this.resolveIssuerStatusList(issuer, statusUrl),
        nowSec,
        clockToleranceSec: this.credCfg?.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS,
      });

      const grant: Grant = {
        protocol_version: PROTOCOL_VERSION,
        id: newId("grt"),
        principal: caller.id,
        allowed_actions: verified.effectiveScope.allowed_actions,
        allowed_targets: verified.effectiveScope.allowed_targets,
        risk_ceiling: verified.effectiveScope.risk_ceiling,
        preauthorized_actions: verified.effectiveScope.preauthorized_actions,
        limits: {
          max_operations: null,
          max_items_per_operation: verified.effectiveScope.max_items_per_operation,
          max_concurrent_operations: null,
          ...(verified.effectiveScope.max_cost ? { max_cost: verified.effectiveScope.max_cost } : {}),
        },
        expires_at: verified.expiresAt,
        revocation_revision: 0,
        revoked_at: null,
        issuer: verified.links[0].claims.vap.authorized_by,
        created_at: this.iso(),
        source: {
          kind: "credential",
          chain_digest: verified.chainDigest,
          issuers: verified.issuers,
          jtis: verified.jtis,
          links: verified.links.map((l) => l.summary),
        },
      };

      await this.tx((tx) => tx.insertGrant(grant));
      act.grant_id = grant.id;
      return {
        protocol_version: PROTOCOL_VERSION,
        grant,
        chain_digest: verified.chainDigest,
      };
    });
  }

  /**
   * Mints a narrower child credential link from a presented chain belonging to the caller.
   * Verification of the parent chain runs outside any DB transaction.
   */
  async delegateCredential(caller: Principal, req: CredentialDelegateRequest): Promise<CredentialDelegateResponse> {
    return this.withActivity(caller, "credential.delegate", {}, async () => {
      this.requireRole(caller, "agent");
      const { signingKey, issuerUrl } = this.requireSigning();
      const nowMs = this.clock();
      const nowSec = Math.floor(nowMs / 1000);
      const nowIso = this.iso(nowMs);

      const lastToken = req.chain[req.chain.length - 1];
      if (!lastToken) throw new VapError("CREDENTIAL_INVALID", "delegation chain must be non-empty");
      const trustMap = this.trustedIssuersMap(true);

      let parentExpectedAud = issuerUrl;
      try {
        const parts = lastToken.split(".");
        if (parts.length === 3) {
          const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { iss?: unknown; aud?: unknown };
          if (typeof parsed.iss === "string" && normalizeIssuerUrl(parsed.iss) === issuerUrl && typeof parsed.aud === "string") {
            parentExpectedAud = normalizeIssuerUrl(parsed.aud);
          }
        }
      } catch {
        // verifyCredentialChain will report CREDENTIAL_INVALID
      }

      const verified = await verifyCredentialChain(req.chain, {
        trustedIssuers: trustMap,
        expectedAudience: parentExpectedAud,
        expectedSubject: caller.id,
        resolveJwks: (issuer, jwksUrl, kid) => this.resolveIssuerJwks(issuer, jwksUrl, kid),
        resolveStatusList: (issuer, statusUrl) => this.resolveIssuerStatusList(issuer, statusUrl),
        nowSec,
        clockToleranceSec: this.credCfg?.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS,
      });

      const leaf = verified.leaf;
      if (leaf.claims.vap.max_delegation_depth < 1) {
        throw new VapError("CREDENTIAL_INVALID", "parent credential does not permit delegation (max_delegation_depth is 0)");
      }
      const childDepth = req.max_delegation_depth ?? leaf.claims.vap.max_delegation_depth - 1;
      if (childDepth < 0 || childDepth >= leaf.claims.vap.max_delegation_depth) {
        throw new VapError(
          "CREDENTIAL_INVALID",
          `delegated max_delegation_depth (${childDepth}) must be strictly less than parent (${leaf.claims.vap.max_delegation_depth})`,
        );
      }

      const parentScope = leaf.claims.vap.scope;
      const childScope: CredentialScope = req.scope
        ? {
            allowed_actions: req.scope.allowed_actions ?? parentScope.allowed_actions,
            allowed_targets: req.scope.allowed_targets ?? parentScope.allowed_targets,
            risk_ceiling: req.scope.risk_ceiling ?? parentScope.risk_ceiling,
            preauthorized_actions: req.scope.preauthorized_actions ?? parentScope.preauthorized_actions,
            max_items_per_operation:
              req.scope.max_items_per_operation !== undefined ? req.scope.max_items_per_operation : parentScope.max_items_per_operation,
            max_cost: req.scope.max_cost !== undefined ? req.scope.max_cost : parentScope.max_cost,
          }
        : parentScope;

      const violations = checkScopeNarrows(childScope, parentScope);
      if (violations.length > 0) {
        throw new VapError("CREDENTIAL_INVALID", `delegated scope widens parent scope: ${violations.join("; ")}`);
      }

      const ttl = Math.min(req.expires_in_seconds ?? DEFAULT_CREDENTIAL_TTL_SECONDS, MAX_CREDENTIAL_TTL_SECONDS);
      const expSec = Math.min(nowSec + ttl, leaf.claims.exp);
      if (expSec <= nowSec) {
        throw new VapError("CREDENTIAL_INVALID", "parent credential expires too soon to delegate");
      }

      const audience = normalizeIssuerUrl(req.audience);
      const jti = newId("crd");
      const childClaims: GrantCredentialClaims = {
        iss: issuerUrl,
        sub: req.subject,
        aud: audience,
        iat: nowSec,
        nbf: nowSec,
        exp: expSec,
        jti,
        vap: {
          authorized_by: caller.id,
          scope: childScope,
          max_delegation_depth: childDepth,
          parent: {
            iss: leaf.summary.iss,
            jti: leaf.summary.jti,
            digest: leaf.digest,
          },
          status: defaultStatusUrl(issuerUrl),
        },
      };

      const childToken = mintGrantCredential(childClaims, signingKey);
      const newChain = [...req.chain, childToken];
      const chainDigest = computeChainDigestFromTokens(newChain);
      const expiresAt = new Date(expSec * 1000).toISOString();

      await this.tx((tx) =>
        tx.insertIssuedCredential({
          jti,
          grant_id: null,
          issuer: issuerUrl,
          subject: req.subject,
          audience,
          authorized_by: caller.id,
          parent_jti: leaf.summary.jti,
          parent_issuer: leaf.summary.iss,
          parent_digest: leaf.digest,
          chain_digest: chainDigest,
          max_delegation_depth: childDepth,
          expires_at: expiresAt,
          revoked_at: null,
          created_at: nowIso,
        }),
      );

      return {
        protocol_version: PROTOCOL_VERSION,
        jti,
        issuer: issuerUrl,
        subject: req.subject,
        audience,
        expires_at: expiresAt,
        max_delegation_depth: childDepth,
        credential: childToken,
        chain: newChain,
        chain_digest: chainDigest,
      };
    });
  }

  /** Revokes one issued credential by jti (operator-only; takes effect on the next status list). */
  async revokeIssuedCredential(operator: Principal, jti: string): Promise<boolean> {
    return this.withActivity(operator, "credential.revoke", {}, async () => {
      this.requireRole(operator, "operator");
      const revoked = await this.tx((tx) => tx.revokeIssuedCredential(jti, this.iso()));
      this.invalidateStatusList();
      return revoked;
    });
  }

  // ---------------------------------------------------------------- read authorization

  /** Owner (the grant's principal) or an operator/viewer may read. Others get NOT_FOUND. */
  private canRead(p: Principal, ownerId: string): boolean {
    return p.id === ownerId || hasRole(p, "operator") || hasRole(p, "viewer");
  }

  /**
   * Calls that cause destination reads or change journal state (observe, verify, reconcile)
   * need the owner or an operator. Viewers are read-only.
   */
  private canAct(p: Principal, ownerId: string): boolean {
    return p.id === ownerId || hasRole(p, "operator");
  }

  private requireRole(p: Principal, role: "agent" | "operator" | "approver"): void {
    if (!hasRole(p, role)) throw new VapError("FORBIDDEN", `${role} role required`);
  }

  /**
   * Workspace resources (workspace://<operation id>/...) belong to the operation's principal.
   * A grant pattern such as workspace://* authorizes the class of resource, not other
   * principals' workspaces, so ownership is enforced here for every workspace URI.
   */
  private async assertWorkspaceOwnership(tx: JournalTx, principalId: string, uris: string[]): Promise<void> {
    for (const uri of uris) {
      const m = /^workspace:\/\/(op_[A-Za-z0-9_-]{8,64})(\/|$)/.exec(uri);
      if (!m) continue;
      const owner = await tx.getOperation(m[1]);
      if (!owner || owner.principal !== principalId) throw new VapError("NOT_FOUND", "workspace not found");
    }
  }

  /** Keeps a claim alive while fn runs; every claim holder that calls an adapter uses it. */
  private async withClaimHeartbeat<T>(operationId: string, fence: number, fn: () => Promise<T>): Promise<T> {
    const heartbeat = setInterval(() => {
      this.tx((tx) => tx.heartbeatClaim(operationId, fence, this.opts.claimLeaseMs)).catch(() => {});
    }, Math.max(1000, Math.floor(this.opts.claimLeaseMs / 3)));
    heartbeat.unref?.();
    try {
      return await fn();
    } finally {
      clearInterval(heartbeat);
    }
  }

  // ---------------------------------------------------------------- grants (operator)

  async createGrant(operator: Principal, req: GrantCreateRequest): Promise<Grant> {
    this.requireRole(operator, "operator");
    if (Date.parse(req.expires_at) <= this.clock()) throw new VapError("INVALID_ARGUMENT", "expires_at must be in the future");
    const grant: Grant = {
      protocol_version: PROTOCOL_VERSION,
      id: newId("grt"),
      principal: req.principal,
      allowed_actions: req.allowed_actions,
      allowed_targets: req.allowed_targets,
      risk_ceiling: req.risk_ceiling,
      preauthorized_actions: req.preauthorized_actions ?? [],
      limits: req.limits ?? { max_operations: null, max_items_per_operation: null, max_concurrent_operations: null },
      expires_at: new Date(Date.parse(req.expires_at)).toISOString(),
      revocation_revision: 0,
      revoked_at: null,
      issuer: operator.id,
      created_at: this.iso(),
    };
    await this.tx((tx) => tx.insertGrant(grant));
    this.log.info("grant created", { grant_id: grant.id, principal: grant.principal, issuer: operator.id });
    return grant;
  }

  async getGrant(p: Principal, id: string): Promise<Grant> {
    const g = await this.tx((tx) => tx.getGrant(id));
    if (!g || !this.canRead(p, g.principal)) throw new VapError("NOT_FOUND", "grant not found");
    return g;
  }

  async listGrants(p: Principal): Promise<Grant[]> {
    return this.tx((tx) => tx.listGrants(hasRole(p, "operator") ? null : p.id));
  }

  /**
   * Kill switch for one grant. Stops new dispatches (queued operations are denied at the
   * dispatch recheck), rejects new writes (plans become stale), and requests cancellation
   * of running operations. It cannot undo effects that already happened.
   */
  async revokeGrant(operator: Principal, id: string): Promise<Grant> {
    this.requireRole(operator, "operator");
    const revoked = await this.tx(async (tx) => {
      const g = await tx.revokeGrant(id, this.iso());
      if (!g) throw new VapError("NOT_FOUND", "grant not found");
      for (const op of await tx.listRunningOperationsForGrant(id)) {
        const locked = await tx.getOperation(op.id, true);
        if (!locked || locked.execution_status !== "running") continue;
        locked.cancel_requested = true;
        locked.updated_at = this.iso();
        await tx.updateOperation(locked);
        await tx.appendEvent(op.id, "grant.revoked_after_dispatch", operator.id, {
          grant_id: id,
          note: "grant revoked after dispatch; cancellation requested and the outcome will be reconciled; completed effects are not undone",
        });
      }
      return g;
    });
    // Credentials minted from the grant are revoked with it (journal); publish that at once.
    this.invalidateStatusList();
    return revoked;
  }

  async setPrincipalRoles(operator: Principal, subject: string, roles: Principal["roles"]): Promise<void> {
    this.requireRole(operator, "operator");
    await this.tx((tx) => tx.upsertPrincipal(subject, roles));
  }

  // ---------------------------------------------------------------- tasks

  private validateChecks(checks: Check[]): void {
    const ids = new Set<string>();
    for (const c of checks) {
      if (ids.has(c.id)) throw new VapError("INVALID_ARGUMENT", `duplicate check id ${c.id}`);
      ids.add(c.id);
      try {
        validatePredicate(c.predicate);
      } catch (e) {
        if (e instanceof PredicateError) throw new VapError("INVALID_ARGUMENT", `check ${c.id}: ${e.message}`);
        throw e;
      }
      if (c.method !== "human_judgment") this.registry.adapterForVerifier(c.verifier_id);
      if ((c.scope ?? "single") === "each_effect" && c.target !== "{effect.resource_uri}") {
        throw new VapError("INVALID_ARGUMENT", `check ${c.id}: each_effect checks must use target "{effect.resource_uri}"`);
      }
    }
  }

  async openTask(p: Principal, req: TaskCreateRequest): Promise<Task> {
    return this.withActivity(p, "task.open", { grant_id: req.grant_id, resources: req.scope.resources }, async (act) => {
      this.validateChecks(req.required_checks);
      const grantHead = await this.tx((tx) => tx.getGrant(req.grant_id));
      if (grantHead && grantHead.principal === p.id && grantHead.source?.kind === "credential") {
        await this.checkGrantCredentialStatus(grantHead);
      }
      return this.tx(async (tx) => {
        const grant = await tx.getGrant(req.grant_id);
        if (!grant) throw new VapError("NOT_FOUND", "grant not found for this principal");
        if (grant.principal !== p.id) {
          act.denial_reason = "principal_mismatch";
          throw new VapError("NOT_FOUND", "grant not found for this principal");
        }
        if (grant.revoked_at !== null) {
          throw new VapError("FORBIDDEN", "grant is revoked or expired", { details: { denial_reason: "grant_revoked" } });
        }
        if (Date.parse(grant.expires_at) <= this.clock()) {
          throw new VapError("FORBIDDEN", "grant is revoked or expired", { details: { denial_reason: "grant_expired" } });
        }
        const scopeCheck = checkScopeWithinGrant(req.scope, grant);
        if (scopeCheck.problems.length > 0) {
          throw new VapError("FORBIDDEN", "task scope exceeds the grant", {
            details: { problems: scopeCheck.problems, denial_reason: scopeCheck.denialReasons[0], denial_reasons: scopeCheck.denialReasons },
          });
        }
        if (req.max_cost && grant.limits.max_cost) {
          const problem = costWithinLimit(req.max_cost, grant.limits.max_cost);
          if (problem) {
            throw new VapError("FORBIDDEN", `task max_cost exceeds grant max_cost: ${problem}`, {
              details: { denial_reason: "cost_budget_exceeded" },
            });
          }
        }
        const now = this.iso();
        const task: Task = {
          protocol_version: PROTOCOL_VERSION,
          id: newId("tsk"),
          contract_revision: 1,
          goal: req.goal,
          owner: p.id,
          grant_id: grant.id,
          scope: req.scope,
          requirements: req.requirements ?? [],
          assumptions: req.assumptions ?? [],
          required_checks: req.required_checks.map((c) => ({ scope: "single" as const, provenance: "user" as const, ...c })),
          created_at: now,
          revised_at: now,
        };
        if (req.max_cost !== undefined) task.max_cost = req.max_cost;
        if (req.extensions) task.extensions = req.extensions;
        await tx.insertTask(task);
        act.task_id = task.id;
        return task;
      });
    });
  }

  async resumeTask(operator: Principal, id: string, note: string | null = null): Promise<Task> {
    return this.withActivity(operator, "task.resume", { task_id: id }, async (act) => {
      this.requireRole(operator, "operator");
      return this.tx(async (tx) => {
        const cur = await tx.getTask(id);
        if (!cur) throw new VapError("NOT_FOUND", "task not found");
        act.grant_id = cur.grant_id;
        const resumed = await tx.resumeTask(id);
        if (!resumed) throw new VapError("NOT_FOUND", "task not found");
        this.log.info("task resumed", { task_id: id, operator: operator.id, note: note ? redactString(note, 512) : null });
        return resumed;
      });
    });
  }

  async getTask(p: Principal, id: string): Promise<Task> {
    const t = await this.tx((tx) => tx.getTask(id));
    if (!t || !this.canRead(p, t.owner)) throw new VapError("NOT_FOUND", "task not found");
    return t;
  }

  /**
   * New contract revision. Non-operators may add checks (recorded with agent provenance)
   * and change assumptions, but cannot remove or alter user/operator checks or
   * requirements: an agent may propose checks but not weaken the user's requirements.
   */
  async reviseTask(p: Principal, id: string, req: TaskReviseRequest): Promise<Task> {
    return this.withActivity(p, "task.revise", { task_id: id }, async (act) => {
      const isOperator = hasRole(p, "operator");
      return this.tx(async (tx) => {
        const cur = await tx.getTask(id);
        if (!cur) throw new VapError("NOT_FOUND", "task not found");
        act.grant_id = cur.grant_id;
        if (!this.canRead(p, cur.owner)) {
          act.denial_reason = "principal_mismatch";
          throw new VapError("NOT_FOUND", "task not found");
        }
        if (cur.owner !== p.id && !isOperator) {
          throw new VapError("FORBIDDEN", "only the task owner or an operator can revise a task", { details: { denial_reason: "principal_mismatch" } });
        }
        if (cur.contract_revision !== req.expected_revision) {
          throw new VapError("CONFLICT", `task is at revision ${cur.contract_revision}, not ${req.expected_revision}`);
        }
        let checks = cur.required_checks;
        if (req.required_checks) {
          const incoming = req.required_checks.map((c) => {
            const existing = cur.required_checks.find((e) => e.id === c.id);
            if (existing) return { scope: "single" as const, ...c, provenance: existing.provenance };
            return { scope: "single" as const, ...c, provenance: isOperator ? (c.provenance ?? "operator") : ("agent" as const) };
          });
          this.validateChecks(incoming);
          if (!isOperator) {
            for (const e of cur.required_checks) {
              if (e.provenance === "agent") continue;
              const n = incoming.find((c) => c.id === e.id);
              if (!n || canonicalize(n) !== canonicalize(e)) {
                throw new VapError("FORBIDDEN", `check ${e.id} has ${e.provenance} provenance and can only be changed or removed by an operator`);
              }
            }
          }
          checks = incoming;
        }
        let requirements = cur.requirements;
        if (req.requirements) {
          if (!isOperator) {
            for (const r of cur.requirements) {
              if (r.provenance === "agent") continue;
              const n = req.requirements.find((x) => x.id === r.id);
              if (!n || n.text !== r.text || n.provenance !== r.provenance) {
                throw new VapError("FORBIDDEN", `requirement ${r.id} can only be changed or removed by an operator`);
              }
            }
            // Stored provenance is authoritative: an agent cannot relabel its own statements.
            requirements = req.requirements.map((r) => {
              const existing = cur.requirements.find((x) => x.id === r.id);
              return { ...r, provenance: existing ? existing.provenance : ("agent" as const) };
            });
          } else requirements = req.requirements;
        }
        if (req.goal !== undefined && req.goal !== cur.goal && !isOperator) {
          throw new VapError("FORBIDDEN", "only an operator can change a task goal");
        }
        const next: Task = {
          ...cur,
          contract_revision: cur.contract_revision + 1,
          goal: req.goal ?? cur.goal,
          requirements,
          assumptions: req.assumptions ?? cur.assumptions,
          required_checks: checks,
          revised_at: this.iso(),
        };
        if (!(await tx.reviseTask(next, cur.contract_revision))) throw new VapError("CONFLICT", "task was revised concurrently");
        return next;
      });
    });
  }

  async taskOutcome(p: Principal, id: string): Promise<TaskOutcome> {
    return this.tx(async (tx) => {
      const task = await tx.getTask(id);
      if (!task || !this.canRead(p, task.owner)) throw new VapError("NOT_FOUND", "task not found");
      const evidence = await tx.listEvidenceForTask(task.id, task.contract_revision);
      const ops = await tx.listOperations({ task_id: task.id, limit: 1000 });
      return evaluateTaskOutcome(task, evidence, ops, this.clock());
    });
  }

  async taskLineage(p: Principal, id: string, format: LineageFormat = "prov", opts: { signed?: boolean } = {}): Promise<LineageResponse> {
    if (format !== "prov" && format !== "mermaid") {
      throw new VapError("INVALID_ARGUMENT", `unsupported lineage format ${String(format)}; expected prov or mermaid`);
    }
    if (opts.signed && format !== "prov") {
      throw new VapError("INVALID_ARGUMENT", "signed lineage export is only supported for format=prov");
    }
    const signing = opts.signed ? this.requireSigning() : null;
    return this.withActivity(p, "task.lineage", { task_id: id }, async (act) => {
      const input = await this.tx(async (tx): Promise<TaskLineageInput> => {
        const task = await tx.getTask(id);
        if (!task) throw new VapError("NOT_FOUND", "task not found");
        act.grant_id = task.grant_id;
        if (!this.canRead(p, task.owner)) {
          act.denial_reason = "principal_mismatch";
          throw new VapError("NOT_FOUND", "task not found");
        }
        const grant = await tx.getGrant(task.grant_id);
        if (!grant) throw new VapError("NOT_FOUND", "grant not found");
        const revisions = await tx.listTaskRevisions(task.id);
        const rawPlans = await tx.listPlansForTask(task.id, 500);
        const plans: LineagePlanBundle[] = [];
        const approvalByOp = new Map<string, string>();
        for (const plan of rawPlans) {
          const approvals = await tx.listApprovalsForPlan(plan.id);
          for (const a of approvals) {
            if (a.consumed_by_operation_id) approvalByOp.set(a.consumed_by_operation_id, a.id);
          }
          const evaluation = this.evaluate(plan, task, grant, approvals);
          plans.push({ plan, evaluation, approvals });
        }
        const planById = new Map(rawPlans.map((pl) => [pl.id, pl]));
        const rawOps = await tx.listOperations({ task_id: task.id, limit: 500 });
        const generatedAt = this.iso();
        const operations: LineageOperationBundle[] = [];
        for (const op of rawOps) {
          const plan = planById.get(op.plan_id) ?? (await tx.getPlan(op.plan_id))!;
          const attempts = await tx.listAttempts(op.id);
          const events = await tx.listEvents(op.id, 0, 500);
          const evidence = await tx.listEvidenceForOperation(op.id);
          const descriptor = this.registry.hasAction(op.action_id) ? this.registry.action(op.action_id).descriptor : null;
          const receipt = buildReceipt(operationView(op), plan, evidence, descriptor, generatedAt, grant, approvalByOp.get(op.id) ?? null);
          operations.push({ operation: op, receipt, attempts, events, evidence });
        }
        const taskEvidence = await tx.listEvidenceForTask(task.id, task.contract_revision);
        const taskOutcome = evaluateTaskOutcome(task, taskEvidence, rawOps, this.clock());
        const privileged = hasRole(p, "operator") || hasRole(p, "viewer");
        const activity = await tx.listActivity({
          task_id: task.id,
          principal: privileged ? undefined : p.id,
          limit: 1000,
        });
        return {
          deploymentId: this.deploymentId,
          digestKey: this.key,
          generatedAt,
          grant,
          task,
          revisions,
          taskOutcome,
          plans,
          operations,
          activity,
        };
      });
      const summary = buildLineageSummary(input);
      if (format === "mermaid") {
        return {
          protocol_version: PROTOCOL_VERSION,
          task_id: input.task.id,
          format: "mermaid",
          generated_at: input.generatedAt,
          mermaid: buildMermaidDiagram(input),
          summary,
        };
      }
      const prov = buildProvDocument(input);
      const res: LineageResponse = {
        protocol_version: PROTOCOL_VERSION,
        task_id: input.task.id,
        format: "prov",
        generated_at: input.generatedAt,
        prov,
        summary,
      };
      if (signing) {
        const signed = signLineage(prov, signing.signingKey);
        res.signature = signed.signature;
        res.issuer = signing.issuerUrl;
        res.kid = signed.kid;
      }
      return res;
    });
  }

  // ---------------------------------------------------------------- discovery

  async listActions(p: Principal, taskId: string | null): Promise<ActionListEntry[]> {
    return this.withActivity(p, "actions.list", { task_id: taskId }, async (act) => {
      const { task, grant } = await this.tx(async (tx) => {
        if (taskId) {
          const task = await tx.getTask(taskId);
          if (!task) throw new VapError("NOT_FOUND", "task not found");
          act.grant_id = task.grant_id;
          if (!this.canRead(p, task.owner)) {
            act.denial_reason = "principal_mismatch";
            throw new VapError("NOT_FOUND", "task not found");
          }
          return { task, grant: await tx.getGrant(task.grant_id) };
        }
        const grants = await tx.listGrants(p.id);
        const active = grants.find((g) => g.revoked_at === null && Date.parse(g.expires_at) > this.clock()) ?? null;
        act.grant_id = active?.id ?? null;
        return { task: null, grant: active };
      });
      return this.registry.listActions().map(({ descriptor }) => {
        if (!grant) return { action: descriptor, permitted: false, requires_approval: descriptor.risk_tier >= 2, blockers: ["no active grant for this principal"], denial_reasons: [] };
        const ev = evaluateGrant({
          grant,
          principalId: p.id,
          actionId: descriptor.id,
          tier: descriptor.risk_tier,
          resources: [],
          taskScope: task?.scope ?? { actions: ["*"], resources: [] },
          now: this.clock(),
        });
        return { action: descriptor, permitted: ev.permitted, requires_approval: ev.requiresApproval, blockers: ev.blockers, denial_reasons: ev.denialReasons };
      });
    });
  }

  async observe(p: Principal, req: ObservationRequest): Promise<Observation> {
    return this.withActivity(p, "observe", { task_id: req.task_id, resources: [req.resource_uri] }, async (act) => {
      const { task, grant } = await this.tx(async (tx) => {
        const task = await tx.getTask(req.task_id);
        if (!task) throw new VapError("NOT_FOUND", "task not found");
        act.grant_id = task.grant_id;
        if (!this.canRead(p, task.owner)) {
          act.denial_reason = "principal_mismatch";
          throw new VapError("NOT_FOUND", "task not found");
        }
        if (!this.canAct(p, task.owner)) {
          throw new VapError("FORBIDDEN", "observations require the task owner or an operator", { details: { denial_reason: "principal_mismatch" } });
        }
        await this.assertWorkspaceOwnership(tx, task.owner, [req.resource_uri]);
        return { task, grant: await tx.getGrant(task.grant_id) };
      });
      if (!grant) throw new VapError("FORBIDDEN", "task grant is revoked or expired", { details: { denial_reason: "grant_revoked" } });
      if (grant.revoked_at !== null) throw new VapError("FORBIDDEN", "task grant is revoked or expired", { details: { denial_reason: "grant_revoked" } });
      if (Date.parse(grant.expires_at) <= this.clock()) throw new VapError("FORBIDDEN", "task grant is revoked or expired", { details: { denial_reason: "grant_expired" } });
      if (!anyResourceMatch(grant.allowed_targets, req.resource_uri) || !anyResourceMatch(task.scope.resources, req.resource_uri)) {
        throw new VapError("FORBIDDEN", "resource is outside the task scope or grant", { details: { denial_reason: "target_out_of_scope" } });
      }
      const maxBytes = Math.min(req.max_bytes ?? this.opts.maxObservationBytes, this.opts.maxObservationBytes);
      const adapter = this.registry.adapterForResource(req.resource_uri);
      const res = await adapter.observe(
        { resource_uri: req.resource_uri, cursor: req.cursor ?? null, max_bytes: maxBytes },
        this.ctx(p.id, task.id, null, 15_000, grant.allowed_targets),
      );
      const facts = redact(res.facts) as Record<string, unknown>;
      const bounded = boundFacts(facts, maxBytes);
      return {
        protocol_version: PROTOCOL_VERSION,
        id: newId("obs"),
        resource_uri: req.resource_uri,
        observed_at: this.iso(),
        source: res.source,
        source_version: res.source_version,
        freshness: res.freshness,
        facts: bounded.facts,
        unknowns: [...res.unknowns, ...bounded.omitted.map((k) => `fact ${k} omitted by the ${maxBytes}-byte observation limit`)],
        completeness: bounded.omitted.length > 0 ? "truncated" : res.completeness,
        limits: { bytes: bounded.bytes, max_bytes: maxBytes, estimated_tokens: Math.ceil(bounded.bytes / 4), truncated: bounded.omitted.length > 0 },
        next_cursor: res.next_cursor ?? null,
      };
    });
  }

  // ---------------------------------------------------------------- plans

  private planDigest(plan: Omit<StoredPlan, "digest">): string {
    return keyedDigest(this.key, {
      v: 1,
      deployment: this.deploymentId,
      id: plan.id,
      task_id: plan.task_id,
      task_revision: plan.task_revision,
      action_id: plan.action_id,
      adapter: plan.adapter,
      principal: plan.principal,
      grant_id: plan.grant_id,
      canonical_arguments: plan.canonical_arguments,
      resource_conditions: plan.resource_conditions,
      preview: plan.preview,
      risk_tier: plan.risk_tier,
      required_checks: plan.required_checks,
      policy_revision: plan.policy_revision,
      grant_revocation_revision: plan.grant_revocation_revision,
      grant_chain_digest: plan.grant_chain_digest ?? null,
      expires_at: plan.expires_at,
      recovery_of: plan.recovery_of,
      frozen: plan.frozen,
      affected_resources: plan.affected_resources,
      item_count: plan.item_count,
      ...(plan.cost_estimate ? { cost_estimate: plan.cost_estimate } : {}),
    });
  }

  /**
   * Prepare is read-only by contract: it validates arguments, reads resource versions,
   * evaluates grant scope, produces a preview, freezes checks and policy revision, and
   * computes the keyed digest and expiry.
   */
  async preparePlan(p: Principal, req: PlanCreateRequest, recoveryOf: string | null = null, extraChecks: Check[] = []): Promise<Plan> {
    return this.withActivity(
      p,
      "plan.prepare",
      { task_id: req.task_id, action_id: req.action_id, arguments: req.arguments },
      async (act) => {
        const { descriptor, adapter } = this.registry.action(req.action_id);
        const { task, grant } = await this.tx(async (tx) => {
          const task = await tx.getTask(req.task_id);
          if (!task) throw new VapError("NOT_FOUND", "task not found");
          act.grant_id = task.grant_id;
          if (!this.canRead(p, task.owner)) {
            act.denial_reason = "principal_mismatch";
            throw new VapError("NOT_FOUND", "task not found");
          }
          if (task.owner !== p.id) {
            throw new VapError("FORBIDDEN", "only the task owner can prepare plans", { details: { denial_reason: "principal_mismatch" } });
          }
          return { task, grant: await tx.getGrant(task.grant_id) };
        });
        if (!grant) throw new VapError("FORBIDDEN", "task grant no longer exists", { details: { denial_reason: "grant_revoked" } });
        if (task.suspended_at) {
          throw new VapError("FORBIDDEN", "task is suspended pending operator review", {
            details: { denial_reason: "task_suspended", suspended_at: task.suspended_at, suspension_reason: task.suspension_reason ?? null },
          });
        }
        if (grant.source?.kind === "credential") {
          await this.checkGrantCredentialStatus(grant);
        }

        const pre = evaluateGrant({ grant, principalId: p.id, actionId: descriptor.id, tier: descriptor.risk_tier, resources: [], taskScope: task.scope, now: this.clock() });
        if (!pre.permitted) {
          throw new VapError("FORBIDDEN", "action is not permitted", {
            details: { blockers: pre.blockers, denial_reason: pre.denialReasons[0], denial_reasons: pre.denialReasons },
          });
        }

        const argIssues = schemaValidator().compileInputSchema(descriptor.input_schema)(req.arguments);
        if (argIssues.length > 0) throw new VapError("INVALID_ARGUMENT", "arguments do not match the action input schema", { details: { issues: argIssues } });

        const sourceOp = req.arguments.source_operation_id;
        if (typeof sourceOp === "string") await this.tx((tx) => this.assertWorkspaceOwnership(tx, p.id, [`workspace://${sourceOp}/`]));
        const prep = await adapter.prepare(descriptor, req.arguments, this.ctx(p.id, task.id, null, 15_000, grant.allowed_targets));
        act.resources = prep.affected_resources;
        // The canonical form must be encodable (rejects non-finite numbers, undefined, etc).
        try {
          canonicalize(prep.canonical_arguments);
        } catch (e) {
          throw new VapError("INVALID_ARGUMENT", `arguments are not canonical JSON: ${(e as Error).message}`);
        }

        const full = evaluateGrant({ grant, principalId: p.id, actionId: descriptor.id, tier: descriptor.risk_tier, resources: prep.affected_resources, taskScope: task.scope, now: this.clock() });
        if (!full.permitted) {
          throw new VapError("FORBIDDEN", "affected resources are outside the grant or task scope", {
            details: { blockers: full.blockers, denial_reason: full.denialReasons[0], denial_reasons: full.denialReasons },
          });
        }
        await this.tx((tx) => this.assertWorkspaceOwnership(tx, p.id, prep.affected_resources));

        const maxItems = grant.limits.max_items_per_operation;
        if (maxItems !== null) {
          const unbounded = descriptor.side_effects.filter((s) => s.class !== "none" && !s.bounded);
          if (unbounded.length > 0) {
            throw new VapError("LIMIT_EXCEEDED", "the grant caps items per operation but this action cannot bound its effects before dispatch", {
              details: { unbounded_side_effects: unbounded.map((s) => s.id), denial_reason: "limit_exceeded" },
            });
          }
          if ((prep.item_count ?? 1) > maxItems) {
            throw new VapError("LIMIT_EXCEEDED", `plan affects ${prep.item_count} items; the grant allows ${maxItems}`, {
              details: { denial_reason: "limit_exceeded" },
            });
          }
        }
        if (descriptor.limits?.max_items && (prep.item_count ?? 1) > descriptor.limits.max_items) {
          throw new VapError("LIMIT_EXCEEDED", `action allows at most ${descriptor.limits.max_items} items`, {
            details: { denial_reason: "limit_exceeded" },
          });
        }

        const costEstimate = descriptor.cost ? estimateActionCost(descriptor.cost, prep.item_count) : null;
        const costCap = effectiveCostLimit(grant.limits.max_cost, task.max_cost);
        if (costCap) {
          if (!costEstimate) {
            throw new VapError("LIMIT_EXCEEDED", `cost cap (${costCap.unit}) requires actions to declare a cost estimate`, {
              details: { denial_reason: "cost_budget_exceeded", unit: costCap.unit },
            });
          }
          if (costEstimate.unit !== costCap.unit) {
            throw new VapError("LIMIT_EXCEEDED", `action cost unit ${costEstimate.unit} does not match cost cap unit ${costCap.unit}`, {
              details: { denial_reason: "cost_budget_exceeded", unit: costCap.unit, action_unit: costEstimate.unit },
            });
          }
          const unboundedCost = unboundedPerItemCost(descriptor.cost, descriptor.side_effects);
          if (unboundedCost.length > 0) {
            throw new VapError("LIMIT_EXCEEDED", "a cost cap needs a known item count, but this action cannot bound its effects before dispatch", {
              details: { unbounded_side_effects: unboundedCost, denial_reason: "cost_budget_exceeded", unit: costCap.unit },
            });
          }
          if (toMicros(costEstimate.amount) > toMicros(costCap.amount)) {
            throw new VapError("LIMIT_EXCEEDED", `estimated cost ${costEstimate.amount} ${costEstimate.unit} exceeds cost cap ${costCap.amount} ${costCap.unit}`, {
              details: { denial_reason: "cost_budget_exceeded", unit: costCap.unit, estimated: costEstimate.amount, cap: costCap.amount },
            });
          }
        }

        let checks: Check[];
        if (req.check_ids) {
          checks = req.check_ids.map((id) => {
            const c = task.required_checks.find((x) => x.id === id);
            if (!c) throw new VapError("INVALID_ARGUMENT", `task has no check ${id}`);
            return c;
          });
        } else {
          checks = task.required_checks.filter((c) => descriptor.verifier_ids.includes(c.verifier_id) || c.method === "human_judgment");
        }
        checks = [...checks, ...extraChecks];

        const ttl = Math.min(descriptor.plan_ttl_seconds ?? this.opts.defaultPlanTtlSeconds, 86400);
        const now = this.clock();
        const base: Omit<StoredPlan, "digest"> = {
          id: newId("pln"),
          task_id: task.id,
          task_revision: task.contract_revision,
          action_id: descriptor.id,
          adapter: descriptor.adapter,
          principal: p.id,
          grant_id: grant.id,
          canonical_arguments: prep.canonical_arguments,
          resource_conditions: prep.resource_conditions,
          preview: prep.preview,
          risk_tier: descriptor.risk_tier,
          required_checks: checks,
          policy_revision: this.registry.policyRevision,
          grant_revocation_revision: grant.revocation_revision,
          created_at: this.iso(now),
          expires_at: this.iso(now + ttl * 1000),
          recovery_of: recoveryOf,
          approval_required: full.requiresApproval,
          approval_reason: full.approvalReason,
          frozen: prep.frozen ?? null,
          affected_resources: prep.affected_resources,
          item_count: prep.item_count,
          cost_estimate: costEstimate,
          grant_chain_digest: grant.source?.kind === "credential" ? grant.source.chain_digest : null,
        };
        const stored: StoredPlan = { ...base, digest: this.planDigest(base) };
        await this.tx((tx) => tx.insertPlan(stored));
        act.plan_id = stored.id;
        return this.planViewFor(stored, task, grant, []);
      },
    );
  }

  private planViewFor(plan: StoredPlan, task: Task | null, grant: Grant | null, approvals: Approval[]): Plan {
    return planView(plan, this.evaluate(plan, task, grant, approvals));
  }

  private evaluate(plan: StoredPlan, task: Task | null, grant: Grant | null, approvals: Approval[]): PlanEvaluation {
    const current = this.registry.hasAction(plan.action_id) ? this.registry.action(plan.action_id).descriptor.adapter.version : null;
    return evaluatePlan(plan, { now: this.clock(), task, grant, policyRevision: this.registry.policyRevision, currentAdapterVersion: current, approvals });
  }

  async getPlan(p: Principal, id: string): Promise<Plan> {
    return this.tx(async (tx) => {
      const plan = await tx.getPlan(id);
      if (!plan || !this.canRead(p, plan.principal)) throw new VapError("NOT_FOUND", "plan not found");
      const view = this.planViewFor(plan, await tx.getTask(plan.task_id), await tx.getGrant(plan.grant_id), await tx.listApprovalsForPlan(plan.id));
      const used = await tx.findOperationByPlan(plan.id);
      if (used && view.approval.state === "approved") view.approval.state = "consumed";
      return view;
    });
  }

  async listPendingApprovals(p: Principal): Promise<Plan[]> {
    if (!hasRole(p, "approver") && !hasRole(p, "operator")) throw new VapError("FORBIDDEN", "approver or operator role required");
    return this.tx(async (tx) => {
      const out: Plan[] = [];
      for (const plan of await tx.listPendingApprovalPlans(100)) {
        const view = this.planViewFor(plan, await tx.getTask(plan.task_id), await tx.getGrant(plan.grant_id), await tx.listApprovalsForPlan(plan.id));
        if (view.status === "awaiting_approval") out.push(view);
      }
      return out;
    });
  }

  /**
   * Plan-bound approval. The approver comes from authentication, must hold the approver
   * role and must not be the executing principal. The decision binds the exact digest.
   */
  async decideApproval(approver: Principal, req: ApprovalCreateRequest): Promise<Approval> {
    return this.withActivity(approver, "approval.decide", { plan_id: req.plan_id }, async (act) => {
      this.requireRole(approver, "approver");
      return this.tx(async (tx) => {
        const plan = await tx.getPlan(req.plan_id);
        if (!plan) throw new VapError("NOT_FOUND", "plan not found");
        act.grant_id = plan.grant_id;
        act.task_id = plan.task_id;
        act.action_id = plan.action_id;
        act.resources = plan.affected_resources;
        if (approver.id === plan.principal) {
          throw new VapError("FORBIDDEN", "self-approval is not permitted", { details: { denial_reason: "self_approval" } });
        }
        if (req.plan_digest !== plan.digest) {
          throw new VapError("CONFLICT", "plan_digest does not match the plan; review the current plan before deciding", {
            details: { denial_reason: "approval_invalid" },
          });
        }
        const ev = this.evaluate(plan, await tx.getTask(plan.task_id), await tx.getGrant(plan.grant_id), await tx.listApprovalsForPlan(plan.id));
        if (ev.status !== "awaiting_approval") {
          throw new VapError("CONFLICT", `plan is ${ev.status}; only plans awaiting approval can be decided`, {
            details: { reasons: ev.reasons, denial_reason: "approval_invalid" },
          });
        }
        if (!plan.approval_required) {
          throw new VapError("CONFLICT", "plan does not require approval", { details: { denial_reason: "approval_invalid" } });
        }
        const now = this.clock();
        const ttl = (req.expires_in_seconds ?? 900) * 1000;
        const approval: Approval = {
          protocol_version: PROTOCOL_VERSION,
          id: newId("apv"),
          plan_id: plan.id,
          plan_digest: plan.digest,
          decision: req.decision,
          approver: approver.id,
          approved_scope: { action_id: plan.action_id, risk_tier: plan.risk_tier, resource_uris: plan.affected_resources },
          created_at: this.iso(now),
          expires_at: this.iso(Math.min(now + ttl, Date.parse(plan.expires_at))),
          single_use: true,
          consumed_by_operation_id: null,
          note: req.note ?? null,
        };
        await tx.insertApproval(approval);
        return approval;
      });
    });
  }

  // ---------------------------------------------------------------- execution acceptance

  private requestKeyDigest(principalId: string, actionId: string, requestKey: string): string {
    return keyedDigest(this.key, { v: 1, deployment: this.deploymentId, principal: principalId, action_id: actionId, request_key: requestKey });
  }

  /**
   * Durable acceptance. In one transaction: idempotency lookup, authorization,
   * approval consumption, operation insert, first event and outbox record. Identical
   * repeats return the original operation; a key reused with a different plan conflicts.
   */
  async submitOperation(p: Principal, req: OperationCreateRequest): Promise<{ operation: Operation; replayed: boolean }> {
    return this.withActivity(p, "operation.execute", { plan_id: req.plan_id }, async (act) => {
      const planHead = await this.tx((tx) => tx.getPlan(req.plan_id));
      if (!planHead) throw new VapError("NOT_FOUND", "plan not found");
      act.grant_id = planHead.grant_id;
      act.task_id = planHead.task_id;
      act.action_id = planHead.action_id;
      act.resources = planHead.affected_resources;
      if (planHead.principal !== p.id) {
        act.denial_reason = "principal_mismatch";
        throw new VapError("NOT_FOUND", "plan not found");
      }
      const keyDigest = this.requestKeyDigest(p.id, planHead.action_id, req.request_key);
      const requestDigest = keyedDigest(this.key, { v: 1, plan_id: planHead.id, plan_digest: planHead.digest });

      const existingHead = await this.tx((tx) => tx.findOperationByRequestKey(keyDigest));
      if (!existingHead) {
        const grantHead = await this.tx((tx) => tx.getGrant(planHead.grant_id));
        if (grantHead?.source?.kind === "credential") {
          await this.checkGrantCredentialStatus(grantHead);
        }
      }

      for (let attempt = 1; ; attempt++) {
        try {
          const result = await this.tx(async (tx) => {
            // Lock the grant first: it serializes acceptance under one grant (limits, cost, revocation)
            // and guarantees the key lookup below sees any concurrent submission that committed.
            const grant = await tx.getGrant(planHead.grant_id, "update");
            const existing = await tx.findOperationByRequestKey(keyDigest);
            if (existing) {
              if (existing.request_digest === requestDigest) return { op: existing, replayed: true };
              throw new VapError("KEY_REUSE_CONFLICT", "request key was already used for a different plan", { operationId: existing.id });
            }
            const tomb = await tx.findTombstone(keyDigest);
            if (tomb) {
              throw new VapError("REQUEST_KEY_EXPIRED", "request key retention expired; the original operation is no longer replayable under this key", {
                operationId: tomb.operation_id,
              });
            }
            const plan = (await tx.getPlan(req.plan_id))!;
            const task = await tx.getTask(plan.task_id);
            const prior = await tx.findOperationByPlan(plan.id);
            if (prior) {
              if (prior.request_key_digest === keyDigest && prior.request_digest === requestDigest) return { op: prior, replayed: true };
              throw new VapError("CONFLICT", "plan was already executed under a different request key; prepare a new plan", { operationId: prior.id });
            }
            if (task?.suspended_at) {
              throw new VapError("FORBIDDEN", "task is suspended pending operator review", {
                details: { denial_reason: "task_suspended", suspended_at: task.suspended_at, suspension_reason: task.suspension_reason ?? null },
              });
            }
            const approvals = await tx.listApprovalsForPlan(plan.id);
            const ev = this.evaluate(plan, task, grant, approvals);
            if (ev.status === "stale") {
              const reason: DenialReason | undefined =
                grant?.revoked_at !== null
                  ? "grant_revoked"
                  : grant && Date.parse(grant.expires_at) <= this.clock()
                    ? "grant_expired"
                    : undefined;
              throw new VapError("STALE_PLAN", "plan is stale", { details: reason ? { reasons: ev.reasons, denial_reason: reason } : { reasons: ev.reasons } });
            }
            if (ev.status === "expired") throw new VapError("PLAN_EXPIRED", "plan expired; prepare a new plan");
            if (ev.status === "denied") {
              throw new VapError("FORBIDDEN", "plan approval was denied", { details: { denial_reason: "approval_invalid" } });
            }
            if (ev.status === "awaiting_approval") {
              throw new VapError("APPROVAL_REQUIRED", plan.approval_reason ?? "approval required", {
                details: { approval_state: ev.approvalState, denial_reason: "approval_required" },
              });
            }
            const auth = evaluateGrant({ grant: grant!, principalId: p.id, actionId: plan.action_id, tier: plan.risk_tier, resources: plan.affected_resources, taskScope: task!.scope, now: this.clock() });
            if (!auth.permitted) {
              throw new VapError("FORBIDDEN", "not permitted", {
                details: { blockers: auth.blockers, denial_reason: auth.denialReasons[0], denial_reasons: auth.denialReasons },
              });
            }
            if (grant!.limits.max_operations !== null && (await tx.countOperationsForGrant(grant!.id, false)) >= grant!.limits.max_operations) {
              throw new VapError("LIMIT_EXCEEDED", "grant operation limit reached", { details: { denial_reason: "limit_exceeded" } });
            }
            if (grant!.limits.max_concurrent_operations !== null && (await tx.countOperationsForGrant(grant!.id, true)) >= grant!.limits.max_concurrent_operations) {
              throw new VapError("LIMIT_EXCEEDED", "grant concurrent operation limit reached; resolve unresolved operations first", {
                details: { denial_reason: "limit_exceeded" },
              });
            }
            // Enforce cost budgets under the grant FOR UPDATE lock so concurrent acceptances never exceed a cap.
            const caps: { scope: "grant" | "task"; cap: CostLimit }[] = [];
            if (grant!.limits.max_cost) caps.push({ scope: "grant", cap: grant!.limits.max_cost });
            if (task!.max_cost) caps.push({ scope: "task", cap: task!.max_cost });
            for (const { scope, cap } of caps) {
              const est = plan.cost_estimate ?? null;
              if (!est) {
                throw new VapError("LIMIT_EXCEEDED", `${scope} enforces a ${cap.unit} cost cap, but action ${plan.action_id} declares no cost`, {
                  details: { denial_reason: "cost_budget_exceeded", unit: cap.unit },
                });
              }
              if (est.unit !== cap.unit) {
                throw new VapError("LIMIT_EXCEEDED", `action cost unit ${est.unit} does not match ${scope} cost cap unit ${cap.unit}`, {
                  details: { denial_reason: "cost_budget_exceeded", unit: cap.unit, action_unit: est.unit },
                });
              }
              const usedMicros = scope === "grant" ? await tx.sumCostForGrant(grant!.id, cap.unit) : await tx.sumCostForTask(task!.id, cap.unit);
              const reqMicros = toMicros(est.amount);
              const capMicros = toMicros(cap.amount);
              if (usedMicros + reqMicros > capMicros) {
                throw new VapError(
                  "LIMIT_EXCEEDED",
                  `${scope} cost budget exceeded (${fromMicros(usedMicros)} + ${est.amount} > ${cap.amount} ${cap.unit})`,
                  {
                    details: {
                      denial_reason: "cost_budget_exceeded",
                      scope,
                      unit: cap.unit,
                      used: fromMicros(usedMicros),
                      requested: est.amount,
                      cap: cap.amount,
                    },
                  },
                );
              }
            }
            const now = this.iso();
            const op: StoredOperation = {
              id: newId("op"),
              plan_id: plan.id,
              task_id: plan.task_id,
              task_revision: plan.task_revision,
              grant_id: plan.grant_id,
              action_id: plan.action_id,
              principal: p.id,
              request_key_digest: keyDigest,
              request_digest: requestDigest,
              execution_status: "queued",
              verification_status: "not_requested",
              recovery_status: "none",
              result_summary: null,
              effects: [],
              attempts: 0,
              external_handle: null,
              cancel_requested: false,
              recovers_operation_id: plan.recovery_of,
              recovery_operation_ids: [],
              error: null,
              reconcile_attempts: 0,
              created_at: now,
              updated_at: now,
              submitted_at: null,
              completed_at: null,
              row_revision: 1,
              cost: plan.cost_estimate ? { unit: plan.cost_estimate.unit, reserved: plan.cost_estimate.amount, actual: null, settled: false } : null,
            };
            if (plan.approval_required) {
              if (!ev.approval) throw new VapError("APPROVAL_REQUIRED", "approval required", { details: { denial_reason: "approval_required" } });
              if (!(await tx.consumeApproval(ev.approval.id, op.id))) {
                // Consumed concurrently: if by an identical submission, the retry replays it;
                // otherwise the retry reports the plan as already executed.
                throw new AcceptRace();
              }
            }
            if (!(await tx.insertOperation(op))) throw new AcceptRace();
            await tx.appendEvent(op.id, "operation.accepted", p.id, {
              plan_id: plan.id,
              plan_digest: plan.digest,
              approval_id: ev.approval?.id ?? null,
              risk_tier: plan.risk_tier,
              ...(op.cost ? { cost_reserved: op.cost.reserved, cost_unit: op.cost.unit } : {}),
            });
            if (plan.recovery_of) {
              const original = await tx.getOperation(plan.recovery_of, true);
              if (original) {
                original.recovery_operation_ids = [...original.recovery_operation_ids, op.id];
                original.recovery_status = "running";
                original.updated_at = now;
                await tx.updateOperation(original);
                await tx.appendEvent(original.id, "recovery.linked", p.id, { recovery_operation_id: op.id });
              }
            }
            await tx.enqueue("dispatch", op.id);
            return { op, replayed: false };
          });
          act.operation_id = result.op.id;
          if (!result.replayed) this.kickExecutor(result.op.id);
          return { operation: operationView(result.op), replayed: result.replayed };
        } catch (e) {
          if (e instanceof AcceptRace && attempt < 3) continue;
          if (isUniqueViolation(e) && attempt < 3) continue;
          throw e;
        }
      }
    });
  }

  /**
   * Returns the operation this principal submitted under (action, request key), or null. Lets a
   * restarted agent resume the original operation: re-preparing produces a new plan, and
   * submitting that plan under the old key would conflict rather than replay.
   */
  async findOperationByRequestKey(p: Principal, actionId: string, requestKey: string): Promise<Operation | null> {
    const keyDigest = this.requestKeyDigest(p.id, actionId, requestKey);
    return this.tx(async (tx) => {
      const op = await tx.findOperationByRequestKey(keyDigest);
      if (op) return op.principal === p.id ? operationView(op) : null;
      const tomb = await tx.findTombstone(keyDigest);
      if (tomb) throw new VapError("REQUEST_KEY_EXPIRED", "request key retention expired; the original operation is no longer addressable by this key", { operationId: tomb.operation_id });
      return null;
    });
  }

  private kickExecutor(operationId: string): void {
    if (!this.executor) return;
    const timer = AbortSignal.timeout(3000);
    Promise.race([
      this.executor.submit(operationId),
      new Promise((resolve) => timer.addEventListener("abort", () => resolve(null))),
    ]).catch((e) => this.log.warn("executor submit failed; the sweeper will recover the outbox item", { operation_id: operationId, error: String(e) }));
  }

  // ---------------------------------------------------------------- reads

  private async loadOperation(tx: JournalTx, p: Principal, id: string): Promise<StoredOperation> {
    const op = await tx.getOperation(id);
    if (!op || !this.canRead(p, op.principal)) throw new VapError("NOT_FOUND", "operation not found");
    return op;
  }

  async getOperation(p: Principal, id: string): Promise<Operation> {
    return this.tx(async (tx) => operationView(await this.loadOperation(tx, p, id)));
  }

  async listOperations(p: Principal, filter: { task_id?: string; status?: string[]; limit?: number }): Promise<Operation[]> {
    return this.tx(async (tx) => {
      const ops = await tx.listOperations({
        principal: hasRole(p, "operator") || hasRole(p, "viewer") ? undefined : p.id,
        task_id: filter.task_id,
        execution_status: filter.status as StoredOperation["execution_status"][] | undefined,
        limit: Math.min(filter.limit ?? 50, 200),
      });
      return ops.map(operationView);
    });
  }

  async listEvents(p: Principal, id: string, after: number, limit: number): Promise<{ events: OperationEvent[]; next_after: number | null }> {
    return this.tx(async (tx) => {
      await this.loadOperation(tx, p, id);
      const n = Math.min(Math.max(limit, 1), 200);
      const events = await tx.listEvents(id, Math.max(after, 0), n);
      return { events, next_after: events.length === n ? events[events.length - 1].sequence : null };
    });
  }

  async listEvidence(p: Principal, operationId: string): Promise<Evidence[]> {
    return this.tx(async (tx) => {
      const op = await this.loadOperation(tx, p, operationId);
      // Evidence access follows the originating task's grant.
      const grant = await tx.getGrant(op.grant_id);
      if (!grant || (grant.principal !== p.id && !hasRole(p, "operator") && !hasRole(p, "viewer"))) throw new VapError("NOT_FOUND", "operation not found");
      return tx.listEvidenceForOperation(operationId);
    });
  }

  async getArtifact(p: Principal, evidenceId: string): Promise<{ content: string; mediaType: string }> {
    const ev = await this.tx(async (tx) => {
      const e = await tx.getEvidence(evidenceId);
      if (!e) throw new VapError("NOT_FOUND", "evidence not found");
      await this.loadOperation(tx, p, e.operation_id);
      return e;
    });
    if (!ev.artifact_ref || !this.artifacts) throw new VapError("NOT_FOUND", "no artifact for this evidence");
    const a = await this.artifacts.get(ev.artifact_ref.object_id);
    if (!a) throw new VapError("NOT_FOUND", "artifact no longer retained");
    return a;
  }

  async receipt(p: Principal, id: string): Promise<Receipt> {
    return this.tx(async (tx) => {
      const op = await this.loadOperation(tx, p, id);
      const plan = (await tx.getPlan(op.plan_id))!;
      const grant = await tx.getGrant(plan.grant_id);
      const approvals = await tx.listApprovalsForPlan(plan.id);
      const consumed = approvals.find((a) => a.consumed_by_operation_id === op.id) ?? null;
      const evidence = await tx.listEvidenceForOperation(op.id);
      const descriptor = this.registry.hasAction(op.action_id) ? this.registry.action(op.action_id).descriptor : null;
      return buildReceipt(operationView(op), plan, evidence, descriptor, this.iso(), grant, consumed?.id ?? null);
    });
  }

  async signedReceipt(p: Principal, id: string): Promise<SignedReceipt> {
    const { signingKey, issuerUrl } = this.requireSigning();
    const receipt = await this.receipt(p, id);
    return signReceipt(receipt, signingKey, issuerUrl);
  }

  // ---------------------------------------------------------------- dispatch (worker side)

  /** Processes one leased outbox item. Safe to call concurrently and repeatedly. */
  async processOutboxItem(item: OutboxItem, workerId: string): Promise<void> {
    // Keep the item leased while it runs so long verifications are not re-leased and run twice.
    const lease = setInterval(() => {
      this.tx((tx) => tx.extendOutboxLease(item.id, workerId, this.opts.claimLeaseMs)).catch(() => {});
    }, Math.max(1000, Math.floor(this.opts.claimLeaseMs / 3)));
    lease.unref?.();
    try {
      let claimed = true;
      if (item.kind === "dispatch") {
        const summary = await this.dispatch(item.operation_id, workerId);
        if (summary.result === "deferred") {
          await this.tx((tx) => tx.retryOutbox(item.id, Math.min(60_000, 1000 * 2 ** Math.min(item.attempts, 6))));
          return;
        }
        claimed = summary.result !== "claimed_elsewhere";
      } else if (item.kind === "reconcile") claimed = await this.reconcileAsWorker(item.operation_id, workerId, true);
      else if (item.kind === "verify") await this.verifyInternal(item.operation_id, `worker:${workerId}`, null);
      // Another holder (a worker, or an API reconcile/cancel) has the claim: try again shortly
      // rather than dropping the work item.
      if (!claimed) await this.tx((tx) => tx.retryOutbox(item.id, 2000));
      else await this.tx((tx) => tx.completeOutbox(item.id));
    } catch (e) {
      this.log.error("outbox item failed", { outbox_id: item.id, kind: item.kind, operation_id: item.operation_id, error: e instanceof Error ? e.message : String(e) });
      const delay = Math.min(60_000, 1000 * 2 ** Math.min(item.attempts, 6));
      await this.tx((tx) => tx.retryOutbox(item.id, delay));
    } finally {
      clearInterval(lease);
    }
  }

  /** Leases and processes due outbox items until none remain or the budget is used. */
  async drainOutbox(workerId: string, budget = 25): Promise<number> {
    let processed = 0;
    while (processed < budget) {
      const items = await this.tx((tx) => tx.leaseOutbox(workerId, Math.min(5, budget - processed), this.opts.claimLeaseMs));
      if (items.length === 0) break;
      await Promise.all(items.map((i) => this.processOutboxItem(i, workerId)));
      processed += items.length;
    }
    return processed;
  }

  private notAppliedEffects(descriptor: ActionDescriptor | null, detail: string): Effect[] {
    return (descriptor?.side_effects ?? [])
      .filter((s) => s.class !== "none")
      .map((s) => ({ side_effect_id: s.id, item_index: null, resource_uri: null, status: "not_applied" as const, source_version: null, detail }));
  }

  /** Dispatch-time revalidation: expiry, grant, revocation, suspension, adapter and policy revision. */
  private dispatchDenial(plan: StoredPlan, task: Task | null, grant: Grant | null): VapError | null {
    if (task?.suspended_at) {
      return new VapError("FORBIDDEN", "task was suspended before dispatch", { details: { denial_reason: "task_suspended" } });
    }
    const ev = this.evaluate(plan, task, grant, []);
    if (ev.status === "stale") {
      const reason: DenialReason | undefined =
        grant?.revoked_at !== null
          ? "grant_revoked"
          : grant && Date.parse(grant.expires_at) <= this.clock()
            ? "grant_expired"
            : undefined;
      return new VapError("STALE_PLAN", "plan became stale before dispatch", {
        details: reason ? { reasons: ev.reasons, denial_reason: reason } : { reasons: ev.reasons },
      });
    }
    if (ev.status === "expired") return new VapError("PLAN_EXPIRED", "plan expired before dispatch");
    const auth = evaluateGrant({ grant: grant!, principalId: plan.principal, actionId: plan.action_id, tier: plan.risk_tier, resources: plan.affected_resources, taskScope: task!.scope, now: this.clock() });
    if (!auth.permitted) {
      return new VapError("FORBIDDEN", "authorization no longer permits dispatch", {
        details: { blockers: auth.blockers, denial_reason: auth.denialReasons[0], denial_reasons: auth.denialReasons },
      });
    }
    return null;
  }

  async dispatch(operationId: string, workerId: string): Promise<DispatchSummary> {
    const fence = await this.tx((tx) => tx.acquireClaim(operationId, workerId, this.opts.claimLeaseMs));
    if (fence === null) return { operation_id: operationId, result: "claimed_elsewhere" };
    const heartbeat = setInterval(() => {
      this.tx((tx) => tx.heartbeatClaim(operationId, fence, this.opts.claimLeaseMs)).catch(() => {});
    }, Math.max(1000, Math.floor(this.opts.claimLeaseMs / 3)));
    heartbeat.unref?.();
    try {
      // Check backing credential revocation/status OUTSIDE any DB transaction before dispatch.
      const preGrant = await this.tx(async (tx) => {
        const op = await tx.getOperation(operationId);
        if (!op || op.execution_status !== "queued" || op.cancel_requested) return null;
        return tx.getGrant(op.grant_id);
      });
      let credentialDenial: VapError | null = null;
      if (preGrant?.source?.kind === "credential") {
        try {
          await this.checkGrantCredentialStatus(preGrant);
        } catch (e) {
          credentialDenial =
            e instanceof VapError ? e : new VapError("CREDENTIAL_STATUS_UNAVAILABLE", "credential revocation status unavailable", { cause: e });
        }
      }

      const step: DispatchStep = await this.tx(async (tx) => {
        if (!(await tx.holdsClaim(operationId, fence))) return { kind: "lost" };
        const op = await tx.getOperation(operationId, true);
        if (!op) return { kind: "lost" };
        if (["completed", "failed", "partial", "cancelled"].includes(op.execution_status)) return { kind: "final", op };
        if (op.execution_status === "running" || op.execution_status === "unknown") return { kind: "reconcile" };
        const plan = (await tx.getPlan(op.plan_id))!;
        const descriptor = this.registry.hasAction(plan.action_id) ? this.registry.action(plan.action_id).descriptor : null;
        const now = this.iso();
        if (op.cancel_requested) {
          op.execution_status = "cancelled";
          op.effects = this.notAppliedEffects(descriptor, "cancelled before submission");
          settleCost(op, { released: true });
          op.completed_at = now;
          op.updated_at = now;
          await tx.updateOperation(op);
          await tx.appendEvent(op.id, "cancel.result", `worker:${workerId}`, { effects: "none", note: "cancelled before submission" });
          await this.propagateRecovery(tx, op, `worker:${workerId}`);
          return { kind: "final", op };
        }
        const otherDenial = this.dispatchDenial(plan, await tx.getTask(plan.task_id), await tx.getGrant(plan.grant_id));
        // An unreachable status list is not a revocation: the operation stays queued and is retried
        // (ADR 0009, fail closed, retry later) unless something else already rules dispatch out.
        // Expiry of the plan or of the credential ends the retries.
        if (credentialDenial?.code === "CREDENTIAL_STATUS_UNAVAILABLE" && !otherDenial) {
          return { kind: "deferred", reason: credentialDenial.message };
        }
        const denial = credentialDenial && credentialDenial.code !== "CREDENTIAL_STATUS_UNAVAILABLE" ? credentialDenial : (otherDenial ?? credentialDenial);
        if (denial) {
          op.execution_status = "failed";
          op.effects = this.notAppliedEffects(descriptor, "dispatch denied before submission");
          settleCost(op, { released: true });
          op.error = denial.toBody();
          op.completed_at = now;
          op.updated_at = now;
          await tx.updateOperation(op);
          await tx.appendEvent(op.id, "dispatch.denied", `worker:${workerId}`, { code: denial.code, message: denial.message });
          await this.propagateRecovery(tx, op, `worker:${workerId}`);
          return { kind: "final", op };
        }
        const attempt = op.attempts + 1;
        await tx.insertAttempt({ operation_id: op.id, sequence: attempt, worker_id: workerId, fence, dispatch_intent_at: now, submission: null, finished_at: null, external_handle: null, outcome: null });
        op.execution_status = "running";
        op.attempts = attempt;
        op.submitted_at = op.submitted_at ?? now;
        op.updated_at = now;
        await tx.updateOperation(op);
        // Durable submission intent precedes any network call. A crash after this point
        // leaves the operation running with an expired claim, which reconciles to unknown.
        await tx.appendEvent(op.id, "dispatch.intent", `worker:${workerId}`, { attempt, fence });
        return { kind: "execute", op, plan, attempt };
      });

      if (step.kind === "lost") return { operation_id: operationId, result: "claim_lost" };
      if (step.kind === "deferred") {
        this.log.warn("dispatch deferred: credential revocation status unavailable", { operation_id: operationId, reason: step.reason });
        return { operation_id: operationId, result: "deferred", execution_status: "queued" };
      }
      if (step.kind === "final") {
        return {
          operation_id: operationId,
          result: step.op.execution_status === "cancelled" ? "cancelled" : step.op.error ? "denied" : "already_final",
          execution_status: step.op.execution_status,
        };
      }
      if (step.kind === "reconcile") {
        const r = await this.reconcileWithFence(operationId, fence, `worker:${workerId}`, true);
        return { operation_id: operationId, result: "reconciled", execution_status: r.operation.execution_status };
      }
      const status = await this.executeAttempt(step.op, step.plan, step.attempt, fence, workerId);
      return { operation_id: operationId, result: status === null ? "claim_lost" : "executed", execution_status: status ?? undefined };
    } finally {
      clearInterval(heartbeat);
      await this.tx((tx) => tx.releaseClaim(operationId, fence)).catch(() => {});
    }
  }

  private executionTimeout(descriptor: ActionDescriptor): number {
    const raw = descriptor.extensions?.["vap.execution_timeout_ms"];
    const t = typeof raw === "number" && Number.isFinite(raw) ? raw : this.opts.defaultExecutionTimeoutMs;
    return Math.min(Math.max(t, 1000), this.opts.maxExecutionTimeoutMs);
  }

  /** Runs one adapter submission outside any transaction and records the result under the fence. */
  private async executeAttempt(op: StoredOperation, plan: StoredPlan, attempt: number, fence: number, workerId: string): Promise<string | null> {
    const { adapter, descriptor } = this.registry.action(plan.action_id);
    const timeout = this.executionTimeout(descriptor);
    const ac = new AbortController();
    const deadlineTimer = setTimeout(() => ac.abort(new Error("execution deadline reached")), timeout);
    deadlineTimer.unref?.();
    const cancelPoll = setInterval(() => {
      this.tx((tx) => tx.getOperation(op.id))
        .then((cur) => {
          if (cur?.cancel_requested) ac.abort(new Error("cancellation requested"));
        })
        .catch(() => {});
    }, this.opts.cancelPollMs);
    cancelPoll.unref?.();

    let recheckCalled = false;
    const grantTargets = (await this.tx((tx) => tx.getGrant(plan.grant_id)))?.allowed_targets ?? [];
    const ctx: ExecuteContext = {
      ...this.ctx(op.principal, op.task_id, op.id, timeout, grantTargets, ac.signal),
      operationId: op.id,
      destinationKey: destinationKeyFor(op.id, attempt),
      attempt,
      recheck: async () => {
        recheckCalled = true;
        const grantForCheck = await this.tx((tx) => tx.getGrant(plan.grant_id));
        if (grantForCheck?.source?.kind === "credential") {
          try {
            await this.checkGrantCredentialStatus(grantForCheck);
          } catch (e) {
            throw new RecheckDenied(
              e instanceof VapError ? e : new VapError("CREDENTIAL_STATUS_UNAVAILABLE", "credential revocation status unavailable", { cause: e }),
            );
          }
        }
        const denial = await this.tx(async (tx) => {
          if (!(await tx.holdsClaim(op.id, fence))) return new VapError("CONFLICT", "worker claim lost before submission");
          const cur = await tx.getOperation(op.id);
          if (cur?.cancel_requested) return new VapError("CONFLICT", "cancellation requested before submission");
          return this.dispatchDenial(plan, await tx.getTask(plan.task_id), await tx.getGrant(plan.grant_id));
        });
        if (denial) throw new RecheckDenied(denial);
        if (ac.signal.aborted) throw new RecheckDenied(new VapError("CONFLICT", "aborted before submission"));
      },
    };

    let result: AdapterResult;
    try {
      result = await adapter.execute({ ...planView(plan, this.evaluate(plan, null, null, [])), status: "prepared" }, ctx);
      if (!recheckCalled && result.submission !== "not_submitted") {
        this.log.warn("adapter reported a submission without calling recheck()", { adapter: adapter.id, operation_id: op.id });
      }
    } catch (e) {
      if (e instanceof RecheckDenied) {
        result = {
          outcome: "failed",
          submission: "not_submitted",
          effects: this.notAppliedEffects(descriptor, "denied by the pre-submission recheck"),
          result_summary: null,
          external_handle: null,
          error: e.error.toBody(),
        };
      } else if (!recheckCalled) {
        const err = e instanceof VapError ? e : new VapError("INTERNAL", `adapter failed before submission: ${redactString(String((e as Error)?.message ?? e), 256)}`);
        result = { outcome: "failed", submission: "not_submitted", effects: this.notAppliedEffects(descriptor, "adapter failed before submission"), result_summary: null, external_handle: null, error: err.toBody() };
      } else {
        result = {
          outcome: "unknown",
          submission: "maybe_submitted",
          effects: (descriptor.side_effects ?? []).filter((s) => s.class !== "none").map((s) => ({ side_effect_id: s.id, item_index: null, resource_uri: null, status: "unknown" as const, source_version: null, detail: "adapter error after submission may have started" })),
          result_summary: null,
          external_handle: null,
          error: new VapError("OUTCOME_UNKNOWN", `adapter error after submission may have started: ${redactString(String((e as Error)?.message ?? e), 256)}`).toBody(),
        };
      }
    } finally {
      clearTimeout(deadlineTimer);
      clearInterval(cancelPoll);
    }
    return this.recordResult(op.id, plan, attempt, fence, `worker:${workerId}`, result);
  }

  private async recordResult(operationId: string, plan: StoredPlan, attempt: number, fence: number, actor: string, result: AdapterResult): Promise<string | null> {
    return this.tx(async (tx) => {
      if (!(await tx.holdsClaim(operationId, fence))) {
        // A stale worker never changes journal state. The replacement worker reconciles.
        this.log.warn("claim lost before recording result; leaving the operation for reconciliation", { operation_id: operationId, fence });
        return null;
      }
      const op = (await tx.getOperation(operationId, true))!;
      const now = this.iso();
      let status: StoredOperation["execution_status"] = result.outcome;
      if (op.cancel_requested && result.outcome === "failed" && result.submission === "not_submitted") status = "cancelled";
      op.execution_status = status;
      op.effects = sanitizeEffects(result.effects);
      op.result_summary = result.result_summary ? (redact(result.result_summary) as Record<string, unknown>) : null;
      op.external_handle = result.external_handle ?? op.external_handle;
      op.error = result.error ?? null;
      op.updated_at = now;
      if (status !== "unknown") {
        op.completed_at = now;
        if (result.submission === "not_submitted") settleCost(op, { released: true });
        else settleCost(op, { actualCost: result.actual_cost ?? null });
      }
      if (status === "completed" || status === "partial") {
        op.verification_status = plan.required_checks.length > 0 ? "pending" : "not_requested";
        if (plan.required_checks.some((c) => c.method !== "human_judgment")) await tx.enqueue("verify", op.id);
      }
      await tx.updateOperation(op);
      await tx.finishAttempt(op.id, attempt, { submission: result.submission, external_handle: result.external_handle, outcome: result.outcome });
      await tx.appendEvent(op.id, "dispatch.result", actor, {
        attempt,
        outcome: result.outcome,
        submission: result.submission,
        effects: op.effects.length,
        error_code: result.error?.code ?? null,
        diagnostics: redact(result.diagnostics ?? {}, { maxDepth: 4, maxStringLength: 512 }),
      });
      if (status === "unknown") await tx.enqueue("reconcile", op.id, 1000);
      await this.propagateRecovery(tx, op, actor);
      return status;
    });
  }

  /** Updates the original operation's recovery_status from a recovery operation's state. */
  private async propagateRecovery(tx: JournalTx, recoveryOp: StoredOperation, actor: string): Promise<void> {
    if (!recoveryOp.recovers_operation_id) return;
    const parent = await tx.getOperation(recoveryOp.recovers_operation_id, true);
    if (!parent) return;
    let next: StoredOperation["recovery_status"];
    switch (recoveryOp.execution_status) {
      case "queued":
      case "running":
        next = "running";
        break;
      case "unknown":
        next = "unknown";
        break;
      case "failed":
      case "cancelled":
      case "partial":
        next = "failed";
        break;
      case "completed":
        next = recoveryOp.verification_status === "passed" ? "succeeded" : recoveryOp.verification_status === "failed" ? "failed" : recoveryOp.verification_status === "inconclusive" ? "unknown" : "running";
        break;
    }
    if (parent.recovery_status === next) return;
    parent.recovery_status = next;
    parent.updated_at = this.iso();
    await tx.updateOperation(parent);
    await tx.appendEvent(parent.id, "recovery.result", actor, {
      recovery_operation_id: recoveryOp.id,
      recovery_status: next,
      recovery_execution_status: recoveryOp.execution_status,
      recovery_verification_status: recoveryOp.verification_status,
    });
  }

  // ---------------------------------------------------------------- reconciliation

  async reconcile(p: Principal, id: string): Promise<{ operation: Operation; resolved: boolean; resolution: ReconcileResolution; observations: Record<string, unknown>[] }> {
    return this.withActivity(p, "reconcile", { operation_id: id }, async (act) => {
      await this.tx(async (tx) => {
        const op = await tx.getOperation(id);
        if (!op) throw new VapError("NOT_FOUND", "operation not found");
        act.grant_id = op.grant_id;
        act.task_id = op.task_id;
        act.plan_id = op.plan_id;
        act.action_id = op.action_id;
        if (!this.canRead(p, op.principal)) {
          act.denial_reason = "principal_mismatch";
          throw new VapError("NOT_FOUND", "operation not found");
        }
        if (!this.canAct(p, op.principal)) {
          throw new VapError("FORBIDDEN", "reconciliation requires the executing principal or an operator", { details: { denial_reason: "principal_mismatch" } });
        }
      });
      const workerId = `api-${newId("wk").slice(3)}`;
      const fence = await this.tx((tx) => tx.acquireClaim(id, workerId, this.opts.claimLeaseMs));
      if (fence === null) {
        const op = await this.getOperation(p, id);
        return { operation: op, resolved: false, resolution: "in_progress", observations: [] };
      }
      try {
        return await this.withClaimHeartbeat(id, fence, () => this.reconcileWithFence(id, fence, p.id, false));
      } finally {
        await this.tx((tx) => tx.releaseClaim(id, fence)).catch(() => {});
      }
    });
  }

  private async reconcileAsWorker(id: string, workerId: string, automatic: boolean): Promise<boolean> {
    const fence = await this.tx((tx) => tx.acquireClaim(id, workerId, this.opts.claimLeaseMs));
    if (fence === null) return false;
    try {
      await this.withClaimHeartbeat(id, fence, () => this.reconcileWithFence(id, fence, `worker:${workerId}`, automatic));
      return true;
    } finally {
      await this.tx((tx) => tx.releaseClaim(id, fence)).catch(() => {});
    }
  }

  /**
   * Resolves running/unknown operations using the destination's lookup. Never blindly
   * resubmits: a new attempt happens only after definitive non-submission under a
   * destination deduplication contract, in automatic (worker) mode.
   */
  private async reconcileWithFence(id: string, fence: number, actor: string, automatic: boolean) {
    const pre = await this.tx(async (tx) => {
      if (!(await tx.holdsClaim(id, fence))) return null;
      const op = (await tx.getOperation(id, true))!;
      if (op.execution_status === "queued") return { op, done: "in_progress" as const };
      if (!["running", "unknown"].includes(op.execution_status)) return { op, done: "already_final" as const };
      await tx.appendEvent(op.id, "reconcile.started", actor, { automatic, prior_status: op.execution_status });
      return { op, plan: (await tx.getPlan(op.plan_id))!, done: null };
    });
    if (!pre) return { operation: await this.getOperationInternal(id), resolved: false, resolution: "in_progress" as ReconcileResolution, observations: [] };
    if (pre.done) return { operation: operationView(pre.op), resolved: pre.done === "already_final", resolution: pre.done as ReconcileResolution, observations: [] };

    const { op, plan } = pre as { op: StoredOperation; plan: StoredPlan };
    const { adapter, descriptor } = this.registry.action(plan.action_id);
    let lookup: LookupResult;
    let lookupNote: string | null = null;
    try {
      lookup = await adapter.lookup(operationView(op), planView(plan, this.evaluate(plan, null, null, [])), {
        ...this.ctx(op.principal, op.task_id, op.id, 15_000, []),
        destinationKey: destinationKeyFor(op.id, Math.max(op.attempts, 1)),
      });
    } catch (e) {
      lookupNote = e instanceof VapError ? `${e.code}: ${e.message}` : "lookup failed";
      lookup = { status: "unknown", definitive: false, effects: [], result_summary: null, external_handle: null, observations: [] };
    }

    let resubmit = false;
    const outcome = await this.tx(async (tx) => {
      if (!(await tx.holdsClaim(id, fence))) return null;
      const cur = (await tx.getOperation(id, true))!;
      if (!["running", "unknown"].includes(cur.execution_status)) return { cur, resolution: "already_final" as ReconcileResolution };
      const now = this.iso();
      let resolution: ReconcileResolution;
      if (lookup.status === "applied" || lookup.status === "partial") {
        cur.execution_status = lookup.status === "applied" ? "completed" : "partial";
        cur.effects = sanitizeEffects(lookup.effects);
        cur.result_summary = lookup.result_summary ? (redact(lookup.result_summary) as Record<string, unknown>) : cur.result_summary;
        cur.external_handle = lookup.external_handle ?? cur.external_handle;
        cur.error = null;
        settleCost(cur, {});
        cur.completed_at = now;
        cur.verification_status = plan.required_checks.length > 0 ? "pending" : "not_requested";
        if (plan.required_checks.some((c) => c.method !== "human_judgment")) await tx.enqueue("verify", cur.id);
        resolution = lookup.status === "applied" ? "found_applied" : "found_partial";
      } else if (lookup.status === "not_applied" && lookup.definitive) {
        const dedup = descriptor.capabilities.retry_mode === "destination_dedup";
        const valid = this.dispatchDenial(plan, await tx.getTask(plan.task_id), await tx.getGrant(plan.grant_id)) === null;
        // A destination that received and rejected the request is not retried automatically.
        if (automatic && dedup && valid && !lookup.destination_rejected && !cur.cancel_requested && cur.attempts < this.opts.maxDispatchAttempts) {
          resubmit = true;
          cur.execution_status = "running";
          resolution = "resubmitted_with_dedup";
        } else {
          cur.execution_status = cur.cancel_requested ? "cancelled" : "failed";
          cur.effects = this.notAppliedEffects(descriptor, "destination confirmed the request was never applied");
          settleCost(cur, { released: true });
          cur.completed_at = now;
          resolution = "definitive_not_applied";
        }
      } else {
        cur.execution_status = "unknown";
        cur.reconcile_attempts += 1;
        // A lookup the action cannot perform will never succeed: escalate at once. Otherwise
        // (destination unavailable, or the effect not visible yet) stay unknown until attempts run out.
        const noLookup = lookupNote?.startsWith("CAPABILITY_UNAVAILABLE") === true;
        if (!noLookup && cur.reconcile_attempts < this.opts.maxReconcileAttempts) {
          // A manual call must not leave the operation unknown with nothing scheduled.
          if (automatic || !(await tx.hasPendingOutbox(cur.id, "reconcile"))) await tx.enqueue("reconcile", cur.id, Math.min(60_000, 1000 * 2 ** cur.reconcile_attempts));
          resolution = "still_unknown";
        } else {
          resolution = "operator_resolution_required";
          await tx.appendEvent(cur.id, "operator.resolution_required", actor, {
            reason: lookupNote ?? "destination lookup could not establish whether the request was applied",
          });
        }
      }
      cur.updated_at = now;
      await tx.updateOperation(cur);
      await tx.appendEvent(cur.id, "reconcile.result", actor, {
        resolution,
        lookup_status: lookup.status,
        definitive: lookup.definitive,
        note: lookupNote,
        observations: redact(lookup.observations, { maxDepth: 4, maxArrayItems: 20 }),
      });
      await this.propagateRecovery(tx, cur, actor);
      return { cur, resolution };
    });
    if (!outcome) return { operation: await this.getOperationInternal(id), resolved: false, resolution: "in_progress" as ReconcileResolution, observations: lookup.observations };

    if (resubmit) {
      const attempt = await this.tx(async (tx) => {
        if (!(await tx.holdsClaim(id, fence))) return null;
        const cur = (await tx.getOperation(id, true))!;
        const n = cur.attempts + 1;
        const now = this.iso();
        await tx.insertAttempt({ operation_id: id, sequence: n, worker_id: actor, fence, dispatch_intent_at: now, submission: null, finished_at: null, external_handle: null, outcome: null });
        cur.attempts = n;
        cur.updated_at = now;
        await tx.updateOperation(cur);
        await tx.appendEvent(id, "dispatch.intent", actor, { attempt: n, fence, reason: "definitive non-submission under destination deduplication" });
        return { cur, n };
      });
      if (attempt) await this.executeAttempt(attempt.cur, plan, attempt.n, fence, actor.replace(/^worker:/, ""));
    }
    const final = await this.getOperationInternal(id);
    const resolved = !["running", "unknown", "queued"].includes(final.execution_status);
    return { operation: final, resolved, resolution: outcome.resolution, observations: lookup.observations };
  }

  private async getOperationInternal(id: string): Promise<Operation> {
    const op = await this.tx((tx) => tx.getOperation(id));
    if (!op) throw new VapError("NOT_FOUND", "operation not found");
    return operationView(op);
  }

  /** Operator records an out-of-band determination for an unknown operation. */
  async resolveOperation(operator: Principal, id: string, req: OperatorResolutionRequest): Promise<Operation> {
    this.requireRole(operator, "operator");
    return this.tx(async (tx) => {
      const op = await tx.getOperation(id, true);
      if (!op) throw new VapError("NOT_FOUND", "operation not found");
      if (op.execution_status !== "unknown") throw new VapError("CONFLICT", `only unknown operations can be resolved by an operator (status ${op.execution_status})`);
      const plan = (await tx.getPlan(op.plan_id))!;
      op.execution_status = req.execution_status;
      op.effects = sanitizeEffects(req.effects ?? []);
      settleCost(op, { released: req.execution_status === "failed" && !op.effects.some((e) => e.status === "applied") });
      op.completed_at = this.iso();
      op.updated_at = op.completed_at;
      if (req.execution_status !== "failed") {
        op.verification_status = plan.required_checks.length > 0 ? "pending" : "not_requested";
        if (plan.required_checks.some((c) => c.method !== "human_judgment")) await tx.enqueue("verify", op.id);
      }
      await tx.updateOperation(op);
      await tx.appendEvent(op.id, "reconcile.result", operator.id, { resolution: "operator_resolved", execution_status: req.execution_status, note: redactString(req.note, 1024) });
      await this.propagateRecovery(tx, op, operator.id);
      return operationView(op);
    });
  }

  // ---------------------------------------------------------------- verification

  /**
   * API-triggered verification. Runs synchronously only when every selected check's deadline
   * fits the synchronous budget; otherwise it queues a worker verification and returns the
   * current state (verification_status stays pending). At most two synchronous verifications
   * run per principal, so one caller cannot exhaust the API's request slots.
   */
  async verify(p: Principal, id: string, checkIds: string[] | null): Promise<{ operation: Operation; evidence: Evidence[] }> {
    return this.withActivity(p, "verify", { operation_id: id }, async (act) => {
      const plan = await this.tx(async (tx) => {
        const op = await tx.getOperation(id);
        if (!op) throw new VapError("NOT_FOUND", "operation not found");
        act.grant_id = op.grant_id;
        act.task_id = op.task_id;
        act.plan_id = op.plan_id;
        act.action_id = op.action_id;
        if (!this.canRead(p, op.principal)) {
          act.denial_reason = "principal_mismatch";
          throw new VapError("NOT_FOUND", "operation not found");
        }
        if (!this.canAct(p, op.principal)) {
          throw new VapError("FORBIDDEN", "verification requires the executing principal or an operator", { details: { denial_reason: "principal_mismatch" } });
        }
        return (await tx.getPlan(op.plan_id))!;
      });
      const selected = checkIds ? plan.required_checks.filter((c) => checkIds.includes(c.id)) : plan.required_checks;
      if (selected.some((c) => c.method !== "human_judgment" && c.deadline_seconds > SYNC_VERIFY_MAX_SECONDS)) {
        await this.tx((tx) => tx.enqueue("verify", id));
        this.kickExecutor(id);
        return { operation: await this.getOperationInternal(id), evidence: [] };
      }
      const running = this.syncVerifications.get(p.id) ?? 0;
      if (running >= 2) {
        throw new VapError("LIMIT_EXCEEDED", "too many concurrent verifications for this principal", {
          status: 429,
          retry: "retry_with_same_key",
          details: { denial_reason: "limit_exceeded" },
        });
      }
      this.syncVerifications.set(p.id, running + 1);
      try {
        return await this.verifyInternal(id, p.id, checkIds);
      } finally {
        const n = (this.syncVerifications.get(p.id) ?? 1) - 1;
        if (n <= 0) this.syncVerifications.delete(p.id);
        else this.syncVerifications.set(p.id, n);
      }
    });
  }

  async verifyInternal(id: string, actor: string, checkIds: string[] | null): Promise<{ operation: Operation; evidence: Evidence[] }> {
    const pre = await this.tx(async (tx) => {
      const op = await tx.getOperation(id, true);
      if (!op) throw new VapError("NOT_FOUND", "operation not found");
      if (op.execution_status !== "completed" && op.execution_status !== "partial") {
        throw new VapError("CONFLICT", `operation execution is ${op.execution_status}; verification needs a completed or partial execution`, {
          operationId: op.id,
          retry: op.execution_status === "unknown" || op.execution_status === "running" ? "reconcile_first" : "do_not_retry",
        });
      }
      const plan = (await tx.getPlan(op.plan_id))!;
      const task = (await tx.getTask(op.task_id))!;
      const grant = await tx.getGrant(op.grant_id);
      let checks = plan.required_checks;
      if (checkIds) {
        const unknown = checkIds.filter((c) => !plan.required_checks.some((x) => x.id === c));
        if (unknown.length > 0) throw new VapError("INVALID_ARGUMENT", `plan has no checks ${unknown.join(", ")}`);
        checks = checks.filter((c) => checkIds.includes(c.id));
      }
      if (plan.required_checks.length > 0 && op.verification_status !== "pending") {
        op.verification_status = "pending";
        op.updated_at = this.iso();
        await tx.updateOperation(op);
      }
      await tx.appendEvent(op.id, "verification.started", actor, { checks: checks.map((c) => c.id) });
      return { op, plan, task, grant, checks };
    });

    const produced: Evidence[] = [];
    for (const check of pre.checks) {
      if (check.method === "human_judgment") continue;
      produced.push(...(await this.runCheck(pre.op, pre.plan, pre.task, pre.grant?.allowed_targets ?? [], check)));
    }

    return this.tx(async (tx) => {
      for (const e of produced) await tx.insertEvidence(e);
      const op = (await tx.getOperation(id, true))!;
      const all = await tx.listEvidenceForOperation(id);
      op.verification_status = aggregateVerification(pre.plan.required_checks, all);
      op.updated_at = this.iso();
      await tx.updateOperation(op);
      await tx.appendEvent(op.id, "verification.result", actor, {
        verification_status: op.verification_status,
        results: produced.filter((e) => e.item_index === null).map((e) => ({ check_id: e.check_id, result: e.result, evidence_id: e.id })),
      });
      await this.propagateRecovery(tx, op, actor);
      return { operation: operationView(op), evidence: produced };
    });
  }

  private async runCheck(op: StoredOperation, plan: StoredPlan, task: Task, allowedTargets: string[], check: Check): Promise<Evidence[]> {
    if ((check.scope ?? "single") === "each_effect") {
      const applied = op.effects.filter((e) => e.status === "applied" && e.resource_uri);
      const items: Evidence[] = [];
      for (const ef of applied) {
        items.push(await this.evaluateTarget(op, plan, task, allowedTargets, check, ef.resource_uri!, ef.source_version ?? null, ef.item_index ?? null));
      }
      const expected = plan.item_count ?? applied.length;
      const failures = items.filter((e) => e.result === "fail").length;
      const inconclusive = items.filter((e) => e.result === "inconclusive").length;
      const unknownEffects = op.effects.filter((e) => e.status === "unknown").length;
      let result: Evidence["result"] = "pass";
      const limitations: string[] = [VERIFIER_LIMITATION];
      if (failures > 0) result = "fail";
      else if (applied.length !== expected) {
        result = "fail";
        limitations.push(`aggregate invariant failed: ${applied.length} of ${expected} intended items were applied`);
      } else if (inconclusive > 0 || unknownEffects > 0 || applied.length === 0) {
        result = "inconclusive";
        if (unknownEffects > 0) limitations.push(`${unknownEffects} effects are unknown`);
      }
      const now = this.iso();
      const aggregate: Evidence = {
        protocol_version: PROTOCOL_VERSION,
        id: newId("evd"),
        operation_id: op.id,
        task_id: task.id,
        task_revision: plan.task_revision,
        check_id: check.id,
        item_index: null,
        verifier_id: check.verifier_id,
        verifier_version: this.registry.adapterForVerifier(check.verifier_id).version,
        method: check.method,
        observed_at: items.length > 0 ? items.map((e) => e.observed_at).sort()[0] : now,
        result,
        source: "aggregate",
        source_version: null,
        freshness: items.every((e) => e.freshness === "fresh") && items.length > 0 ? "fresh" : "unknown",
        observed_facts: { items_expected: expected, items_applied: applied.length, items_passed: items.filter((e) => e.result === "pass").length, item_evidence: items.map((e) => e.id) },
        artifact_ref: null,
        limitations,
        attributed_to: null,
        independence: "same_process",
        created_at: now,
      };
      return [...items, aggregate];
    }
    let target: string;
    try {
      target = expandTemplate(check.target, { result: op.result_summary, args: plan.canonical_arguments, prior: (plan.frozen?.prior as Record<string, unknown>) ?? null });
    } catch (e) {
      return [this.inconclusiveEvidence(op, plan, task, check, `check target could not be resolved: ${(e as Error).message}`)];
    }
    const expectedVersion = op.effects.find((e) => e.resource_uri === target && e.status === "applied")?.source_version ?? null;
    return [await this.evaluateTarget(op, plan, task, allowedTargets, check, target, expectedVersion, null)];
  }

  private inconclusiveEvidence(op: StoredOperation, plan: StoredPlan, task: Task, check: Check, limitation: string): Evidence {
    const now = this.iso();
    return {
      protocol_version: PROTOCOL_VERSION,
      id: newId("evd"),
      operation_id: op.id,
      task_id: task.id,
      task_revision: plan.task_revision,
      check_id: check.id,
      item_index: null,
      verifier_id: check.verifier_id,
      verifier_version: "n/a",
      method: check.method,
      observed_at: now,
      result: "inconclusive",
      source: "none",
      source_version: null,
      freshness: "unknown",
      observed_facts: {},
      artifact_ref: null,
      limitations: [limitation],
      attributed_to: null,
      independence: "same_process",
      created_at: now,
    };
  }

  /**
   * Polls one authoritative read until the predicate passes on a fresh read, fails on a
   * read known to reflect the operation's version, or the check deadline passes. A stale
   * read at the deadline is inconclusive, never a failure that would justify a retry.
   */
  private async evaluateTarget(op: StoredOperation, plan: StoredPlan, task: Task, allowedTargets: string[], check: Check, target: string, expectedVersion: string | null, itemIndex: number | null): Promise<Evidence> {
    const owned = await this.tx((tx) => this.assertWorkspaceOwnership(tx, op.principal, [target])).then(
      () => true,
      () => false,
    );
    if (!owned || !anyResourceMatch(allowedTargets, target) || !anyResourceMatch(task.scope.resources, target)) {
      const e = this.inconclusiveEvidence(op, plan, task, check, "check target is outside the task's authorized scope; not read");
      e.item_index = itemIndex;
      return e;
    }
    const adapter = this.registry.adapterForVerifier(check.verifier_id);
    const stateSource = this.registry.hasAction(plan.action_id) ? this.registry.action(plan.action_id).descriptor.capabilities.state_source : "unavailable";
    const deadline = this.clock() + check.deadline_seconds * 1000;
    let delay = 200;
    let last: Awaited<ReturnType<Adapter["verify"]>> | null = null;
    let lastErr: string | null = null;
    let result: Evidence["result"] = "inconclusive";
    const limitations: string[] = [VERIFIER_LIMITATION];
    let readAt = this.iso();
    for (;;) {
      try {
        readAt = this.iso();
        last = await adapter.verify(check, {
          ...this.ctx(op.principal, op.task_id, op.id, Math.max(1000, deadline - this.clock()), allowedTargets),
          operation: operationView(op),
          plan: planView(plan, this.evaluate(plan, null, null, [])),
          target,
          expectedVersion,
        });
        lastErr = null;
      } catch (e) {
        lastErr = e instanceof VapError ? `${e.code}: ${e.message}` : "verifier read failed";
        last = null;
      }
      if (last) {
        const ev = evaluatePredicate(check.predicate, last.facts);
        if (ev.ok && last.freshness !== "stale") {
          result = "pass";
          if (last.freshness === "unknown") limitations.push("freshness relative to the operation could not be established");
          break;
        }
        if (!ev.ok && last.freshness === "fresh" && expectedVersion !== null) {
          result = "fail";
          limitations.push(...ev.mismatches);
          break;
        }
      }
      if (this.clock() + delay >= deadline) {
        if (!last) {
          result = "inconclusive";
          limitations.push(lastErr ?? "no observation obtained before the deadline");
        } else {
          const ev = evaluatePredicate(check.predicate, last.facts);
          if (last.freshness === "stale") {
            result = "inconclusive";
            limitations.push("reads did not reach the operation's reported version before the deadline");
          } else if (!ev.ok && stateSource === "authoritative_api") {
            result = "fail";
            limitations.push(...ev.mismatches);
          } else {
            result = ev.ok ? "pass" : "inconclusive";
            if (!ev.ok) limitations.push(...ev.mismatches, "state source is not authoritative; a mismatch is not treated as proof of failure");
          }
        }
        break;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 2000);
    }
    if (last) limitations.push(...last.limitations);
    const facts = last ? projectFacts(last.facts, predicatePaths(check.predicate)) : {};
    facts["_target"] = target;
    let artifactRef: Evidence["artifact_ref"] = null;
    if (last?.artifact && this.artifacts) {
      try {
        artifactRef = await this.artifacts.put(last.artifact.content, last.artifact.media_type, { operation_id: op.id, check_id: check.id });
      } catch {
        limitations.push("evidence artifact store unavailable; artifact not retained");
      }
    }
    return {
      protocol_version: PROTOCOL_VERSION,
      id: newId("evd"),
      operation_id: op.id,
      task_id: task.id,
      task_revision: plan.task_revision,
      check_id: check.id,
      item_index: itemIndex,
      verifier_id: check.verifier_id,
      verifier_version: adapter.version,
      method: last?.method ?? (check.method === "human_judgment" ? "read_back" : check.method),
      observed_at: readAt,
      result,
      source: last?.source ?? "none",
      source_version: last?.source_version ?? null,
      freshness: last?.freshness ?? "unknown",
      observed_facts: redact(facts, { maxDepth: 5, maxStringLength: 512 }) as Record<string, unknown>,
      artifact_ref: artifactRef,
      limitations: [...new Set(limitations)].slice(0, 16).map((l) => l.slice(0, 512)),
      attributed_to: null,
      independence: "same_process",
      created_at: this.iso(),
    };
  }

  /** Attributed human judgment. Recorded as such; never relabeled as deterministic verification. */
  async recordHumanEvidence(human: Principal, req: HumanEvidenceRequest): Promise<Evidence> {
    return this.withActivity(human, "evidence.human", { operation_id: req.operation_id }, async (act) => {
      if (!hasRole(human, "approver") && !hasRole(human, "operator")) throw new VapError("FORBIDDEN", "approver or operator role required");
      return this.tx(async (tx) => {
        const op = await tx.getOperation(req.operation_id, true);
        if (!op) throw new VapError("NOT_FOUND", "operation not found");
        act.grant_id = op.grant_id;
        act.task_id = op.task_id;
        act.plan_id = op.plan_id;
        act.action_id = op.action_id;
        if (op.principal === human.id) {
          throw new VapError("FORBIDDEN", "the executing principal cannot judge its own operation", { details: { denial_reason: "self_approval" } });
        }
        const plan = (await tx.getPlan(op.plan_id))!;
        const check = plan.required_checks.find((c) => c.id === req.check_id);
        if (!check || check.method !== "human_judgment") throw new VapError("INVALID_ARGUMENT", "plan has no human_judgment check with that id");
        const now = this.iso();
        const ev: Evidence = {
          protocol_version: PROTOCOL_VERSION,
          id: newId("evd"),
          operation_id: op.id,
          task_id: op.task_id,
          task_revision: plan.task_revision,
          check_id: check.id,
          item_index: null,
          verifier_id: check.verifier_id,
          verifier_version: "human",
          method: "human_judgment",
          observed_at: now,
          result: req.result,
          source: "human",
          source_version: null,
          freshness: "unknown",
          observed_facts: { note: redactString(req.note, 1024) },
          artifact_ref: null,
          limitations: ["human judgment: attributed opinion, not deterministic verification"],
          attributed_to: human.id,
          independence: "human",
          created_at: now,
        };
        await tx.insertEvidence(ev);
        if (op.execution_status === "completed" || op.execution_status === "partial") {
          op.verification_status = aggregateVerification(plan.required_checks, await tx.listEvidenceForOperation(op.id));
          op.updated_at = now;
          await tx.updateOperation(op);
          await tx.appendEvent(op.id, "verification.result", human.id, { verification_status: op.verification_status, human_check: check.id, result: req.result });
          await this.propagateRecovery(tx, op, human.id);
        }
        return ev;
      });
    });
  }

  // ---------------------------------------------------------------- cancellation

  async cancel(p: Principal, id: string, reason: string | null): Promise<{ operation: Operation; note: string }> {
    return this.withActivity(p, "cancel", { operation_id: id }, async (act) => {
      await this.tx(async (tx) => {
        const op = await tx.getOperation(id);
        if (!op) throw new VapError("NOT_FOUND", "operation not found");
        act.grant_id = op.grant_id;
        act.task_id = op.task_id;
        act.plan_id = op.plan_id;
        act.action_id = op.action_id;
        if (!this.canRead(p, op.principal)) {
          act.denial_reason = "principal_mismatch";
          throw new VapError("NOT_FOUND", "operation not found");
        }
        if (op.principal !== p.id && !hasRole(p, "operator")) {
          throw new VapError("FORBIDDEN", "only the executing principal or an operator can cancel", { details: { denial_reason: "principal_mismatch" } });
        }
      });
      const workerId = `api-${newId("wk").slice(3)}`;
      const fence = await this.tx((tx) => tx.acquireClaim(id, workerId, 10_000));
      try {
        return await this.tx(async (tx) => {
          const op = (await tx.getOperation(id, true))!;
          const now = this.iso();
          if (["completed", "failed", "partial", "cancelled"].includes(op.execution_status)) {
            return { operation: operationView(op), note: `operation is already ${op.execution_status}; cancellation has no effect and is never rollback` };
          }
          await tx.appendEvent(op.id, "cancel.requested", p.id, { reason: reason ? redactString(reason, 512) : null });
          if (op.execution_status === "queued" && fence !== null && (await tx.holdsClaim(id, fence))) {
            const descriptor = this.registry.hasAction(op.action_id) ? this.registry.action(op.action_id).descriptor : null;
            op.execution_status = "cancelled";
            op.cancel_requested = true;
            op.effects = this.notAppliedEffects(descriptor, "cancelled before submission");
            settleCost(op, { released: true });
            op.completed_at = now;
            op.updated_at = now;
            await tx.updateOperation(op);
            await tx.appendEvent(op.id, "cancel.result", p.id, { effects: "none", note: "cancelled before submission" });
            await this.propagateRecovery(tx, op, p.id);
            return { operation: operationView(op), note: "cancelled before submission; no effects occurred" };
          }
          op.cancel_requested = true;
          op.updated_at = now;
          await tx.updateOperation(op);
          return {
            operation: operationView(op),
            note: "cancellation requested; the worker stops at the next safe point and the outcome is then reconciled. Effects that already happened are not undone; cancellation is not rollback.",
          };
        });
      } finally {
        if (fence !== null) await this.tx((tx) => tx.releaseClaim(id, fence)).catch(() => {});
      }
    });
  }

  // ---------------------------------------------------------------- recovery

  /**
   * Recovery through a declared strategy with fresh authorization. The compensating work is
   * a separate plan and operation with its own evidence; the original history is preserved.
   */
  async recover(p: Principal, id: string, req: RecoverRequest): Promise<{ original: Operation; plan: Plan; operation: Operation | null }> {
    return this.withActivity(p, "recover", { operation_id: id }, async (act) => {
      const { op, plan } = await this.tx(async (tx) => {
        const op = await tx.getOperation(id);
        if (!op) throw new VapError("NOT_FOUND", "operation not found");
        act.grant_id = op.grant_id;
        act.task_id = op.task_id;
        act.plan_id = op.plan_id;
        act.action_id = op.action_id;
        if (!this.canRead(p, op.principal)) {
          act.denial_reason = "principal_mismatch";
          throw new VapError("NOT_FOUND", "operation not found");
        }
        if (op.principal !== p.id) {
          throw new VapError("FORBIDDEN", "only the executing principal can request recovery", { details: { denial_reason: "principal_mismatch" } });
        }
        return { op, plan: (await tx.getPlan(op.plan_id))! };
      });
      if (op.execution_status === "unknown" || op.execution_status === "running" || op.execution_status === "queued") {
        throw new VapError("OUTCOME_UNKNOWN", "effects are not established; reconcile before recovery", { operationId: op.id });
      }
      if (!op.effects.some((e) => e.status === "applied")) throw new VapError("CONFLICT", "operation has no applied effects to recover", { operationId: op.id });
      const { adapter, descriptor } = this.registry.action(op.action_id);
      const mode = descriptor.recovery_modes.find((m) => m.mode === req.strategy);
      if (!mode) throw new VapError("CAPABILITY_UNAVAILABLE", `action ${op.action_id} declares no ${req.strategy} recovery`);
      const spec = await adapter.recover(operationView(op), planView(plan, this.evaluate(plan, null, null, [])), req.strategy, this.ctx(p.id, op.task_id, op.id, 15_000, []));
      if (spec.checks.length === 0) throw new VapError("CAPABILITY_UNAVAILABLE", "recovery strategy provides no post-recovery checks");
      // Idempotency and reconcile-first for recovery: a repeated request key returns the original
      // recovery, and no new compensation starts while an earlier one is unresolved.
      const keyDigest = this.requestKeyDigest(p.id, spec.action_id, req.request_key);
      const replay = await this.tx(async (tx) => {
        const existing = await tx.findOperationByRequestKey(keyDigest);
        if (existing) {
          if (existing.recovers_operation_id !== op.id) throw new VapError("KEY_REUSE_CONFLICT", "request key was already used for a different operation", { operationId: existing.id });
          const existingPlan = (await tx.getPlan(existing.plan_id))!;
          return { existing, view: this.planViewFor(existingPlan, await tx.getTask(existingPlan.task_id), await tx.getGrant(existingPlan.grant_id), await tx.listApprovalsForPlan(existingPlan.id)) };
        }
        for (const rid of op.recovery_operation_ids) {
          const r = await tx.getOperation(rid);
          if (r && ["queued", "running", "unknown"].includes(r.execution_status)) {
            throw new VapError("OUTCOME_UNKNOWN", `earlier recovery ${rid} is ${r.execution_status}; reconcile it before requesting another`, { operationId: rid });
          }
        }
        return null;
      });
      if (replay) return { original: await this.getOperationInternal(op.id), plan: replay.view, operation: operationView(replay.existing) };
      const recoveryPlan = await this.preparePlan(
        p,
        { protocol_version: PROTOCOL_VERSION, task_id: op.task_id, action_id: spec.action_id, arguments: spec.arguments, check_ids: [] },
        op.id,
        spec.checks.map((c) => ({ ...c, provenance: "action_default" as const })),
      );
      await this.tx(async (tx) => {
        const cur = (await tx.getOperation(op.id, true))!;
        // Never overwrite running/unknown/succeeded: those reflect a recovery operation's state.
        if (cur.recovery_status === "none" || cur.recovery_status === "failed") {
          cur.recovery_status = "requested";
          cur.updated_at = this.iso();
          await tx.updateOperation(cur);
        }
        await tx.appendEvent(op.id, "recovery.requested", p.id, {
          strategy: req.strategy,
          recovery_plan_id: recoveryPlan.id,
          covered_effects: spec.covered_effects.length,
          uncovered_effects: spec.uncovered_effects,
        });
      });
      let recoveryOp: Operation | null = null;
      if (recoveryPlan.status === "prepared") {
        recoveryOp = (await this.submitOperation(p, { protocol_version: PROTOCOL_VERSION, plan_id: recoveryPlan.id, request_key: req.request_key })).operation;
      }
      return { original: await this.getOperationInternal(op.id), plan: recoveryPlan, operation: recoveryOp };
    });
  }

  // ---------------------------------------------------------------- sweeper

  /**
   * Recovers missed outbox items and expired claims, expires request keys visibly and
   * applies retention. Unresolved submissions are reconciled, never replayed.
   */
  async sweep(workerId: string): Promise<{ orphaned: number; stranded: number; keys_expired: number; purged: number }> {
    return this.tx(async (tx) => {
      const orphaned = await tx.listOrphanedOperations(100);
      for (const op of orphaned) {
        // Any pending item (a leased dispatch that will take the reconcile path, or a reconcile)
        // already covers it; a second chain would only spend the reconcile budget twice.
        if (!(await tx.hasPendingOutbox(op.id))) {
          await tx.enqueue("reconcile", op.id);
          await tx.appendEvent(op.id, "claim.expired", `worker:${workerId}`, { note: "worker claim expired after dispatch intent; reconciling instead of resubmitting" });
        }
      }
      const stranded = await tx.listStrandedQueuedOperations(100);
      for (const op of stranded) await tx.enqueue("dispatch", op.id);
      const keys = await tx.expireRequestKeys(this.iso(this.clock() - this.opts.requestKeyRetentionMs));
      const purged = await tx.purgeResolvedOperations(this.iso(this.clock() - this.opts.operationRetentionMs));
      return { orphaned: orphaned.length, stranded: stranded.length, keys_expired: keys, purged };
    });
  }
}

// ---------------------------------------------------------------- helpers

export function aggregateVerification(checks: Check[], evidence: Evidence[]): StoredOperation["verification_status"] {
  if (checks.length === 0) return "not_requested";
  const latest = latestAggregateEvidence(evidence);
  const results = checks.map((c) => latest.get(c.id)?.result ?? "missing");
  if (results.includes("fail")) return "failed";
  if (results.every((r) => r === "pass")) return "passed";
  if (results.includes("inconclusive")) return "inconclusive";
  // Some checks passed and the rest (e.g. human judgment) have not produced evidence yet.
  return "pending";
}

function sanitizeEffects(effects: Effect[]): Effect[] {
  return effects.slice(0, 1000).map((e) => ({
    side_effect_id: e.side_effect_id,
    item_index: e.item_index ?? null,
    resource_uri: e.resource_uri ?? null,
    status: e.status,
    source_version: e.source_version ?? null,
    detail: e.detail ? redactString(e.detail, 1024) : null,
  }));
}

function projectFacts(facts: Record<string, unknown>, paths: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of paths) {
    const r = jsonPointerGet(facts, p);
    out[p] = r.found ? r.value : null;
  }
  if ("version" in facts) out["/version"] = facts["version"];
  return out;
}

function boundFacts(facts: Record<string, unknown>, maxBytes: number): { facts: Record<string, unknown>; omitted: string[]; bytes: number } {
  const full = JSON.stringify(facts);
  if (Buffer.byteLength(full) <= maxBytes) return { facts, omitted: [], bytes: Buffer.byteLength(full) };
  const out: Record<string, unknown> = {};
  const omitted: string[] = [];
  let bytes = 2;
  for (const [k, v] of Object.entries(facts)) {
    const piece = Buffer.byteLength(JSON.stringify(k) + ":" + JSON.stringify(v) + ",");
    if (bytes + piece > maxBytes) {
      omitted.push(k);
      continue;
    }
    out[k] = v;
    bytes += piece;
  }
  return { facts: out, omitted, bytes };
}

/** Destination request key for an attempt: the operation id first, then a derived fresh key. */
export function destinationKeyFor(operationId: string, attempt: number): string {
  return attempt <= 1 ? operationId : `${operationId}.a${attempt}`;
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "23505";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function settleCost(op: StoredOperation, opts: { released?: boolean; actualCost?: CostLimit | null }): void {
  if (opts.released) {
    if (op.cost) op.cost = { unit: op.cost.unit, reserved: 0, actual: 0, settled: true };
    return;
  }
  if (opts.actualCost) {
    if (op.cost && op.cost.unit === opts.actualCost.unit) {
      op.cost = { unit: op.cost.unit, reserved: op.cost.reserved, actual: opts.actualCost.amount, settled: true };
    } else if (!op.cost) {
      op.cost = { unit: opts.actualCost.unit, reserved: 0, actual: opts.actualCost.amount, settled: true };
    } else {
      op.cost = { unit: op.cost.unit, reserved: op.cost.reserved, actual: op.cost.reserved, settled: true };
    }
    return;
  }
  if (op.cost && !op.cost.settled) {
    op.cost = { unit: op.cost.unit, reserved: op.cost.reserved, actual: op.cost.reserved, settled: true };
  }
}
