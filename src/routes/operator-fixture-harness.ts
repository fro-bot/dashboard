import type {OperatorFailureKind} from '../gateway/operator-contract/run-status.ts'
/**
 * Dev-only fixture harness router.
 *
 * Security invariants:
 * - Only mounted when NODE_ENV is 'development'/'test' AND bind host is loopback.
 * - All identifiers are fixture-prefixed; never resemble production tokens or real data.
 * - Inbound cookies, auth headers, and CSRF values are ignored — never echoed or logged.
 * - Error responses never echo invalid input.
 * - Logs use route templates, status, and coarse error class only.
 * - No-store on every response. State resets with the process.
 * - Idempotency scoped by fixtureSessionId + idempotencyKey.
 * - runId is bound to the launching fixtureSessionId; stream/approvals/decision
 *   require a matching session (query param or x-fixture-session-id header).
 */
import type {RunSummary} from '../gateway/operator-contract/run-summary.ts'
import type {FixtureQuestionDecisionOutcome} from '../gateway/operator-fixture-sse.ts'
import {createHash} from 'node:crypto'
import {Hono} from 'hono'
import {OPERATOR_LAUNCH_PROMPT_MAX_LENGTH, OPERATOR_LAUNCH_PROMPT_TOO_LONG} from '../gateway/operator-contract/launch-prompt.ts'
import {OPERATOR_THREAD_CLOSED} from '../gateway/operator-contract/threads.ts'
import {FIXTURE_OPERATOR_PREFIX} from '../gateway/operator-fixture-routes.ts'
import {
  FIXTURE_APPROVAL_SCENARIO_ROWS,
  FIXTURE_CHECKOUT_SCENARIO_ROWS,
  FIXTURE_MARKDOWN_SCENARIO_ROWS,
  FIXTURE_PROVIDER_FAILURE_SCENARIO_ROWS,
  FIXTURE_QUESTION_SCENARIO_ROWS,
  FIXTURE_SCENARIO_NAMES,
  FIXTURE_WAIT_REASON_SCENARIO_ROWS,
  fixtureApprovalSettleBytes,
  fixtureQuestionScript,
  fixtureStreamPaceMs,
  isHeldOpenScenario,
  isNoApprovalScenario,
  serializeScenarioToSse,
} from '../gateway/operator-fixture-sse.ts'
import {
  FIXTURE_RUNNING_RUN_ID,
  FIXTURE_RUNNING_THREAD_ID,
  listFixtureThreads,
  postToFixtureThread,
  readFixtureThread,
  resetFixtureThreads,
} from '../gateway/operator-fixture-threads.ts'
import {
  FIXTURE_CSRF,
  FIXTURE_HARNESS_APPROVAL_REQUEST_ID,
  FIXTURE_KNOWN_FAILURE_REASON,
  FIXTURE_PROMPT_AT_LIMIT,
  FIXTURE_PROMPT_HTML,
  FIXTURE_PROMPT_MARKDOWN,
  FIXTURE_SESSION,
  FIXTURE_UNKNOWN_FAILURE_REASON,
  FIXTURE_VAPID_KEY_VERSION,
  FIXTURE_VAPID_PUBLIC_KEY,
} from '../gateway/operator-fixtures.ts'
import {logger} from '../logger.ts'

// Fixture-prefixed repo list — never real repos.
const FIXTURE_REPOS = [
  {owner: 'fixture-org', repo: 'fixture-repo'},
  {owner: 'fixture-org', repo: 'fixture-repo-2'},
]

const FIXTURE_APPROVAL = {requestID: FIXTURE_HARNESS_APPROVAL_REQUEST_ID, permission: 'tool_use', command: 'bash'}
const THREAD_APPROVALS = [
  {requestID: 'req-fixture-tool', permission: 'fixture_read_issue', target: '*'},
  {requestID: 'req-fixture-long', permission: 'webfetch', target: 'https://example.com/fixture'},
]

const FIXTURE_WAITING_RUN_ID = 'run-fixture-index-waiting-queued'
// Sorted newest-first; updatedAt absent on some entries to exercise the optional field.
const FIXTURE_BASE_RUN_SUMMARIES: readonly RunSummary[] = [
  {
    runId: 'run-fixture-index-queued-001',
    repo: 'fixture-org/fixture-repo',
    status: 'queued',
    createdAt: '2026-06-28T10:05:00Z',
  },
  {
    runId: FIXTURE_RUNNING_RUN_ID,
    repo: 'fixture-org/fixture-repo-2',
    threadId: FIXTURE_RUNNING_THREAD_ID,
    status: 'running',
    createdAt: '2026-06-28T10:04:00Z',
    updatedAt: '2026-06-28T10:04:30Z',
  },
  {
    runId: 'run-fixture-index-succeeded-003',
    repo: 'fixture-org/fixture-repo',
    status: 'succeeded',
    createdAt: '2026-06-28T10:03:00Z',
    updatedAt: '2026-06-28T10:03:45Z',
  },
  {
    runId: 'run-fixture-index-failed-004',
    repo: 'fixture-org/fixture-repo-2',
    status: 'failed',
    createdAt: '2026-06-28T10:02:00Z',
    updatedAt: '2026-06-28T10:02:20Z',
  },
  {
    runId: 'run-fixture-index-cancelled-005',
    repo: 'fixture-org/fixture-repo',
    status: 'cancelled',
    createdAt: '2026-06-28T10:01:00Z',
    updatedAt: '2026-06-28T10:01:10Z',
  },
  {
    runId: 'run-fixture-index-failed-reason-006',
    repo: 'fixture-org/fixture-repo',
    status: 'failed',
    createdAt: '2026-06-28T10:00:30Z',
    updatedAt: '2026-06-28T10:00:50Z',
    failureKind: FIXTURE_KNOWN_FAILURE_REASON,
  },
  {
    runId: 'run-fixture-index-failed-unknown-reason-007',
    repo: 'fixture-org/fixture-repo-2',
    status: 'failed',
    createdAt: '2026-06-28T10:00:10Z',
    updatedAt: '2026-06-28T10:00:25Z',
    // Synthetic out-of-union value for unknown-reason normalization.
    failureKind: FIXTURE_UNKNOWN_FAILURE_REASON as unknown as RunSummary['failureKind'],
  },
  {
    // Non-terminal so the Cancel control renders; cancelling this run always
    // returns 503, browser-reachable without needing the header sentinel.
    runId: 'run-fixture-index-cancel-retry-008',
    repo: 'fixture-org/fixture-cancel-retries',
    status: 'running',
    createdAt: '2026-06-28T10:00:05Z',
    updatedAt: '2026-06-28T10:00:15Z',
  },
  {
    // Non-terminal so the Cancel control renders; cancelling this run always
    // returns 404, browser-reachable without needing the header sentinel.
    runId: 'run-fixture-index-cancel-unavailable-009',
    repo: 'fixture-org/fixture-cancel-unavailable',
    status: 'running',
    createdAt: '2026-06-28T10:00:02Z',
    updatedAt: '2026-06-28T10:00:12Z',
  },
]

// One recent-runs row per checkout scenario (provenance, preparation, new failure kinds) and per
// question / expired-snapshot scenario, so each is selectable in the assembled UI by expanding its row.
// Older than every base row, so the base list keeps its order at the top. Run IDs are derived from the
// scenario name: `run-fixture-index-<name with hyphens>`.
interface FixtureScenarioRow {
  readonly scenario: string
  readonly summaryStatus: RunSummary['status']
  readonly failureKind?: OperatorFailureKind
  /** Emitted verbatim on the summary row; a known reason, or a synthetic out-of-set value. */
  readonly providerFailureReason?: string
}

// Row `slot` counts down from the newest scenario row: 30 seconds apart, each updated 15 seconds after creation.
function fixtureRowTimes(slot: number): {readonly createdAt: string; readonly updatedAt: string} {
  const iso = (offsetSeconds: number): string =>
    new Date(Date.UTC(2026, 5, 28, 9, 59, 59 - slot * 30 + offsetSeconds)).toISOString().replace('.000Z', 'Z')
  return {createdAt: iso(0), updatedAt: iso(15)}
}

const FIXTURE_SCENARIO_ROWS: readonly FixtureScenarioRow[] = [
  ...FIXTURE_CHECKOUT_SCENARIO_ROWS,
  ...FIXTURE_QUESTION_SCENARIO_ROWS,
  ...FIXTURE_APPROVAL_SCENARIO_ROWS,
  ...FIXTURE_MARKDOWN_SCENARIO_ROWS,
  ...FIXTURE_PROVIDER_FAILURE_SCENARIO_ROWS,
  ...FIXTURE_WAIT_REASON_SCENARIO_ROWS,
]

const FIXTURE_SCENARIO_RUN_SUMMARIES: readonly RunSummary[] = FIXTURE_SCENARIO_ROWS.map((row, index) => ({
  runId: `run-fixture-index-${row.scenario.replaceAll('_', '-')}`,
  repo: row.scenario !== 'waiting_queued' && index % 2 === 0 ? 'fixture-org/fixture-repo' : 'fixture-org/fixture-repo-2',
  ...(row.scenario === 'waiting_queued' ? {threadId: FIXTURE_RUNNING_THREAD_ID} : {}),
  status: row.summaryStatus,
  ...fixtureRowTimes(index),
  ...(row.failureKind === undefined ? {} : {failureKind: row.failureKind}),
  ...(row.providerFailureReason === undefined
    ? {}
    : {providerFailureReason: row.providerFailureReason as RunSummary['providerFailureReason']}),
}))

// Static rows for the launch prompt on a collapsed and an expanded card: a Markdown prompt, a prompt at the
// 8,000-unit limit, a prompt of raw HTML and an unsafe link, and a run with no prompt. Each is a succeeded run
// on the default success stream. They follow the scenario rows in the list.
const FIXTURE_PROMPT_ROWS: readonly {readonly runId: string; readonly prompt?: string}[] = [
  {runId: 'run-fixture-index-prompt-markdown', prompt: FIXTURE_PROMPT_MARKDOWN},
  {runId: 'run-fixture-index-prompt-limit', prompt: FIXTURE_PROMPT_AT_LIMIT},
  {runId: 'run-fixture-index-prompt-html', prompt: FIXTURE_PROMPT_HTML},
  {runId: 'run-fixture-index-prompt-none'},
]

const FIXTURE_PROMPT_RUN_SUMMARIES: readonly RunSummary[] = FIXTURE_PROMPT_ROWS.map((row, index) => ({
  runId: row.runId,
  repo: 'fixture-org/fixture-repo',
  status: 'succeeded',
  ...fixtureRowTimes(FIXTURE_SCENARIO_ROWS.length + index),
  ...(row.prompt === undefined ? {} : {prompt: row.prompt}),
}))

// One row whose status moves as the fixture session ages, so a collapsed card's badge can be watched changing
// across the dashboard's 30-second list refresh. The phase is read from the session's age on each `GET /runs`
// (and only there), and the row's stream, questions and approvals follow the phase last reported, so what the
// list said and what the stream replays agree: running, then a question open, then finished after the snapshot
// expired. Sessions have separate clocks but share the run's stream binding, so the last list fetched wins.
// The row below is the static first phase; `GET /runs` swaps in the current one.
const FIXTURE_TRANSITION_RUN_ID = 'run-fixture-index-transition-question'
interface FixtureTransitionPhase {
  readonly fromMs: number
  readonly status: RunSummary['status']
  readonly scenario: string
}

const FIXTURE_TRANSITION_FIRST_PHASE: FixtureTransitionPhase = {
  fromMs: 0,
  status: 'running',
  scenario: FIXTURE_SCENARIO_NAMES.running_after_no_snapshot,
}
const FIXTURE_TRANSITION_PHASES: readonly FixtureTransitionPhase[] = [
  FIXTURE_TRANSITION_FIRST_PHASE,
  {fromMs: 15_000, status: 'waiting_for_question', scenario: FIXTURE_SCENARIO_NAMES.question_single},
  {fromMs: 45_000, status: 'succeeded', scenario: FIXTURE_SCENARIO_NAMES.expired_completed_terminal_frame},
]

const FIXTURE_TRANSITION_RUN_SUMMARY: RunSummary = {
  runId: FIXTURE_TRANSITION_RUN_ID,
  repo: 'fixture-org/fixture-repo-2',
  status: 'running',
  // Older than every scenario and prompt row, so it sits last in the list.
  ...fixtureRowTimes(FIXTURE_SCENARIO_ROWS.length + FIXTURE_PROMPT_ROWS.length),
}

// For the "That run isn't in your recent runs." notice by hand: `run-fixture-missing-001` is a well-formed
// run ID (it matches the jump and notification pattern `^[A-Za-z0-9_-]{1,128}$`) that no list contains and
// no stream serves. A test pins that. Nothing here may ever add a row or a scenario for it.

const FIXTURE_RUN_SUMMARIES: readonly RunSummary[] = [
  ...FIXTURE_BASE_RUN_SUMMARIES,
  ...FIXTURE_SCENARIO_RUN_SUMMARIES,
  ...FIXTURE_PROMPT_RUN_SUMMARIES,
  FIXTURE_TRANSITION_RUN_SUMMARY,
]

function transitionPhaseFor(ageMs: number): FixtureTransitionPhase {
  return FIXTURE_TRANSITION_PHASES.findLast(phase => ageMs >= phase.fromMs) ?? FIXTURE_TRANSITION_FIRST_PHASE
}

// Run IDs bound to a specific stream scenario, distinct from the generic terminal_failure /
// success default chosen by summary status. Extends the failed→scenario binding below.
const RUN_ID_TO_SCENARIO: ReadonlyMap<string, string> = new Map([
  [FIXTURE_RUNNING_RUN_ID, FIXTURE_SCENARIO_NAMES.question_single],
  ['run-fixture-index-failed-reason-006', FIXTURE_SCENARIO_NAMES.terminal_failure_known_reason],
  ['run-fixture-index-failed-unknown-reason-007', FIXTURE_SCENARIO_NAMES.terminal_failure_unknown_reason],
  [FIXTURE_TRANSITION_RUN_ID, FIXTURE_TRANSITION_FIRST_PHASE.scenario],
  ...FIXTURE_SCENARIO_ROWS.map((row, index): [string, string] => [FIXTURE_SCENARIO_RUN_SUMMARIES[index]?.runId ?? '', row.scenario]),
])

// In-memory state — scoped by (fixtureSessionId, idempotencyKey). Resets on restart.
const idempotencyMap = new Map<string, {runId: string; threadId: string}>() // `${sessionId}:${idemKey}` → answer
const runScenarioMap = new Map<string, string>() // runId → scenarioName
const runSessionMap = new Map<string, string>() // runId → owning fixtureSessionId (launched runs only)
const validFixtureSessionIds = new Set<string>() // all session IDs minted by GET /session
const sessionStartedAtMs = new Map<string, number>() // fixtureSessionId → when GET /session minted it

// Position in a scenario's question script, per run. Cleared when the run's stream is opened, so
// reloading or re-expanding a card replays the scenario from the start.
interface QuestionRunState {
  decided: boolean
  decisionCount: number
  listsAfterDecisionCount: number
}
const questionRunState = new Map<string, QuestionRunState>()

// A held-open stream ends after this long if the browser never closes it (the gateway's own cap is 30 minutes).
const FIXTURE_HELD_OPEN_MS = 30 * 60 * 1000

// The bytes, then silence: a run that is not finished keeps its subscription open and sends nothing more.
// Ends on client abort, on cancel, or at the cap.
function heldOpenStream(bytes: string, signal: AbortSignal): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const close = (): void => {
        if (closed) return
        closed = true
        clearTimeout(timer)
        controller.close()
      }
      controller.enqueue(encoder.encode(bytes))
      if (signal.aborted) {
        close()
        return
      }
      signal.addEventListener('abort', close, {once: true})
      timer = setTimeout(close, FIXTURE_HELD_OPEN_MS)
      timer.unref()
    },
    cancel() {
      closed = true
      clearTimeout(timer)
    },
  })
}

function splitSseRecords(bytes: string): string[] {
  return bytes.split('\n\n').filter(record => record !== '').map(record => `${record}\n\n`)
}

// The records one at a time, `paceMs` apart, then the end of the stream: a run that streams its answer in pieces.
// Ends early on client abort. The bytes are the same as when sent at once.
function pacedStream(bytes: string, paceMs: number, signal: AbortSignal): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const records = splitSseRecords(bytes)
  let index = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const record = records[index]
      if (record === undefined || signal.aborted) {
        controller.close()
        return
      }
      // The ready and status frames go out at once; every later record waits.
      if (index > 1) {
        await new Promise<void>(resolve => {
          timer = setTimeout(resolve, paceMs)
          timer.unref()
        })
        if (signal.aborted) {
          controller.close()
          return
        }
      }
      index++
      controller.enqueue(encoder.encode(record))
    },
    cancel() {
      clearTimeout(timer)
    },
  })
}

// Per run, what settling the run's harness approval does to its open paced-then-held stream. Set while a stream
// is open, removed when it ends, and replaced when the run's stream is opened again.
const approvalSettleHooks = new Map<string, () => void>()

// The records one at a time, `paceMs` apart, then silence with the stream held open, as the gateway's is for a run
// that is not finished. Settling the run's harness approval sends `onSettle` once: at once when the paced records are
// out, or right after they are if the approval was settled while they were still going. Ends on client abort, on
// cancel, or at the cap.
function pacedThenHeldStream(
  runId: string,
  bytes: string,
  paceMs: number,
  onSettle: string | undefined,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const records = splitSseRecords(bytes)
  let index = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let pacing = true
  let settleRequested = false
  let settleSent = false
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined

  const sendSettle = (): void => {
    if (closed || settleSent || onSettle === undefined) return
    settleSent = true
    controllerRef?.enqueue(encoder.encode(onSettle))
  }
  const hook = (): void => {
    if (pacing) settleRequested = true
    else sendSettle()
  }
  const close = (): void => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    if (approvalSettleHooks.get(runId) === hook) approvalSettleHooks.delete(runId)
    controllerRef?.close()
  }
  const sendNext = (): void => {
    if (closed) return
    const record = records[index]
    if (record === undefined) {
      pacing = false
      if (settleRequested) sendSettle()
      timer = setTimeout(close, FIXTURE_HELD_OPEN_MS)
      timer.unref()
      return
    }
    index++
    controllerRef?.enqueue(encoder.encode(record))
    // The ready and status records go out at once; every later record waits.
    if (index > 1) {
      timer = setTimeout(sendNext, paceMs)
      timer.unref()
    } else {
      sendNext()
    }
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller
      approvalSettleHooks.set(runId, hook)
      if (signal.aborted) {
        close()
        return
      }
      signal.addEventListener('abort', close, {once: true})
      sendNext()
    },
    cancel() {
      closed = true
      clearTimeout(timer)
      if (approvalSettleHooks.get(runId) === hook) approvalSettleHooks.delete(runId)
    },
  })
}

function nthOrLast<T>(sequence: readonly T[], index: number): T | undefined {
  return sequence[Math.min(index, sequence.length - 1)]
}

// Cancel idempotency — scoped by `${sessionId}:${idemKey}` → the cached response body.
const cancelIdempotencyMap = new Map<string, {ok: true; runId: string; phase: 'COMPLETED' | 'FAILED' | 'CANCELLED'}>()

// Documented sentinel: an `idempotency-key` header value of exactly 'force-503' forces
// a 503 {error:'unavailable'} response on POST /runs/:runId/cancel, so the dashboard's
// bounded-retry UI state is exercisable against the fixture harness.
const FIXTURE_FORCE_503_IDEMPOTENCY_KEY = 'force-503'

// Browser-reachable cancel-fault fixtures: keyed on runId (not the header
// sentinel above) so the assembled UI — which mints its own random
// idempotency key — can exercise the 503/404 cancel outcomes by simply
// selecting these runs and clicking Cancel. Both always fault; never cached
// to a success response.
const FIXTURE_CANCEL_RETRY_503_RUN_ID = 'run-fixture-index-cancel-retry-008'
const FIXTURE_CANCEL_UNAVAILABLE_404_RUN_ID = 'run-fixture-index-cancel-unavailable-009'

function cancelPhaseForRunId(runId: string): 'COMPLETED' | 'FAILED' | 'CANCELLED' {
  const summary = FIXTURE_RUN_SUMMARIES.find(s => s.runId === runId)
  if (summary === undefined) return 'CANCELLED'
  if (summary.status === 'succeeded') return 'COMPLETED'
  if (summary.status === 'failed') return 'FAILED'
  return 'CANCELLED'
}

// Push subscription fixture record. `endpoint` is kept internally ONLY to match
// unsubscribe requests and compute the synthetic hash — it is never returned
// in any response.
interface FixturePushRecord {
  endpoint: string
  keyVersion: string
  active: boolean
  createdAt: number
  updatedAt: number
  inactiveReason?: 'unsubscribed'
}

// Idempotency scoping mirrors POST /runs: `${sessionId}:${idemKey}` → record.
const pushIdempotencyMap = new Map<string, FixturePushRecord>()
// Current record per fixtureSessionId — the "active subscription" for that
// session's browser. Overwritten on subscribe, marked inactive on unsubscribe.
const pushSessionRecordMap = new Map<string, FixturePushRecord>()

// Hex sha256 of the endpoint, matching the gateway's opaque `endpointHash`.
function fixtureEndpointHash(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex')
}

function isValidPushSubscriptionBody(
  body: unknown,
): body is {endpoint: string; keys: {p256dh: string; auth: string}} {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false
  const candidate = body as Record<string, unknown>
  if (typeof candidate.endpoint !== 'string' || candidate.endpoint.trim() === '') return false
  if (candidate.keys === null || typeof candidate.keys !== 'object' || Array.isArray(candidate.keys)) return false
  const keys = candidate.keys as Record<string, unknown>
  if (typeof keys.p256dh !== 'string' || keys.p256dh.trim() === '') return false
  if (typeof keys.auth !== 'string' || keys.auth.trim() === '') return false
  return true
}

let sessionIdCounter = 0
let runIdCounter = 0

function generateFixtureSessionId(): string {
  sessionIdCounter++
  return `fixture-session-${String(sessionIdCounter).padStart(4, '0')}`
}

function isIndexedRunId(runId: string): boolean {
  return FIXTURE_RUN_SUMMARIES.some(s => s.runId === runId)
}

function generateFixtureRunId(): string {
  runIdCounter++
  return `run-fixture-harness-${String(runIdCounter).padStart(4, '0')}`
}

function isValidScenario(scenario: unknown): scenario is string {
  if (typeof scenario !== 'string') return false
  return Object.values(FIXTURE_SCENARIO_NAMES).includes(
    scenario as (typeof FIXTURE_SCENARIO_NAMES)[keyof typeof FIXTURE_SCENARIO_NAMES],
  )
}

// Rejects non-fixture session IDs without echoing the invalid input.
const FIXTURE_SESSION_ID_PREFIX = 'fixture-session-'

function isValidFixtureSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(FIXTURE_SESSION_ID_PREFIX)
}

function setNoStore(headers: Headers): void {
  headers.set('cache-control', 'no-store')
}

// Extract fixtureSessionId from query param or header. Never echoes raw value.
function extractRequestSessionId(c: {req: {query: (k: string) => string | undefined; header: (k: string) => string | undefined}}): string | undefined {
  const fromQuery = c.req.query('fixtureSessionId')
  const fromHeader = c.req.header('x-fixture-session-id')
  const raw = fromQuery ?? fromHeader
  if (raw === undefined) return undefined
  return isValidFixtureSessionId(raw) ? raw : undefined
}

// Indexed runs are shared synthetic fixtures; launched runs stay session-bound.
function verifyRunOwnership(runId: string, requestSessionId: string | undefined): boolean {
  if (requestSessionId === undefined) return false
  if (isIndexedRunId(runId)) {
    return runScenarioMap.has(runId) && validFixtureSessionIds.has(requestSessionId)
  }
  const ownerSessionId = runSessionMap.get(runId)
  if (ownerSessionId === undefined) return false
  return ownerSessionId === requestSessionId
}

export function buildFixtureHarnessRouter(): Hono {
  const router = new Hono()

  // GET / — fixture harness manifest.
  router.get('/', c => {
    logger.debug('fixture-harness: GET /', {status: 200})
    const res = c.json({
      fixtureMode: true,
      prefix: FIXTURE_OPERATOR_PREFIX,
      scenarios: Object.values(FIXTURE_SCENARIO_NAMES),
    })
    setNoStore(res.headers)
    return res
  })

  // GET /session — synthetic session; each call mints a fresh fixtureSessionId.
  router.get('/session', c => {
    logger.debug('fixture-harness: GET /session', {status: 200})
    const fixtureSessionId = generateFixtureSessionId()
    validFixtureSessionIds.add(fixtureSessionId)
    sessionStartedAtMs.set(fixtureSessionId, Date.now())
    const res = c.json({...FIXTURE_SESSION, fixtureMode: true, fixtureSessionId})
    setNoStore(res.headers)
    return res
  })

  // GET /session/csrf — synthetic CSRF token.
  router.get('/session/csrf', c => {
    logger.debug('fixture-harness: GET /session/csrf', {status: 200})
    const res = c.json(FIXTURE_CSRF)
    setNoStore(res.headers)
    return res
  })

  // GET /repos — synthetic repo list.
  router.get('/repos', c => {
    logger.debug('fixture-harness: GET /repos', {status: 200})
    const res = c.json(FIXTURE_REPOS)
    setNoStore(res.headers)
    return res
  })

  // GET /repos/:owner/:repo/threads and .../messages — the thread surface.
  router.get('/repos/:owner/:repo/threads', c => {
    const repo = `${c.req.param('owner')}/${c.req.param('repo')}`
    const known = FIXTURE_REPOS.some(item => `${item.owner}/${item.repo}` === repo)
    logger.debug('fixture-harness: GET /repos/:owner/:repo/threads', {status: known ? 200 : 404})
    c.header('cache-control', 'no-store')
    return known ? c.json(listFixtureThreads(repo)) : c.json({error: 'not-found'}, 404)
  })

  router.get('/repos/:owner/:repo/threads/:threadId/messages', c => {
    const repo = `${c.req.param('owner')}/${c.req.param('repo')}`
    const page = readFixtureThread(repo, c.req.param('threadId'), c.req.query('before'))
    logger.debug('fixture-harness: GET /repos/:owner/:repo/threads/:threadId/messages', {status: page === undefined ? 404 : 200})
    c.header('cache-control', 'no-store')
    return page === undefined ? c.json({error: 'not-found'}, 404) : c.json(page)
  })

  router.get('/runs', c => {
    const requestSessionId = extractRequestSessionId(c)

    if (requestSessionId !== undefined) {
      for (const summary of FIXTURE_RUN_SUMMARIES) {
        if (!runScenarioMap.has(summary.runId)) {
          const reasonScenario = RUN_ID_TO_SCENARIO.get(summary.runId)
          const scenario =
            reasonScenario ??
            (summary.status === 'failed' || summary.status === 'cancelled'
              ? FIXTURE_SCENARIO_NAMES.terminal_failure
              : FIXTURE_SCENARIO_NAMES.success)
          runScenarioMap.set(summary.runId, scenario)
        }
      }
    }

    // The transition row reports the phase this session has reached; a request with no session sees the first.
    let runs = FIXTURE_RUN_SUMMARIES
    if (requestSessionId !== undefined) {
      const startedAt = sessionStartedAtMs.get(requestSessionId) ?? Date.now()
      sessionStartedAtMs.set(requestSessionId, startedAt)
      const phase = transitionPhaseFor(Date.now() - startedAt)
      runScenarioMap.set(FIXTURE_TRANSITION_RUN_ID, phase.scenario)
      runs = FIXTURE_RUN_SUMMARIES.map(summary =>
        summary.runId === FIXTURE_TRANSITION_RUN_ID ? {...summary, status: phase.status} : summary,
      )
    }

    logger.debug('fixture-harness: GET /runs', {status: 200})
    const res = c.json({runs})
    setNoStore(res.headers)
    return res
  })

  // No run or stream is created for workflow dispatches.
  router.post('/dispatch', async c => {
    c.header('Cache-Control', 'no-store')
    const body: unknown = await c.req.json().catch(() => null)
    if (c.req.header('x-csrf-token') !== FIXTURE_CSRF.csrfToken || body === null || typeof body !== 'object' ||
      !('task' in body) || typeof body.task !== 'string' || !body.task.trim() ||
      !('idempotencyKey' in body) || typeof body.idempotencyKey !== 'string' || !body.idempotencyKey.trim() ||
      !('repo' in body)) return c.json({error: 'bad request'}, 400)
    const bound = FIXTURE_REPOS.find(item => `${item.owner}/${item.repo}` === body.repo)
    if (!bound) return c.json({error: 'not-found'}, 404)
    return c.json({outcome: {outcome: 'accepted', ...bound}})
  })

  // POST /runs — synthetic launch. Binds runId to fixtureSessionId for ownership checks.
  router.post('/runs', async c => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      logger.debug('fixture-harness: POST /runs', {status: 400, errorClass: 'parse'})
      const res = c.json({error: 'invalid-request'}, 400)
      setNoStore(res.headers)
      return res
    }

    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      logger.debug('fixture-harness: POST /runs', {status: 400, errorClass: 'validation'})
      const res = c.json({error: 'invalid-request'}, 400)
      setNoStore(res.headers)
      return res
    }

    const req = body as Record<string, unknown>

    // Prompt checks run in the gateway's order and before the scenario and idempotency checks:
    // a non-string prompt, then the untrimmed length cap, then a whitespace-only prompt.
    const prompt = req.prompt
    if (typeof prompt !== 'string') {
      logger.debug('fixture-harness: POST /runs', {status: 400, errorClass: 'missing-prompt'})
      const res = c.json({error: 'bad request'}, 400)
      setNoStore(res.headers)
      return res
    }
    if (prompt.length > OPERATOR_LAUNCH_PROMPT_MAX_LENGTH) {
      logger.debug('fixture-harness: POST /runs', {status: 400, errorClass: OPERATOR_LAUNCH_PROMPT_TOO_LONG})
      const res = c.json({error: 'bad request', reason: OPERATOR_LAUNCH_PROMPT_TOO_LONG}, 400)
      setNoStore(res.headers)
      return res
    }
    if (prompt.trim().length === 0) {
      logger.debug('fixture-harness: POST /runs', {status: 400, errorClass: 'empty-prompt'})
      const res = c.json({error: 'prompt is required'}, 400)
      setNoStore(res.headers)
      return res
    }

    // The thread page sends no scenario.
    const scenario = req.scenario ?? FIXTURE_SCENARIO_NAMES.success
    if (!isValidScenario(scenario)) {
      logger.debug('fixture-harness: POST /runs', {status: 400, errorClass: 'invalid-scenario'})
      const res = c.json({error: 'invalid-scenario'}, 400)
      setNoStore(res.headers)
      return res
    }

    const idempotencyKey = req.idempotencyKey
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
      logger.debug('fixture-harness: POST /runs', {status: 400, errorClass: 'missing-idempotency-key'})
      const res = c.json({error: 'missing-idempotency-key'}, 400)
      setNoStore(res.headers)
      return res
    }

    if (!isValidFixtureSessionId(req.fixtureSessionId)) {
      logger.debug('fixture-harness: POST /runs', {status: 400, errorClass: 'invalid-fixture-session'})
      const res = c.json({error: 'invalid-fixture-session'}, 400)
      setNoStore(res.headers)
      return res
    }

    const fixtureSessionId = req.fixtureSessionId
    const scopedKey = `${fixtureSessionId}:${idempotencyKey}`

    const existing = idempotencyMap.get(scopedKey)
    if (existing !== undefined) {
      logger.debug('fixture-harness: POST /runs idempotent', {status: 200})
      const res = c.json(existing)
      setNoStore(res.headers)
      return res
    }

    const requested = typeof req.threadId === 'string' ? req.threadId : undefined
    const posted = postToFixtureThread(typeof req.repo === 'string' ? req.repo : '', requested, prompt)
    if (posted.kind !== 'ok') {
      logger.debug('fixture-harness: POST /runs', {status: posted.kind === 'closed' ? 409 : 404, errorClass: `thread-${posted.kind}`})
      const res = posted.kind === 'closed'
        ? c.json({error: 'conflict', reason: OPERATOR_THREAD_CLOSED}, 409)
        : c.json({error: 'not-found'}, 404)
      setNoStore(res.headers)
      return res
    }

    // A thread whose turn is waiting is joined: the answer names that turn's run.
    const joins = posted.threadId === FIXTURE_RUNNING_THREAD_ID
    const runId = joins ? FIXTURE_WAITING_RUN_ID : generateFixtureRunId()
    const answer = {runId, threadId: posted.threadId}
    idempotencyMap.set(scopedKey, answer)
    if (!joins) runSessionMap.set(runId, fixtureSessionId)
    runScenarioMap.set(runId, joins ? FIXTURE_SCENARIO_NAMES.waiting_queued : scenario)

    logger.debug('fixture-harness: POST /runs', {status: 200})
    const res = c.json(answer)
    setNoStore(res.headers)
    return res
  })

  // GET /runs/:runId/stream — SSE bytes for the scenario. Requires matching fixtureSessionId.
  router.get('/runs/:runId/stream', c => {
    const runId = c.req.param('runId')
    const scenario = runScenarioMap.get(runId)
    if (scenario === undefined) {
      logger.debug('fixture-harness: GET /runs/:runId/stream', {status: 404, errorClass: 'unknown-run'})
      const res = c.json({error: 'not-found'}, 404)
      setNoStore(res.headers)
      return res
    }

    const requestSessionId = extractRequestSessionId(c)
    if (!verifyRunOwnership(runId, requestSessionId)) {
      logger.debug('fixture-harness: GET /runs/:runId/stream', {status: 400, errorClass: 'session-mismatch'})
      const res = c.json({error: 'invalid-fixture-session'}, 400)
      setNoStore(res.headers)
      return res
    }

    let sseBytes: string
    try {
      sseBytes = serializeScenarioToSse(scenario, runId)
    } catch {
      logger.debug('fixture-harness: GET /runs/:runId/stream', {status: 500, errorClass: 'serialize'})
      const res = c.json({error: 'internal-error'}, 500)
      setNoStore(res.headers)
      return res
    }

    questionRunState.delete(runId)

    logger.debug('fixture-harness: GET /runs/:runId/stream', {status: 200})
    const paceMs = fixtureStreamPaceMs(scenario)
    let body: string | ReadableStream<Uint8Array> = sseBytes
    approvalSettleHooks.delete(runId)
    if (isHeldOpenScenario(scenario)) {
      body =
        paceMs === undefined
          ? heldOpenStream(sseBytes, c.req.raw.signal)
          : pacedThenHeldStream(runId, sseBytes, paceMs, fixtureApprovalSettleBytes(scenario, runId), c.req.raw.signal)
    } else if (paceMs !== undefined) body = pacedStream(sseBytes, paceMs, c.req.raw.signal)
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
      },
    })
  })

  // GET /runs/:runId/approvals — synthetic approval list. Requires matching fixtureSessionId.
  // Every run lists the one harness approval except a scenario that has no approval prompt.
  router.get('/runs/:runId/approvals', c => {
    const runId = c.req.param('runId')
    const scenario = runScenarioMap.get(runId)
    if (scenario === undefined) {
      logger.debug('fixture-harness: GET /runs/:runId/approvals', {status: 404, errorClass: 'unknown-run'})
      const res = c.json({error: 'not-found'}, 404)
      setNoStore(res.headers)
      return res
    }

    const requestSessionId = extractRequestSessionId(c)
    if (!verifyRunOwnership(runId, requestSessionId)) {
      logger.debug('fixture-harness: GET /runs/:runId/approvals', {status: 400, errorClass: 'session-mismatch'})
      const res = c.json({error: 'invalid-fixture-session'}, 400)
      setNoStore(res.headers)
      return res
    }

    logger.debug('fixture-harness: GET /runs/:runId/approvals', {status: 200})
    const res = c.json({approvals: runId === FIXTURE_RUNNING_RUN_ID ? THREAD_APPROVALS : isNoApprovalScenario(scenario) ? [] : [FIXTURE_APPROVAL]})
    setNoStore(res.headers)
    return res
  })

  // POST /runs/:runId/approvals/:reqId/decision — synthetic decision. Requires matching fixtureSessionId.
  router.post('/runs/:runId/approvals/:reqId/decision', async c => {
    const runId = c.req.param('runId')
    if (!runScenarioMap.has(runId)) {
      logger.debug('fixture-harness: POST /runs/:runId/approvals/:reqId/decision', {status: 404, errorClass: 'unknown-run'})
      const res = c.json({error: 'not-found'}, 404)
      setNoStore(res.headers)
      return res
    }

    const requestSessionId = extractRequestSessionId(c)
    if (!verifyRunOwnership(runId, requestSessionId)) {
      logger.debug('fixture-harness: POST /runs/:runId/approvals/:reqId/decision', {status: 400, errorClass: 'session-mismatch'})
      const res = c.json({error: 'invalid-fixture-session'}, 400)
      setNoStore(res.headers)
      return res
    }

    if (runId === FIXTURE_RUNNING_RUN_ID && c.req.param('reqId') === 'req-fixture-long') {
      const body = await c.req.json<{decision?: string}>().catch(() => null)
      if (body?.decision !== 'reject') {
        const refused = c.json({error: 'reject only'}, 409)
        setNoStore(refused.headers)
        return refused
      }
    }
    // A claimed approval lets a held-open stream that is waiting on it move on.
    approvalSettleHooks.get(runId)?.()

    logger.debug('fixture-harness: POST /runs/:runId/approvals/:reqId/decision', {status: 200})
    const res = c.json({state: 'claimed'})
    setNoStore(res.headers)
    return res
  })

  // GET /runs/:runId/questions — the run's open question requests, scripted per scenario.
  // Requires matching fixtureSessionId. Wire shape: {requests:[{requestID, questions}]}.
  router.get('/runs/:runId/questions', c => {
    const runId = c.req.param('runId')
    const scenario = runScenarioMap.get(runId)
    if (scenario === undefined) {
      logger.debug('fixture-harness: GET /runs/:runId/questions', {status: 404, errorClass: 'unknown-run'})
      const res = c.json({error: 'not-found'}, 404)
      setNoStore(res.headers)
      return res
    }

    const requestSessionId = extractRequestSessionId(c)
    if (!verifyRunOwnership(runId, requestSessionId)) {
      logger.debug('fixture-harness: GET /runs/:runId/questions', {status: 400, errorClass: 'session-mismatch'})
      const res = c.json({error: 'invalid-fixture-session'}, 400)
      setNoStore(res.headers)
      return res
    }

    const script = fixtureQuestionScript(scenario)
    const state = questionRunState.get(runId)
    let requests = script?.openRequests ?? []
    if (script?.listsAfterDecision !== undefined && state?.decided === true) {
      requests = nthOrLast(script.listsAfterDecision, state.listsAfterDecisionCount) ?? requests
      state.listsAfterDecisionCount++
    }

    logger.debug('fixture-harness: GET /runs/:runId/questions', {status: 200})
    const res = c.json({requests})
    setNoStore(res.headers)
    return res
  })

  // POST /runs/:runId/questions/:requestId/decision — scripted outcome. Requires matching fixtureSessionId.
  // The body is not read. A scenario without a script answers {state:'claimed'}; a request the scenario does
  // not list answers already_settled, as the gateway does for an unknown request.
  router.post('/runs/:runId/questions/:requestId/decision', c => {
    const runId = c.req.param('runId')
    const scenario = runScenarioMap.get(runId)
    if (scenario === undefined) {
      logger.debug('fixture-harness: POST /runs/:runId/questions/:requestId/decision', {status: 404, errorClass: 'unknown-run'})
      const res = c.json({error: 'not-found'}, 404)
      setNoStore(res.headers)
      return res
    }

    const requestSessionId = extractRequestSessionId(c)
    if (!verifyRunOwnership(runId, requestSessionId)) {
      logger.debug('fixture-harness: POST /runs/:runId/questions/:requestId/decision', {status: 400, errorClass: 'session-mismatch'})
      const res = c.json({error: 'invalid-fixture-session'}, 400)
      setNoStore(res.headers)
      return res
    }

    const script = fixtureQuestionScript(scenario)
    const requestId = c.req.param('requestId')
    const known = script === undefined || [script.openRequests, ...(script.listsAfterDecision ?? [])].some(list =>
      list.some(request => request.requestID === requestId),
    )

    let outcome: FixtureQuestionDecisionOutcome = {status: 200, body: {state: 'claimed'}}
    if (known) {
      const state = questionRunState.get(runId) ?? {decided: false, decisionCount: 0, listsAfterDecisionCount: 0}
      outcome = nthOrLast(script?.decisions ?? [], state.decisionCount) ?? outcome
      state.decided = true
      state.decisionCount++
      questionRunState.set(runId, state)
    } else {
      outcome = {status: 200, body: {state: 'already_settled'}}
    }

    logger.debug('fixture-harness: POST /runs/:runId/questions/:requestId/decision', {status: outcome.status})
    const res = outcome.status === 404 ? c.json({error: 'not-found'}, 404) : c.json(outcome.body, outcome.status)
    setNoStore(res.headers)
    return res
  })

  // POST /runs/:runId/cancel — synthetic cancel. Requires matching fixtureSessionId +
  // CSRF header + idempotency key. Idempotent per `${fixtureSessionId}:${idemKey}`.
  // Sentinel: an `idempotency-key` header of exactly 'force-503' forces a 503
  // {error:'unavailable'} so the bounded-retry UI state is exercisable.
  router.post('/runs/:runId/cancel', c => {
    const runId = c.req.param('runId')

    const requestSessionId = extractRequestSessionId(c)
    if (requestSessionId === undefined) {
      logger.debug('fixture-harness: POST /runs/:runId/cancel', {status: 400, errorClass: 'invalid-fixture-session'})
      const res = c.json({error: 'invalid-fixture-session'}, 400)
      setNoStore(res.headers)
      return res
    }

    const csrfToken = c.req.header('x-csrf-token')
    if (typeof csrfToken !== 'string' || csrfToken.trim() === '') {
      logger.debug('fixture-harness: POST /runs/:runId/cancel', {status: 400, errorClass: 'missing-csrf'})
      const res = c.json({error: 'missing-csrf'}, 400)
      setNoStore(res.headers)
      return res
    }

    const idempotencyKey = c.req.header('idempotency-key')
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
      logger.debug('fixture-harness: POST /runs/:runId/cancel', {status: 400, errorClass: 'missing-idempotency-key'})
      const res = c.json({error: 'missing-idempotency-key'}, 400)
      setNoStore(res.headers)
      return res
    }

    if (!verifyRunOwnership(runId, requestSessionId)) {
      logger.debug('fixture-harness: POST /runs/:runId/cancel', {status: 404, errorClass: 'unknown-run'})
      const res = c.json({error: 'not-found'}, 404)
      setNoStore(res.headers)
      return res
    }

    const scopedKey = `${requestSessionId}:${idempotencyKey}`
    const existing = cancelIdempotencyMap.get(scopedKey)
    if (existing !== undefined) {
      logger.debug('fixture-harness: POST /runs/:runId/cancel idempotent', {status: 200})
      const res = c.json(existing)
      setNoStore(res.headers)
      return res
    }

    if (idempotencyKey === FIXTURE_FORCE_503_IDEMPOTENCY_KEY) {
      logger.debug('fixture-harness: POST /runs/:runId/cancel', {status: 503, errorClass: 'unavailable'})
      const res = c.json({error: 'unavailable'}, 503)
      setNoStore(res.headers)
      return res
    }

    if (runId === FIXTURE_CANCEL_RETRY_503_RUN_ID) {
      logger.debug('fixture-harness: POST /runs/:runId/cancel', {status: 503, errorClass: 'unavailable'})
      const res = c.json({error: 'unavailable'}, 503)
      setNoStore(res.headers)
      return res
    }

    if (runId === FIXTURE_CANCEL_UNAVAILABLE_404_RUN_ID) {
      logger.debug('fixture-harness: POST /runs/:runId/cancel', {status: 404, errorClass: 'unknown-run'})
      const res = c.json({error: 'not-found'}, 404)
      setNoStore(res.headers)
      return res
    }

    if (isIndexedRunId(runId) && !runScenarioMap.has(runId)) {
      const summary = FIXTURE_RUN_SUMMARIES.find(s => s.runId === runId)
      const reasonScenario = summary === undefined ? undefined : RUN_ID_TO_SCENARIO.get(summary.runId)
      const scenario =
        reasonScenario ??
        (summary?.status === 'failed' || summary?.status === 'cancelled'
          ? FIXTURE_SCENARIO_NAMES.terminal_failure
          : FIXTURE_SCENARIO_NAMES.success)
      runScenarioMap.set(runId, scenario)
    }

    const phase = cancelPhaseForRunId(runId)
    const body = {ok: true as const, runId, phase}
    cancelIdempotencyMap.set(scopedKey, body)

    logger.debug('fixture-harness: POST /runs/:runId/cancel', {status: 200})
    const res = c.json(body)
    setNoStore(res.headers)
    return res
  })

  // GET /push/vapid-key — synthetic VAPID public key. EXACTLY {publicKey, keyVersion}.
  router.get('/push/vapid-key', c => {
    logger.debug('fixture-harness: GET /push/vapid-key', {status: 200})
    const res = c.json({publicKey: FIXTURE_VAPID_PUBLIC_KEY, keyVersion: FIXTURE_VAPID_KEY_VERSION})
    setNoStore(res.headers)
    return res
  })

  // POST /push/subscriptions — synthetic subscribe. Requires fixture session +
  // CSRF header + idempotency key. Idempotent per `${fixtureSessionId}:${idemKey}`.
  router.post('/push/subscriptions', async c => {
    const requestSessionId = extractRequestSessionId(c)
    if (requestSessionId === undefined) {
      logger.debug('fixture-harness: POST /push/subscriptions', {status: 400, errorClass: 'invalid-fixture-session'})
      const res = c.json({error: 'invalid-fixture-session'}, 400)
      setNoStore(res.headers)
      return res
    }

    const csrfToken = c.req.header('x-csrf-token')
    if (typeof csrfToken !== 'string' || csrfToken.trim() === '') {
      logger.debug('fixture-harness: POST /push/subscriptions', {status: 400, errorClass: 'missing-csrf'})
      const res = c.json({error: 'missing-csrf'}, 400)
      setNoStore(res.headers)
      return res
    }

    const idempotencyKey = c.req.header('idempotency-key')
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
      logger.debug('fixture-harness: POST /push/subscriptions', {status: 400, errorClass: 'missing-idempotency-key'})
      const res = c.json({error: 'missing-idempotency-key'}, 400)
      setNoStore(res.headers)
      return res
    }

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      logger.debug('fixture-harness: POST /push/subscriptions', {status: 400, errorClass: 'parse'})
      const res = c.json({error: 'invalid-request'}, 400)
      setNoStore(res.headers)
      return res
    }

    if (!isValidPushSubscriptionBody(body)) {
      logger.debug('fixture-harness: POST /push/subscriptions', {status: 400, errorClass: 'validation'})
      const res = c.json({error: 'invalid-request'}, 400)
      setNoStore(res.headers)
      return res
    }

    const scopedKey = `${requestSessionId}:${idempotencyKey}`
    const existing = pushIdempotencyMap.get(scopedKey)
    if (existing !== undefined) {
      logger.debug('fixture-harness: POST /push/subscriptions idempotent', {status: 200})
      const res = c.json({ok: true})
      setNoStore(res.headers)
      return res
    }

    const now = Date.now()
    const record: FixturePushRecord = {
      endpoint: body.endpoint,
      keyVersion: FIXTURE_VAPID_KEY_VERSION,
      active: true,
      createdAt: now,
      updatedAt: now,
    }
    pushIdempotencyMap.set(scopedKey, record)
    pushSessionRecordMap.set(requestSessionId, record)

    logger.debug('fixture-harness: POST /push/subscriptions', {status: 200})
    const res = c.json({ok: true})
    setNoStore(res.headers)
    return res
  })

  // POST /push/subscriptions/unsubscribe — synthetic unsubscribe. Requires
  // fixture session + CSRF header. Marks the session's record inactive.
  router.post('/push/subscriptions/unsubscribe', async c => {
    const requestSessionId = extractRequestSessionId(c)
    if (requestSessionId === undefined) {
      logger.debug('fixture-harness: POST /push/subscriptions/unsubscribe', {status: 400, errorClass: 'invalid-fixture-session'})
      const res = c.json({error: 'invalid-fixture-session'}, 400)
      setNoStore(res.headers)
      return res
    }

    const csrfToken = c.req.header('x-csrf-token')
    if (typeof csrfToken !== 'string' || csrfToken.trim() === '') {
      logger.debug('fixture-harness: POST /push/subscriptions/unsubscribe', {status: 400, errorClass: 'missing-csrf'})
      const res = c.json({error: 'missing-csrf'}, 400)
      setNoStore(res.headers)
      return res
    }

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      logger.debug('fixture-harness: POST /push/subscriptions/unsubscribe', {status: 400, errorClass: 'parse'})
      const res = c.json({error: 'invalid-request'}, 400)
      setNoStore(res.headers)
      return res
    }

    if (
      body === null ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof (body as Record<string, unknown>).endpoint !== 'string'
    ) {
      logger.debug('fixture-harness: POST /push/subscriptions/unsubscribe', {status: 400, errorClass: 'validation'})
      const res = c.json({error: 'invalid-request'}, 400)
      setNoStore(res.headers)
      return res
    }

    const record = pushSessionRecordMap.get(requestSessionId)
    if (record !== undefined) {
      record.active = false
      record.updatedAt = Date.now()
      record.inactiveReason = 'unsubscribed'
    }

    logger.debug('fixture-harness: POST /push/subscriptions/unsubscribe', {status: 200})
    const res = c.json({ok: true})
    setNoStore(res.headers)
    return res
  })

  // GET /push/subscriptions — the gateway list shape, `{subscriptions: [...]}`,
  // holding safe metadata for the current fixture session's record. Never the
  // raw endpoint/keys.
  router.get('/push/subscriptions', c => {
    const requestSessionId = extractRequestSessionId(c)
    if (requestSessionId === undefined) {
      logger.debug('fixture-harness: GET /push/subscriptions', {status: 400, errorClass: 'invalid-fixture-session'})
      const res = c.json({error: 'invalid-fixture-session'}, 400)
      setNoStore(res.headers)
      return res
    }

    const record = pushSessionRecordMap.get(requestSessionId)
    if (record === undefined) {
      logger.debug('fixture-harness: GET /push/subscriptions', {status: 200, errorClass: 'not-subscribed'})
      const res = c.json({subscriptions: []})
      setNoStore(res.headers)
      return res
    }

    logger.debug('fixture-harness: GET /push/subscriptions', {status: 200})
    const res = c.json({
      subscriptions: [
        {
          endpointHash: fixtureEndpointHash(record.endpoint),
          keyVersion: record.keyVersion,
          active: record.active,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          ...(record.inactiveReason === undefined ? {} : {inactiveReason: record.inactiveReason}),
        },
      ],
    })
    setNoStore(res.headers)
    return res
  })

  return router
}

/** Reset in-memory state. Tests only. */
export function resetFixtureHarnessForTesting(): void {
  idempotencyMap.clear()
  runScenarioMap.clear()
  runSessionMap.clear()
  validFixtureSessionIds.clear()
  sessionStartedAtMs.clear()
  pushIdempotencyMap.clear()
  pushSessionRecordMap.clear()
  cancelIdempotencyMap.clear()
  questionRunState.clear()
  approvalSettleHooks.clear()
  resetFixtureThreads()
  sessionIdCounter = 0
  runIdCounter = 0
}
