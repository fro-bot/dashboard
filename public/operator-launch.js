/**
 * Operator launch entrypoint — pure core + thin DOM shell.
 *
 * This file is valid plain ES module that runs in a browser as-is (no TS syntax,
 * no imports of Node/TS modules). It is also directly importable by Vitest (Node 24
 * ESM) because it uses only standard JS. DOM-touching code lives exclusively inside
 * initOperatorLaunch() and is never executed at module top-level.
 *
 * Architecture: pure exports (mintIdempotencyKey, submitLaunch, buildPendingCardHooks)
 * are tested by test/operator-launch-core.test.ts without a browser.
 * The DOM shell (initOperatorLaunch) is the only part that touches document.*.
 *
 * Security invariants:
 * - Never console.log/console.error/console.warn prompt, csrf, idempotency key,
 *   runId (except in the data-run-id attribute), or repo names.
 * - Render only safe fields; no data-* / error-copy / analytics that echoes
 *   prompt/csrf/idempotency/runId in logs.
 * - A 400 is one generic failure, except the two prompt rejections, which map to fixed copy;
 *   404 → one uniform unavailable state. A response body is never rendered.
 * - No cause inference from body or timing.
 * - credentials:'include', redirect:'error' on all fetch calls.
 * - The prompt is user-typed. It goes in the POST body and, as plain text only (`textContent`), into the
 *   launched card's prompt slots — never in logs, attributes or markup.
 * - runId appears only in the data-run-id attribute and the stream URL.
 */

// Stateless, so a second instance of it (this module is loaded with a query string) is harmless.
import {formatRelativeTime, LAUNCH_TIME_SOURCE} from './operator-time.js'

// Mirrors RUN_INDEX_CAP in operator-run-index.js. Not imported directly: this module
// and operator-run-index.js are loaded as separate dynamic-import instances (each
// carries its own ?manual=1 query string keyed module identity in the runtime seam),
// so a static import here would create a second, uncoordinated module instance with
// its own singleton state rather than sharing the runtime seam's instance.
const LAUNCH_RUN_INDEX_CAP = 100

// Mirrors OPERATOR_LAUNCH_PROMPT_MAX_LENGTH in src/gateway/operator-contract/launch-prompt.ts, for the
// same reason as the cap above: browser code cannot import server modules. Counted in UTF-16 units
// (`.length`) over the untrimmed prompt, which is what the gateway counts. Exported so a node-side test
// holds it equal to the server constant.
export const LAUNCH_PROMPT_MAX_LENGTH = 8000
// The `reason` of the gateway's 400 for a prompt over the limit.
const PROMPT_TOO_LONG_REASON = 'prompt-too-long'
// The `error` of the gateway's 400 for a whitespace-only prompt.
const PROMPT_REQUIRED_ERROR = 'prompt is required'

// Deadline for each launch-client request, covering the headers and the body read. Mirrors
// FETCH_TIMEOUT_MS in operator-run-index.js, not imported for the same reason as the cap above.
// Exported so a node-side test holds it equal to the run-index value.
export const LAUNCH_FETCH_TIMEOUT_MS = 10_000

// HTTP statuses that leave a launch's outcome unknown: the rate limit (answered before the gateway
// checks the idempotency key) and the proxy's gateway errors (which can follow an accepted launch).
const INDETERMINATE_HTTP_STATUSES = new Set([429, 502, 503, 504])

const PROMPT_TOO_LONG_COPY = 'Prompt is too long. Keep it to 8,000 characters or fewer; emoji can count as more than one.'
const PROMPT_REQUIRED_COPY = 'Please enter a prompt before launching.'

/**
 * The launch outcome for a 400 that names a prompt rejection, or undefined for any other error.
 *
 * @param {{kind: string, status?: number, reason?: string, code?: string}} error - A launchRun error.
 * @returns {{kind: 'prompt-too-long'} | {kind: 'prompt-required'} | undefined} The fixed-copy outcome.
 */
function promptRejectionOutcome(error) {
  if (error.kind !== 'http' || error.status !== 400) return undefined
  if (error.reason === PROMPT_TOO_LONG_REASON) return {kind: 'prompt-too-long'}
  if (error.code === PROMPT_REQUIRED_ERROR) return {kind: 'prompt-required'}
  return undefined
}

/**
 * The outcome for a refusal that names its cause, or undefined for any other error. A 503 with no reason
 * means at capacity or shutting down; a 503 without the gateway's body is a proxy's, and stays unnamed.
 *
 * @param {{kind: string, status?: number, reason?: string, code?: string}} error - A launchRun error.
 * @returns {{kind: 'thread-closed'} | {kind: 'discord-unavailable'} | {kind: 'unavailable'} | undefined} The outcome.
 */
function namedRefusalOutcome(error) {
  if (error.kind !== 'http') return undefined
  if (error.status === 409 && error.reason === 'thread-closed') return {kind: 'thread-closed'}
  if (error.status !== 503) return undefined
  if (error.reason === 'discord-unavailable') return {kind: 'discord-unavailable'}
  return error.code === 'unavailable' ? {kind: 'unavailable'} : undefined
}

/**
 * True when the untrimmed prompt is over the gateway's length limit.
 *
 * @param {string} prompt - The prompt exactly as typed.
 * @returns {boolean} Whether the prompt is too long to send.
 */
export function isPromptTooLong(prompt) {
  return prompt.length > LAUNCH_PROMPT_MAX_LENGTH
}

// ---------------------------------------------------------------------------
// Pure: repo item validation
// ---------------------------------------------------------------------------

/**
 * Validate a single repo item from the listRepos response.
 *
 * A valid item must be a non-null object with string owner and string repo.
 * channelName is optional but must be a string if present.
 *
 * Returns true if the item is valid, false otherwise.
 * Exported so tests can exercise the validation logic directly.
 */
export function validateRepoItem(item) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    return false
  }
  if (typeof item.owner !== 'string' || typeof item.repo !== 'string') {
    return false
  }
  if (item.channelName !== undefined && typeof item.channelName !== 'string') {
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// Pure: idempotency key minting
// ---------------------------------------------------------------------------

/**
 * Mint a fresh unique idempotency key for a launch submission.
 * Uses crypto.randomUUID() with a fallback for environments that lack it.
 * Browser-valid: crypto.randomUUID is available in all modern browsers.
 */
export function mintIdempotencyKey() {
  if (
    globalThis.crypto !== undefined &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return globalThis.crypto.randomUUID()
  }
  // Fallback: timestamp + random hex (not cryptographically strong, but unique enough)
  const ts = Date.now().toString(36)
  const rand = Math.random().toString(36).slice(2)
  return `${ts}-${rand}`
}

// ---------------------------------------------------------------------------
// Pure: launch outcome state machine
// ---------------------------------------------------------------------------

/**
 * The generic failure outcome for a client error. A network error (which includes a timeout) leaves
 * it unknown whether the gateway accepted the request. So does a 429, which the gateway answers
 * before it looks at the idempotency key, and so does a 502, 503 or 504, which the reverse proxy in
 * front of the gateway can return after the gateway accepted the launch. Those failures are marked
 * indeterminate and the caller keeps the idempotency key for a repeat of the same launch. Every
 * other error (500 included) is an answer, or a request that never went out, and ends the submission.
 *
 * @param {{kind: string, status?: number}} error - A client error.
 * @returns {{kind: 'failure', indeterminate?: true}} The failure outcome.
 */
function failureOutcome(error) {
  const isIndeterminate = error.kind === 'network' || (error.kind === 'http' && INDETERMINATE_HTTP_STATUSES.has(error.status))
  return isIndeterminate ? {kind: 'failure', indeterminate: true} : {kind: 'failure'}
}

const dispatchRefusals = new Map([
  ['invalid-task', 'The workflow refused this task. Edit the prompt and try again.'],
  ['app-not-installed', 'The GitHub App is not installed for this repository.'],
  ['missing-actions-permission', 'The GitHub App needs permission to run Actions.'],
  ['missing-permissions', 'The GitHub App lacks required repository permissions.'],
  ['repo-not-found', 'Repository not found.'],
  ['workflow-not-found', 'Workflow not found.'],
  ['dispatch-rejected', 'GitHub rejected the workflow request.'],
  ['unknown', 'The workflow request was not accepted.'],
])

const RETRY_CONFIRM_COPY =
  'Retrying may start a second workflow run. Check GitHub Actions for the earlier attempt first. Retry anyway?'

// A lost reply or github-unavailable can mean GitHub already started the run.
// Only a 400 is safe to retry automatically, once, with a fresh CSRF token.
// isCurrent is checked before each POST so a torn-down page sends nothing new.
async function submitWorkflow(client, repo, task, idempotencyKey, isCurrent) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const csrf = await client.refreshCsrf()
    if (!isCurrent()) return {kind: 'cancelled'}
    if (!csrf.success) return {kind: 'session-unavailable', message: 'Could not refresh your session. Try again.'}
    const result = await client.dispatchWorkflow({repo, task, idempotencyKey, csrfToken: csrf.data.csrfToken})
    if (result.success) {
      if (result.data === 'accepted') return {kind: 'dispatched'}
      const message = dispatchRefusals.get(result.data)
      return message ? {kind: 'refused', message} : {kind: 'uncertain'}
    }
    const {status} = result.error
    if (status === 400) continue
    if (status === 404) return {kind: 'refused', message: 'Workflow dispatch is unavailable.'}
    if (status === 429) return {kind: 'rate-limited'}
    if (status === 401 || status === 403) return {kind: 'session-unavailable', message: 'Session unavailable. Sign in again.'}
    if (status === 413) return {kind: 'refused', message: 'Request too large. Shorten the prompt.'}
    return {kind: 'uncertain'}
  }
  return {kind: 'refused', message: 'The gateway rejected the workflow request.'}
}

/**
 * Submit a launch request through the injected client.
 *
 * State machine:
 *   1. refreshCsrf → on failure → {kind:'failure'}
 *   2. launchRun({repo, prompt, csrfToken, idempotencyKey})
 *      - 202 {runId} → {kind:'launched', runId}
 *      - 400 (post-selection) → refreshCsrf ONCE + retry ONCE reusing the SAME key
 *        - retry 202 → {kind:'launched', runId}
 *        - retry 400 → {kind:'failure'} (no third attempt)
 *      - 400 naming a prompt rejection (reason 'prompt-too-long' → {kind:'prompt-too-long'};
 *        error 'prompt is required' → {kind:'prompt-required'}) → no CSRF refresh and no retry
 *      - 404 → {kind:'not-found'} (uniform, no cause)
 *      - 429 → {kind:'rate-limited'}
 *   - any other error → {kind:'failure'}, marked `indeterminate` when it is a network error, a 502,
 *     503 or 504, or a 429 on the CSRF retry (a 429 on the first launch is {kind:'rate-limited'})
 *
 * The idempotency key is passed in (not minted here) so the caller can reuse it
 * across retries and the function remains pure/testable.
 *
 * @param {object} client - An object with refreshCsrf() and launchRun() methods
 * @param {{repo: string, prompt: string}} params - Launch parameters
 * @param {string} idempotencyKey - The idempotency key to use (reused on retry)
 * @returns {Promise<LaunchOutcome>} The launch outcome discriminated union.
 */
export async function submitLaunch(client, params, idempotencyKey) {
  const {repo, prompt, threadId} = params
  const request = {repo, prompt, ...(threadId === undefined ? {} : {threadId})}
  const launched = data => ({
    kind: 'launched',
    runId: data.runId,
    ...(data.threadId === undefined ? {} : {threadId: data.threadId}),
  })

  // Step 1: Get initial CSRF token
  const csrfResult = await client.refreshCsrf()
  if (!csrfResult.success) {
    return failureOutcome(csrfResult.error)
  }
  const csrfToken = csrfResult.data.csrfToken

  // Step 2: Attempt launch
  const launchResult = await client.launchRun({...request, csrfToken, idempotencyKey})

  if (launchResult.success) return launched(launchResult.data)

  const error = launchResult.error

  // 404 → uniform not-found (no cause, no retry)
  if (error.kind === 'http' && error.status === 404) {
    return {kind: 'not-found'}
  }

  // 429 → rate-limited (no retry)
  if (error.kind === 'http' && error.status === 429) {
    return {kind: 'rate-limited'}
  }

  const refusal = namedRefusalOutcome(error)
  if (refusal !== undefined) return refusal

  // 400 naming a prompt rejection → fixed copy; a fresh CSRF token cannot change the answer.
  const promptRejection = promptRejectionOutcome(error)
  if (promptRejection !== undefined) return promptRejection

  // Any other 400 → refresh CSRF once and retry ONCE reusing the SAME idempotency key
  if (error.kind === 'http' && error.status === 400) {
    const retrycsrfResult = await client.refreshCsrf()
    if (!retrycsrfResult.success) {
      return failureOutcome(retrycsrfResult.error)
    }
    const retryCsrfToken = retrycsrfResult.data.csrfToken

    const retryResult = await client.launchRun({
      ...request,
      csrfToken: retryCsrfToken,
      idempotencyKey, // SAME key — dedupes a lost-response retry
    })

    if (retryResult.success) return launched(retryResult.data)

    // A prompt rejection on the retry maps to the same fixed copy; any other second failure is the
    // generic failure, with no further retry.
    return namedRefusalOutcome(retryResult.error) ??
      promptRejectionOutcome(retryResult.error) ??
      failureOutcome(retryResult.error)
  }

  // Any other error (network, protocol, non-400/404/429 http) → failure
  return failureOutcome(error)
}

// The idempotency key of a submission that has no definitive answer yet, with the repo, thread and exact
// prompt it was minted for; null when none is held. A re-click with the same three reuses the
// key, so the gateway can dedupe a request it already accepted, for as long as the gateway's idempotency
// window lasts. A timeout, a network failure and a 429 keep the key, because none of them says whether an
// earlier attempt with this key was accepted. It lives outside any init generation, so it outlives a
// teardown, a remount and a sign-out, and resetLaunchState() leaves it alone. It is released on any
// definitive answer (compared by key, so a stale submit releases only its own) and on a form reset.
let _heldLaunch = null

// Outcomes that do not say whether this key's launch was accepted, or will be on the next try.
const KEY_KEEPING_KINDS = new Set(['rate-limited', 'discord-unavailable', 'unavailable'])

/**
 * `submitLaunch` under the held idempotency key: the launch form and a thread's reply box both use it.
 * The same repo, thread and prompt reuse the key until the gateway gives a definitive answer.
 *
 * Follow the outcome's `runId`: a launch into a thread whose turn is still waiting joins that turn and
 * answers with a run that may already be on the page.
 *
 * @param {object} client - A launch client.
 * @param {{repo: string, prompt: string, threadId?: string}} params - The launch.
 * @param {() => boolean} [isStale] - True when the caller's page has gone by the time the answer arrives. An
 *   accepted launch then keeps the key, so a repeat finds the run that exists.
 * @returns {Promise<object>} The launch outcome.
 */
export async function submitHeldLaunch(client, params, isStale = () => false) {
  const {repo, prompt, threadId} = params
  const held = _heldLaunch
  const isRepeat = held !== null && held.repo === repo && held.prompt === prompt && held.threadId === threadId
  const idempotencyKey = isRepeat ? held.idempotencyKey : mintIdempotencyKey()
  _heldLaunch = {repo, prompt, threadId, idempotencyKey}
  const outcome = await submitLaunch(client, params, idempotencyKey)
  const keepsKey =
    KEY_KEEPING_KINDS.has(outcome.kind) ||
    (outcome.kind === 'failure' && outcome.indeterminate === true) ||
    (outcome.kind === 'launched' && isStale())
  // Compared by key, so a stale submit cannot release a newer submit's key.
  if (!keepsKey && _heldLaunch?.idempotencyKey === idempotencyKey) _heldLaunch = null
  return outcome
}

// ---------------------------------------------------------------------------
// Pure: pending card hook descriptor
// ---------------------------------------------------------------------------

/**
 * Build the hook descriptor for an optimistic pending run card.
 *
 * Returns the runId and the CSS selectors needed to find the status element
 * and the shared stream-status notice element after the card is inserted.
 *
 * @param {string} runId
 * @returns {{runId: string, statusElSelector: string, noticeElSelector: string}} The hook descriptor.
 */
export function buildPendingCardHooks(runId) {
  return {
    runId,
    // Selector for the per-card run-status element (inside the card)
    statusElSelector: '[data-role="run-status"]',
    // Selector for the shared stream-status notice (in the run-status section)
    noticeElSelector: '[data-role="stream-status"]',
  }
}

// ---------------------------------------------------------------------------
// Pure: stream module specifier
// ---------------------------------------------------------------------------

/**
 * Returns the module specifier for operator-stream that includes ?manual=1.
 *
 * Using ?manual=1 ensures operator-stream's top-level auto-bootstrap guard
 * treats the import as a manual (React runtime) load and skips auto-bootstrap,
 * preventing double lifecycle ownership when launch imports stream.
 *
 * Exported so tests can assert the correct specifier without intercepting
 * dynamic imports.
 */
export function streamModuleSpecifier() {
  return '/static/operator-stream.js?manual=1'
}

// ---------------------------------------------------------------------------
// Pure: browser launch client builder
// ---------------------------------------------------------------------------

/**
 * Build a browser-direct launch client.
 *
 * Accepts an optional endpointBase (default: '/operator') so the runtime-loader
 * seam can configure a different endpoint base in dev mode without modifying
 * production behavior. The default is always '/operator'.
 *
 * Also accepts optional getScenario and fixtureSessionId for dev-mode launches.
 * These are included in the launch request body only when provided.
 *
 * Security:
 * - Never logs prompt, csrf, idempotency key, runId, or endpoint base.
 * - All 400s → one generic failure; 404 → one uniform unavailable.
 * - credentials:'include', redirect:'error' on all fetch calls.
 *
 * @param {object} [opts] - Optional configuration.
 * @param {string} [opts.endpointBase] - The endpoint base path. Defaults to '/operator'.
 * @param {() => string} [opts.getScenario] - Fixture scenario source (fixture mode only).
 * @param {string} [opts.fixtureSessionId] - Fixture session ID (fixture mode only).
 * @returns {object} A client with refreshCsrf, listRepos, and launchRun methods.
 */
export function buildLaunchClient(opts) {
  const endpointBase = opts?.endpointBase ?? '/operator'
  const getScenario = opts?.getScenario
  const fixtureSessionId = opts?.fixtureSessionId

  const browserFetch = async (input, init) => {
    const response = await globalThis.fetch(input, {
      ...init,
      credentials: 'include',
      redirect: 'error',
    })
    if (response.status === 401 || response.status === 403) opts?.onSignedOut?.()
    return response
  }

  // Run one request under a single deadline that covers the headers AND the body read. The timer
  // rejects first and then aborts the fetch, so a body that never settles (stalled, or ignoring the
  // abort) still rejects and cannot wedge the caller. The timer is cleared when the request ends.
  // A rejection lands in the caller's catch, which reports the existing network failure.
  const withDeadline = async request => {
    const controller = new AbortController()
    let timeoutId
    const timedOut = new Promise((_resolve, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error('request timed out'))
        controller.abort()
      }, LAUNCH_FETCH_TIMEOUT_MS)
    })
    try {
      return await Promise.race([request(controller.signal), timedOut])
    } finally {
      clearTimeout(timeoutId)
    }
  }

  return {
    async refreshCsrf() {
      try {
        return await withDeadline(async signal => {
          const res = await browserFetch(`${endpointBase}/session/csrf`, {
            headers: {'content-type': 'application/json'},
            signal,
          })
          if (!res.ok) return {success: false, error: {kind: 'http', status: res.status}}
          const data = await res.json()
          if (data === null || typeof data !== 'object' || typeof data.csrfToken !== 'string') {
            return {success: false, error: {kind: 'protocol', message: 'invalid csrf response'}}
          }
          return {success: true, data: {csrfToken: data.csrfToken}}
        })
      } catch {
        return {success: false, error: {kind: 'network', message: 'network error'}}
      }
    },

    async listRepos() {
      try {
        return await withDeadline(async signal => {
          const res = await browserFetch(`${endpointBase}/repos`, {
            headers: {'content-type': 'application/json'},
            signal,
          })
          if (!res.ok) {
            if (res.status === 503) {
              try {
                const body = await res.json()
                if (body !== null && typeof body === 'object' && body.error === 'redaction-policy-unavailable') {
                  return {success: false, error: {kind: 'policy-unavailable'}}
                }
              } catch {
                // An invalid error body remains an HTTP failure.
              }
            }
            return {success: false, error: {kind: 'http', status: res.status}}
          }
          const data = await res.json()
          if (!Array.isArray(data)) {
            return {success: false, error: {kind: 'protocol', message: 'invalid repos response'}}
          }
          for (const item of data) {
            if (!validateRepoItem(item)) {
              return {success: false, error: {kind: 'protocol', message: 'invalid repos response'}}
            }
          }
          return {success: true, data}
        })
      } catch {
        return {success: false, error: {kind: 'network', message: 'network error'}}
      }
    },

    async dispatchWorkflow({repo, task, csrfToken, idempotencyKey}) {
      if (!csrfToken?.trim() || !idempotencyKey?.trim()) return {success: false, error: {kind: 'validation'}}
      try {
        return await withDeadline(async signal => {
          const res = await browserFetch(`${endpointBase}/dispatch`, {
            method: 'POST',
            headers: {'content-type': 'application/json', 'x-csrf-token': csrfToken},
            body: JSON.stringify({repo, task, idempotencyKey}),
            signal,
          })
          if (res.status !== 200) return {success: false, error: {kind: 'http', status: res.status}}
          const detail = (await res.json())?.outcome
          const tag = detail?.outcome
          if (tag === 'accepted') {
            if (typeof detail.owner === 'string' && typeof detail.repo === 'string' &&
              `${detail.owner}/${detail.repo}`.toLowerCase() === repo.toLowerCase()) {
              return {success: true, data: tag}
            }
          } else if (dispatchRefusals.has(tag) || tag === 'github-unavailable') {
            return {success: true, data: tag}
          } else if (typeof tag === 'string' && tag !== '') {
            return {success: true, data: 'unknown'}
          }
          return {success: false, error: {kind: 'protocol'}}
        })
      } catch {
        return {success: false, error: {kind: 'network'}}
      }
    },

    async launchRun(req) {
      if (!req.csrfToken || req.csrfToken.trim() === '') {
        return {success: false, error: {kind: 'validation', code: 'missing_csrf', message: 'CSRF token required'}}
      }
      if (!req.idempotencyKey || req.idempotencyKey.trim() === '') {
        return {success: false, error: {kind: 'validation', code: 'missing_idempotency_key', message: 'Idempotency key required'}}
      }
      try {
        // Build the request body — include fixture fields only when provided.
        // getScenario() is called at submit time so scenario changes after init are reflected.
        const bodyObj = {repo: req.repo, prompt: req.prompt}
        if (req.threadId !== undefined) bodyObj.threadId = req.threadId
        const currentScenario = typeof getScenario === 'function' ? getScenario() : undefined
        if (currentScenario !== undefined) bodyObj.scenario = currentScenario
        if (fixtureSessionId !== undefined) bodyObj.fixtureSessionId = fixtureSessionId
        // The gateway reads the idempotency key from the JSON body, and the fixture harness does too,
        // so the body always carries it. The header repeats it.
        bodyObj.idempotencyKey = req.idempotencyKey

        return await withDeadline(async signal => {
          const res = await browserFetch(`${endpointBase}/runs`, {
            method: 'POST',
            redirect: 'error',
            headers: {
              'content-type': 'application/json',
              'x-csrf-token': req.csrfToken,
              'idempotency-key': req.idempotencyKey,
            },
            body: JSON.stringify(bodyObj),
            signal,
          })
          if (res.status === 200 || res.status === 202) {
            const data = await res.json()
            if (typeof data.runId !== 'string' || data.runId === '') {
              return {success: false, error: {kind: 'protocol', message: 'invalid runId in launch response'}}
            }
            // Absent when the gateway repeats an earlier answer it no longer holds in full.
            const threadId = typeof data.threadId === 'string' && /^\d{1,20}$/.test(data.threadId) ? data.threadId : undefined
            return {success: true, data: {runId: data.runId, ...(threadId === undefined ? {} : {threadId})}}
          }
          if (res.status === 400 || res.status === 409 || res.status === 503) {
            return {success: false, error: await readRejection(res)}
          }
          return {success: false, error: {kind: 'http', status: res.status}}
        })
      } catch {
        return {success: false, error: {kind: 'network', message: 'network error'}}
      }
    },
  }
}

/**
 * Read a refused launch response into an http error. The body is parsed inside a try/catch and only two
 * string fields are lifted from it, for submitLaunch to compare against fixed values. A missing,
 * non-JSON or differently shaped body yields the bare status. The body is never rendered.
 *
 * @param {Response} res - The 400, 409 or 503 response.
 * @returns {Promise<{kind: 'http', status: number, reason?: string, code?: string}>} The http error.
 */
async function readRejection(res) {
  const error = {kind: 'http', status: res.status}
  try {
    const body = await res.json()
    if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
      if (typeof body.reason === 'string') error.reason = body.reason
      if (typeof body.error === 'string') error.code = body.error
    }
  } catch {
    // No usable body: the bare status.
  }
  return error
}

// ---------------------------------------------------------------------------
// DOM shell — only runs in a browser (document must exist)
// ---------------------------------------------------------------------------

// Module-level state for the DOM shell lifecycle.
// _launchGeneration is a monotonically increasing counter. Each initOperatorLaunch()
// call captures its own generation at entry; resetLaunchState() increments the counter
// to invalidate all pending inits without clearing it to null (which would cause a
// fresh init resuming after reset to see a null mismatch and bail incorrectly).
// _launchListenerController is the AbortController passed to the active submit listener.
// _launchListenerGeneration is the generation value at the time the controller was set.
// resetLaunchState() only aborts the controller if _launchListenerGeneration matches
// the pre-increment generation — this prevents stale cleanup from aborting a listener
// registered by a newer init that started after the stale reset.
let _launchGeneration = 0
let _launchListenerController = null
let _launchListenerGeneration = -1
// Tracks the stream handle returned by initOperatorStream for launch-created runs.
// resetLaunchState() closes this handle to prevent leaked connections/timers.
let _launchStreamHandle = null
// Idempotency flag: prevents double-init when auto-start fires before DOMContentLoaded.
let _launchInitialized = false
let _repoRetryTimer = null
// In-flight submit mutex: persists across unmount/remount to prevent double-submit
// WITHIN the same mount. Guarded by generation (see _launching/_launchingGeneration
// below) so a submit that never reaches its `finally` (e.g. React tears the
// component down mid-submit) cannot permanently wedge every future mount.
let _launching = false
// The generation that owns the current _launching=true lock, or null when no
// submit is in flight. resetLaunchState() bumps _launchGeneration on every
// unmount/remount; a stale lock whose generation no longer matches the current
// generation is no longer honored, so a fresh mount is never blocked by a
// torn-down mount's abandoned in-flight submit. A live submit within the SAME
// mount still blocks a double-fire, because its generation still matches.
let _launchingGeneration = null

// Workflow requests by a SHA-256 of repo and trimmed task (the gateway's identity), so no prompt text is
// kept. One request per identity runs at a time, across mounts. An unresolved attempt stays marked until an
// accepted reply, and every retry of it needs confirmation. Its key lasts the gateway's 10-minute
// idempotency window after the last reply; a later retry mints a new key and still needs confirmation.
const WORKFLOW_KEY_WINDOW_MS = 10 * 60_000
const _workflowKeys = new Map()

async function workflowIdentity(repo, task) {
  const bytes = new TextEncoder().encode(`${repo}\n${task.trim()}`)
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

function takeWorkflowKey(id) {
  const entry = _workflowKeys.get(id) ?? {idempotencyKey: null, uncertain: false, pending: false, timer: undefined}
  _workflowKeys.set(id, entry)
  clearTimeout(entry.timer)
  entry.idempotencyKey ??= mintIdempotencyKey()
  entry.pending = true
  return entry
}

// outcome is undefined when the submit threw. A stale acceptance counts as uncertain: this page never
// showed it, so a retry still needs confirmation.
function settleWorkflowKey(id, entry, outcome, isStale) {
  entry.pending = false
  if (outcome?.kind === 'uncertain' || (outcome?.kind === 'dispatched' && isStale)) entry.uncertain = true
  const released = outcome?.kind === 'dispatched'
    ? !isStale
    : outcome !== undefined && !entry.uncertain && outcome.kind !== 'rate-limited'
  if (released) {
    _workflowKeys.delete(id)
    return
  }
  entry.timer = setTimeout(() => {
    entry.idempotencyKey = null
    if (!entry.uncertain) _workflowKeys.delete(id)
  }, WORKFLOW_KEY_WINDOW_MS)
}

/**
 * Returns true if the given init is no longer the active init.
 *
 * An init is stale when either:
 * - Its AbortController signal has been aborted (resetLaunchState() was called
 *   and the controller was the active listener controller at that time), or
 * - Its captured generation no longer matches the current generation (a newer
 *   init has started, or resetLaunchState() incremented the counter).
 *
 * Call this after every await in initOperatorLaunch to bail out of stale inits
 * before they register listeners or mutate the DOM.
 *
 * Using a generation counter (rather than controller identity) means that
 * resetLaunchState() can increment the counter without setting it to null,
 * so a fresh init that starts after reset gets a new generation and its
 * isInitStale checks pass correctly even if stale cleanup runs concurrently.
 *
 * Exported for testing.
 *
 * @param {AbortController} controller - The AbortController created at init entry.
 * @param {number} generation - The generation captured at init entry.
 */
export function isInitStale(controller, generation) {
  return controller.signal.aborted || generation !== _launchGeneration
}

/**
 * Test-only seam: directly set _launchGeneration.
 *
 * Allows tests to simulate the race condition (reset mid-async) without
 * calling the DOM-touching initOperatorLaunch. Never call this in production code.
 *
 * @param {number} gen - The generation value to set.
 */
export function setLaunchGeneration(gen) {
  _launchGeneration = gen
}

/**
 * Test-only seam: directly set _launchListenerController and its owning generation.
 *
 * Allows tests to simulate the listener registration step of initOperatorLaunch
 * without calling the DOM-touching function. The generation parameter must match
 * the generation that "owns" this controller — resetLaunchState() will only abort
 * the controller if _launchListenerGeneration matches the pre-increment generation.
 *
 * Never call this in production code.
 *
 * @param {AbortController} controller - The controller to set as the active listener controller.
 * @param {number} generation - The generation that owns this controller.
 */
export function setLaunchListenerController(controller, generation) {
  _launchListenerController = controller
  _launchListenerGeneration = generation
}

/**
 * Set the launch-created stream handle.
 *
 * Called internally by initOperatorLaunch after a successful launch to track
 * the stream handle so resetLaunchState() can close it. Exported for testing
 * so tests can inject a fake handle without calling the DOM-touching initOperatorLaunch.
 *
 * @param {{close(): void}} handle - The stream handle returned by initOperatorStream.
 */
export function setLaunchStreamHandle(handle) {
  _launchStreamHandle = handle
}

/**
 * Initialize the operator launch UI.
 *
 * Builds a browser client with credentials:'include', renders the repo picker
 * from listRepos(), wires the launch form submit, and on a successful launch
 * inserts an optimistic pending card and calls initOperatorStream directly.
 *
 * This function touches the DOM and must only be called from a browser context.
 * It is never called at module top-level, so Vitest can import this file safely.
 *
 * Security:
 * - Never logs prompt, csrf, idempotency key, or runId.
 * - Renders only safe fields; no error-copy that echoes sensitive values.
 * - runId appears only in data-run-id attribute and the stream URL (via initOperatorStream).
 * - All 400s → one generic failure message; 404 → one uniform unavailable message.
 */
export async function initOperatorLaunch(opts) {
  // Capture this init's generation at entry. Each call increments the counter so
  // that any concurrent or prior init with a different generation is considered stale.
  // resetLaunchState() also increments the counter, invalidating pending inits without
  // setting it to null (which would cause a fresh post-reset init to fail its own guard).
  const myGeneration = ++_launchGeneration
  // Create a per-init AbortController used only as a staleness signal for this init's
  // async steps. The listener controller (_launchListenerController) is separate and
  // is only set once this init wins the generation race and registers its listener.
  const abortController = new AbortController()

  // onRunLaunched: optional callback from the runtime seam. When provided, the runtime
  // seam owns stream attachment and the launch module delegates to it instead of calling
  // initOperatorStream directly. This centralizes active-stream ownership in the runtime.
  const onRunLaunched = opts?.onRunLaunched

  const {initOperatorStream} = await import(streamModuleSpecifier())

  // Guard: bail if a reset or newer init has superseded this one while we awaited.
  if (isInitStale(abortController, myGeneration)) return

  // Build the client using the optional endpointBase from opts.
  // Default is '/operator' (production path). Dev mode may pass a different base
  // through the runtime-loader seam.
  // These same-origin relative paths are owned by the public reverse proxy
  // (production) or the dev harness. The dashboard app deliberately
  // does NOT mount or proxy them — serving them here would make this read-only
  // app a credential-forwarding component.
  const client = buildLaunchClient(opts)

  // -------------------------------------------------------------------------
  // Render repo picker
  // -------------------------------------------------------------------------

  const pickerContainer = document.querySelector('#repo-picker-container')
  let policyUnavailable = false
  let pickerInFlight = false

  const refreshRepos = async () => {
    if (pickerContainer === null || pickerInFlight) return
    pickerInFlight = true
    const reposResult = await client.listRepos()
    pickerInFlight = false

    // Guard: bail if reset/replaced while awaiting listRepos.
    if (isInitStale(abortController, myGeneration)) return

    if (!reposResult.success) {
      // Failure — classify into a neutral operator failure state.
      // Never render a generic failure message for auth/rate-limit/network/protocol failures.
      // The copy is fixed and coarse — no raw error details, status codes, or paths.
      const error = reposResult.error
      if (policyUnavailable && error.kind !== 'policy-unavailable') return
      policyUnavailable = error.kind === 'policy-unavailable'
      let failureCopy
      if (policyUnavailable) {
        failureCopy = pickerContainer.dataset.policyDetail ?? ''
      } else if (error.kind === 'http') {
        const status = error.status ?? 0
        if (status === 401 || status === 403) {
          failureCopy = 'Sign in required to load repositories.'
        } else if (status === 429) {
          failureCopy = 'Repository list temporarily unavailable. Try again shortly.'
        } else {
          failureCopy = 'Repository list unavailable.'
        }
      } else if (error.kind === 'network') {
        failureCopy = 'Repository list unavailable \u2014 check your connection.'
      } else {
        // protocol or unknown
        failureCopy = 'Repository list unavailable.'
      }
      pickerContainer.replaceChildren()
      const failure = document.createElement('div')
      failure.setAttribute('role', 'alert')
      failure.dataset.failure = policyUnavailable ? 'policy-unavailable' : 'unavailable'
      const heading = document.createElement('h3')
      heading.textContent = policyUnavailable ? pickerContainer.dataset.policyHeadline : 'Repository list unavailable'
      const detail = document.createElement('p')
      detail.textContent = failureCopy
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.textContent = 'Try again'
      retry.addEventListener('click', refreshRepos)
      failure.append(heading, detail, retry)
      pickerContainer.append(failure)
      if (policyUnavailable && _repoRetryTimer === null) {
        _repoRetryTimer = setInterval(refreshRepos, 30_000)
      }
    } else if (reposResult.data.length === 0) {
      policyUnavailable = false
      // Successful fetch but empty list — this is the only case where "no repos" is accurate.
      pickerContainer.textContent = 'No repositories configured.'
    } else {
      policyUnavailable = false
      // Render a <select> with the available repos
      const select = document.createElement('select')
      select.id = 'launch-repo-select'
      select.name = 'repo'
      select.setAttribute('aria-label', 'Select repository')
      select.style.cssText = 'width:100%;max-width:400px;padding:6px 10px;border:1px solid #d1d5db;border-radius:4px;font-size:0.875rem;'

      for (const repo of reposResult.data) {
        // Render only the safe owner/repo display string — no channelName or other fields
        const repoStr = `${repo.owner}/${repo.repo}`
        const option = document.createElement('option')
        option.value = repoStr
        option.textContent = repoStr
        select.append(option)
      }

      pickerContainer.textContent = ''
      pickerContainer.append(select)
    }
    if (!policyUnavailable && _repoRetryTimer !== null) {
      clearInterval(_repoRetryTimer)
      _repoRetryTimer = null
    }
    const form = document.querySelector('#launch-form')
    const prompt = form?.querySelector('textarea[name="prompt"]')
    const submit = form?.querySelector('[type="submit"]')
    if (prompt !== null && prompt !== undefined) prompt.disabled = policyUnavailable
    // Launch stays disabled until this init's submit listener is attached.
    if (submit !== null && submit !== undefined) {
      submit.disabled = policyUnavailable || isPromptTooLong(prompt?.value ?? '') ||
        _launchListenerGeneration !== myGeneration || (_launching && _launchingGeneration === myGeneration)
    }
  }
  await refreshRepos()
  if (isInitStale(abortController, myGeneration)) return

  // -------------------------------------------------------------------------
  // Wire launch form submit
  // -------------------------------------------------------------------------

  const launchForm = document.querySelector('#launch-form')
  const launchError = document.querySelector('#launch-error')
  const runIndexList = document.querySelector('[data-role="run-index-list"]')
  const sharedNoticeEl = document.querySelector('[data-role="stream-status"]')

  if (launchForm !== null) {
    // Create a dedicated AbortController for the submit listener. This is separate
    // from the per-init abortController used for staleness guards above, so that
    // resetLaunchState() can abort only the active listener without interfering with
    // the init-guard controller of a concurrently-running newer init.
    // Record the generation that owns this controller so resetLaunchState() can
    // verify ownership before aborting — stale cleanup must not abort a newer listener.
    const listenerController = new AbortController()
    _launchListenerController = listenerController
    _launchListenerGeneration = myGeneration

    const promptEl = launchForm.querySelector('textarea[name="prompt"]')
    const promptStatusEl = launchForm.querySelector('#launch-prompt-status')
    const modes = launchForm.querySelector('#launch-mode')
    const submitBtn = launchForm.querySelector('[type="submit"]')
    // A torn-down workflow submit can leave these as it set them.
    if (modes) modes.disabled = false
    if (submitBtn) submitBtn.textContent = 'Launch'

    // The one reader of the prompt: the untrimmed textarea value. It is what is counted, sent and
    // seeded; emptiness is the only check that trims.
    const readPrompt = () => {
      if (promptEl !== null) return promptEl.value
      return (new FormData(launchForm).get('prompt') ?? '').toString()
    }

    // True while this mount's submit is in flight (a lock from a torn-down mount does not count).
    const isInFlight = () => _launching && _launchingGeneration === myGeneration

    // The announced state: the status node is filled only when the prompt crosses the limit, in
    // either direction, so typing further over the limit does not announce again.
    let announcedTooLong = false

    // The one place the Launch button's disabled state is computed.
    const syncPromptState = () => {
      const tooLong = isPromptTooLong(readPrompt())
      if (submitBtn !== null) submitBtn.disabled = policyUnavailable || isInFlight() || tooLong
      if (tooLong === announcedTooLong) return tooLong
      announcedTooLong = tooLong
      if (promptEl !== null) {
        if (tooLong) promptEl.setAttribute('aria-invalid', 'true')
        else promptEl.removeAttribute('aria-invalid')
      }
      if (promptStatusEl !== null) promptStatusEl.textContent = tooLong ? PROMPT_TOO_LONG_COPY : ''
      return tooLong
    }

    launchForm.addEventListener('input', syncPromptState, {signal: listenerController.signal})
    // A form reset (after a launch, or by the operator) starts a new submission.
    launchForm.addEventListener('reset', () => {
      _heldLaunch = null
    }, {signal: listenerController.signal})

    launchForm.addEventListener('submit', async event => {
      event.preventDefault()
      if (policyUnavailable) return

      // Mutex guard — re-entry is impossible regardless of how submit is triggered,
      // but only within the SAME mount: a lock held by a generation that is no
      // longer current (its mount was torn down mid-submit, e.g. by resetLaunchState)
      // is stale and must not block a fresh mount's submits.
      if (_launching && _launchingGeneration === myGeneration) return

      // Pre-fetch validation: over the limit. requestSubmit() bypasses a disabled button,
      // so the handler checks the length itself and sends nothing.
      const prompt = readPrompt()
      if (syncPromptState()) return

      _launching = true
      _launchingGeneration = myGeneration

      // Pre-fetch validation: empty prompt
      const formData = new FormData(launchForm)
      const workflow = formData.get('mode') === 'workflow'
      if (prompt.trim() === '') {
        _launching = false
        if (launchError !== null) {
          launchError.textContent = PROMPT_REQUIRED_COPY
          launchError.hidden = false
        }
        return
      }

      // Get selected repo from the select element (rendered by picker) or fallback
      const repoSelectEl = document.querySelector('#launch-repo-select')
      const repo = repoSelectEl?.value ?? formData.get('repo')?.toString() ?? ''
      // Snapshot the picker value now, before the await below: only the submit button
      // is disabled in flight, so the picker can change and the optimistic card must
      // still be labelled with the repo that was actually launched. Non-null only when
      // the validated picker exists.
      const pickerRepo =
        repoSelectEl !== null && repoSelectEl !== undefined && typeof repoSelectEl.value === 'string'
          ? repoSelectEl.value
          : null
      if (repo === '') {
        _launching = false
        if (launchError !== null) {
          launchError.textContent = 'Please select a repository.'
          launchError.hidden = false
        }
        return
      }

      // From here to takeWorkflowKey runs without an await, so no other submit can claim the identity
      // between the checks and the request.
      let workflowId = null
      let priorUncertain = false
      if (workflow) {
        workflowId = await workflowIdentity(repo, prompt).catch(() => null)
        if (isInitStale(abortController, myGeneration)) return
        const held = workflowId === null ? undefined : _workflowKeys.get(workflowId)
        const blocked = workflowId === null
          ? 'Launch failed. Please try again.'
          : held?.pending === true ? 'This workflow request is still in progress.' : null
        if (blocked !== null) {
          _launching = false
          if (launchError !== null) {
            launchError.textContent = blocked
            launchError.hidden = false
          }
          return
        }
        priorUncertain = held?.uncertain === true
        // eslint-disable-next-line no-alert -- a blocking acknowledgement of the duplicate-run risk
        if (priorUncertain && globalThis.confirm?.(RETRY_CONFIRM_COPY) !== true) {
          _launching = false
          return
        }
      }

      // Clear previous error
      if (launchError !== null) {
        launchError.textContent = ''
        launchError.hidden = true
      }

      // Disable submit during the in-flight request
      syncPromptState()

      const workflowEntry = workflow ? takeWorkflowKey(workflowId) : null
      if (workflow) launchForm.dispatchEvent(new CustomEvent('workflow-start', {detail: {priorUncertain}}))
      if (modes) modes.disabled = true
      if (workflow) {
        if (promptEl) promptEl.disabled = true
        if (repoSelectEl) repoSelectEl.disabled = true
        if (submitBtn) submitBtn.textContent = 'Requesting workflow…'
      }

      let outcome
      try {
        outcome = workflow
          ? await submitWorkflow(client, repo, prompt, workflowEntry.idempotencyKey, () => !isInitStale(abortController, myGeneration))
          : await submitHeldLaunch(client, {repo, prompt}, () => isInitStale(abortController, myGeneration))
      } catch {
        // Unexpected throw (e.g. mintIdempotencyKey or submitLaunch itself throws) —
        // set generic failure copy so the form is never stuck.
        if (workflowEntry) settleWorkflowKey(workflowId, workflowEntry, undefined, false)
        if (launchError !== null && !isInitStale(abortController, myGeneration)) {
          launchError.textContent = 'Launch failed. Please try again.'
          launchError.hidden = false
        }
        return
      } finally {
        // Always re-enable the button and clear the mutex, even on throw — but only
        // if this generation still owns the lock. If a stale generation somehow
        // reached this finally (it shouldn't, since isInitStale-guarded code paths
        // return earlier), it must not clear a newer generation's active lock.
        if (_launchingGeneration === myGeneration) {
          _launching = false
          _launchingGeneration = null
        }
        // A torn-down page's controls belong to the next init.
        if (!isInitStale(abortController, myGeneration)) {
          if (modes) modes.disabled = false
          if (workflow) {
            if (promptEl) promptEl.disabled = policyUnavailable
            if (repoSelectEl) repoSelectEl.disabled = false
            if (submitBtn) submitBtn.textContent = 'Launch'
          }
          // The prompt may have grown past the limit while in flight, so the button is recomputed, not enabled.
          syncPromptState()
        }
      }

      const isStale = isInitStale(abortController, myGeneration)
      if (workflowEntry) settleWorkflowKey(workflowId, workflowEntry, outcome, isStale)

      // Guard: the lock is released above either way. If a reset or newer init superseded this one
      // while the launch was in flight, this page no longer owns the card, the stream, the hash or
      // the form, so none of the outcome handling below runs.
      if (isStale) return

      if (workflow) {
        if (outcome.kind === 'dispatched' || outcome.kind === 'uncertain') {
          const accepted = outcome.kind === 'dispatched'
          if (accepted) {
            // This reset is not the operator's, so a held gateway key survives it.
            const held = _heldLaunch
            launchForm.reset()
            _heldLaunch = held
          }
          launchForm.dispatchEvent(new CustomEvent('workflow-result', {
            detail: priorUncertain ? {repo, accepted, priorUncertain} : {repo, accepted},
          }))
        } else {
          if (launchError) {
            const message = outcome.kind === 'rate-limited'
              ? 'Workflow rate limit reached (3 per minute, 10 per hour). Try again later.'
              : outcome.message
            launchError.textContent = message
            launchError.hidden = false
          }
          // The earlier attempt is still unresolved, so its warning stays.
          if (priorUncertain) {
            launchForm.dispatchEvent(new CustomEvent('workflow-result', {detail: {repo, accepted: false, priorUncertain}}))
          }
        }
        return
      }

      if (outcome.kind === 'launched') {
        const {runId} = outcome

        // Insert an optimistic pending card into the unified run-index list.
        // Marked data-optimistic="true" so the run-index diff preserves it
        // across a background refresh that hasn't indexed this run yet — preservation
        // is tied to live stream state (this flag + the stream's own terminal
        // resolution), not to a fetch cycle count. The diff clears this flag itself
        // once the run appears in a fetched view.
        if (runIndexList !== null) {
          const card = document.createElement('div')
          card.className = 'run-card'
          card.tabIndex = 0
          card.setAttribute('role', 'button')
          card.setAttribute('aria-label', 'New run, status: Pending')
          card.dataset.testid = 'run-card'
          card.dataset.runId = runId
          card.dataset.optimistic = 'true'

          // Same card anatomy as the run-index renderer.
          const statusGroup = document.createElement('span')
          statusGroup.className = 'run-status-group'
          statusGroup.dataset.role = 'run-status-group'

          const statusSpan = document.createElement('span')
          statusSpan.className = 'run-status status-pending'
          statusSpan.dataset.role = 'run-status'
          statusSpan.textContent = 'Pending'
          statusGroup.append(statusSpan)

          const reasonSpan = document.createElement('span')
          reasonSpan.className = 'run-reason'
          reasonSpan.dataset.role = 'run-reason'
          statusGroup.append(reasonSpan)

          card.append(statusGroup)

          // Repo label. Shown only when the value came from the validated repo picker
          // (options built from the gateway's listRepos result); the unvalidated
          // form-data fallback is never rendered. Left empty otherwise and filled
          // from the fetched view on adoption. textContent only.
          const repoSpan = document.createElement('span')
          repoSpan.className = 'run-repo'
          repoSpan.dataset.role = 'run-repo'
          if (pickerRepo !== null) {
            repoSpan.textContent = pickerRepo
          }
          card.append(repoSpan)

          // Launch-seeded time: the launch instant until the stream sends the run's start time or
          // the run list adopts the card. The marker sits on the <time>, not the card.
          const launchedAt = new Date().toISOString()
          const timeEl = document.createElement('time')
          timeEl.className = 'run-updated-at'
          timeEl.dataset.role = 'run-updated-at'
          timeEl.dataset.timeSource = LAUNCH_TIME_SOURCE
          timeEl.setAttribute('datetime', launchedAt)
          timeEl.textContent = formatRelativeTime(launchedAt)
          card.append(timeEl)

          // Launch prompt slots — same slot as a fetched card: right after the header row, ahead of every
          // hidden region. Seeded with the exact text that was sent, as plain text. The run index owns
          // the slots from adoption on and renders the body as Markdown when the card expands.
          const promptPreviewEl = document.createElement('div')
          promptPreviewEl.className = 'run-prompt-preview'
          promptPreviewEl.dataset.role = 'run-prompt-preview'
          promptPreviewEl.textContent = prompt
          card.append(promptPreviewEl)

          const promptBodyEl = document.createElement('div')
          promptBodyEl.className = 'run-prompt'
          promptBodyEl.dataset.role = 'run-prompt'
          promptBodyEl.textContent = prompt
          card.append(promptBodyEl)

          // Hidden per-card substructure for the stream renderer.

          // Checkout-detail region — same slot as a fetched card: the first hidden region,
          // directly after the header row and before run-output. Rendered into by the stream.
          const checkoutEl = document.createElement('div')
          checkoutEl.dataset.role = 'run-checkout-detail'
          checkoutEl.hidden = true
          card.append(checkoutEl)

          // Waiting line — the stream shows it while nothing else is showing; same slot as a fetched card.
          const waitingEl = document.createElement('div')
          waitingEl.dataset.role = 'run-waiting'
          waitingEl.hidden = true
          card.append(waitingEl)

          const outputEl = document.createElement('div')
          outputEl.dataset.role = 'run-output'
          outputEl.hidden = true
          card.append(outputEl)

          // Output toolbar — same slot as a fetched card: directly after run-output. Built by the stream.
          const outputToolsEl = document.createElement('div')
          outputToolsEl.dataset.role = 'run-output-tools'
          outputToolsEl.hidden = true
          card.append(outputToolsEl)

          const coalescedEl = document.createElement('div')
          coalescedEl.dataset.role = 'run-output-coalesced'
          coalescedEl.hidden = true
          card.append(coalescedEl)

          const approvalsEl = document.createElement('div')
          approvalsEl.dataset.role = 'run-approvals'
          approvalsEl.hidden = true
          card.append(approvalsEl)

          // Question region — same slot as a fetched card: directly after run-approvals.
          // Rendered into by the stream.
          const questionsEl = document.createElement('div')
          questionsEl.dataset.role = 'run-questions'
          questionsEl.hidden = true
          card.append(questionsEl)

          const badgeEl = document.createElement('span')
          badgeEl.dataset.role = 'approval-badge'
          badgeEl.hidden = true
          card.append(badgeEl)

          // Cancel control region — populated by initOperatorStream once the stream
          // attaches (below), so it must exist before attach, as on a fetched card.
          const cancelEl = document.createElement('div')
          cancelEl.dataset.role = 'run-cancel'
          cancelEl.hidden = true
          card.append(cancelEl)

          // Click/keyboard expansion wiring is bound by the run-index module
          // (markCardExpandedForLaunch, via the runtime's onRunLaunched handoff) — it owns
          // toggleCardExpansion and its single-open bookkeeping; this separately loaded
          // module instance cannot reach it without a second, uncoordinated state copy.

          // Prepend — a fresh launch is the newest active run and belongs at the top
          // of the unified list, ahead of the fetched cards.
          if (runIndexList.firstChild !== undefined && runIndexList.firstChild !== null) {
            runIndexList.insertBefore(card, runIndexList.firstChild)
          } else {
            runIndexList.append(card)
          }

          // Cap hygiene: evict the oldest terminal card if we're now over RUN_INDEX_CAP.
          // Never evict the card we just inserted, and never evict the active-stream card.
          const allCards = Array.from(runIndexList.children ?? [])
          if (allCards.length > LAUNCH_RUN_INDEX_CAP) {
            for (let i = allCards.length - 1; i >= 0; i--) {
              const candidate = allCards[i]
              if (candidate === card) continue
              if (candidate.dataset.streamAttached === 'true') continue
              const statusEl = candidate.querySelector?.('[data-role="run-status"]')
              const className = statusEl?.className ?? ''
              const isTerminal = ['status-succeeded', 'status-failed', 'status-cancelled'].some(c => className.includes(c))
              if (isTerminal) {
                candidate.remove()
                break
              }
            }
          }

          if (typeof onRunLaunched === 'function') {
            // Delegate stream attachment to the runtime seam (centralized ownership).
            // The runtime seam will close any prior stream and attach the new one.
            onRunLaunched(runId, card, outcome.threadId)
          } else {
            // Legacy path: no runtime callback — attach stream directly and store handle.
            const statusEl = card.querySelector('[data-role="run-status"]')
            const streamHandle = initOperatorStream({runId, statusEl, noticeEl: sharedNoticeEl, endpointBase: opts?.endpointBase, fixtureSessionId: opts?.fixtureSessionId})
            setLaunchStreamHandle(streamHandle)
          }
        }

        // Reset the form
        launchForm.reset()
        syncPromptState()

        // Dispatch success event to the form so React components/drawers can react (e.g. close drawer and focus card)
        launchForm.dispatchEvent(new CustomEvent('launch-success', {
          bubbles: true,
          detail: {runId},
        }))
      } else if (outcome.kind === 'prompt-too-long') {
        if (launchError !== null) {
          launchError.textContent = PROMPT_TOO_LONG_COPY
          launchError.hidden = false
        }
      } else if (outcome.kind === 'prompt-required') {
        if (launchError !== null) {
          launchError.textContent = PROMPT_REQUIRED_COPY
          launchError.hidden = false
        }
      } else if (outcome.kind === 'not-found') {
        if (launchError !== null) {
          launchError.textContent = 'The selected repository is not available for launch.'
          launchError.hidden = false
        }
      } else if (outcome.kind === 'rate-limited') {
        if (launchError !== null) {
          launchError.textContent = 'Too many launch requests. Please wait before trying again.'
          launchError.hidden = false
        }
      } else if (launchError !== null) {
        // failure — generic, no cause inference
        launchError.textContent = 'Launch failed. Please try again.'
        launchError.hidden = false
      }
    }, {signal: listenerController.signal})
    // Enabled only now that submit is handled here.
    syncPromptState()
  }
}

/**
 * Reset the launch state.
 *
 * Increments the generation counter to invalidate all pending inits, then aborts
 * the active submit listener controller (removing the listener from the form).
 * Called by the React runtime seam cleanup so that a remount can re-initialize
 * the launch UI without double-registering submit handlers. Also used in tests.
 * A held idempotency key is not part of this state and survives the reset.
 *
 * Incrementing (not nulling) the generation means a fresh init that starts after
 * this reset will capture a new generation and pass its own staleness guards,
 * even if stale cleanup from an older init runs concurrently.
 */
export function resetLaunchState() {
  if (_repoRetryTimer !== null) {
    clearInterval(_repoRetryTimer)
    _repoRetryTimer = null
  }
  // Capture the pre-increment generation to check listener ownership.
  const preIncrementGeneration = _launchGeneration
  // Increment generation to invalidate all pending inits.
  _launchGeneration++
  // Abort and clear the active listener controller only if it was set during the
  // pre-increment generation. This prevents stale cleanup from aborting a listener
  // registered by a newer init that started after the stale reset fired.
  if (_launchListenerController !== null && _launchListenerGeneration === preIncrementGeneration) {
    _launchListenerController.abort()
    _launchListenerController = null
    _launchListenerGeneration = -1
    // Nothing handles a submit until the next init attaches its listener.
    const submit = globalThis.document?.querySelector('#launch-form [type="submit"]')
    if (submit) submit.disabled = true
  }
  // Close the launch-created stream handle to prevent leaked connections/timers.
  if (_launchStreamHandle !== null) {
    try {
      _launchStreamHandle.close()
    } catch {
      // ignore close errors
    }
    _launchStreamHandle = null
  }
  _launchInitialized = false
}

// Wrap initOperatorLaunch to be idempotent.
const _initOperatorLaunchOnce = async () => {
  if (_launchInitialized) return
  _launchInitialized = true
  await initOperatorLaunch()
}

// Auto-start in the browser. Guarded so a Node/test import never touches the DOM.
// When imported with ?manual=1 (by the React runtime seam), auto-start is skipped
// so the seam has deterministic lifecycle control. Normal /static/operator-launch.js
// loads (without ?manual=1) retain the legacy auto-start behavior.
if (typeof document !== 'undefined') {
  const isManual = (() => {
    try {
      return new URL(import.meta.url).searchParams.has('manual')
    } catch {
      return false
    }
  })()
  if (!isManual) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        _initOperatorLaunchOnce()
      })
    } else {
      _initOperatorLaunchOnce()
    }
  }
}
