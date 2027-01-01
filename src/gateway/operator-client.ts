/**
 * Typed Gateway operator API client contract.
 *
 * @contract-churn-prone — several gateway operator routes have not landed yet.
 * This module defines the mocked boundary contract only; no live /operator/* calls
 * are made until the gateway operator surface is ready and verified.
 *
 * Security invariants:
 * - All paths must be relative (/operator/*); absolute URLs are rejected.
 * - Mutating calls (launchRun, decideRunApproval) reject before fetch when CSRF
 *   token or idempotency key is missing or blank.
 * - Logger receives only coarse metadata: path, status, event type, error code.
 *   Never logs: prompts, tool args, workspace paths, internal URLs, tokens,
 *   session IDs, cookies, or CSRF values.
 * - SSE transport is injectable; no DOM EventSource dependency.
 */

import type {Logger} from '../logger.ts'
import type {Result} from '../result.ts'
import type {PermissionReply} from './operator-contract/approval.ts'
import type {OperatorCsrfToken, OperatorDecisionState, OperatorDispatchOutcome, OperatorDispatchRequest, OperatorSessionInfo, OperatorWebStatus, PushSubscriptionMetadata, RepoSummary, RunStreamFrame, VapidKeyResponse} from './operator-contract/index.ts'
import {err, ok} from '../result.ts'
import {parseOperatorCsrfToken, parseOperatorSessionInfo, parsePushSubscriptionListResponse, parseRepoSummaryList, parseVapidKeyResponse} from './operator-contract/index.ts'

// ---------------------------------------------------------------------------
// Run status union
// ---------------------------------------------------------------------------

/** Canonical operator-facing run statuses from contract v1.0.0. */
export type RunStatus = OperatorWebStatus

// ---------------------------------------------------------------------------
// Approval state union
// ---------------------------------------------------------------------------

/** Canonical operator-facing decision states from contract v1.0.0. */
export type ApprovalDecisionState = OperatorDecisionState

// ---------------------------------------------------------------------------
// DTOs — frozen canonical shapes from operator contract v1.0.0
// ---------------------------------------------------------------------------

/** Canonical session response shape. expiresAt is ms-since-epoch (number). */
export type SessionDto = OperatorSessionInfo

type DispatchRequest = Required<OperatorDispatchRequest> & {readonly csrfToken: string}
type DispatchResult = Result<OperatorDispatchOutcome['outcome'] | 'unknown', GatewayClientError>

/** Canonical CSRF token response shape. Field is csrfToken (not token). */
export type CsrfDto = OperatorCsrfToken

// ---------------------------------------------------------------------------
// MOCK-ONLY / DEFERRED — NOT part of frozen contract v1.0.0
//
// The following DTOs (LaunchRunRequest, LaunchRunResponse, RunSnapshotDto)
// and the RunStreamEvent SSE union are MOCK-ONLY.
//
// Only the following are frozen in operator contract v1.0.0:
//   - GET /operator/session → OperatorSessionInfo (SessionDto)
//   - GET /operator/session/csrf → OperatorCsrfToken (CsrfDto)
//   - OperatorWebStatus (RunStatus)
//   - OperatorDecisionState (ApprovalDecisionState)
//
// These deferred types will be aligned to the canonical contract when the
// corresponding gateway operator routes land. Do NOT add conformance
// assertions over these types until they are frozen upstream.
// ---------------------------------------------------------------------------

export interface LaunchRunRequest {
  readonly repo: string
  readonly prompt: string
  readonly idempotencyKey: string
  readonly csrfToken: string
}

export interface LaunchRunResponse {
  readonly runId: string
}

export interface RunSnapshotDto {
  readonly runId: string
  readonly status: RunStatus
  readonly owner: string
  readonly repo: string
  readonly createdAt: string
  readonly updatedAt?: string
}

// ---------------------------------------------------------------------------
// Approval DTOs — 1.4.0 per-run routes
//
// GET /operator/runs/:runId/approvals → RunApprovalsResponse (open prompts only)
// POST /operator/runs/:runId/approvals/:requestId/decision → RunApprovalDecisionResponse
// ---------------------------------------------------------------------------

/** A single open approval prompt from GET /operator/runs/:runId/approvals. */
export interface RunApprovalSummary {
  readonly requestID: string
  readonly permission: string
  readonly command?: string
  readonly filepath?: string
  readonly target?: string
}

/** Response shape for GET /operator/runs/:runId/approvals. */
export interface RunApprovalsResponse {
  readonly approvals: readonly RunApprovalSummary[]
}

/** Response shape for POST /operator/runs/:runId/approvals/:requestId/decision. */
export interface RunApprovalDecisionResponse {
  readonly state: OperatorDecisionState
}

/** Decision verb type — re-exported from the vendored approval contract. */
export type {PermissionReply}

// ---------------------------------------------------------------------------
// Push DTOs — GET/POST /operator/push/*
//
// getVapidKey / getPushSubscriptionMetadata are GET, no CSRF/idempotency,
// mirroring listRepos. subscribePush / unsubscribePush are POST, mirroring
// decideRunApproval (CSRF + idempotency + one CSRF-400 retry reusing the
// same idempotency key).
//
// A disabled Gateway push surface returns HTTP 404 for the push routes; both
// GET methods translate a 404 into a synthetic `push_disabled` success
// result rather than a protocol/http error. Non-404 non-2xx stays a normal
// GatewayClientError.
// ---------------------------------------------------------------------------

/** Result of GET /operator/push/vapid-key: either the VAPID key or a push_disabled signal. */
export type VapidKeyResult =
  | {readonly pushDisabled: false; readonly vapidKey: VapidKeyResponse}
  | {readonly pushDisabled: true}

/** Result of GET /operator/push/subscriptions: the safe metadata list or a push_disabled signal. */
export type PushSubscriptionMetadataResult =
  | {readonly pushDisabled: false; readonly subscriptions: readonly PushSubscriptionMetadata[]}
  | {readonly pushDisabled: true}

/**
 * Boundary type for the browser's `PushSubscription.toJSON()` shape. This is
 * a plain readonly object, not a DOM lib type — server code (src/) must not
 * import DOM lib types.
 */
export interface PushSubscriptionJson {
  readonly endpoint: string
  readonly keys: {
    readonly p256dh: string
    readonly auth: string
  }
}

// ---------------------------------------------------------------------------
// SSE run-stream event type — canonical named frames for /operator/runs/:runId/stream
//
// Sourced from the gateway's SSE surface (fro-bot/agent v0.72.0, PRs #961/#962).
// Named events: ready, status, reset. Heartbeat is an SSE comment, not a frame.
// ---------------------------------------------------------------------------

/**
 * Canonical SSE frame union for the run stream endpoint.
 * Re-exported from the operator contract for use by stream consumers.
 */
export type RunStreamEvent = RunStreamFrame

// ---------------------------------------------------------------------------
// SSE transport interface (injectable; no DOM EventSource)
// ---------------------------------------------------------------------------

export interface RunStreamEventMeta {
  readonly eventId?: string
}

export interface EventStreamHandle {
  readonly start: (
    onEvent: (event: RunStreamEvent, meta?: RunStreamEventMeta) => void,
    onError: (error: Error) => void,
    onClose: () => void,
  ) => void
  readonly close: () => void
}

export interface EventStreamOptions {
  readonly lastEventId?: string
}

// ---------------------------------------------------------------------------
// Client error types
// ---------------------------------------------------------------------------

export interface GatewayHttpError {
  readonly kind: 'http'
  readonly status: number
}

export interface GatewayValidationError {
  readonly kind: 'validation'
  readonly code:
    | 'missing_csrf'
    | 'missing_idempotency_key'
    | 'invalid_path'
    | 'missing_run_id'
    | 'missing_request_id'
    | 'invalid_push_subscription'
    | 'missing_vapid_key'
  readonly message: string
}

export interface GatewayNetworkError {
  readonly kind: 'network'
  readonly message: string
}

export interface GatewayProtocolError {
  readonly kind: 'protocol'
  readonly message: string
}

export type GatewayClientError = GatewayHttpError | GatewayValidationError | GatewayNetworkError | GatewayProtocolError

// ---------------------------------------------------------------------------
// Client interface
// ---------------------------------------------------------------------------

export interface OperatorDispatchClient {
  readonly dispatchWorkflow: (req: DispatchRequest) => Promise<DispatchResult>
}

export interface OperatorClient {
  readonly getCurrentSession: () => Promise<Result<SessionDto, GatewayClientError>>
  readonly refreshCsrf: () => Promise<Result<CsrfDto, GatewayClientError>>
  readonly listRepos: () => Promise<Result<RepoSummary[], GatewayClientError>>
  readonly launchRun: (req: LaunchRunRequest) => Promise<Result<LaunchRunResponse, GatewayClientError>>
  readonly getRunSnapshot: (runId: string) => Promise<Result<RunSnapshotDto, GatewayClientError>>
  readonly connectRunStream: (
    runId: string,
    opts: {
      readonly onEvent: (event: RunStreamEvent, meta?: RunStreamEventMeta) => void
      readonly onError: (error: Error) => void
      readonly onClose: () => void
      readonly lastEventId?: string
    },
  ) => Result<EventStreamHandle, GatewayClientError>
  /**
   * GET /operator/runs/:runId/approvals — returns open (unsettled) prompts only.
   * Contract 1.4.0.
   */
  readonly listRunApprovals: (runId: string) => Promise<Result<RunApprovalsResponse, GatewayClientError>>
  /**
   * POST /operator/runs/:runId/approvals/:requestId/decision — decide a pending approval.
   * Decision verb is PermissionReply ('once'|'always'|'reject').
   * Response state is OperatorDecisionState — returned to caller for approval decision failure-class mapping.
   * CSRF-protected + idempotency-key; one CSRF-400 retry reusing the same key.
   * Contract 1.4.0.
   */
  readonly decideRunApproval: (
    runId: string,
    requestId: string,
    decision: PermissionReply,
    idempotencyKey: string,
    csrfToken: string,
  ) => Promise<Result<RunApprovalDecisionResponse, GatewayClientError>>
  /**
   * GET /operator/push/vapid-key — no CSRF/idempotency. A 404 response is
   * translated into a `{pushDisabled: true}` success result, not an error.
   */
  readonly getVapidKey: () => Promise<Result<VapidKeyResult, GatewayClientError>>
  /**
   * GET /operator/push/subscriptions — safe subscription metadata. No
   * CSRF/idempotency. A 404 response is translated into a
   * `{pushDisabled: true}` success result, not an error.
   */
  readonly getPushSubscriptionMetadata: () => Promise<Result<PushSubscriptionMetadataResult, GatewayClientError>>
  /**
   * POST /operator/push/subscriptions — register a browser PushSubscription.
   * CSRF-protected + idempotency-key; one CSRF-400 retry reusing the same key.
   */
  readonly subscribePush: (
    subscription: PushSubscriptionJson,
    csrfToken: string,
    idempotencyKey: string,
  ) => Promise<Result<void, GatewayClientError>>
  /**
   * POST /operator/push/subscriptions/unsubscribe — opt-out / logout /
   * revocation reconcile. CSRF-protected + idempotency-key; one CSRF-400
   * retry reusing the same key.
   */
  readonly unsubscribePush: (
    endpoint: string,
    csrfToken: string,
    idempotencyKey: string,
  ) => Promise<Result<void, GatewayClientError>>
}

// ---------------------------------------------------------------------------
// Factory options
// ---------------------------------------------------------------------------

export interface OperatorClientOptions {
  /**
   * Injectable fetch implementation. Must accept relative paths only.
   * Required — callers must provide an explicit fetch to prevent accidental
   * live /operator/* calls in test or non-browser contexts.
   */
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>
  /**
   * Injectable SSE transport factory. Receives a relative path and options.
   * Must not rely on DOM EventSource.
   */
  readonly createEventStream: (path: string, opts?: EventStreamOptions) => EventStreamHandle
  /**
   * Optional logger. Receives only coarse metadata — never sensitive values.
   */
  readonly logger?: Logger
}

// ---------------------------------------------------------------------------
// Guard helpers (module-level so they can be reused without closure capture)
// ---------------------------------------------------------------------------

/**
 * Validate that a path is a same-origin relative /operator/* path.
 *
 * Allowlist: must start with `/operator/` (or be exactly `/operator/`).
 * Rejects: any scheme-like URL (http:, https:, file:, data:, blob:, ftp:, etc.),
 * protocol-relative (//...), and any relative path not under /operator/.
 *
 * Exported as a test seam — do not use for anything other than path validation.
 */
export function validateOperatorPath(path: string): GatewayValidationError | null {
  const invalid = (message: string): GatewayValidationError =>
    ({kind: 'validation', code: 'invalid_path', message})

  // Reject leading/trailing whitespace
  if (path !== path.trim()) {
    return invalid('Path must not have leading or trailing whitespace.')
  }
  // Reject unsafe control characters: null bytes, CRLF, bare CR/LF
  if (/[\0\r\n]/.test(path)) {
    return invalid('Path must not contain null bytes or line terminators.')
  }
  // Reject protocol-relative URLs
  if (path.startsWith('//')) {
    return invalid('Absolute URLs are not allowed; use relative /operator/* paths only.')
  }
  // Reject any scheme-like URL: anything with a colon before the first slash
  // This covers http:, https:, file:, data:, blob:, ftp:, javascript:, etc.
  const colonIdx = path.indexOf(':')
  const firstSlashIdx = path.indexOf('/')
  if (colonIdx !== -1 && (firstSlashIdx === -1 || colonIdx < firstSlashIdx)) {
    return invalid('Absolute URLs are not allowed; use relative /operator/* paths only.')
  }
  // Allowlist: must start with /operator/ or be exactly /operator
  if (!path.startsWith('/operator/') && path !== '/operator') {
    return invalid('Absolute URLs are not allowed; use relative /operator/* paths only.')
  }
  // Reject path traversal: decoded .. segments anywhere in the path component
  // Split off query string first, then check path segments
  const pathComponent = path.split('?')[0] ?? path
  const segments = pathComponent.split('/')
  for (const segment of segments) {
    if (segment === '..') {
      return invalid('Path traversal is not allowed.')
    }
  }
  return null
}

function requireCsrf(csrfToken: string): GatewayValidationError | null {
  if (csrfToken.trim() === '') {
    return {kind: 'validation', code: 'missing_csrf', message: 'CSRF token is required for mutating calls.'}
  }
  return null
}

function requireIdempotencyKey(idempotencyKey: string): GatewayValidationError | null {
  if (idempotencyKey.trim() === '') {
    return {
      kind: 'validation',
      code: 'missing_idempotency_key',
      message: 'Idempotency key is required for mutating calls.',
    }
  }
  return null
}

/**
 * Validate a dynamic path ID (runId, requestId) before it is embedded in a URL.
 *
 * Rejects:
 * - blank or whitespace-only values
 * - any literal `/` or `\` (path separator injection)
 * - any percent-encoded slash (`%2F`, `%2f`) or backslash (`%5C`, `%5c`)
 * - any decoded segment equal to `.` or `..` (traversal after percent-decoding)
 * - any literal NUL/CR/LF or other control character
 * - any percent-encoded NUL (`%00`), CR (`%0D`, `%0d`), or LF (`%0A`, `%0a`)
 *
 * Does NOT log the raw ID value — callers must use the error code only.
 *
 * Exported so other same-origin callers (e.g. the operator runtime's URL-hash
 * restore path) can reuse the same validation without duplicating it.
 */
export function validateDynamicId(id: string): boolean {
  if (id.trim() === '') return false
  // Reject literal slash or backslash
  if (id.includes('/') || id.includes('\\')) return false
  // Reject percent-encoded slash (%2F/%2f) or backslash (%5C/%5c)
  if (/%(?:2f|5c)/i.test(id)) return false
  // Reject literal control characters (NUL, CR, LF, and other 0x00-0x1f range)
  // eslint-disable-next-line no-control-regex -- intentional control-char rejection
  if (/[\u0000-\u001F]/.test(id)) return false
  // Reject percent-encoded NUL/CR/LF
  if (/%(?:00|0d|0a)/i.test(id)) return false
  // Reject decoded `.` or `..` segments (after safe percent-decode attempt)
  let decoded: string
  try {
    decoded = decodeURIComponent(id)
  } catch {
    // Malformed percent-encoding — reject
    return false
  }
  if (decoded === '.' || decoded === '..') return false
  // Split decoded value on path separators and check each segment
  const segments = decoded.split(/[/\\]/)
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return false
  }
  return true
}

function requireRunId(runId: string): GatewayValidationError | null {
  if (!validateDynamicId(runId)) {
    return {kind: 'validation', code: 'missing_run_id', message: 'Run ID is required and must not contain path separators or traversal sequences.'}
  }
  return null
}

function requireRequestId(requestId: string): GatewayValidationError | null {
  if (!validateDynamicId(requestId)) {
    return {kind: 'validation', code: 'missing_request_id', message: 'Request ID is required and must not contain path separators or traversal sequences.'}
  }
  return null
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a typed Gateway operator API client.
 *
 * All paths are relative /operator/* URLs. Absolute URLs are rejected.
 * Mutating calls require non-blank CSRF token and idempotency key.
 * The logger receives only coarse metadata (path, status, event type, error code).
 */
export function createOperatorClient(options: OperatorClientOptions): OperatorClient & OperatorDispatchClient {
  const {fetch: fetchImpl, createEventStream, logger} = options

  // -------------------------------------------------------------------------
  // Internal fetch wrapper — validates relative paths, logs coarse metadata only
  // route is a static template string (e.g. '/operator/runs/:runId') used for
  // logging instead of the dynamic path to avoid leaking untrusted IDs.
  // -------------------------------------------------------------------------

  async function fetchJson<T>(
    path: string,
    route: string,
    init?: RequestInit,
  ): Promise<Result<T, GatewayClientError>> {
    const pathErr = validateOperatorPath(path)
    if (pathErr !== null) return err(pathErr)

    let response: Response
    try {
      response = await fetchImpl(path, init)
    } catch {
      const networkErr: GatewayNetworkError = {
        kind: 'network',
        // Coarse message only — do not include raw error text which may contain paths/tokens
        message: 'Network error',
      }
      logger?.error('operator-client: network error', {route})
      return err(networkErr)
    }

    if (response.ok) {
      let data: T
      try {
        // response.json() returns unknown; cast to T at the boundary
        const raw: unknown = await response.json()
        data = raw as T
      } catch {
        const protocolErr: GatewayProtocolError = {
          kind: 'protocol',
          message: 'Failed to parse response JSON',
        }
        logger?.error('operator-client: json parse error', {route})
        return err(protocolErr)
      }
      return ok(data)
    }

    const httpErr: GatewayHttpError = {
      kind: 'http',
      status: response.status,
    }
    // Log only coarse metadata: route template and status. Never log dynamic path or response body.
    logger?.error('operator-client: http error', {route, status: response.status})
    return err(httpErr)
  }

  // -------------------------------------------------------------------------
  // Methods
  // -------------------------------------------------------------------------

  async function getCurrentSession(): Promise<Result<SessionDto, GatewayClientError>> {
    const raw = await fetchJson<unknown>('/operator/session', '/operator/session')
    if (!raw.success) return raw
    const parsed = parseOperatorSessionInfo(raw.data)
    if (!parsed.success) {
      const protocolErr: GatewayProtocolError = {kind: 'protocol', message: 'Failed to parse session response'}
      logger?.error('operator-client: session parse error', {route: '/operator/session'})
      return err(protocolErr)
    }
    return ok(parsed.data)
  }

  async function refreshCsrf(): Promise<Result<CsrfDto, GatewayClientError>> {
    const raw = await fetchJson<unknown>('/operator/session/csrf', '/operator/session/csrf')
    if (!raw.success) return raw
    const parsed = parseOperatorCsrfToken(raw.data)
    if (!parsed.success) {
      const protocolErr: GatewayProtocolError = {kind: 'protocol', message: 'Failed to parse csrf response'}
      logger?.error('operator-client: csrf parse error', {route: '/operator/session/csrf'})
      return err(protocolErr)
    }
    return ok(parsed.data)
  }

  async function listRepos(): Promise<Result<RepoSummary[], GatewayClientError>> {
    const raw = await fetchJson<unknown>('/operator/repos', '/operator/repos')
    if (!raw.success) return raw
    const parsed = parseRepoSummaryList(raw.data)
    if (!parsed.success) {
      const protocolErr: GatewayProtocolError = {kind: 'protocol', message: 'Failed to parse repos response'}
      logger?.error('operator-client: repos parse error', {route: '/operator/repos'})
      return err(protocolErr)
    }
    return ok(parsed.data)
  }

  async function launchRun(req: LaunchRunRequest): Promise<Result<LaunchRunResponse, GatewayClientError>> {
    const csrfGuard = requireCsrf(req.csrfToken)
    if (csrfGuard !== null) return err(csrfGuard)

    const idemGuard = requireIdempotencyKey(req.idempotencyKey)
    if (idemGuard !== null) return err(idemGuard)

    // Build request body — the gateway reads the idempotency key from the body, so the key is sent
    // there and repeated in the header. The CSRF token travels only as a header. Never include prompt
    // in logs.
    const body = JSON.stringify({
      repo: req.repo,
      prompt: req.prompt,
      idempotencyKey: req.idempotencyKey,
    })

    return fetchJson<LaunchRunResponse>(
      '/operator/runs',
      '/operator/runs',
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': req.csrfToken,
          'idempotency-key': req.idempotencyKey,
        },
        body,
      },
    )
  }

  async function dispatchWorkflow({repo, task, csrfToken, idempotencyKey}: DispatchRequest): Promise<DispatchResult> {
    const guard = requireCsrf(csrfToken) ?? requireIdempotencyKey(idempotencyKey)
    if (guard !== null) return err(guard)
    const route = '/operator/dispatch'
    const result = await fetchJson<unknown>(route, route, {
      method: 'POST',
      redirect: 'error',
      headers: {'content-type': 'application/json', 'x-csrf-token': csrfToken},
      body: JSON.stringify({repo, task, idempotencyKey}),
    })
    if (!result.success) return result
    const body = result.data
    const detail = body !== null && typeof body === 'object' && 'outcome' in body ? body.outcome : null
    if (detail !== null && typeof detail === 'object' && 'outcome' in detail && typeof detail.outcome === 'string' &&
      detail.outcome !== '') {
      switch (detail.outcome) {
        case 'accepted':
          if (!('owner' in detail && 'repo' in detail && typeof detail.owner === 'string' && typeof detail.repo === 'string' &&
            `${detail.owner}/${detail.repo}`.toLowerCase() === repo.toLowerCase())) break
          return ok(detail.outcome)
        case 'invalid-task':
        case 'app-not-installed':
        case 'missing-actions-permission':
        case 'missing-permissions':
        case 'repo-not-found':
        case 'workflow-not-found':
        case 'dispatch-rejected':
        case 'github-unavailable':
          return ok(detail.outcome)
        default:
          return ok('unknown')
      }
    }
    return err({kind: 'protocol', message: 'Invalid workflow dispatch response'})
  }

  async function getRunSnapshot(runId: string): Promise<Result<RunSnapshotDto, GatewayClientError>> {
    const runIdErr = requireRunId(runId)
    if (runIdErr !== null) return err(runIdErr)

    return fetchJson<RunSnapshotDto>(
      `/operator/runs/${encodeURIComponent(runId)}`,
      '/operator/runs/:runId',
    )
  }

  function connectRunStream(
    runId: string,
    opts: {
      readonly onEvent: (event: RunStreamEvent, meta?: RunStreamEventMeta) => void
      readonly onError: (error: Error) => void
      readonly onClose: () => void
      readonly lastEventId?: string
    },
  ): Result<EventStreamHandle, GatewayClientError> {
    const runIdErr = requireRunId(runId)
    if (runIdErr !== null) {
      return err(runIdErr)
    }

    const path = `/operator/runs/${encodeURIComponent(runId)}/stream`
    const streamOpts: EventStreamOptions =
      opts.lastEventId === undefined ? {} : {lastEventId: opts.lastEventId}

    let handle: EventStreamHandle
    try {
      handle = createEventStream(path, streamOpts)
    } catch {
      logger?.error('operator-client: stream setup error', {route: '/operator/runs/:runId/stream'})
      return err({kind: 'network', message: 'Network error'} satisfies GatewayNetworkError)
    }

    try {
      handle.start(
        (event, meta) => opts.onEvent(event, meta),
        error => {
          // Log only coarse route template — never the dynamic path which contains the runId
          logger?.error('operator-client: stream error', {route: '/operator/runs/:runId/stream', eventType: 'stream.error'})
          opts.onError(error)
        },
        opts.onClose,
      )
    } catch {
      logger?.error('operator-client: stream setup error', {route: '/operator/runs/:runId/stream'})
      return err({kind: 'network', message: 'Network error'} satisfies GatewayNetworkError)
    }

    return ok(handle)
  }

  async function listRunApprovals(runId: string): Promise<Result<RunApprovalsResponse, GatewayClientError>> {
    const runIdErr = requireRunId(runId)
    if (runIdErr !== null) return err(runIdErr)

    return fetchJson<RunApprovalsResponse>(
      `/operator/runs/${encodeURIComponent(runId)}/approvals`,
      '/operator/runs/:runId/approvals',
    )
  }

  async function decideRunApproval(
    runId: string,
    requestId: string,
    decision: PermissionReply,
    idempotencyKey: string,
    csrfToken: string,
  ): Promise<Result<RunApprovalDecisionResponse, GatewayClientError>> {
    const runIdErr = requireRunId(runId)
    if (runIdErr !== null) return err(runIdErr)

    const requestIdErr = requireRequestId(requestId)
    if (requestIdErr !== null) return err(requestIdErr)

    const csrfGuard = requireCsrf(csrfToken)
    if (csrfGuard !== null) return err(csrfGuard)

    const idemGuard = requireIdempotencyKey(idempotencyKey)
    if (idemGuard !== null) return err(idemGuard)

    const path = `/operator/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(requestId)}/decision`
    const route = '/operator/runs/:runId/approvals/:requestId/decision'
    const body = JSON.stringify({decision})
    const init: RequestInit = {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        'idempotency-key': idempotencyKey,
      },
      body,
    }

    const first = await fetchJson<RunApprovalDecisionResponse>(path, route, init)

    // One CSRF-400 retry reusing the SAME idempotency key (mirrors the launch-surface pattern).
    // A 400 may indicate a stale CSRF token; the caller must supply a fresh token on retry.
    // Since the client does not own CSRF refresh, we re-attempt with the same token — the
    // gateway will accept if the token is still valid. The idempotency key is reused to
    // deduplicate any lost-response scenario.
    if (!first.success && first.error.kind === 'http' && first.error.status === 400) {
      return fetchJson<RunApprovalDecisionResponse>(path, route, init)
    }

    return first
  }

  async function getVapidKey(): Promise<Result<VapidKeyResult, GatewayClientError>> {
    const raw = await fetchJson<unknown>('/operator/push/vapid-key', '/operator/push/vapid-key')
    if (!raw.success) {
      if (raw.error.kind === 'http' && raw.error.status === 404) {
        return ok({pushDisabled: true})
      }
      return raw
    }
    const parsed = parseVapidKeyResponse(raw.data)
    if (!parsed.success) {
      const protocolErr: GatewayProtocolError = {kind: 'protocol', message: 'Failed to parse vapid key response'}
      logger?.error('operator-client: vapid key parse error', {route: '/operator/push/vapid-key'})
      return err(protocolErr)
    }
    return ok({pushDisabled: false, vapidKey: parsed.data})
  }

  async function getPushSubscriptionMetadata(): Promise<Result<PushSubscriptionMetadataResult, GatewayClientError>> {
    const raw = await fetchJson<unknown>('/operator/push/subscriptions', '/operator/push/subscriptions')
    if (!raw.success) {
      if (raw.error.kind === 'http' && raw.error.status === 404) {
        return ok({pushDisabled: true})
      }
      return raw
    }
    const parsed = parsePushSubscriptionListResponse(raw.data)
    if (!parsed.success) {
      const protocolErr: GatewayProtocolError = {kind: 'protocol', message: 'Failed to parse push subscription list'}
      logger?.error('operator-client: push subscription list parse error', {route: '/operator/push/subscriptions'})
      return err(protocolErr)
    }
    return ok({pushDisabled: false, subscriptions: parsed.data.subscriptions})
  }

  async function subscribePush(
    subscription: PushSubscriptionJson,
    csrfToken: string,
    idempotencyKey: string,
  ): Promise<Result<void, GatewayClientError>> {
    const csrfGuard = requireCsrf(csrfToken)
    if (csrfGuard !== null) return err(csrfGuard)

    const idemGuard = requireIdempotencyKey(idempotencyKey)
    if (idemGuard !== null) return err(idemGuard)

    const path = '/operator/push/subscriptions'
    const route = '/operator/push/subscriptions'
    const body = JSON.stringify({
      endpoint: subscription.endpoint,
      keys: {
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
      },
    })
    const init: RequestInit = {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        'idempotency-key': idempotencyKey,
      },
      body,
    }

    const first = await fetchJson<unknown>(path, route, init)

    // One CSRF-400 retry reusing the SAME idempotency key (mirrors decideRunApproval).
    if (!first.success && first.error.kind === 'http' && first.error.status === 400) {
      const retry = await fetchJson<unknown>(path, route, init)
      if (!retry.success) return retry
      return ok(undefined)
    }

    if (!first.success) return first
    return ok(undefined)
  }

  async function unsubscribePush(
    endpoint: string,
    csrfToken: string,
    idempotencyKey: string,
  ): Promise<Result<void, GatewayClientError>> {
    const csrfGuard = requireCsrf(csrfToken)
    if (csrfGuard !== null) return err(csrfGuard)

    const idemGuard = requireIdempotencyKey(idempotencyKey)
    if (idemGuard !== null) return err(idemGuard)

    const path = '/operator/push/subscriptions/unsubscribe'
    const route = '/operator/push/subscriptions/unsubscribe'
    const body = JSON.stringify({endpoint})
    const init: RequestInit = {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        'idempotency-key': idempotencyKey,
      },
      body,
    }

    const first = await fetchJson<unknown>(path, route, init)

    // One CSRF-400 retry reusing the SAME idempotency key (mirrors decideRunApproval).
    if (!first.success && first.error.kind === 'http' && first.error.status === 400) {
      const retry = await fetchJson<unknown>(path, route, init)
      if (!retry.success) return retry
      return ok(undefined)
    }

    if (!first.success) return first
    return ok(undefined)
  }

  return {
    getCurrentSession,
    refreshCsrf,
    listRepos,
    launchRun,
    dispatchWorkflow,
    getRunSnapshot,
    connectRunStream,
    listRunApprovals,
    decideRunApproval,
    getVapidKey,
    getPushSubscriptionMetadata,
    subscribePush,
    unsubscribePush,
  }
}
