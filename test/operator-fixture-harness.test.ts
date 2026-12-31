/**
 * Operator fixture harness integration tests.
 *
 * Covers:
 * - Happy path: fixture mode returns synthetic session (with fixtureMode and
 *   fixtureSessionId), CSRF, repo list, launch, stream bytes, and approval state.
 * - Session response includes fixtureMode:true and a fixture-prefixed fixtureSessionId.
 * - Idempotency is scoped by fixtureSessionId: same session+key → same run ID;
 *   different sessions + same key → different run IDs.
 * - Missing/invalid fixtureSessionId on launch returns a non-echoing 400.
 * - Production mode returns 404 for every fixture route.
 * - Non-loopback bind with fixture flag throws at construction.
 * - Fixture flag disabled on loopback leaves routes unmounted.
 * - Inbound credentials (cookies, bearer tokens, CSRF) are never echoed.
 * - Two tabs with different scenarios receive their own stream timelines.
 * - /operator redirects to /; production /operator/* data routes remain absent.
 * - Fixture routes are public (no auth required) when flag is on.
 */
import type {StreamFrame, StreamState} from '../public/operator-stream.js'
import type {GitHubOAuthClient} from '../src/auth/oauth.ts'
import {Buffer} from 'node:buffer'
import {createHash} from 'node:crypto'
import process from 'node:process'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {parseSseFrame as browserParseSseFrame, nextStreamState, PINNED_CONTRACT_VERSION} from '../public/operator-stream.js'
import {CHECKOUT_REFUSAL_REASONS, OBSTRUCTION_KINDS, OPERATOR_CONTRACT_VERSION, OPERATOR_LAUNCH_PROMPT_MAX_LENGTH, OPERATOR_LAUNCH_PROMPT_TOO_LONG, QUESTION_DECISION_STATES} from '../src/gateway/operator-contract/index.ts'
import {isOperatorProviderFailureReason} from '../src/gateway/operator-contract/provider-failure-reason.ts'
import {isOperatorFailureKind} from '../src/gateway/operator-contract/run-status.ts'
import {isOperatorWaitReason} from '../src/gateway/operator-contract/wait-reason.ts'
import {FIXTURE_OPERATOR_PREFIX} from '../src/gateway/operator-fixture-routes.ts'
import {
  FIXTURE_MARKDOWN_SCENARIO_ROWS,
  FIXTURE_PROVIDER_FAILURE_SCENARIO_ROWS,
  FIXTURE_QUESTION_SCENARIO_ROWS,
  FIXTURE_SCENARIO_NAMES,
  FIXTURE_WAIT_REASON_SCENARIO_ROWS,
  fixtureQuestionScript,
  fixtureStreamPaceMs,
  isHeldOpenScenario,
  isNoApprovalScenario,
  serializeScenarioToSse,
} from '../src/gateway/operator-fixture-sse.ts'
import {FIXTURE_UNKNOWN_PROVIDER_FAILURE_REASON, FIXTURE_UNKNOWN_WAIT_REASON} from '../src/gateway/operator-fixtures.ts'
import {parseSseChunk as serverParseSseChunk} from '../src/gateway/operator-sse-reader.ts'
import {resetFixtureHarnessForTesting} from '../src/routes/operator-fixture-harness.ts'
import {buildDashboardApp, resetRateLimitForTesting} from '../src/server.ts'
import {SessionManager} from '../src/session.ts'

const TEST_KEY = Buffer.from('testkey-ABCDEFGHIJKLMNOPQRSTUV12', 'utf8') // 32 bytes
const TEST_OPERATOR = 'octocat'

function makeFakeOAuthClient(): GitHubOAuthClient {
  return {
    createAuthorizationURL: (state: string, _scopes: string[]) =>
      new URL(`https://github.com/login/oauth/authorize?state=${state}`),
    validateAuthorizationCode: async (_code: string) => ({
      accessToken: () => 'fake-access-token',
    }),
  }
}

function makeSessionCookie(login: string = TEST_OPERATOR): string {
  const sm = new SessionManager(TEST_KEY)
  return sm.sign(login)
}

interface FixtureAppOpts {
  fixtureHarnessEnabled?: boolean
  bindHost?: string
  operatorUiEnabled?: boolean
}

async function buildFixtureTestApp(opts: FixtureAppOpts = {}) {
  return buildDashboardApp({
    operatorLogin: TEST_OPERATOR,
    cookieKey: TEST_KEY,
    oauthClient: makeFakeOAuthClient(),
    fetchUserLogin: async (_token: string) => TEST_OPERATOR,
    getSnapshot: () => ({repos: [], staleBanner: false, driftCount: 0, refreshedAt: null}),
    operatorUiEnabled: opts.operatorUiEnabled ?? false,
    fixtureHarnessEnabled: opts.fixtureHarnessEnabled ?? false,
    fixtureBindHost: opts.bindHost ?? '127.0.0.1',
  })
}

// Authenticated GET — bypasses auth middleware to reach the route layer directly.
// Used to prove routes are not mounted (404) vs auth-blocked (302/401).
async function authedGet(app: Awaited<ReturnType<typeof buildFixtureTestApp>>, path: string): Promise<Response> {
  const cookie = makeSessionCookie()
  return app.request(path, {headers: {cookie: `session=${cookie}`}})
}

async function authedPost(
  app: Awaited<ReturnType<typeof buildFixtureTestApp>>,
  path: string,
  body: unknown,
): Promise<Response> {
  const cookie = makeSessionCookie()
  return app.request(path, {
    method: 'POST',
    headers: {cookie: `session=${cookie}`, 'content-type': 'application/json'},
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  resetRateLimitForTesting()
  resetFixtureHarnessForTesting()
})

describe('FIXTURE_OPERATOR_PREFIX constant', () => {
  it('is the reserved dev prefix /__fixture/operator', () => {
    expect(FIXTURE_OPERATOR_PREFIX).toBe('/__fixture/operator')
  })
})

describe('fixture session — fixtureMode and fixtureSessionId fields', () => {
  it('GET /session returns fixtureMode:true', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    expect(res.status).toBe(200)
    const body = await res.json() as {fixtureMode: boolean}
    expect(body.fixtureMode).toBe(true)
  })

  it('GET /session returns a fixture-prefixed fixtureSessionId', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    expect(res.status).toBe(200)
    const body = await res.json() as {fixtureSessionId: string}
    expect(typeof body.fixtureSessionId).toBe('string')
    expect(body.fixtureSessionId).toMatch(/^fixture-session-/)
  })

  it('GET /session still returns operatorId, login, and expiresAt', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    expect(res.status).toBe(200)
    const body = await res.json() as {operatorId: number; login: string; expiresAt: number}
    expect(body.operatorId).toBeGreaterThan(0)
    expect(body.login).toMatch(/fixture/)
    expect(body.expiresAt).toBeGreaterThan(Date.now())
  })

  it('two GET /session calls return different fixtureSessionIds', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const r1 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const r2 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const b1 = await r1.json() as {fixtureSessionId: string}
    const b2 = await r2.json() as {fixtureSessionId: string}
    expect(b1.fixtureSessionId).not.toBe(b2.fixtureSessionId)
  })
})

describe('fixture launch — session-scoped idempotency', () => {
  it('same fixtureSessionId + same idempotencyKey returns the same run ID', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchBody = {
      scenario: FIXTURE_SCENARIO_NAMES.success,
      idempotencyKey: 'fixture-idem-key-scoped-001',
      fixtureSessionId,
      csrfToken: 'fixture-csrf-placeholder',
      repo: 'fixture-org/fixture-repo',
      prompt: '[Fixture prompt]',
    }

    const r1 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(launchBody),
    })
    expect(r1.status).toBe(200)
    const {runId: runId1} = await r1.json() as {runId: string}

    const r2 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(launchBody),
    })
    expect(r2.status).toBe(200)
    const {runId: runId2} = await r2.json() as {runId: string}

    expect(runId1).toBe(runId2)
  })

  it('different fixtureSessionIds + same idempotencyKey return different run IDs', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const s1 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId: sid1} = await s1.json() as {fixtureSessionId: string}

    const s2 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId: sid2} = await s2.json() as {fixtureSessionId: string}

    expect(sid1).not.toBe(sid2)

    const sharedKey = 'fixture-idem-key-cross-session-001'

    const r1 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: sharedKey,
        fixtureSessionId: sid1,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(r1.status).toBe(200)
    const {runId: runId1} = await r1.json() as {runId: string}

    const r2 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: sharedKey,
        fixtureSessionId: sid2,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(r2.status).toBe(200)
    const {runId: runId2} = await r2.json() as {runId: string}

    expect(runId1).not.toBe(runId2)
  })

  it('missing fixtureSessionId on launch returns 400 (non-echoing)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-nosession-001',
        // No fixtureSessionId
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(body).not.toContain('fixture-idem-key-nosession-001')
  })

  it('invalid (non-fixture-prefixed) fixtureSessionId on launch returns 400', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-badsession-001',
        fixtureSessionId: 'REAL_SESSION_ID_NOT_FIXTURE_PREFIXED',
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(body).not.toContain('REAL_SESSION_ID_NOT_FIXTURE_PREFIXED')
  })
})

describe('production mode — fixture routes absent (404)', () => {
  it('GET /__fixture/operator/session returns 404 when fixture flag is off', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false})
    const res = await authedGet(app, `${FIXTURE_OPERATOR_PREFIX}/session`)
    expect(res.status).toBe(404)
  })

  it('GET /__fixture/operator/session/csrf returns 404 when fixture flag is off', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false})
    const res = await authedGet(app, `${FIXTURE_OPERATOR_PREFIX}/session/csrf`)
    expect(res.status).toBe(404)
  })

  it('GET /__fixture/operator/repos returns 404 when fixture flag is off', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false})
    const res = await authedGet(app, `${FIXTURE_OPERATOR_PREFIX}/repos`)
    expect(res.status).toBe(404)
  })

  it('POST /__fixture/operator/runs returns 404 when fixture flag is off', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false})
    const res = await authedPost(app, `${FIXTURE_OPERATOR_PREFIX}/runs`, {
      scenario: 'success',
      idempotencyKey: 'key-001',
    })
    expect(res.status).toBe(404)
  })

  it('GET /__fixture/operator/runs/:runId/stream returns 404 when fixture flag is off', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false})
    const res = await authedGet(app, `${FIXTURE_OPERATOR_PREFIX}/runs/run-fixture-001/stream`)
    expect(res.status).toBe(404)
  })

  it('GET /__fixture/operator/runs/:runId/approvals returns 404 when fixture flag is off', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false})
    const res = await authedGet(app, `${FIXTURE_OPERATOR_PREFIX}/runs/run-fixture-001/approvals`)
    expect(res.status).toBe(404)
  })

  it('POST /__fixture/operator/runs/:runId/approvals/:reqId/decision returns 404 when fixture flag is off', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false})
    const res = await authedPost(
      app,
      `${FIXTURE_OPERATOR_PREFIX}/runs/run-fixture-001/approvals/req-fixture-001/decision`,
      {decision: 'once'},
    )
    expect(res.status).toBe(404)
  })
})

describe('fixture flag + non-loopback bind — throws at construction', () => {
  it('throws when fixtureHarnessEnabled=true and bindHost=0.0.0.0', async () => {
    await expect(
      buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '0.0.0.0'}),
    ).rejects.toThrow(/fixture.*loopback|loopback.*fixture/i)
  })

  it('throws when fixtureHarnessEnabled=true and no fixtureBindHost (defaults to non-loopback)', async () => {
    await expect(
      buildDashboardApp({
        operatorLogin: TEST_OPERATOR,
        cookieKey: TEST_KEY,
        oauthClient: makeFakeOAuthClient(),
        fetchUserLogin: async (_token: string) => TEST_OPERATOR,
        getSnapshot: () => ({repos: [], staleBanner: false, driftCount: 0, refreshedAt: null}),
        fixtureHarnessEnabled: true,
      }),
    ).rejects.toThrow(/fixture.*loopback|loopback.*fixture/i)
  })

  it('does NOT throw when fixtureHarnessEnabled=true and bindHost=127.0.0.1', async () => {
    await expect(
      buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'}),
    ).resolves.toBeDefined()
  })

  it('does NOT throw when fixtureHarnessEnabled=true and bindHost=localhost', async () => {
    await expect(
      buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: 'localhost'}),
    ).resolves.toBeDefined()
  })

  it('does NOT throw when fixtureHarnessEnabled=true and bindHost=::1', async () => {
    await expect(
      buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '::1'}),
    ).resolves.toBeDefined()
  })
})

describe('fixture flag disabled on loopback — routes unmounted', () => {
  it('GET /__fixture/operator/session returns 404 when flag is off (authenticated)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false, bindHost: '127.0.0.1'})
    const res = await authedGet(app, `${FIXTURE_OPERATOR_PREFIX}/session`)
    expect(res.status).toBe(404)
  })

  it('/__fixture/* is not public when flag is off (unauthenticated gets redirect, not 200)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    expect(res.status).not.toBe(200)
  })
})

describe('fixture mode — happy path synthetic responses', () => {
  it('GET /session returns 200 with synthetic session JSON', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    expect(res.status).toBe(200)
    const body = await res.json() as {operatorId: number; login: string; expiresAt: number; fixtureMode: boolean; fixtureSessionId: string}
    expect(body.operatorId).toBeGreaterThan(0)
    expect(body.login).toMatch(/fixture/)
    expect(body.fixtureMode).toBe(true)
    expect(body.fixtureSessionId).toMatch(/^fixture-session-/)
  })

  it('GET /session/csrf returns 200 with synthetic CSRF JSON', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session/csrf`)
    expect(res.status).toBe(200)
    const body = await res.json() as {csrfToken: string}
    expect(body.csrfToken).toMatch(/fixture/)
  })

  it('GET /repos returns 200 with synthetic repo list JSON', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/repos`)
    expect(res.status).toBe(200)
    const body = await res.json() as {owner?: string; repo?: string}[]
    expect(body.length).toBeGreaterThan(0)
    const first = body[0] ?? {}
    expect(String(first.owner ?? '')).toMatch(/fixture/)
    expect(String(first.repo ?? '')).toMatch(/fixture/)
  })

  it('POST /runs returns 200 with fixture-prefixed run ID', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-001',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as {runId: string}
    expect(body.runId).toMatch(/fixture/)
  })

  it('GET /runs/:runId/stream returns 200 with SSE content-type', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-stream-001',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const streamRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
    expect(streamRes.status).toBe(200)
    expect(streamRes.headers.get('content-type') ?? '').toMatch(/text\/event-stream/)
    const body = await streamRes.text()
    expect(body).toContain('event:')
    expect(body).toContain('data:')
  })

  it('GET /runs/:runId/approvals returns 200 with approvals array', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-approvals-001',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/approvals?fixtureSessionId=${fixtureSessionId}`)
    expect(res.status).toBe(200)
    const body = await res.json() as {approvals: unknown[]}
    expect(Array.isArray(body.approvals)).toBe(true)
  })
})

describe('fixture responses — no-store and CSP', () => {
  it('GET /session has Cache-Control: no-store', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control') ?? '').toContain('no-store')
  })

  it('GET /repos has Cache-Control: no-store', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/repos`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control') ?? '').toContain('no-store')
  })

  it('GET /session carries CSP header with script-src self', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    expect(res.status).toBe(200)
    const csp = res.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("script-src 'self'")
  })
})

describe('fixture routes — no credential echo in responses', () => {
  it('inbound cookie value is not reflected in session response', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`, {
      headers: {cookie: '__Host-session=REAL_SECRET_COOKIE_VALUE_12345'},
    })
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain('REAL_SECRET_COOKIE_VALUE_12345')
  })

  it('inbound Authorization bearer token is not reflected in session response', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`, {
      headers: {authorization: 'Bearer REAL_BEARER_TOKEN_ABCDEFGHIJKLMNOP'},
    })
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain('REAL_BEARER_TOKEN_ABCDEFGHIJKLMNOP')
  })

  it('inbound X-CSRF-Token value is not reflected in CSRF response', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session/csrf`, {
      headers: {'x-csrf-token': 'REAL_CSRF_TOKEN_VALUE_XYZ789'},
    })
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain('REAL_CSRF_TOKEN_VALUE_XYZ789')
  })

  it('private repo name in launch body is not reflected in launch response', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-noleak-001',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'PRIVATE_REAL_ORG/PRIVATE_REAL_REPO',
        prompt: '[Fixture prompt]',
      }),
    })
    const body = await res.text()
    expect(body).not.toContain('PRIVATE_REAL_ORG')
    expect(body).not.toContain('PRIVATE_REAL_REPO')
  })

  it('real run ID in URL is not reflected in approvals 404 response', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/REAL_RUN_ID_12345/approvals`)
    expect(await res.text()).not.toContain('REAL_RUN_ID_12345')
  })
})

describe('fixture launch — idempotency (same session)', () => {
  it('same fixtureSessionId + same idempotencyKey returns same run ID', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchBody = {
      scenario: FIXTURE_SCENARIO_NAMES.success,
      idempotencyKey: 'fixture-idem-key-dedup-001',
      fixtureSessionId,
      csrfToken: 'fixture-csrf-placeholder',
      repo: 'fixture-org/fixture-repo',
      prompt: '[Fixture prompt]',
    }

    const r1 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(launchBody),
    })
    const r2 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(launchBody),
    })
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    const {runId: id1} = await r1.json() as {runId: string}
    const {runId: id2} = await r2.json() as {runId: string}
    expect(id1).toBe(id2)
  })

  it('different idempotencyKeys within same session produce different run IDs', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const base = {
      scenario: FIXTURE_SCENARIO_NAMES.success,
      fixtureSessionId,
      csrfToken: 'fixture-csrf-placeholder',
      repo: 'fixture-org/fixture-repo',
      prompt: '[Fixture prompt]',
    }

    const r1 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({...base, idempotencyKey: 'fixture-idem-key-unique-001'}),
    })
    const r2 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({...base, idempotencyKey: 'fixture-idem-key-unique-002'}),
    })
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    const {runId: id1} = await r1.json() as {runId: string}
    const {runId: id2} = await r2.json() as {runId: string}
    expect(id1).not.toBe(id2)
  })
})

describe('fixture launch — scenario isolation', () => {
  it('two launches with different scenarios produce different run IDs', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const s1 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId: sid1} = await s1.json() as {fixtureSessionId: string}
    const s2 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId: sid2} = await s2.json() as {fixtureSessionId: string}

    const r1 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-tab1-001',
        fixtureSessionId: sid1,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    const r2 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.terminal_failure,
        idempotencyKey: 'fixture-idem-key-tab2-001',
        fixtureSessionId: sid2,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    const {runId: id1} = await r1.json() as {runId: string}
    const {runId: id2} = await r2.json() as {runId: string}
    expect(id1).not.toBe(id2)
  })

  it('stream for success scenario contains succeeded status', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-success-stream-001',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const streamRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
    expect(streamRes.status).toBe(200)
    expect(await streamRes.text()).toContain('succeeded')
  })

  it('stream for terminal_failure scenario contains failed status', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.terminal_failure,
        idempotencyKey: 'fixture-idem-key-failure-stream-001',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const streamRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
    expect(streamRes.status).toBe(200)
    expect(await streamRes.text()).toContain('failed')
  })
})

async function launchAndStream(scenario: string, idempotencyKey: string) {
  const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

  const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
  const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

  const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      scenario,
      idempotencyKey,
      fixtureSessionId,
      csrfToken: 'fixture-csrf-placeholder',
      repo: 'fixture-org/fixture-repo',
      prompt: '[Fixture prompt]',
    }),
  })
  expect(launchRes.status).toBe(200)
  const {runId} = await launchRes.json() as {runId: string}

  const streamRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
  expect(streamRes.status).toBe(200)
  const sseText = await streamRes.text()
  return {app, runId, sseText}
}

describe('fixture launch — failure-reason scenarios', () => {
  it('terminal_failure_known_reason: failed status frame carries the expected reason and preserves final output', async () => {
    const {sseText} = await launchAndStream(
      FIXTURE_SCENARIO_NAMES.terminal_failure_known_reason,
      'fixture-idem-key-known-reason-001',
    )
    expect(sseText).toContain('failed')
    expect(sseText).toContain('inactivity-timeout')
    expect(sseText).toContain('[Fixture output — synthetic partial result before failure (final)]')
  })

  it('terminal_failure_unknown_reason: failed status frame carries a visibly synthetic, fixture-prefixed reason', async () => {
    const {sseText} = await launchAndStream(
      FIXTURE_SCENARIO_NAMES.terminal_failure_unknown_reason,
      'fixture-idem-key-unknown-reason-001',
    )
    expect(sseText).toContain('failed')
    expect(sseText).toContain('fixture-unrecognized-reason')
  })

  it('non_failed_with_reason: a succeeded status frame carries a reason that must be ignored by renderers', async () => {
    const {sseText} = await launchAndStream(
      FIXTURE_SCENARIO_NAMES.non_failed_with_reason,
      'fixture-idem-key-non-failed-reason-001',
    )
    expect(sseText).toContain('succeeded')
    expect(sseText).toContain('inactivity-timeout')
  })

  it('recent-run index exposes a failed entry with the known reason binding to terminal_failure_known_reason stream data', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const runsRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
    expect(runsRes.status).toBe(200)
    const {runs} = await runsRes.json() as {runs: Record<string, unknown>[]}
    const reasonRow = runs.find(r => r.runId === 'run-fixture-index-failed-reason-006')
    expect(reasonRow).toBeDefined()
    expect(reasonRow?.failureKind).toBe('inactivity-timeout')

    const streamRes = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/run-fixture-index-failed-reason-006/stream?fixtureSessionId=${fixtureSessionId}`,
    )
    expect(streamRes.status).toBe(200)
    const sseText = await streamRes.text()
    expect(sseText).toContain('inactivity-timeout')
  })

  it('recent-run index exposes a failed entry with an unknown reason that never appears without the fixture- prefix', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const runsRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
    const {runs} = await runsRes.json() as {runs: Record<string, unknown>[]}
    const unknownRow = runs.find(r => r.runId === 'run-fixture-index-failed-unknown-reason-007')
    expect(unknownRow).toBeDefined()
    expect(String(unknownRow?.failureKind)).toMatch(/^fixture-/)
  })
})

describe('fixture launch — scenario validation', () => {
  it('POST with unknown scenario name returns 400 (non-echoing)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: 'not-a-real-scenario',
        idempotencyKey: 'fixture-idem-key-invalid-001',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(res.status).toBe(400)
    expect(await res.text()).not.toContain('not-a-real-scenario')
  })

  it('POST with missing idempotencyKey returns 400', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(res.status).toBe(400)
  })
})

describe('integration — /operator redirect and production data routes absent', () => {
  it('GET /operator redirects to / (302) in fixture mode', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await authedGet(app, '/operator')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')
  })

  it('GET /operator/repos returns 404 (not proxied) in fixture mode', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await authedGet(app, '/operator/repos')
    expect(res.status).toBe(404)
  })

  it('POST /operator/runs returns 404 (not proxied) in fixture mode', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await authedPost(app, '/operator/runs', {repo: 'fro-bot/agent', prompt: 'x'})
    expect(res.status).toBe(404)
  })

  it('GET /operator/runs/:id/stream returns 404 (not proxied) in fixture mode', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await authedGet(app, '/operator/runs/run-001/stream')
    expect(res.status).toBe(404)
  })

  it('GET /operator/runs/:id/approvals returns 404 (not proxied) in fixture mode', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await authedGet(app, '/operator/runs/run-001/approvals')
    expect(res.status).toBe(404)
  })
})

describe('fixture routes — public when flag is on', () => {
  it('GET /session is reachable without auth when fixture flag is on', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    expect(res.status).toBe(200)
  })

  it('GET /repos is reachable without auth when fixture flag is on', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/repos`)
    expect(res.status).toBe(200)
  })
})

describe('fixture stream — run ID binding', () => {
  it('success scenario: all runId fields in SSE frames match the launched run ID', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-runid-binding-001',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const streamRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
    expect(streamRes.status).toBe(200)
    const sseText = await streamRes.text()

    // Extract all runId values from SSE data payloads
    const dataLines = sseText.split('\n').filter(line => line.startsWith('data:'))
    const runIdsInFrames: string[] = []
    for (const line of dataLines) {
      try {
        const payload = JSON.parse(line.slice('data:'.length).trim()) as Record<string, unknown>
        if (typeof payload.runId === 'string') {
          runIdsInFrames.push(payload.runId)
        }
      } catch {
        // skip non-JSON lines
      }
    }

    // Must have at least one run-scoped frame
    expect(runIdsInFrames.length).toBeGreaterThan(0)
    // Every run-scoped frame must use the launched run ID, not a template ID
    for (const frameRunId of runIdsInFrames) {
      expect(frameRunId).toBe(runId)
    }
  })

  it('terminal_failure scenario: all runId fields in SSE frames match the launched run ID', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.terminal_failure,
        idempotencyKey: 'fixture-idem-key-runid-binding-002',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const streamRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
    expect(streamRes.status).toBe(200)
    const sseText = await streamRes.text()

    const dataLines = sseText.split('\n').filter(line => line.startsWith('data:'))
    const runIdsInFrames: string[] = []
    for (const line of dataLines) {
      try {
        const payload = JSON.parse(line.slice('data:'.length).trim()) as Record<string, unknown>
        if (typeof payload.runId === 'string') {
          runIdsInFrames.push(payload.runId)
        }
      } catch {
        // skip non-JSON lines
      }
    }

    expect(runIdsInFrames.length).toBeGreaterThan(0)
    for (const frameRunId of runIdsInFrames) {
      expect(frameRunId).toBe(runId)
    }
  })

  it('contract_drift scenario: ready frame has drift version; run-scoped frames (if any) use launched run ID', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.contract_drift,
        idempotencyKey: 'fixture-idem-key-runid-binding-003',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const streamRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
    expect(streamRes.status).toBe(200)
    const sseText = await streamRes.text()

    // Drift scenario must still have a ready frame with a non-matching contract version
    expect(sseText).toContain('event: ready')

    // Any run-scoped frames must use the launched run ID
    const dataLines = sseText.split('\n').filter(line => line.startsWith('data:'))
    for (const line of dataLines) {
      try {
        const payload = JSON.parse(line.slice('data:'.length).trim()) as Record<string, unknown>
        if (typeof payload.runId === 'string') {
          expect(payload.runId).toBe(runId)
        }
      } catch {
        // skip non-JSON lines
      }
    }
  })
})

describe('fixture repos — browser-compatible shape {owner, repo}', () => {
  it('GET /repos returns items with owner and repo string fields', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/repos`)
    expect(res.status).toBe(200)
    const body = await res.json() as {owner?: unknown; repo?: unknown}[]
    expect(body.length).toBeGreaterThan(0)
    for (const item of body) {
      expect(typeof item.owner).toBe('string')
      expect(typeof item.repo).toBe('string')
    }
  })

  it('GET /repos items do NOT use name field instead of repo', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/repos`)
    expect(res.status).toBe(200)
    const body = await res.json() as {name?: unknown}[]
    for (const item of body) {
      // name field must not be the primary repo identifier (repo field must exist)
      expect(typeof (item as {repo?: unknown}).repo).toBe('string')
    }
  })
})

// ---------------------------------------------------------------------------
// GET /__fixture/operator/runs — synthetic run index listing
// ---------------------------------------------------------------------------

describe('fixture runs index — GET /runs', () => {
  it('returns 200 with a JSON envelope {runs: [...]} — mirrors the gateway, not a bare array', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(Array.isArray(body)).toBe(false)
    expect(Array.isArray((body as {runs: unknown}).runs)).toBe(true)
  })

  it('returns at least one run summary entry', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    expect(res.status).toBe(200)
    const {runs: body} = await res.json() as {runs: unknown[]}
    expect(body.length).toBeGreaterThan(0)
  })

  it('each entry has runId, repo, status, and createdAt string fields', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    const {runs: body} = await res.json() as {runs: Record<string, unknown>[]}
    for (const entry of body) {
      expect(typeof entry.runId).toBe('string')
      expect(typeof entry.repo).toBe('string')
      expect(typeof entry.status).toBe('string')
      expect(typeof entry.createdAt).toBe('string')
    }
  })

  it('updatedAt is absent on some entries and a string when present', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    const {runs: body} = await res.json() as {runs: Record<string, unknown>[]}
    // At least one entry must have updatedAt absent
    const withoutUpdatedAt = body.filter(e => !('updatedAt' in e))
    expect(withoutUpdatedAt.length).toBeGreaterThan(0)
    // Any entry that has updatedAt must be a string
    for (const entry of body) {
      if ('updatedAt' in entry) {
        expect(typeof entry.updatedAt).toBe('string')
      }
    }
  })

  it('statuses use only the seven summary values', async () => {
    const ALLOWED_INDEX_STATUSES = new Set([
      'queued',
      'running',
      'waiting_for_approval',
      'waiting_for_question',
      'succeeded',
      'failed',
      'cancelled',
    ])
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    const {runs: body} = await res.json() as {runs: Record<string, unknown>[]}
    for (const entry of body) {
      expect(ALLOWED_INDEX_STATUSES.has(entry.status as string)).toBe(true)
    }
  })

  it('statuses do NOT include the stream-only value (blocked)', async () => {
    const STREAM_ONLY_STATUSES = new Set(['blocked'])
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    const {runs: body} = await res.json() as {runs: Record<string, unknown>[]}
    for (const entry of body) {
      expect(STREAM_ONLY_STATUSES.has(entry.status as string)).toBe(false)
    }
  })

  it('all runId values are fixture-prefixed (not UUID-shaped)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    const {runs: body} = await res.json() as {runs: Record<string, unknown>[]}
    for (const entry of body) {
      expect(String(entry.runId)).toMatch(/^run-fixture-/)
    }
  })

  it('all repo values are fixture-prefixed (no real repo names)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    const {runs: body} = await res.json() as {runs: Record<string, unknown>[]}
    for (const entry of body) {
      expect(String(entry.repo)).toMatch(/fixture/)
    }
  })

  it('response has Cache-Control: no-store', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control') ?? '').toContain('no-store')
  })

  it('response contains no real workspace paths, tokens, cookies, or CSRF values', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    const text = await res.text()
    expect(text).not.toMatch(/Bearer\s+[\w\-.~+/]+=*/i)
    expect(text).not.toMatch(/__Host-/)
    expect(text).not.toMatch(/\/(?:home|Users|workspace|workspaces|var\/run|tmp)\/[\w.-]+\/[\w.-]/)
    expect(text).not.toMatch(/\brun-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\b/i)
  })

  it('entries contain only allowed fields (no extra sensitive fields)', async () => {
    const ALLOWED_FIELDS = new Set(['runId', 'repo', 'status', 'createdAt', 'updatedAt', 'failureKind', 'providerFailureReason', 'prompt', 'threadId'])
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    const {runs: body} = await res.json() as {runs: Record<string, unknown>[]}
    for (const entry of body) {
      for (const key of Object.keys(entry)) {
        expect(ALLOWED_FIELDS.has(key)).toBe(true)
      }
    }
  })

  it('is reachable without auth when fixture flag is on', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    expect(res.status).toBe(200)
  })

  it('returns 404 when fixture flag is off', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false})
    const res = await authedGet(app, `${FIXTURE_OPERATOR_PREFIX}/runs`)
    expect(res.status).toBe(404)
  })
})

describe('fixture runs index — GET /operator/runs still absent from dashboard', () => {
  it('GET /operator/runs returns 404 (not proxied) even when fixture harness is active', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await authedGet(app, '/operator/runs')
    expect(res.status).toBe(404)
  })

  it('GET /operator/runs returns 404 when fixture harness is off', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false})
    const res = await authedGet(app, '/operator/runs')
    expect(res.status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// NODE_ENV guard — fail closed unless explicitly development or test
// ---------------------------------------------------------------------------

describe('fixture NODE_ENV guard — fail closed unless development or test', () => {
  const ORIGINAL_NODE_ENV = process.env.NODE_ENV

  afterEach(() => {
    if (ORIGINAL_NODE_ENV === undefined) {
      delete process.env.NODE_ENV
    } else {
      process.env.NODE_ENV = ORIGINAL_NODE_ENV
    }
  })

  it('throws when NODE_ENV is undefined (not explicitly development or test)', async () => {
    delete process.env.NODE_ENV
    await expect(
      buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'}),
    ).rejects.toThrow()
  })

  it('throws when NODE_ENV=staging (not explicitly development or test)', async () => {
    process.env.NODE_ENV = 'staging'
    await expect(
      buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'}),
    ).rejects.toThrow()
  })

  it('throws when NODE_ENV=production', async () => {
    process.env.NODE_ENV = 'production'
    await expect(
      buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'}),
    ).rejects.toThrow()
  })

  it('does NOT throw when NODE_ENV=development', async () => {
    process.env.NODE_ENV = 'development'
    await expect(
      buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'}),
    ).resolves.toBeDefined()
  })

  it('does NOT throw when NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'test'
    await expect(
      buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'}),
    ).resolves.toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// Session ownership — stream/approvals/decision require matching fixtureSessionId
// ---------------------------------------------------------------------------

describe('fixture session ownership — stream requires matching fixtureSessionId', () => {
  it('GET /runs/:runId/stream without fixtureSessionId returns 400 or 404', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-ownership-stream-001',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    // No fixtureSessionId in request — must be rejected
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream`)
    expect([400, 404]).toContain(res.status)
  })

  it('GET /runs/:runId/stream with wrong fixtureSessionId returns 400 or 404 (non-echoing)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-ownership-stream-002',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    // Wrong session — must be rejected without echoing the wrong session ID
    const wrongSession = 'fixture-session-WRONG-9999'
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${wrongSession}`)
    expect([400, 404]).toContain(res.status)
    expect(await res.text()).not.toContain(wrongSession)
  })

  it('GET /runs/:runId/stream with correct fixtureSessionId returns 200', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-ownership-stream-003',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
    expect(res.status).toBe(200)
  })
})

describe('fixture session ownership — approvals requires matching fixtureSessionId', () => {
  it('GET /runs/:runId/approvals without fixtureSessionId returns 400 or 404', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-ownership-approvals-001',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/approvals`)
    expect([400, 404]).toContain(res.status)
  })

  it('GET /runs/:runId/approvals with wrong fixtureSessionId returns 400 or 404 (non-echoing)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-ownership-approvals-002',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const wrongSession = 'fixture-session-WRONG-8888'
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/approvals?fixtureSessionId=${wrongSession}`)
    expect([400, 404]).toContain(res.status)
    expect(await res.text()).not.toContain(wrongSession)
  })

  it('GET /runs/:runId/approvals with correct fixtureSessionId returns 200', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-ownership-approvals-003',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/approvals?fixtureSessionId=${fixtureSessionId}`)
    expect(res.status).toBe(200)
    const body = await res.json() as {approvals: unknown[]}
    expect(Array.isArray(body.approvals)).toBe(true)
  })
})

describe('fixture session ownership — decision requires matching fixtureSessionId', () => {
  it('POST /runs/:runId/approvals/:reqId/decision without fixtureSessionId returns 400 or 404', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-ownership-decision-001',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const res = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/approvals/req-fixture-harness-001/decision`,
      {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({decision: 'once'})},
    )
    expect([400, 404]).toContain(res.status)
  })

  it('POST /runs/:runId/approvals/:reqId/decision with wrong fixtureSessionId returns 400 or 404 (non-echoing)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-ownership-decision-002',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const wrongSession = 'fixture-session-WRONG-7777'
    const res = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/approvals/req-fixture-harness-001/decision?fixtureSessionId=${wrongSession}`,
      {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({decision: 'once'})},
    )
    expect([400, 404]).toContain(res.status)
    expect(await res.text()).not.toContain(wrongSession)
  })

  it('POST /runs/:runId/approvals/:reqId/decision with correct fixtureSessionId returns 200 (happy path)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-ownership-decision-003',
        fixtureSessionId,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}

    const res = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/approvals/req-fixture-harness-001/decision?fixtureSessionId=${fixtureSessionId}`,
      {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({decision: 'once'})},
    )
    expect(res.status).toBe(200)
    const body = await res.json() as {state: string}
    expect(body.state).toBe('claimed')
  })
})

// ---------------------------------------------------------------------------
// POST /runs/:runId/cancel — cancel route
// ---------------------------------------------------------------------------

async function launchIndexedCancelSession(app: Awaited<ReturnType<typeof buildFixtureTestApp>>): Promise<string> {
  const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
  const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}
  // Seed the indexed runs (mirrors GET /runs).
  await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
  return fixtureSessionId
}

describe('fixture cancel — POST /runs/:runId/cancel', () => {
  it('happy path: succeeded indexed run → 200 flat {ok,runId,phase:COMPLETED}', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await launchIndexedCancelSession(app)
    const runId = 'run-fixture-index-succeeded-003'

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/cancel`, {
      method: 'POST',
      headers: {
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf-placeholder',
        'idempotency-key': 'fixture-cancel-key-001',
      },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expect(body).toEqual({ok: true, runId, phase: 'COMPLETED'})
  })

  it('happy path: failed indexed run → phase:FAILED', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await launchIndexedCancelSession(app)
    const runId = 'run-fixture-index-failed-004'

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/cancel`, {
      method: 'POST',
      headers: {
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf-placeholder',
        'idempotency-key': 'fixture-cancel-key-002',
      },
    })
    expect(res.status).toBe(200)
    const body = await res.json() as {phase: string}
    expect(body.phase).toBe('FAILED')
  })

  it('happy path: running indexed run → phase:CANCELLED', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await launchIndexedCancelSession(app)
    const runId = 'run-fixture-index-running-002'

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/cancel`, {
      method: 'POST',
      headers: {
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf-placeholder',
        'idempotency-key': 'fixture-cancel-key-003',
      },
    })
    expect(res.status).toBe(200)
    const body = await res.json() as {phase: string}
    expect(body.phase).toBe('CANCELLED')
  })

  it('idempotency replay: same session+key returns the same cached body', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await launchIndexedCancelSession(app)
    const runId = 'run-fixture-index-succeeded-003'
    const headers = {
      'x-fixture-session-id': fixtureSessionId,
      'x-csrf-token': 'fixture-csrf-placeholder',
      'idempotency-key': 'fixture-cancel-key-replay-001',
    }

    const first = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/cancel`, {method: 'POST', headers})
    const firstBody = await first.json()

    const second = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/cancel`, {method: 'POST', headers})
    const secondBody = await second.json()

    expect(second.status).toBe(200)
    expect(secondBody).toEqual(firstBody)
  })

  it('missing csrf → 400 {error:missing-csrf}', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await launchIndexedCancelSession(app)
    const runId = 'run-fixture-index-succeeded-003'

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/cancel`, {
      method: 'POST',
      headers: {
        'x-fixture-session-id': fixtureSessionId,
        'idempotency-key': 'fixture-cancel-key-004',
      },
    })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body).toEqual({error: 'missing-csrf'})
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('missing idempotency-key → 400 {error:missing-idempotency-key}', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await launchIndexedCancelSession(app)
    const runId = 'run-fixture-index-succeeded-003'

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/cancel`, {
      method: 'POST',
      headers: {
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf-placeholder',
      },
    })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body).toEqual({error: 'missing-idempotency-key'})
  })

  it('unknown/unauthorized run → 404 {error:not-found}', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await launchIndexedCancelSession(app)

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/run-fixture-nonexistent-999/cancel`, {
      method: 'POST',
      headers: {
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf-placeholder',
        'idempotency-key': 'fixture-cancel-key-005',
      },
    })
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body).toEqual({error: 'not-found'})
  })

  it('forced-503 sentinel: idempotency-key "force-503" → 503 {error:unavailable}', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await launchIndexedCancelSession(app)
    const runId = 'run-fixture-index-succeeded-003'

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/cancel`, {
      method: 'POST',
      headers: {
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf-placeholder',
        'idempotency-key': 'force-503',
      },
    })
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body).toEqual({error: 'unavailable'})
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('browser-reachable retry fixture run: cancel → 503, second cancel also 503 (not cached)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await launchIndexedCancelSession(app)
    const runId = 'run-fixture-index-cancel-retry-008'

    const first = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/cancel`, {
      method: 'POST',
      headers: {
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf-placeholder',
        'idempotency-key': 'fixture-cancel-retry-key-001',
      },
    })
    expect(first.status).toBe(503)
    expect(await first.json()).toEqual({error: 'unavailable'})
    expect(first.headers.get('cache-control')).toBe('no-store')

    const second = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/cancel`, {
      method: 'POST',
      headers: {
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf-placeholder',
        'idempotency-key': 'fixture-cancel-retry-key-001',
      },
    })
    expect(second.status).toBe(503)
    expect(await second.json()).toEqual({error: 'unavailable'})
  })

  it('browser-reachable unavailable fixture run: cancel → 404 {error:not-found}', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await launchIndexedCancelSession(app)
    const runId = 'run-fixture-index-cancel-unavailable-009'

    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/cancel`, {
      method: 'POST',
      headers: {
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf-placeholder',
        'idempotency-key': 'fixture-cancel-unavailable-key-001',
      },
    })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({error: 'not-found'})
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('production mode returns 404 for POST /runs/:runId/cancel', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false})
    const res = await authedPost(
      app,
      `${FIXTURE_OPERATOR_PREFIX}/runs/run-fixture-index-succeeded-003/cancel`,
      {},
    )
    expect(res.status).toBe(404)
  })

  it('GET /runs includes the two browser-reachable cancel-fault fixture runs', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await launchIndexedCancelSession(app)

    const runsRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
    const {runs} = await runsRes.json() as {runs: {runId: string; status: string}[]}
    const runIds = runs.map(r => r.runId)

    expect(runIds).toContain('run-fixture-index-cancel-retry-008')
    expect(runIds).toContain('run-fixture-index-cancel-unavailable-009')

    const retryRun = runs.find(r => r.runId === 'run-fixture-index-cancel-retry-008')
    const unavailableRun = runs.find(r => r.runId === 'run-fixture-index-cancel-unavailable-009')
    expect(retryRun?.status).toBe('running')
    expect(unavailableRun?.status).toBe('running')
  })
})

// ---------------------------------------------------------------------------
// Cheap hardening: malformed JSON and non-object JSON for POST /runs
// ---------------------------------------------------------------------------

describe('fixture launch — malformed and non-object JSON body', () => {
  it('POST /runs with malformed JSON body returns 400', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: '{not valid json',
    })
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(body).not.toContain('not valid json')
  })

  it('POST /runs with JSON null body returns 400', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: 'null',
    })
    expect(res.status).toBe(400)
  })

  it('POST /runs with JSON array body returns 400', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: '["scenario","success"]',
    })
    expect(res.status).toBe(400)
  })

  it('POST /runs with JSON string body returns 400', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: '"just a string"',
    })
    expect(res.status).toBe(400)
  })

  it('POST /runs with JSON number body returns 400', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: '42',
    })
    expect(res.status).toBe(400)
  })
})

// ---------------------------------------------------------------------------
// Cheap hardening: root GET / manifest
// ---------------------------------------------------------------------------

describe('fixture harness — GET / manifest', () => {
  it('GET /__fixture/operator returns 200 with fixtureMode:true', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}`)
    expect(res.status).toBe(200)
    const body = await res.json() as {fixtureMode: boolean}
    expect(body.fixtureMode).toBe(true)
  })

  it('GET /__fixture/operator returns prefix field', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}`)
    expect(res.status).toBe(200)
    const body = await res.json() as {prefix: string}
    expect(body.prefix).toBe(FIXTURE_OPERATOR_PREFIX)
  })

  it('GET /__fixture/operator returns scenarios array', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}`)
    expect(res.status).toBe(200)
    const body = await res.json() as {scenarios: string[]}
    expect(Array.isArray(body.scenarios)).toBe(true)
    expect(body.scenarios.length).toBeGreaterThan(0)
  })

  it('GET /__fixture/operator manifest contains no secrets (no token, no cookie, no key)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}`)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toMatch(/Bearer\s+\w/i)
    expect(text).not.toMatch(/__Host-/)
    expect(text).not.toMatch(/ghp_|gho_|ghs_/)
  })

  it('GET /__fixture/operator is absent when fixture flag is off', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false})
    const res = await authedGet(app, `${FIXTURE_OPERATOR_PREFIX}`)
    expect(res.status).toBe(404)
  })
})

describe('fixture runs index — indexed run stream binding', () => {
  it('GET /runs with fixtureSessionId binds indexed run IDs to that session', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const runsRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
    expect(runsRes.status).toBe(200)
    const {runs} = await runsRes.json() as {runs: {runId: string}[]}
    expect(runs.length).toBeGreaterThan(0)

    const firstRun = runs[0] ?? {runId: ''}
    const streamRes = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${firstRun.runId}/stream?fixtureSessionId=${fixtureSessionId}`,
    )
    expect(streamRes.status).toBe(200)
    expect(streamRes.headers.get('content-type') ?? '').toMatch(/text\/event-stream/)
  })

  it('indexed run stream returns SSE bytes with event: and data: lines', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const runsRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
    const {runs} = await runsRes.json() as {runs: {runId: string}[]}
    const firstRun = runs[0] ?? {runId: ''}

    const streamRes = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${firstRun.runId}/stream?fixtureSessionId=${fixtureSessionId}`,
    )
    expect(streamRes.status).toBe(200)
    const body = await streamRes.text()
    expect(body).toContain('event:')
    expect(body).toContain('data:')
  })

  it('indexed run stream without fixtureSessionId returns 404 (not bound)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const runsRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    const {runs} = await runsRes.json() as {runs: {runId: string}[]}
    const firstRun = runs[0] ?? {runId: ''}

    const streamRes = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${firstRun.runId}/stream`,
    )
    expect(streamRes.status).toBe(404)
  })

  it('indexed run stream with wrong fixtureSessionId returns 400 (session mismatch)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const runsRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
    const {runs} = await runsRes.json() as {runs: {runId: string}[]}
    const firstRun = runs[0] ?? {runId: ''}

    const wrongSession = 'fixture-session-WRONG-6666'
    const streamRes = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${firstRun.runId}/stream?fixtureSessionId=${wrongSession}`,
    )
    expect([400, 404]).toContain(streamRes.status)
  })

  it('GET /runs without fixtureSessionId still returns the run list (no binding)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)
    expect(res.status).toBe(200)
    const {runs: body} = await res.json() as {runs: unknown[]}
    expect(body.length).toBeGreaterThan(0)
  })

  it('indexed runs are streamable by any minted session', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const s1Res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId: sid1} = await s1Res.json() as {fixtureSessionId: string}

    const s2Res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId: sid2} = await s2Res.json() as {fixtureSessionId: string}

    const runsRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${sid1}`)
    const {runs} = await runsRes.json() as {runs: {runId: string}[]}
    const firstRun = runs[0] ?? {runId: ''}

    const ok1 = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${firstRun.runId}/stream?fixtureSessionId=${sid1}`,
    )
    expect(ok1.status).toBe(200)

    const ok2 = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${firstRun.runId}/stream?fixtureSessionId=${sid2}`,
    )
    expect(ok2.status).toBe(200)
  })

  it('queued/running/succeeded indexed runs use success scenario; failed/cancelled use terminal_failure', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const runsRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
    const {runs} = await runsRes.json() as {runs: {runId: string; status: string}[]}

    const successRun = runs.find(r => ['queued', 'running', 'succeeded'].includes(r.status))
    expect(successRun).toBeDefined()
    if (successRun) {
      const streamRes = await app.request(
        `${FIXTURE_OPERATOR_PREFIX}/runs/${successRun.runId}/stream?fixtureSessionId=${fixtureSessionId}`,
      )
      expect(streamRes.status).toBe(200)
      const text = await streamRes.text()
      expect(text).toContain('succeeded')
    }

    const failRun = runs.find(r => ['failed', 'cancelled'].includes(r.status))
    expect(failRun).toBeDefined()
    if (failRun) {
      const streamRes = await app.request(
        `${FIXTURE_OPERATOR_PREFIX}/runs/${failRun.runId}/stream?fixtureSessionId=${fixtureSessionId}`,
      )
      expect(streamRes.status).toBe(200)
      const text = await streamRes.text()
      expect(text).toContain('failed')
    }
  })

  it('two sessions that each fetch /runs can both stream the same indexed run with their own fixtureSessionId', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const s1Res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId: sid1} = await s1Res.json() as {fixtureSessionId: string}

    const s2Res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId: sid2} = await s2Res.json() as {fixtureSessionId: string}

    expect(sid1).not.toBe(sid2)

    const runs1Res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${sid1}`)
    expect(runs1Res.status).toBe(200)
    const {runs: runs1} = await runs1Res.json() as {runs: {runId: string}[]}
    const indexedRunId = (runs1[0] ?? {runId: ''}).runId
    expect(indexedRunId).toMatch(/^run-fixture-index-/)

    const runs2Res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${sid2}`)
    expect(runs2Res.status).toBe(200)

    const stream1 = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${indexedRunId}/stream?fixtureSessionId=${sid1}`,
    )
    expect(stream1.status).toBe(200)
    expect(stream1.headers.get('content-type') ?? '').toMatch(/text\/event-stream/)

    const stream2 = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${indexedRunId}/stream?fixtureSessionId=${sid2}`,
    )
    expect(stream2.status).toBe(200)
    expect(stream2.headers.get('content-type') ?? '').toMatch(/text\/event-stream/)
  })

  it('an unminted fixture-session-prefixed ID cannot stream an indexed run', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}

    const runsRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
    const {runs} = await runsRes.json() as {runs: {runId: string}[]}
    const indexedRunId = (runs[0] ?? {runId: ''}).runId

    const unmintedSession = 'fixture-session-not-minted'
    const streamRes = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${indexedRunId}/stream?fixtureSessionId=${unmintedSession}`,
    )
    expect([400, 404]).toContain(streamRes.status)
    expect(await streamRes.text()).not.toContain(unmintedSession)
  })

  it('a launched run from session A cannot be streamed from session B (launched runs stay session-bound)', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})

    const s1Res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId: sid1} = await s1Res.json() as {fixtureSessionId: string}

    const s2Res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId: sid2} = await s2Res.json() as {fixtureSessionId: string}

    const launchRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        scenario: FIXTURE_SCENARIO_NAMES.success,
        idempotencyKey: 'fixture-idem-key-cross-session-stream-001',
        fixtureSessionId: sid1,
        csrfToken: 'fixture-csrf-placeholder',
        repo: 'fixture-org/fixture-repo',
        prompt: '[Fixture prompt]',
      }),
    })
    expect(launchRes.status).toBe(200)
    const {runId} = await launchRes.json() as {runId: string}
    expect(runId).toMatch(/^run-fixture-harness-/)

    const ok = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${sid1}`,
    )
    expect(ok.status).toBe(200)

    const denied = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${sid2}`,
    )
    expect([400, 404]).toContain(denied.status)
  })
})

// ---------------------------------------------------------------------------
// Push notification fixture routes
// ---------------------------------------------------------------------------

const PUSH_SUBSCRIPTION_BODY = {
  endpoint: 'endpoint-fixture-push-001',
  keys: {p256dh: 'fixture-p256dh-key', auth: 'fixture-auth-key'},
}

async function mintFixtureSessionId(app: Awaited<ReturnType<typeof buildFixtureTestApp>>): Promise<string> {
  const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
  const {fixtureSessionId} = await res.json() as {fixtureSessionId: string}
  return fixtureSessionId
}

describe('fixture push routes — vapid-key', () => {
  it('GET /push/vapid-key returns exactly {publicKey, keyVersion} with no-store', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/push/vapid-key`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json() as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['keyVersion', 'publicKey'])
    expect(typeof body.publicKey).toBe('string')
    expect(typeof body.keyVersion).toBe('string')
  })
})

describe('fixture push routes — subscribe', () => {
  it('POST /push/subscriptions requires a valid fixture session', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/push/subscriptions`, {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-csrf-token': 'fixture-csrf', 'idempotency-key': 'key-001'},
      body: JSON.stringify(PUSH_SUBSCRIPTION_BODY),
    })
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(body).not.toContain(PUSH_SUBSCRIPTION_BODY.endpoint)
  })

  it('POST /push/subscriptions requires a CSRF header', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await mintFixtureSessionId(app)
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/push/subscriptions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fixture-session-id': fixtureSessionId,
        'idempotency-key': 'key-002',
      },
      body: JSON.stringify(PUSH_SUBSCRIPTION_BODY),
    })
    expect(res.status).toBe(400)
  })

  it('POST /push/subscriptions rejects a wrong-shape body', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await mintFixtureSessionId(app)
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/push/subscriptions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf',
        'idempotency-key': 'key-003',
      },
      body: JSON.stringify({endpoint: 'endpoint-fixture-002'}), // missing keys
    })
    expect(res.status).toBe(400)
    const body = await res.json() as {error: string}
    expect(body.error).toBe('invalid-request')
  })

  it('POST /push/subscriptions is idempotent per session+idempotencyKey', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await mintFixtureSessionId(app)
    const headers = {
      'content-type': 'application/json',
      'x-fixture-session-id': fixtureSessionId,
      'x-csrf-token': 'fixture-csrf',
      'idempotency-key': 'key-idem-004',
    }
    const r1 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/push/subscriptions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(PUSH_SUBSCRIPTION_BODY),
    })
    expect(r1.status).toBe(200)
    const r2 = await app.request(`${FIXTURE_OPERATOR_PREFIX}/push/subscriptions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(PUSH_SUBSCRIPTION_BODY),
    })
    expect(r2.status).toBe(200)
    const b1 = await r1.json()
    const b2 = await r2.json()
    expect(b1).toEqual(b2)
  })
})

describe('fixture push routes — subscriptions metadata + unsubscribe', () => {
  it('GET /push/subscriptions returns an empty list when the session has no record', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await mintFixtureSessionId(app)
    const res = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/push/subscriptions?fixtureSessionId=${fixtureSessionId}`,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.json()
    expect(body).toEqual({subscriptions: []})
  })

  it('GET /push/subscriptions returns safe metadata after subscribe, never raw endpoint/keys', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await mintFixtureSessionId(app)
    await app.request(`${FIXTURE_OPERATOR_PREFIX}/push/subscriptions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf',
        'idempotency-key': 'key-meta-005',
      },
      body: JSON.stringify(PUSH_SUBSCRIPTION_BODY),
    })

    const res = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/push/subscriptions?fixtureSessionId=${fixtureSessionId}`,
    )
    expect(res.status).toBe(200)
    const body = await res.json() as {subscriptions: Record<string, unknown>[]}
    expect(body.subscriptions).toHaveLength(1)
    const [record] = body.subscriptions
    expect(record?.active).toBe(true)
    expect(record?.endpointHash).toBe(createHash('sha256').update(PUSH_SUBSCRIPTION_BODY.endpoint).digest('hex'))
    expect(typeof record?.createdAt).toBe('number')
    expect(typeof record?.updatedAt).toBe('number')
    expect(typeof record?.keyVersion).toBe('string')
    expect(record?.endpoint).toBeUndefined()
    expect(record?.keys).toBeUndefined()
    expect(record?.p256dh).toBeUndefined()
    expect(record?.auth).toBeUndefined()
    const rawText = JSON.stringify(body)
    expect(rawText).not.toContain(PUSH_SUBSCRIPTION_BODY.endpoint)
    expect(rawText).not.toContain(PUSH_SUBSCRIPTION_BODY.keys.p256dh)
    expect(rawText).not.toContain(PUSH_SUBSCRIPTION_BODY.keys.auth)
  })

  it('POST /push/subscriptions/unsubscribe marks the record inactive', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const fixtureSessionId = await mintFixtureSessionId(app)
    await app.request(`${FIXTURE_OPERATOR_PREFIX}/push/subscriptions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf',
        'idempotency-key': 'key-unsub-006',
      },
      body: JSON.stringify(PUSH_SUBSCRIPTION_BODY),
    })

    const unsubRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/push/subscriptions/unsubscribe`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fixture-session-id': fixtureSessionId,
        'x-csrf-token': 'fixture-csrf',
      },
      body: JSON.stringify({endpoint: PUSH_SUBSCRIPTION_BODY.endpoint}),
    })
    expect(unsubRes.status).toBe(200)

    const metaRes = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/push/subscriptions?fixtureSessionId=${fixtureSessionId}`,
    )
    const body = await metaRes.json() as {subscriptions: Record<string, unknown>[]}
    expect(body.subscriptions).toHaveLength(1)
    expect(body.subscriptions[0]?.active).toBe(false)
    expect(body.subscriptions[0]?.inactiveReason).toBe('unsubscribed')
  })

  it('POST /push/subscriptions/unsubscribe requires a valid fixture session', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/push/subscriptions/unsubscribe`, {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-csrf-token': 'fixture-csrf'},
      body: JSON.stringify({endpoint: PUSH_SUBSCRIPTION_BODY.endpoint}),
    })
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(body).not.toContain(PUSH_SUBSCRIPTION_BODY.endpoint)
  })
})

describe('fixture push routes — production guard (each route 404s when any single guard fails)', () => {
  const pushRoutes: {path: string; method: 'GET' | 'POST'}[] = [
    {path: '/push/vapid-key', method: 'GET'},
    {path: '/push/subscriptions', method: 'POST'},
    {path: '/push/subscriptions', method: 'GET'},
    {path: '/push/subscriptions/unsubscribe', method: 'POST'},
  ]

  for (const {path, method} of pushRoutes) {
    it(`${method} ${path} returns 404 when fixture flag is off`, async () => {
      const app = await buildFixtureTestApp({fixtureHarnessEnabled: false, bindHost: '127.0.0.1'})
      const res = await authedGet(app, `${FIXTURE_OPERATOR_PREFIX}${path}`)
      if (method === 'GET') {
        expect(res.status).toBe(404)
      } else {
        const postRes = await authedPost(app, `${FIXTURE_OPERATOR_PREFIX}${path}`, {})
        expect(postRes.status).toBe(404)
      }
    })

    it(`${method} ${path} returns 404/deny when bind host is non-loopback`, async () => {
      await expect(
        buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '0.0.0.0'}),
      ).rejects.toThrow(/fixture.*loopback|loopback.*fixture/i)
    })
  }
})

// ---------------------------------------------------------------------------
// Checkout provenance / preparation scenarios
// ---------------------------------------------------------------------------

type CheckoutScenarioKey = Extract<keyof typeof FIXTURE_SCENARIO_NAMES, `checkout_${string}` | 'workspace_unavailable'>

const CHECKOUT_SCENARIO_KEYS = Object.keys(FIXTURE_SCENARIO_NAMES).filter(
  (key): key is CheckoutScenarioKey => key.startsWith('checkout_') || key === 'workspace_unavailable',
)

interface ScenarioExpectation {
  /** The run reached EXECUTING: provenance on the running and terminal frames. */
  readonly provenance: boolean
  /** The terminal FAILED frame carries a valid preparation. */
  readonly preparation: boolean
  readonly failureKind?: string
}

function expectationFor(key: CheckoutScenarioKey): ScenarioExpectation {
  if (key.startsWith('checkout_provenance_')) return {provenance: true, preparation: false}
  if (key === 'workspace_unavailable') return {provenance: false, preparation: false, failureKind: 'workspace-unavailable'}
  // The malformed field must degrade to absent on both parsers.
  if (key === 'checkout_malformed_preparation') return {provenance: false, preparation: false, failureKind: 'checkout-substituted'}
  if (key === 'checkout_refused_substituted') return {provenance: false, preparation: true, failureKind: 'checkout-substituted'}
  return {provenance: false, preparation: true}
}

interface StatusView {
  readonly phase: string
  readonly status: string
  readonly failureKind: string | undefined
  readonly hasProvenance: boolean
  readonly hasPreparation: boolean
}

function viewOf(data: {phase: string; status: string; failureKind?: string}): StatusView & Record<string, unknown> {
  const record = data as Record<string, unknown>
  return {
    phase: data.phase,
    status: data.status,
    failureKind: data.failureKind,
    hasProvenance: 'checkoutProvenance' in record,
    hasPreparation: 'checkoutPreparation' in record,
  }
}

function serverStatusViews(sse: string): StatusView[] {
  const views: StatusView[] = []
  for (const result of serverParseSseChunk(sse)) {
    if (result.success && result.frame.type === 'status') views.push(viewOf(result.frame.data))
  }
  return views
}

function browserStatusViews(sse: string): StatusView[] {
  const views: StatusView[] = []
  for (const record of sse.split('\n\n')) {
    if (record.trim() === '') continue
    const result = browserParseSseFrame(record)
    if (result !== null && result.success && result.frame.type === 'status') views.push(viewOf(result.frame.data))
  }
  return views
}

function browserTerminalStatus(sse: string) {
  let terminal
  for (const record of sse.split('\n\n')) {
    if (record.trim() === '') continue
    const result = browserParseSseFrame(record)
    if (result !== null && result.success && result.frame.type === 'status') terminal = result.frame.data
  }
  return terminal
}

describe('checkout fixture scenarios — registry and manifest', () => {
  it('registers every checkout scenario and lists it in the manifest', async () => {
    expect(CHECKOUT_SCENARIO_KEYS).toHaveLength(24)
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const body = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}`)).json() as {scenarios: string[]}
    for (const key of CHECKOUT_SCENARIO_KEYS) {
      expect(body.scenarios).toContain(FIXTURE_SCENARIO_NAMES[key])
    }
  })

  it('every scenario launches (valid scenario name) and serializes', async () => {
    for (const key of CHECKOUT_SCENARIO_KEYS) {
      const bytes = serializeScenarioToSse(FIXTURE_SCENARIO_NAMES[key], 'run-fixture-serialize-001')
      expect(bytes.length).toBeGreaterThan(0)
    }
  })
})

describe('checkout fixture scenarios — frames parse under both parsers to the expected presence', () => {
  for (const key of CHECKOUT_SCENARIO_KEYS) {
    it(`${key}: ready reads the pin, and server and browser agree frame by frame`, () => {
      const expected = expectationFor(key)
      const sse = serializeScenarioToSse(FIXTURE_SCENARIO_NAMES[key], 'run-fixture-parity-001')

      // The ready frame carries the server constant and the browser accepts it (no drift).
      const ready = serverParseSseChunk(sse)[0]
      expect(ready?.success && ready.frame.type === 'ready' ? ready.frame.data.contractVersion : undefined).toBe(OPERATOR_CONTRACT_VERSION)
      let state = nextStreamState({connection: 'connecting', runs: {}, retryCount: 0, shouldReconnect: false}, {
        type: 'ready',
        data: {contractVersion: OPERATOR_CONTRACT_VERSION},
      })
      expect(state.connection).toBe('live')

      const server = serverStatusViews(sse)
      const browser = browserStatusViews(sse)
      expect(browser).toEqual(server.map(view => ({...view})))
      expect(server.length).toBeGreaterThanOrEqual(2)

      const terminal = server.at(-1)
      expect(terminal?.status).toBe(expected.provenance ? 'succeeded' : 'failed')
      expect(terminal?.failureKind).toBe(expected.failureKind)

      if (expected.provenance) {
        // Provenance only from EXECUTING on: not on the queued frame, on the running and terminal frames.
        expect(server.map(view => [view.phase, view.hasProvenance])).toEqual([
          ['PENDING', false],
          ['EXECUTING', true],
          ['COMPLETED', true],
        ])
        expect(server.some(view => view.hasPreparation)).toBe(false)
      } else {
        // Never reached EXECUTING: no EXECUTING frame, preparation only on the terminal frame, no provenance.
        expect(server.map(view => view.phase)).toEqual(['PENDING', 'FAILED'])
        expect(server.some(view => view.hasProvenance)).toBe(false)
        expect(server.map(view => view.hasPreparation)).toEqual([false, expected.preparation])
      }

      // The browser reducer terminalizes the run and stores the fields exactly as the parsers saw them.
      for (const record of sse.split('\n\n')) {
        if (record.trim() === '') continue
        const result = browserParseSseFrame(record)
        if (result !== null && result.success && result.frame.type !== 'ready') {
          state = nextStreamState(state, result.frame)
        }
      }
      const entry = state.runs['run-fixture-parity-001']
      expect(entry?.terminal).toBe(true)
      expect(state.connection).toBe('closed')
      expect(entry !== undefined && 'checkoutProvenance' in entry).toBe(expected.provenance)
      expect(entry !== undefined && 'checkoutPreparation' in entry).toBe(expected.preparation)
    })
  }

  it('the output frame always precedes the terminal status frame, empty for runs that never executed', () => {
    for (const key of CHECKOUT_SCENARIO_KEYS) {
      const sse = serializeScenarioToSse(FIXTURE_SCENARIO_NAMES[key], 'run-fixture-order-001')
      const kinds = serverParseSseChunk(sse).flatMap(result => (result.success ? [result.frame.type] : []))
      expect(kinds.at(-1)).toBe('status')
      expect(kinds.lastIndexOf('output')).toBeLessThan(kinds.length - 1)
      expect(kinds.lastIndexOf('output')).toBeGreaterThan(-1)
    }
  })
})

describe('checkout fixture scenarios — the malformed scenario still terminalizes with its label', () => {
  it('both parsers drop the corrupted preparation and keep the failureKind; the card ends failed with "Checkout mismatch"', () => {
    const sse = serializeScenarioToSse(FIXTURE_SCENARIO_NAMES.checkout_malformed_preparation, 'run-fixture-malformed-prep-001')
    // The wire really does carry the corrupted field...
    expect(sse).toContain('"checkoutPreparation"')
    expect(sse).toContain('"changedPaths":["fixture/ok.txt",7]')
    // ...and both parsers accept the frame without it.
    const terminal = browserTerminalStatus(sse)
    expect(terminal?.status).toBe('failed')
    expect(terminal?.failureKind).toBe('checkout-substituted')
    expect('checkoutPreparation' in (terminal ?? {})).toBe(false)

    let state = nextStreamState({connection: 'connecting', runs: {}, retryCount: 0, shouldReconnect: false}, {
      type: 'ready',
      data: {contractVersion: PINNED_CONTRACT_VERSION},
    })
    for (const record of sse.split('\n\n')) {
      const result = record.trim() === '' ? null : browserParseSseFrame(record)
      if (result !== null && result.success && result.frame.type !== 'ready') state = nextStreamState(state, result.frame)
    }
    const entry = state.runs['run-fixture-malformed-prep-001']
    expect(entry?.status).toBe('failed')
    expect(entry?.terminal).toBe(true)
    expect(entry?.reasonLabel).toBe('Checkout mismatch')
    expect(entry !== undefined && 'checkoutPreparation' in entry).toBe(false)
  })
})

function serverTerminalData(sse: string) {
  let data
  for (const result of serverParseSseChunk(sse)) {
    if (result.success && result.frame.type === 'status') data = result.frame.data
  }
  return data
}

function terminalPreparation(key: CheckoutScenarioKey) {
  const sse = serializeScenarioToSse(FIXTURE_SCENARIO_NAMES[key], 'run-fixture-values-001')
  return {server: serverTerminalData(sse)?.checkoutPreparation, browser: browserTerminalStatus(sse)?.checkoutPreparation}
}

describe('checkout fixture scenarios — values and bounds', () => {
  it('checkout_refused_dirty: 14 wire paths become 10 entries plus "4 more", none over 256 characters', () => {
    const {server, browser} = terminalPreparation('checkout_refused_dirty')
    expect(server?.outcome === 'refused' && server.reason === 'dirty' ? server.changedPaths : []).toHaveLength(14)
    expect(browser?.outcome === 'refused' && browser.reason === 'dirty' ? browser.changedPaths.items : []).toHaveLength(10)
    expect(browser?.outcome === 'refused' && browser.reason === 'dirty' ? browser.changedPaths.more : -1).toBe(4)
    for (const entry of browser?.outcome === 'refused' && browser.reason === 'dirty' ? browser.changedPaths.items : []) {
      expect(entry.length).toBeLessThanOrEqual(256)
    }
  })

  it('checkout_refused_obstructed: every obstruction kind appears with its path', () => {
    const {browser} = terminalPreparation('checkout_refused_obstructed')
    const items = browser?.outcome === 'refused' && browser.reason === 'obstructed' ? browser.obstructions.items : []
    expect(items.map(item => item.kind).toSorted()).toEqual([...OBSTRUCTION_KINDS].toSorted())
  })

  it('checkout_refused_bidi_path: the server keeps the raw strings; the browser strips bidi/control characters and drops the bidi-only path', () => {
    const {server, browser} = terminalPreparation('checkout_refused_bidi_path')
    const raw = server?.outcome === 'refused' && server.reason === 'dirty' ? server.changedPaths : []
    expect(raw).toHaveLength(5)
    // eslint-disable-next-line no-control-regex
    const unsafe = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/
    expect(raw.some(path => unsafe.test(path))).toBe(true)

    const items = browser?.outcome === 'refused' && browser.reason === 'dirty' ? browser.changedPaths.items : []
    expect(items).toHaveLength(4)
    expect(items.some(path => unsafe.test(path))).toBe(false)
    expect(items).toContain('fixture/gpj.txt')
  })

  it('failed updates cover each flag line: permanent+possibly, mutated, and transient (none)', () => {
    const flags = (key: CheckoutScenarioKey) => {
      const {browser} = terminalPreparation(key)
      return browser?.outcome === 'failed' ? [browser.permanent, browser.mutationStarted] : undefined
    }
    expect(flags('checkout_update_failed_permanent')).toEqual([true, 'possibly'])
    expect(flags('checkout_update_failed_mutated')).toEqual([false, true])
    expect(flags('checkout_update_failed_transient')).toEqual([false, false])
  })

  it('the scenarios together cover every refusal reason, every remote variant, and both new failure kinds', () => {
    const reasons = new Set<string>()
    const remotes = new Set<string>()
    const failureKinds = new Set<string>()
    for (const key of CHECKOUT_SCENARIO_KEYS) {
      const data = browserTerminalStatus(serializeScenarioToSse(FIXTURE_SCENARIO_NAMES[key], 'run-fixture-coverage-001'))
      if (data?.failureKind !== undefined) failureKinds.add(data.failureKind)
      if (data?.checkoutPreparation?.outcome === 'refused') reasons.add(data.checkoutPreparation.reason)
      const provenance = data?.checkoutProvenance
      if (provenance !== undefined) {
        remotes.add(provenance.remote.kind === 'checked' ? `checked-${provenance.remote.change}` : provenance.remote.kind)
        if (provenance.kind === 'unavailable') remotes.add('unavailable-provenance')
        else if (provenance.worktree.kind === 'dirty') remotes.add('dirty-worktree')
        if (provenance.kind === 'observed' && provenance.operation !== 'none') remotes.add('operation-in-progress')
      }
    }
    expect([...reasons].toSorted()).toEqual([...CHECKOUT_REFUSAL_REASONS].toSorted())
    for (const variant of ['not-checked', 'checked-unchanged', 'checked-fast-forward', 'unavailable-provenance', 'dirty-worktree', 'operation-in-progress']) {
      expect(remotes.has(variant), variant).toBe(true)
    }
    expect(failureKinds.has('workspace-unavailable')).toBe(true)
    expect(failureKinds.has('checkout-substituted')).toBe(true)
  })
})

describe('checkout fixture scenarios — recent-runs rows', () => {
  it('every checkout scenario has a fixture-prefixed row bound to its own stream, with a valid status and failureKind', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
    const {runs} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)).json() as {
      runs: {runId: string; repo: string; status: string; failureKind?: string}[]
    }

    for (const key of CHECKOUT_SCENARIO_KEYS) {
      const runId = `run-fixture-index-${key.replaceAll('_', '-')}`
      const row = runs.find(candidate => candidate.runId === runId)
      expect(row, `${key} row`).toBeDefined()
      expect(row?.repo).toMatch(/fixture/)
      expect(['running', 'failed']).toContain(row?.status)
      if (row?.failureKind !== undefined) expect(isOperatorFailureKind(row.failureKind)).toBe(true)
      expect(row?.failureKind).toBe(expectationFor(key).failureKind)

      const streamRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
      expect(streamRes.status).toBe(200)
      expect(await streamRes.text()).toBe(serializeScenarioToSse(FIXTURE_SCENARIO_NAMES[key], runId))
    }
  })

  it('the original rows keep their order at the top of the list', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const {runs} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)).json() as {runs: {runId: string}[]}
    expect(runs.slice(0, 3).map(run => run.runId)).toEqual([
      'run-fixture-index-queued-001',
      'run-fixture-index-running-002',
      'run-fixture-index-succeeded-003',
    ])
    expect(runs.length).toBeLessThanOrEqual(100)
    expect(new Set(runs.map(run => run.runId)).size).toBe(runs.length)
  })

  it('a launched run can use any checkout scenario (POST /runs accepts every name)', async () => {
    for (const key of CHECKOUT_SCENARIO_KEYS) {
      const {sseText} = await launchAndStream(FIXTURE_SCENARIO_NAMES[key], `fixture-idem-key-checkout-${key}`)
      expect(sseText).toContain('event: ready')
    }
  })
})

describe('checkout fixture scenarios — production artifacts carry no scenario names or fixture values', () => {
  const DISTINCTIVE_VALUES = ['fixture-vendor/alpha', 'fixture.hooksPath', 'fixture-feature/checkout-detail', 'fixture/changed-01.txt']

  it('web/dist, the service worker, and the shipped browser modules contain none of them', async () => {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const files = ['web/dist/sw.js', 'web/dist/index.html', 'public/operator-stream.js', 'public/operator-launch.js', 'public/operator-run-index.js']
    for (const file of await fs.readdir('web/dist/assets')) {
      if (file.endsWith('.js') || file.endsWith('.css')) files.push(path.join('web/dist/assets', file))
    }
    for (const file of files) {
      const src = await fs.readFile(file, 'utf8')
      for (const key of CHECKOUT_SCENARIO_KEYS) {
        expect(src, `${file} must not contain scenario ${key}`).not.toContain(FIXTURE_SCENARIO_NAMES[key])
      }
      for (const value of DISTINCTIVE_VALUES) {
        expect(src, `${file} must not contain ${value}`).not.toContain(value)
      }
    }
  })

  it('the fixture row run IDs never appear in production files', async () => {
    const fs = await import('node:fs/promises')
    const src = await fs.readFile('public/operator-run-index.js', 'utf8')
    expect(src).not.toContain('run-fixture-index-')
  })
})

// ---------------------------------------------------------------------------
// Question and expired-snapshot scenarios
// ---------------------------------------------------------------------------

const QUESTION_SCENARIO_KEYS = FIXTURE_QUESTION_SCENARIO_ROWS.map(row => row.scenario)
const questionRunId = (key: string): string => `run-fixture-index-${key.replaceAll('_', '-')}`

interface WireFrame {
  readonly type: string
  readonly data: Record<string, unknown>
}

function isWireFrame(value: unknown): value is WireFrame {
  return typeof value === 'object' && value !== null &&
    'type' in value && typeof value.type === 'string' &&
    'data' in value && typeof value.data === 'object' && value.data !== null
}

function serverFrames(sse: string): WireFrame[] {
  const frames: WireFrame[] = []
  for (const result of serverParseSseChunk(sse)) {
    expect(result.success, 'server reader accepts every fixture frame').toBe(true)
    if (!result.success) continue
    expect(isWireFrame(result.frame), 'server frame has a type and a data object').toBe(true)
    if (isWireFrame(result.frame)) frames.push(result.frame)
  }
  return frames
}

/** The browser parser's frames, typed as the reducer takes them. */
function browserStreamFrames(sse: string): StreamFrame[] {
  const frames: StreamFrame[] = []
  for (const record of sse.split('\n\n')) {
    if (record.trim() === '') continue
    const result = browserParseSseFrame(record)
    expect(result?.success, 'browser parseSseFrame accepts every fixture frame').toBe(true)
    if (result !== null && result.success) frames.push(result.frame)
  }
  return frames
}

function browserFrames(sse: string): WireFrame[] {
  const frames: WireFrame[] = []
  for (const frame of browserStreamFrames(sse)) {
    expect(isWireFrame(frame), 'browser frame has a type and a data object').toBe(true)
    if (isWireFrame(frame)) frames.push(frame)
  }
  return frames
}

const SINGLE_OPEN_SHAPE = ['ready', 'status', 'output', 'question']
const EXPECTED_FRAME_TYPES: Readonly<Record<string, readonly string[]>> = {
  question_single: SINGLE_OPEN_SHAPE,
  question_multi_shapes: SINGLE_OPEN_SHAPE,
  question_settled_elsewhere: ['ready', 'status', 'output', 'question', 'output', 'question'],
  question_terminal_pending: ['ready', 'status', 'output', 'question', 'output', 'status'],
  question_already_claimed_reopens: SINGLE_OPEN_SHAPE,
  question_failed_to_settle: SINGLE_OPEN_SHAPE,
  question_invalid_answer: SINGLE_OPEN_SHAPE,
  question_masked_404: SINGLE_OPEN_SHAPE,
  question_text_sentinels: SINGLE_OPEN_SHAPE,
  question_no_approval: SINGLE_OPEN_SHAPE,
  expired_completed_terminal_frame: ['ready', 'reset', 'status'],
  expired_completed_silent: ['ready', 'reset'],
  running_after_no_snapshot: ['ready', 'reset', 'status', 'output'],
  waiting_no_output: ['ready', 'status'],
  waiting_queued: ['ready', 'status'],
}

// eslint-disable-next-line no-control-regex
const QUESTION_UNSAFE_CHARS = /[\u0000-\u0008\v\f\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/

describe('question fixture scenarios — registry and manifest', () => {
  it('lists the fifteen scenarios in the manifest, each with a row', async () => {
    expect(QUESTION_SCENARIO_KEYS).toEqual(Object.keys(EXPECTED_FRAME_TYPES))
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const body = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}`)).json() as {scenarios: string[]}
    for (const key of QUESTION_SCENARIO_KEYS) expect(body.scenarios).toContain(key)
    expect(QUESTION_SCENARIO_KEYS.map(questionRunId)).toEqual([
      'run-fixture-index-question-single',
      'run-fixture-index-question-multi-shapes',
      'run-fixture-index-question-settled-elsewhere',
      'run-fixture-index-question-terminal-pending',
      'run-fixture-index-question-already-claimed-reopens',
      'run-fixture-index-question-failed-to-settle',
      'run-fixture-index-question-invalid-answer',
      'run-fixture-index-question-masked-404',
      'run-fixture-index-question-text-sentinels',
      'run-fixture-index-question-no-approval',
      'run-fixture-index-expired-completed-terminal-frame',
      'run-fixture-index-expired-completed-silent',
      'run-fixture-index-running-after-no-snapshot',
      'run-fixture-index-waiting-no-output',
      'run-fixture-index-waiting-queued',
    ])
  })

  it('the scenario select in Operator.tsx lists exactly the manifest\'s question, expired-snapshot, Markdown, provider failure and wait reason scenarios', async () => {
    const fs = await import('node:fs/promises')
    const source = await fs.readFile('web/src/views/Operator.tsx', 'utf8')
    const block = source.slice(source.indexOf('QUESTION_FIXTURE_SCENARIOS'), source.indexOf('interface OperatorProps'))
    const values = [...block.matchAll(/value: '([a-z0-9_]+)'/g)].map(match => match[1])
    expect(values).toEqual([
      ...QUESTION_SCENARIO_KEYS,
      ...FIXTURE_MARKDOWN_SCENARIO_ROWS.map(row => row.scenario),
      ...FIXTURE_PROVIDER_FAILURE_SCENARIO_ROWS.map(row => row.scenario),
      ...FIXTURE_WAIT_REASON_SCENARIO_ROWS.map(row => row.scenario),
    ])
  })
})

describe('question fixture scenarios — frames parse under both readers', () => {
  for (const key of QUESTION_SCENARIO_KEYS) {
    it(`${key}: ready first, then the expected frames, identical under the server reader and parseSseFrame`, () => {
      const runId = questionRunId(key)
      const sse = serializeScenarioToSse(key, runId)
      const server = serverFrames(sse)
      const browser = browserFrames(sse)

      expect(server.map(frame => frame.type)).toEqual(EXPECTED_FRAME_TYPES[key])
      expect(browser).toEqual(server)
      expect(server[0]?.data.contractVersion).toBe(OPERATOR_CONTRACT_VERSION)
      expect(PINNED_CONTRACT_VERSION).toBe(OPERATOR_CONTRACT_VERSION)

      // Every run-scoped frame carries the active run ID.
      for (const frame of server.slice(1)) expect(frame.data.runId).toBe(runId)
    })
  }

  it('status frames stay on the producer\'s wire vocabulary: never waiting_for_question, running while a question is pending', () => {
    for (const key of QUESTION_SCENARIO_KEYS) {
      const frames = serverFrames(serializeScenarioToSse(key, questionRunId(key)))
      const statuses = frames.filter(frame => frame.type === 'status').map(frame => frame.data.status)
      for (const status of statuses) expect(['queued', 'running', 'succeeded', 'failed']).toContain(status)
      const firstQuestion = frames.findIndex(frame => frame.type === 'question')
      if (firstQuestion !== -1) {
        const statusBefore = frames.slice(0, firstQuestion).findLast(frame => frame.type === 'status')
        expect(statusBefore?.data.status).toBe('running')
      }
    }
  })

  it('every request ID is req-fixture- prefixed and an open frame is only ever followed by its own settle', () => {
    for (const key of QUESTION_SCENARIO_KEYS) {
      const questions = serverFrames(serializeScenarioToSse(key, questionRunId(key))).filter(frame => frame.type === 'question')
      for (const frame of questions) expect(String(frame.data.requestID)).toMatch(/^req-fixture-question-/)
    }
  })

  it('question_settled_elsewhere settles the request it opened; question_terminal_pending sends a terminal failed status and no settle frame', () => {
    const settled = serverFrames(serializeScenarioToSse('question_settled_elsewhere', 'run-fixture-settle-001'))
      .filter(frame => frame.type === 'question')
    expect(settled.map(frame => frame.data.settled)).toEqual([false, true])
    expect(settled[1]?.data.requestID).toBe(settled[0]?.data.requestID)

    const pending = serverFrames(serializeScenarioToSse('question_terminal_pending', 'run-fixture-terminal-001'))
    expect(pending.filter(frame => frame.type === 'question').map(frame => frame.data.settled)).toEqual([false])
    expect(pending.at(-1)?.type).toBe('status')
    expect(pending.at(-1)?.data.status).toBe('failed')
  })

  it('the expired-snapshot scenarios send reset no-snapshot right after ready', () => {
    for (const key of ['expired_completed_terminal_frame', 'expired_completed_silent', 'running_after_no_snapshot']) {
      const frames = serverFrames(serializeScenarioToSse(key, questionRunId(key)))
      expect(frames[1]?.type).toBe('reset')
      expect(frames[1]?.data.reason).toBe('no-snapshot')
    }
    const terminal = serverFrames(serializeScenarioToSse('expired_completed_terminal_frame', 'run-fixture-expired-001'))
    expect(terminal.some(frame => frame.type === 'output')).toBe(false)
    expect(terminal.at(-1)?.data.status).toBe('succeeded')
    const running = serverFrames(serializeScenarioToSse('running_after_no_snapshot', 'run-fixture-expired-002'))
    expect(running.at(-2)?.data.status).toBe('running')
    expect(running.at(-1)?.type).toBe('output')
  })
})

describe('question fixture scenarios — coverage', () => {
  const openQuestions = QUESTION_SCENARIO_KEYS.flatMap(key =>
    browserFrames(serializeScenarioToSse(key, questionRunId(key)))
      .filter(frame => frame.type === 'question' && frame.data.settled === false)
      .flatMap(frame => frame.data.questions as {options: unknown[]; multiple: boolean; custom: boolean}[]),
  )

  it('covers every question shape flag and the four shapes the card renders', () => {
    expect(new Set(openQuestions.map(question => question.multiple))).toEqual(new Set([true, false]))
    expect(new Set(openQuestions.map(question => question.custom))).toEqual(new Set([true, false]))
    const hasShape = (test: (question: {options: unknown[]; multiple: boolean; custom: boolean}) => boolean) => openQuestions.some(test)
    expect(hasShape(question => question.options.length > 0 && !question.multiple)).toBe(true)
    expect(hasShape(question => question.options.length > 0 && question.multiple)).toBe(true)
    expect(hasShape(question => question.options.length === 0 && question.custom)).toBe(true)
    expect(hasShape(question => question.options.length === 0 && !question.custom)).toBe(true)
  })

  it('question_multi_shapes carries all four shapes in one request', () => {
    const open = browserFrames(serializeScenarioToSse('question_multi_shapes', 'run-fixture-shapes-001')).find(frame => frame.type === 'question')
    const questions = open?.data.questions as {options: unknown[]; multiple: boolean; custom: boolean}[]
    expect(questions.map(question => [question.options.length > 0, question.multiple, question.custom])).toEqual([
      [true, false, true],
      [true, true, true],
      [false, false, true],
      [false, false, false],
    ])
  })

  it('the scripted outcomes cover every decision state, the masked 404, and unknown-option on question 2', () => {
    const states = new Set<string>()
    const invalid: unknown[] = []
    let masked = false
    for (const key of QUESTION_SCENARIO_KEYS) {
      for (const outcome of fixtureQuestionScript(key)?.decisions ?? []) {
        if (outcome.status === 200) states.add(outcome.body.state)
        else if (outcome.status === 400) invalid.push(outcome.body)
        else masked = true
      }
    }
    states.add('claimed') // the default for a scenario with no script
    expect([...states].toSorted()).toEqual([...QUESTION_DECISION_STATES].toSorted())
    expect(invalid).toEqual([{error: 'bad request', reason: 'unknown-option', questionIndex: 1}])
    expect(masked).toBe(true)
  })

  it('question_text_sentinels carries HTML, a Markdown link and bidi/control characters; both readers strip the controls and keep the rest as text', () => {
    const sse = serializeScenarioToSse('question_text_sentinels', 'run-fixture-sentinel-001')
    const server = serverFrames(sse).find(frame => frame.type === 'question')
    const browser = browserFrames(sse).find(frame => frame.type === 'question')
    const text = (frame: WireFrame | undefined): string => {
      const [question] = frame?.data.questions as {header: string; text: string; options: {label: string; description: string}[]}[]
      return [question?.header, question?.text, ...(question?.options.flatMap(option => [option.label, option.description]) ?? [])].join('\n')
    }

    // The wire is raw...
    const raw = JSON.parse(sse.split('\n\n').find(record => record.includes('event: question'))?.split('data: ')[1] ?? '{}') as {questions: unknown}
    expect(QUESTION_UNSAFE_CHARS.test(JSON.stringify(raw.questions))).toBe(true)
    // ...and both parsers hand back the same stripped text.
    expect(QUESTION_UNSAFE_CHARS.test(text(server))).toBe(false)
    expect(text(browser)).toBe(text(server))
    expect(text(server)).toContain('<b>bold</b>')
    expect(text(server)).toContain('<img src=x onerror=alert(1)>')
    expect(text(server)).toContain('[a link](https://fixture.invalid/phish)')
    expect(text(server)).toContain('second line bell')
  })
})

function reduceQuestionScenario(key: string, summaryStatus: string) {
  const runId = questionRunId(key)
  let state: ReturnType<typeof nextStreamState> = nextStreamState(
    {connection: 'connecting', runs: {}, retryCount: 0, shouldReconnect: false, summaryStatus} as Parameters<typeof nextStreamState>[0],
    {type: 'ready', data: {contractVersion: PINNED_CONTRACT_VERSION}},
  )
  for (const frame of browserStreamFrames(serializeScenarioToSse(key, runId)).slice(1)) {
    state = nextStreamState(state, frame)
  }
  return {state, entry: state.runs[runId] as Record<string, unknown> | undefined}
}

describe('question fixture scenarios — browser reducer reaches the expired-snapshot states', () => {
  it('expired_completed_terminal_frame (row still running): stays live after reset, then the terminal frame closes it as unavailable', () => {
    const {state, entry} = reduceQuestionScenario('expired_completed_terminal_frame', 'running')
    expect(state.retryCount).toBe(0)
    expect(entry?.status).toBe('succeeded')
    expect(entry?.terminal).toBe(true)
    expect(entry?.outputUnavailable).toBe(true)
    expect(state.connection).toBe('closed')
  })

  it('expired_completed_silent (row succeeded): the summary seeds the terminal unavailable state at the reset', () => {
    const {state, entry} = reduceQuestionScenario('expired_completed_silent', 'succeeded')
    expect(entry?.status).toBe('succeeded')
    expect(entry?.terminal).toBe(true)
    expect(entry?.outputUnavailable).toBe(true)
    expect(state.connection).toBe('closed')
  })

  it('running_after_no_snapshot (row running): stays live with no retry, takes the running status, and output clears the unavailable mark', () => {
    const {state, entry} = reduceQuestionScenario('running_after_no_snapshot', 'running')
    expect(state.connection).toBe('live')
    expect(state.retryCount).toBe(0)
    expect(entry?.status).toBe('running')
    expect(entry?.terminal).not.toBe(true)
    expect(entry?.outputUnavailable).not.toBe(true)
  })
})

async function questionHarness() {
  const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
  const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
  // Seed the indexed runs (mirrors GET /runs).
  const runsRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
  const {runs} = await runsRes.json() as {runs: {runId: string; status: string; repo: string}[]}
  const url = (key: string, suffix = ''): string =>
    `${FIXTURE_OPERATOR_PREFIX}/runs/${questionRunId(key)}/${suffix}?fixtureSessionId=${fixtureSessionId}`
  return {
    app,
    fixtureSessionId,
    runs,
    list: async (key: string) => {
      const res = await app.request(url(key, 'questions'))
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      return (await res.json() as {requests: {requestID: string; questions: unknown[]}[]}).requests
    },
    decide: async (key: string, requestId: string, body: unknown = {decision: 'skip'}) =>
      app.request(url(key, `questions/${requestId}/decision`), {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify(body),
      }),
    openStream: async (key: string) => app.request(url(key, 'stream')),
  }
}

async function firstChunkThenOpen(res: Response): Promise<{text: string; endedAfterBytes: boolean}> {
  if (res.body === null) throw new Error('expected a streaming body')
  const reader = res.body.getReader()
  const first = await reader.read()
  const text = new TextDecoder().decode(first.value as Uint8Array)
  const next = await Promise.race([
    reader.read().then(result => (result.done ? 'done' : 'data')),
    new Promise<string>(resolve => setTimeout(() => { resolve('open') }, 50)),
  ])
  await reader.cancel()
  return {text, endedAfterBytes: next === 'done'}
}

function rawOpenRequests(sse: string): {requestID: string; questions: unknown}[] {
  return sse.split('\n\n').filter(record => record.includes('event: question')).flatMap(record => {
    const data = JSON.parse(record.split('data: ')[1] ?? '{}') as {requestID: string; questions?: unknown; settled: boolean}
    return data.settled ? [] : [{requestID: data.requestID, questions: data.questions}]
  })
}

describe('question fixture routes — recent-runs rows and streams', () => {
  it('every scenario has a fixture-prefixed row with its summary status, and its stream serves the scenario bytes', async () => {
    const {runs, openStream} = await questionHarness()
    // The gateway overlays waiting_for_question on a running run with an open request, so every scenario whose
    // stream ends with a request still open reports it; the ones that settle or end first stay running.
    const expectedSummary: Record<string, string> = {
      question_single: 'waiting_for_question',
      question_multi_shapes: 'waiting_for_question',
      question_already_claimed_reopens: 'waiting_for_question',
      question_failed_to_settle: 'waiting_for_question',
      question_invalid_answer: 'waiting_for_question',
      question_masked_404: 'waiting_for_question',
      question_text_sentinels: 'waiting_for_question',
      question_no_approval: 'waiting_for_question',
      expired_completed_silent: 'succeeded',
      waiting_queued: 'queued',
    }
    for (const key of QUESTION_SCENARIO_KEYS) {
      const row = runs.find(candidate => candidate.runId === questionRunId(key))
      expect(row, `${key} row`).toBeDefined()
      expect(row?.repo).toMatch(/fixture/)
      expect(row?.status, key).toBe(expectedSummary[key] ?? 'running')

      const res = await openStream(key)
      expect(res.status).toBe(200)
      const expectedBytes = serializeScenarioToSse(key, questionRunId(key))
      if (isHeldOpenScenario(key)) {
        const {text, endedAfterBytes} = await firstChunkThenOpen(res)
        expect(text).toBe(expectedBytes)
        expect(endedAfterBytes, `${key} stays open`).toBe(false)
      } else {
        expect(await res.text()).toBe(expectedBytes)
      }
    }
  })

  it('only the two scenarios that end with a terminal status frame close; every other question scenario holds its stream open', () => {
    expect(QUESTION_SCENARIO_KEYS.filter(key => !isHeldOpenScenario(key))).toEqual([
      'question_terminal_pending',
      'expired_completed_terminal_frame',
    ])
    expect(isHeldOpenScenario('success')).toBe(false)
    expect(isHeldOpenScenario('approval_flow')).toBe(false)
  })

  it('a launched run can use a question scenario and is served its own bytes', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
    const launch = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({scenario: 'question_single', idempotencyKey: 'fixture-idem-key-question-launch-001', fixtureSessionId, csrfToken: 'fixture-csrf-placeholder', repo: 'fixture-org/fixture-repo', prompt: '[Fixture prompt]'}),
    })
    const {runId} = await launch.json() as {runId: string}
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
    const {text} = await firstChunkThenOpen(res)
    expect(text).toBe(serializeScenarioToSse('question_single', runId))
    const listRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/questions?fixtureSessionId=${fixtureSessionId}`)
    expect((await listRes.json() as {requests: unknown[]}).requests).toHaveLength(1)
  })
})

describe('question fixture routes — scripted list and decision', () => {
  it('GET .../questions lists the scenario\'s open requests in the upstream shape {requests:[{requestID, questions}]}', async () => {
    const {list} = await questionHarness()
    for (const key of QUESTION_SCENARIO_KEYS) {
      const script = fixtureQuestionScript(key)
      const requests = await list(key)
      expect(requests, key).toEqual(script?.openRequests)
      for (const request of requests) {
        expect(Object.keys(request).toSorted()).toEqual(['questions', 'requestID'])
        expect(request.requestID).toMatch(/^req-fixture-/)
      }
    }
    // What the stream opens is what the list shows (before any settle or terminal).
    for (const key of ['question_single', 'question_multi_shapes', 'question_already_claimed_reopens', 'question_text_sentinels', 'question_no_approval']) {
      expect(await list(key)).toEqual(rawOpenRequests(serializeScenarioToSse(key, questionRunId(key))))
    }
    // Settled elsewhere, ended at terminal, and the expired runs list nothing.
    for (const key of ['question_settled_elsewhere', 'question_terminal_pending', 'expired_completed_terminal_frame', 'expired_completed_silent', 'running_after_no_snapshot']) {
      expect(await list(key)).toEqual([])
    }
  })

  it('default decision is {state:"claimed"} (200); an unknown request is already_settled', async () => {
    const {list, decide} = await questionHarness()
    const [request] = await list('question_single')
    const res = await decide('question_single', request?.requestID ?? '', {decision: 'answer', answers: [{options: [0]}]})
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({state: 'claimed'})

    const unknown = await decide('question_single', 'req-fixture-question-unknown-999')
    expect(await unknown.json()).toEqual({state: 'already_settled'})
  })

  it('question_already_claimed_reopens: decision → already_claimed; the next list omits the request, then lists it again', async () => {
    const {list, decide} = await questionHarness()
    const key = 'question_already_claimed_reopens'
    const [request] = await list(key)
    expect(request).toBeDefined()
    const requestId = request?.requestID ?? ''

    const first = await decide(key, requestId)
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({state: 'already_claimed'})

    expect(await list(key)).toEqual([])
    expect((await list(key)).map(entry => entry.requestID)).toEqual([requestId])
    expect((await list(key)).map(entry => entry.requestID)).toEqual([requestId])

    // A later attempt succeeds.
    expect(await (await decide(key, requestId)).json()).toEqual({state: 'claimed'})
  })

  it('question_failed_to_settle: failed_to_settle, then already_settled on the retry', async () => {
    const {list, decide} = await questionHarness()
    const key = 'question_failed_to_settle'
    const [request] = await list(key)
    const requestId = request?.requestID ?? ''
    expect(await (await decide(key, requestId)).json()).toEqual({state: 'failed_to_settle'})
    expect(await (await decide(key, requestId)).json()).toEqual({state: 'already_settled'})
    // The request is pending again after a failed settle.
    expect((await list(key)).map(entry => entry.requestID)).toEqual([requestId])
  })

  it('question_invalid_answer: 400 {error, reason:"unknown-option", questionIndex:1}, every time', async () => {
    const {list, decide} = await questionHarness()
    const key = 'question_invalid_answer'
    const [request] = await list(key)
    expect(request?.questions).toHaveLength(2)
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await decide(key, request?.requestID ?? '', {decision: 'answer', answers: [{options: [0]}, {options: [9]}]})
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({error: 'bad request', reason: 'unknown-option', questionIndex: 1})
    }
  })

  it('question_masked_404: the decision is the masked 404 and echoes nothing', async () => {
    const {list, decide} = await questionHarness()
    const key = 'question_masked_404'
    const [request] = await list(key)
    const res = await decide(key, request?.requestID ?? '')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({error: 'not-found'})
  })

  it('reopening a run\'s stream replays its script from the start', async () => {
    const {list, decide, openStream} = await questionHarness()
    const key = 'question_already_claimed_reopens'
    const [request] = await list(key)
    const requestId = request?.requestID ?? ''
    expect(await (await decide(key, requestId)).json()).toEqual({state: 'already_claimed'})
    expect(await list(key)).toEqual([])

    await firstChunkThenOpen(await openStream(key))
    expect((await list(key)).map(entry => entry.requestID)).toEqual([requestId])
    expect(await (await decide(key, requestId)).json()).toEqual({state: 'already_claimed'})
  })

  it('a scenario with no questions lists nothing and decides claimed', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
    await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
    const runId = 'run-fixture-index-succeeded-003'
    const listRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/questions?fixtureSessionId=${fixtureSessionId}`)
    expect(await listRes.json()).toEqual({requests: []})
    const decisionRes = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/questions/req-fixture-question-none-001/decision?fixtureSessionId=${fixtureSessionId}`,
      {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({decision: 'skip'})},
    )
    expect(await decisionRes.json()).toEqual({state: 'claimed'})
  })
})

describe('question_no_approval — a question with no approval prompt', () => {
  const key = 'question_no_approval'

  it('streams its own question and no approval frame', () => {
    const sse = serializeScenarioToSse(key, questionRunId(key))
    const types = serverFrames(sse).map(frame => frame.type)
    expect(types).toContain('question')
    expect(types).not.toContain('approval')
    expect(sse).not.toContain('event: approval')
    expect(String(serverFrames(sse).find(frame => frame.type === 'question')?.data.requestID)).toBe('req-fixture-question-noapproval-001')
  })

  it('lists no approvals, while every other question scenario keeps its open approval', async () => {
    const {app, fixtureSessionId} = await questionHarness()
    const approvals = async (scenario: string) => {
      const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${questionRunId(scenario)}/approvals?fixtureSessionId=${fixtureSessionId}`)
      expect(res.status).toBe(200)
      return (await res.json() as {approvals: unknown[]}).approvals
    }
    expect(await approvals(key)).toEqual([])
    for (const other of QUESTION_SCENARIO_KEYS.filter(candidate => candidate !== key && !isNoApprovalScenario(candidate))) {
      expect(await approvals(other), `${other} keeps the harness approval`).toHaveLength(1)
    }
  })

  it('lists its question and the decision claims it', async () => {
    const {list, decide} = await questionHarness()
    const requests = await list(key)
    expect(requests.map(request => request.requestID)).toEqual(['req-fixture-question-noapproval-001'])
    const res = await decide(key, requests[0]?.requestID ?? '', {decision: 'answer', answers: [{options: [0]}]})
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({state: 'claimed'})
  })

  it('a launched run with the scenario also lists no approvals', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
    const launch = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({scenario: key, idempotencyKey: 'fixture-idem-key-question-noapproval-001', fixtureSessionId, csrfToken: 'fixture-csrf-placeholder', repo: 'fixture-org/fixture-repo', prompt: '[Fixture prompt]'}),
    })
    const {runId} = await launch.json() as {runId: string}
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/approvals?fixtureSessionId=${fixtureSessionId}`)
    expect(await res.json()).toEqual({approvals: []})
  })
})

describe('question fixture routes — gating and ownership', () => {
  it('both routes return 404 when the fixture flag is off', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: false, bindHost: '127.0.0.1'})
    const listRes = await authedGet(app, `${FIXTURE_OPERATOR_PREFIX}/runs/run-fixture-index-question-single/questions`)
    expect(listRes.status).toBe(404)
    const decisionRes = await authedPost(
      app,
      `${FIXTURE_OPERATOR_PREFIX}/runs/run-fixture-index-question-single/questions/req-fixture-question-single-001/decision`,
      {decision: 'skip'},
    )
    expect(decisionRes.status).toBe(404)
  })

  it('both routes refuse a non-loopback bind at construction', async () => {
    await expect(buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '0.0.0.0'})).rejects.toThrow(/fixture.*loopback|loopback.*fixture/i)
  })

  it('an unknown run is 404 on both routes', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const listRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/run-fixture-nope-001/questions`)
    expect(listRes.status).toBe(404)
    const decisionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/run-fixture-nope-001/questions/req-fixture-question-x/decision`, {method: 'POST'})
    expect(decisionRes.status).toBe(404)
  })

  it('a missing or wrong fixture session is rejected on both routes without echoing it', async () => {
    const {app, fixtureSessionId} = await questionHarness()
    const base = `${FIXTURE_OPERATOR_PREFIX}/runs/${questionRunId('question_single')}/questions`
    const wrongSession = 'fixture-session-WRONG-7777'
    const bad = [
      await app.request(base),
      await app.request(`${base}?fixtureSessionId=${wrongSession}`),
      await app.request(`${base}/req-fixture-question-single-001/decision`, {method: 'POST'}),
      await app.request(`${base}/req-fixture-question-single-001/decision?fixtureSessionId=${wrongSession}`, {method: 'POST'}),
    ]
    for (const res of bad) {
      expect(res.status).toBe(400)
      const text = await res.text()
      expect(text).not.toContain(wrongSession)
      expect(text).not.toContain(fixtureSessionId)
    }
  })

  it('another session\'s launched run is rejected on both routes', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const mint = async () => (await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}).fixtureSessionId
    const owner = await mint()
    const other = await mint()
    const launch = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({scenario: 'question_single', idempotencyKey: 'fixture-idem-key-question-owner-001', fixtureSessionId: owner, csrfToken: 'fixture-csrf-placeholder', repo: 'fixture-org/fixture-repo', prompt: '[Fixture prompt]'}),
    })
    const {runId} = await launch.json() as {runId: string}
    const base = `${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/questions`

    expect((await app.request(`${base}?fixtureSessionId=${other}`)).status).toBe(400)
    const decision = await app.request(`${base}/req-fixture-question-single-001/decision?fixtureSessionId=${other}`, {method: 'POST'})
    expect(decision.status).toBe(400)
    expect((await app.request(`${base}?fixtureSessionId=${owner}`)).status).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// Waiting summaries (operator contract waiting overlays)
//
// The gateway's runs route overlays waiting_for_approval / waiting_for_question on a running base only
// (approval beats question). The fixture rows mirror that so collapsed cards show the waiting badges.
// ---------------------------------------------------------------------------

async function harnessRuns() {
  const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
  const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
  const fetchRuns = async () => {
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
    return (await res.json() as {runs: {runId: string; status: string; repo: string; createdAt: string}[]}).runs
  }
  return {app, fixtureSessionId, fetchRuns}
}

describe('waiting summary fixtures — rows map to their matching scenarios', () => {
  it('GET /runs lists a waiting_for_approval row and waiting_for_question rows', async () => {
    const {fetchRuns} = await harnessRuns()
    const runs = await fetchRuns()
    const approval = runs.filter(run => run.status === 'waiting_for_approval')
    const question = runs.filter(run => run.status === 'waiting_for_question')
    expect(approval.map(run => run.runId)).toEqual(['run-fixture-index-approval-flow'])
    // Derived from the scenario specs so a new held-open question scenario is covered without editing this list.
    const expected = FIXTURE_QUESTION_SCENARIO_ROWS.filter(row => row.summaryStatus === 'waiting_for_question').map(row => questionRunId(row.scenario))
    expect(expected.length).toBeGreaterThan(0)
    expect(expected).toContain('run-fixture-index-question-no-approval')
    expect(question.map(run => run.runId)).toEqual(expected)
  })

  it('the waiting_for_approval row streams the approval scenario, not the default success stream', async () => {
    const {app, fixtureSessionId, fetchRuns} = await harnessRuns()
    await fetchRuns()
    const runId = 'run-fixture-index-approval-flow'
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toBe(serializeScenarioToSse('approval_flow', runId))
    expect(text).not.toBe(serializeScenarioToSse('success', runId))
    expect(text).toContain('event: approval')
  })

  it('every waiting_for_question row streams its own question scenario, and none is the default success stream', async () => {
    const {app, fixtureSessionId, fetchRuns} = await harnessRuns()
    const rows = (await fetchRuns()).filter(run => run.status === 'waiting_for_question' && !run.runId.includes('transition'))
    expect(rows).toHaveLength(FIXTURE_QUESTION_SCENARIO_ROWS.filter(row => row.summaryStatus === 'waiting_for_question').length)
    for (const row of rows) {
      const scenario = row.runId.replace('run-fixture-index-', '').replaceAll('-', '_')
      expect(QUESTION_SCENARIO_KEYS, row.runId).toContain(scenario)
      const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${row.runId}/stream?fixtureSessionId=${fixtureSessionId}`)
      const {text} = await firstChunkThenOpen(res)
      expect(text, row.runId).toBe(serializeScenarioToSse(scenario, row.runId))
      expect(text, row.runId).not.toBe(serializeScenarioToSse('success', row.runId))
      expect(text, row.runId).toContain('event: question')
    }
  })

  it('a waiting row\'s stream status frames stay running: the overlay lives on the list, not the wire', async () => {
    for (const key of ['question_single', 'approval_flow']) {
      const statuses = serverFrames(serializeScenarioToSse(key, 'run-fixture-wire-001'))
        .filter(frame => frame.type === 'status').map(frame => frame.data.status)
      expect(statuses[0]).toBe('running')
      expect(statuses).not.toContain('waiting_for_question')
      expect(statuses).not.toContain('waiting_for_approval')
    }
  })

  it('the original rows keep their order and statuses at the top of the list', async () => {
    const {fetchRuns} = await harnessRuns()
    const runs = await fetchRuns()
    expect(runs.slice(0, 9).map(run => [run.runId, run.status])).toEqual([
      ['run-fixture-index-queued-001', 'queued'],
      ['run-fixture-index-running-002', 'running'],
      ['run-fixture-index-succeeded-003', 'succeeded'],
      ['run-fixture-index-failed-004', 'failed'],
      ['run-fixture-index-cancelled-005', 'cancelled'],
      ['run-fixture-index-failed-reason-006', 'failed'],
      ['run-fixture-index-failed-unknown-reason-007', 'failed'],
      ['run-fixture-index-cancel-retry-008', 'running'],
      ['run-fixture-index-cancel-unavailable-009', 'running'],
    ])
    expect(runs.length).toBeLessThanOrEqual(100)
    expect(new Set(runs.map(run => run.runId)).size).toBe(runs.length)
  })
})

const TRANSITION_T0 = Date.UTC(2026, 9, 13, 12, 0, 0)

async function mintSession(app: Awaited<ReturnType<typeof buildFixtureTestApp>>): Promise<string> {
  const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
  return fixtureSessionId
}

async function runsAt(
  app: Awaited<ReturnType<typeof buildFixtureTestApp>>,
  sessionId: string,
  secondsAfterT0: number,
): Promise<{runId: string; status: string}[]> {
  vi.setSystemTime(TRANSITION_T0 + secondsAfterT0 * 1000)
  const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${sessionId}`)
  return (await res.json() as {runs: {runId: string; status: string}[]}).runs
}

describe('waiting summary fixtures — a run whose status changes between refreshes', () => {
  const TRANSITION_RUN_ID = 'run-fixture-index-transition-question'

  beforeEach(() => {
    vi.useFakeTimers({toFake: ['Date']})
    vi.setSystemTime(TRANSITION_T0)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const statusOf = (runs: {runId: string; status: string}[]): string | undefined =>
    runs.find(run => run.runId === TRANSITION_RUN_ID)?.status

  it('reports running, then waiting_for_question, then succeeded over the session\'s first minute', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const sessionId = await mintSession(app)

    // The dashboard's first fetch, then its 30-second refreshes.
    expect(statusOf(await runsAt(app, sessionId, 2))).toBe('running')
    expect(statusOf(await runsAt(app, sessionId, 14))).toBe('running')
    expect(statusOf(await runsAt(app, sessionId, 32))).toBe('waiting_for_question')
    expect(statusOf(await runsAt(app, sessionId, 44))).toBe('waiting_for_question')
    expect(statusOf(await runsAt(app, sessionId, 62))).toBe('succeeded')
    expect(statusOf(await runsAt(app, sessionId, 600))).toBe('succeeded')
  })

  it('changes nothing else in the list', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const sessionId = await mintSession(app)
    const withoutTransition = (runs: {runId: string; status: string}[]) => runs.filter(run => run.runId !== TRANSITION_RUN_ID)
    const early = withoutTransition(await runsAt(app, sessionId, 2))
    const late = withoutTransition(await runsAt(app, sessionId, 90))
    expect(late).toEqual(early)
    expect(early.length).toBeGreaterThan(40)
  })

  it('is scoped to the fixture session: a new session starts again at running, and a request with no session sees running', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const first = await mintSession(app)
    expect(statusOf(await runsAt(app, first, 70))).toBe('succeeded')

    const second = await mintSession(app) // minted at T0+70s
    expect(statusOf(await runsAt(app, second, 72))).toBe('running')
    expect(statusOf(await runsAt(app, second, 70 + 32))).toBe('waiting_for_question')
    expect(statusOf(await runsAt(app, first, 110))).toBe('succeeded')

    vi.setSystemTime(TRANSITION_T0 + 200_000)
    const bare = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`)).json() as {runs: {runId: string; status: string}[]}
    expect(statusOf(bare.runs)).toBe('running')
  })

  it('each status streams the scenario that matches it', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const sessionId = await mintSession(app)
    const stream = async (): Promise<string> => {
      const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${TRANSITION_RUN_ID}/stream?fixtureSessionId=${sessionId}`)
      expect(res.status).toBe(200)
      return (await firstChunkThenOpen(res)).text
    }

    await runsAt(app, sessionId, 2)
    expect(await stream()).toBe(serializeScenarioToSse('running_after_no_snapshot', TRANSITION_RUN_ID))
    await runsAt(app, sessionId, 32)
    expect(await stream()).toBe(serializeScenarioToSse('question_single', TRANSITION_RUN_ID))
    await runsAt(app, sessionId, 62)
    expect(await stream()).toBe(serializeScenarioToSse('expired_completed_terminal_frame', TRANSITION_RUN_ID))
  })

  it('its question list follows the phase: the open request while waiting, nothing before and after', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const sessionId = await mintSession(app)
    const list = async (): Promise<unknown[]> => {
      const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${TRANSITION_RUN_ID}/questions?fixtureSessionId=${sessionId}`)
      return (await res.json() as {requests: unknown[]}).requests
    }
    await runsAt(app, sessionId, 2)
    expect(await list()).toEqual([])
    await runsAt(app, sessionId, 32)
    expect(await list()).toHaveLength(1)
    await runsAt(app, sessionId, 62)
    expect(await list()).toEqual([])
  })
})

describe('waiting summary fixtures — a run ID that is valid but not in the list', () => {
  const MISSING_RUN_ID = 'run-fixture-missing-001'

  it('matches the notification run-ID pattern, is absent from the list, and has no stream', async () => {
    expect(MISSING_RUN_ID).toMatch(/^[\w-]{1,128}$/)
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
    const {runs} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)).json() as {runs: {runId: string}[]}
    expect(runs.map(run => run.runId)).not.toContain(MISSING_RUN_ID)
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${MISSING_RUN_ID}/stream?fixtureSessionId=${fixtureSessionId}`)
    expect(res.status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// Waiting fixture scenarios: a live run with nothing to show yet, held open
// ---------------------------------------------------------------------------

const FIXTURE_WAITING_SCENARIO_ROWS = FIXTURE_QUESTION_SCENARIO_ROWS.filter(row => row.scenario.startsWith('waiting_'))
const WAITING_SCENARIO_KEYS = FIXTURE_WAITING_SCENARIO_ROWS.map(row => row.scenario)
const waitingRunId = (key: string): string => `run-fixture-index-${key.replaceAll('_', '-')}`

describe('waiting fixture scenarios — registry and manifest', () => {
  it('registers a running scenario and a queued scenario, each with a fixture-prefixed row', async () => {
    expect(FIXTURE_WAITING_SCENARIO_ROWS).toEqual([
      {scenario: 'waiting_no_output', summaryStatus: 'running'},
      {scenario: 'waiting_queued', summaryStatus: 'queued'},
    ])
    expect(WAITING_SCENARIO_KEYS.map(waitingRunId)).toEqual([
      'run-fixture-index-waiting-no-output',
      'run-fixture-index-waiting-queued',
    ])
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const body = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}`)).json() as {scenarios: string[]}
    for (const key of WAITING_SCENARIO_KEYS) expect(body.scenarios).toContain(key)
    expect(Object.values(FIXTURE_SCENARIO_NAMES)).toEqual(expect.arrayContaining(WAITING_SCENARIO_KEYS))
  })

  it('the scenario select in Operator.tsx lists exactly the waiting scenarios among its question-block options', async () => {
    const fs = await import('node:fs/promises')
    const source = await fs.readFile('web/src/views/Operator.tsx', 'utf8')
    const block = source.slice(source.indexOf('QUESTION_FIXTURE_SCENARIOS'), source.indexOf('interface OperatorProps'))
    const values = [...block.matchAll(/value: '([a-z0-9_]+)'/g)].map(match => match[1])
    expect(values.filter(value => value?.startsWith('waiting_'))).toEqual(WAITING_SCENARIO_KEYS)
  })
})

describe('waiting fixture scenarios — frames', () => {
  it.each([
    ['waiting_no_output', 'running', 'EXECUTING'],
    ['waiting_queued', 'queued', 'PENDING'],
  ])('%s: ready then one %s status frame, and nothing that would put content on the card', (key, status, phase) => {
    const runId = waitingRunId(key)
    const sse = serializeScenarioToSse(key, runId)
    const server = serverFrames(sse)
    const browser = browserFrames(sse)

    expect(server.map(frame => frame.type)).toEqual(['ready', 'status'])
    expect(browser).toEqual(server)
    expect(server[0]?.data.contractVersion).toBe(OPERATOR_CONTRACT_VERSION)
    expect(server[1]?.data.runId).toBe(runId)
    expect(server[1]?.data.status).toBe(status)
    expect(server[1]?.data.phase).toBe(phase)
    for (const forbidden of ['event: output', 'event: approval', 'event: question', 'event: reset', 'checkoutProvenance', 'checkoutPreparation']) {
      expect(sse, forbidden).not.toContain(forbidden)
    }
    expect(sse).not.toContain('waiting_for_')
  })

  it('the browser reducer leaves each run live and non-terminal with no output', () => {
    for (const key of WAITING_SCENARIO_KEYS) {
      const runId = waitingRunId(key)
      let state: StreamState = {connection: 'connecting', runs: {}, retryCount: 0, shouldReconnect: false}
      for (const frame of browserStreamFrames(serializeScenarioToSse(key, runId))) state = nextStreamState(state, frame)
      const entry = state.runs[runId] as {terminal?: boolean; outputText?: string} | undefined
      expect(state.connection, key).toBe('live')
      expect(entry?.terminal, key).toBe(false)
      expect(entry?.outputText ?? '', key).toBe('')
    }
  })
})

async function waitingHarness() {
  const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
  const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
  const {runs} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)).json() as {runs: {runId: string; status: string; repo: string}[]}
  const get = async (key: string, suffix: string) => app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${waitingRunId(key)}/${suffix}?fixtureSessionId=${fixtureSessionId}`)
  return {app, fixtureSessionId, runs, get}
}

describe('waiting fixture scenarios — routes', () => {
  it('each scenario has a fixture-prefixed row with its summary status, and its stream serves the scenario bytes and stays open', async () => {
    const {runs, get} = await waitingHarness()
    for (const row of FIXTURE_WAITING_SCENARIO_ROWS) {
      const found = runs.find(candidate => candidate.runId === waitingRunId(row.scenario))
      expect(found, row.scenario).toBeDefined()
      expect(found?.status, row.scenario).toBe(row.summaryStatus)
      expect(found?.repo).toMatch(/fixture/)

      const res = await get(row.scenario, 'stream')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      const {text, endedAfterBytes} = await firstChunkThenOpen(res)
      expect(text).toBe(serializeScenarioToSse(row.scenario, waitingRunId(row.scenario)))
      expect(endedAfterBytes, `${row.scenario} stays open`).toBe(false)
    }
  })

  it('both scenarios are held open with no approval, while every existing scenario keeps its behavior', () => {
    for (const key of WAITING_SCENARIO_KEYS) {
      expect(isHeldOpenScenario(key), key).toBe(true)
      expect(isNoApprovalScenario(key), key).toBe(true)
    }
    expect(isHeldOpenScenario('success')).toBe(false)
    expect(isHeldOpenScenario('no_output')).toBe(false)
    expect(isHeldOpenScenario('approval_flow')).toBe(false)
    expect(isNoApprovalScenario('approval_flow')).toBe(false)
    expect(isHeldOpenScenario('question_single')).toBe(true)
    expect(isNoApprovalScenario('question_single')).toBe(false)
    expect(isNoApprovalScenario('question_no_approval')).toBe(true)
    expect(isHeldOpenScenario('question_terminal_pending')).toBe(false)
    expect(isHeldOpenScenario('not_a_scenario')).toBe(false)
    expect(isNoApprovalScenario('not_a_scenario')).toBe(false)
  })

  it('lists no approvals and no questions for either scenario', async () => {
    const {get} = await waitingHarness()
    for (const key of WAITING_SCENARIO_KEYS) {
      const approvals = await get(key, 'approvals')
      expect(approvals.status).toBe(200)
      expect((await approvals.json() as {approvals: unknown[]}).approvals, key).toEqual([])
      const questions = await get(key, 'questions')
      expect(questions.status).toBe(200)
      expect((await questions.json() as {requests: unknown[]}).requests, key).toEqual([])
    }
  })

  it('a launched run can use either scenario and is served its own held-open bytes', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
    for (const key of WAITING_SCENARIO_KEYS) {
      const launch = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({scenario: key, idempotencyKey: `fixture-idem-key-${key}-launch-001`, fixtureSessionId, csrfToken: 'fixture-csrf-placeholder', repo: 'fixture-org/fixture-repo', prompt: '[Fixture prompt]'}),
      })
      expect(launch.status).toBe(200)
      const {runId} = await launch.json() as {runId: string}
      const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
      const {text, endedAfterBytes} = await firstChunkThenOpen(res)
      expect(text).toBe(serializeScenarioToSse(key, runId))
      expect(endedAfterBytes).toBe(false)
    }
  })
})

describe('waiting fixture scenarios — production artifacts carry no scenario names or row IDs', () => {
  it('web/dist, the service worker, and the shipped browser modules contain neither', async () => {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const files = ['web/dist/sw.js', 'web/dist/index.html', 'public/operator-stream.js', 'public/operator-launch.js', 'public/operator-run-index.js', 'public/operator-time.js']
    for (const file of await fs.readdir('web/dist/assets')) {
      if (file.endsWith('.js') || file.endsWith('.css')) files.push(path.join('web/dist/assets', file))
    }
    for (const file of files) {
      const src = await fs.readFile(file, 'utf8')
      for (const key of WAITING_SCENARIO_KEYS) {
        expect(src, `${file} must not contain scenario ${key}`).not.toContain(key)
        expect(src, `${file} must not contain ${waitingRunId(key)}`).not.toContain(waitingRunId(key))
      }
    }
  })
})

// ---------------------------------------------------------------------------
// Markdown output scenarios: registry and production exclusion
// ---------------------------------------------------------------------------

const MARKDOWN_SCENARIO_KEYS = FIXTURE_MARKDOWN_SCENARIO_ROWS.map(row => row.scenario)
const markdownRunId = (key: string): string => `run-fixture-index-${key.replaceAll('_', '-')}`

describe('markdown fixture scenarios — registry and manifest', () => {
  it('registers the streamed and malicious scenarios in the harness list, each with a running fixture-prefixed row', async () => {
    expect(MARKDOWN_SCENARIO_KEYS).toEqual(['markdown_streamed', 'markdown_malicious'])
    expect(Object.values(FIXTURE_SCENARIO_NAMES)).toEqual(expect.arrayContaining(MARKDOWN_SCENARIO_KEYS))

    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const body = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}`)).json() as {scenarios: string[]}
    for (const key of MARKDOWN_SCENARIO_KEYS) expect(body.scenarios).toContain(key)

    const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
    const {runs} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)).json() as {runs: {runId: string; status: string; repo: string}[]}
    for (const key of MARKDOWN_SCENARIO_KEYS) {
      const row = runs.find(candidate => candidate.runId === markdownRunId(key))
      expect(row, key).toBeDefined()
      expect(row?.status, key).toBe('running')
      expect(row?.repo).toMatch(/fixture/)
    }
  })

  it('the scenario select in Operator.tsx lists both Markdown scenarios', async () => {
    const fs = await import('node:fs/promises')
    const source = await fs.readFile('web/src/views/Operator.tsx', 'utf8')
    const block = source.slice(source.indexOf('QUESTION_FIXTURE_SCENARIOS'), source.indexOf('interface OperatorProps'))
    const values = [...block.matchAll(/value: '([a-z0-9_]+)'/g)].map(match => match[1])
    expect(values.filter(value => value?.startsWith('markdown_'))).toEqual(MARKDOWN_SCENARIO_KEYS)
  })
})

describe('markdown fixture scenarios — production artifacts carry no scenario names or row IDs', () => {
  it('web/dist, the service worker, and the shipped browser modules contain neither', async () => {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const files = ['web/dist/sw.js', 'web/dist/index.html', 'public/operator-stream.js', 'public/operator-launch.js', 'public/operator-run-index.js', 'public/operator-time.js']
    for (const file of await fs.readdir('web/dist/assets')) {
      if (file.endsWith('.js') || file.endsWith('.css')) files.push(path.join('web/dist/assets', file))
    }
    for (const file of files) {
      const src = await fs.readFile(file, 'utf8')
      for (const key of MARKDOWN_SCENARIO_KEYS) {
        expect(src, `${file} must not contain scenario ${key}`).not.toContain(key)
        expect(src, `${file} must not contain ${markdownRunId(key)}`).not.toContain(markdownRunId(key))
      }
    }
  })
})

async function postPromptLaunch(app: Awaited<ReturnType<typeof buildFixtureTestApp>>, overrides: Record<string, unknown>, session?: string) {
  const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
  const fixtureSessionId = session ?? (await sessionRes.json() as {fixtureSessionId: string}).fixtureSessionId
  return app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      scenario: FIXTURE_SCENARIO_NAMES.success,
      idempotencyKey: 'fixture-idem-key-prompt-001',
      fixtureSessionId,
      csrfToken: 'fixture-csrf-placeholder',
      repo: 'fixture-org/fixture-repo',
      prompt: '[Fixture prompt]',
      ...overrides,
    }),
  })
}

describe('fixture launch — prompt rejections mirror the gateway order', () => {
  const MAX = OPERATOR_LAUNCH_PROMPT_MAX_LENGTH

  it('an untrimmed prompt over the limit is 400 {error:bad request, reason:prompt-too-long}', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await postPromptLaunch(app, {prompt: 'a'.repeat(MAX + 1)})
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({error: 'bad request', reason: OPERATOR_LAUNCH_PROMPT_TOO_LONG})
  })

  it('surrounding whitespace counts toward the limit', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await postPromptLaunch(app, {prompt: `${'a'.repeat(MAX)} `})
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({error: 'bad request', reason: OPERATOR_LAUNCH_PROMPT_TOO_LONG})
  })

  it('exactly the limit, counted in UTF-16 units including emoji, is accepted', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await postPromptLaunch(app, {prompt: `${'\u{1F600}'.repeat(MAX / 2)}`})
    expect(res.status).toBe(200)
    // One more unit is over, even though it is only half an emoji's worth.
    const over = await postPromptLaunch(app, {prompt: `${'\u{1F600}'.repeat(MAX / 2)}x`, idempotencyKey: 'fixture-idem-key-prompt-002'})
    expect(over.status).toBe(400)
  })

  it('a whitespace-only prompt is 400 {error:prompt is required}', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await postPromptLaunch(app, {prompt: ' \n\t '})
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({error: 'prompt is required'})
  })

  it('an empty prompt is 400 {error:prompt is required}', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await postPromptLaunch(app, {prompt: ''})
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({error: 'prompt is required'})
  })

  it('a whitespace-only prompt over the limit reports the length first', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const res = await postPromptLaunch(app, {prompt: ' '.repeat(MAX + 1)})
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({error: 'bad request', reason: OPERATOR_LAUNCH_PROMPT_TOO_LONG})
  })

  it('a missing or non-string prompt is 400 {error:bad request} with no reason', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const missing = await postPromptLaunch(app, {prompt: undefined})
    expect(missing.status).toBe(400)
    expect(await missing.json()).toEqual({error: 'bad request'})
    const nonString = await postPromptLaunch(app, {prompt: 42})
    expect(nonString.status).toBe(400)
    expect(await nonString.json()).toEqual({error: 'bad request'})
  })

  it('both prompt checks run before the scenario and idempotency checks', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const tooLong = await postPromptLaunch(app, {prompt: 'a'.repeat(MAX + 1), scenario: 'not-a-scenario', idempotencyKey: ''})
    expect(await tooLong.json()).toEqual({error: 'bad request', reason: OPERATOR_LAUNCH_PROMPT_TOO_LONG})
    const empty = await postPromptLaunch(app, {prompt: '  ', scenario: 'not-a-scenario', idempotencyKey: ''})
    expect(await empty.json()).toEqual({error: 'prompt is required'})
  })

  it('a rejected prompt stores nothing: the same session and key launch normally afterwards', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const sessionRes = await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)
    const {fixtureSessionId} = await sessionRes.json() as {fixtureSessionId: string}
    const rejected = await postPromptLaunch(app, {prompt: 'a'.repeat(MAX + 1)}, fixtureSessionId)
    expect(rejected.status).toBe(400)
    const accepted = await postPromptLaunch(app, {}, fixtureSessionId)
    expect(accepted.status).toBe(200)
  })
})

// ---------------------------------------------------------------------------
// Provider failure scenarios and launch prompt rows
// ---------------------------------------------------------------------------

const PROVIDER_FAILURE_EXPECTED: Readonly<Record<string, {readonly emitted: string | undefined; readonly parsed: string | undefined}>> = {
  provider_failure_auth_unavailable: {emitted: 'provider-auth-unavailable', parsed: 'provider-auth-unavailable'},
  provider_failure_model_not_available: {emitted: 'model-not-available', parsed: 'model-not-available'},
  provider_failure_quota_exceeded: {emitted: 'provider-quota-exceeded', parsed: 'provider-quota-exceeded'},
  provider_failure_rejected_request: {emitted: 'provider-rejected-request', parsed: 'provider-rejected-request'},
  provider_failure_unclassified: {emitted: 'unclassified', parsed: 'unclassified'},
  provider_failure_unknown_reason: {emitted: FIXTURE_UNKNOWN_PROVIDER_FAILURE_REASON, parsed: undefined},
  provider_failure_no_reason: {emitted: undefined, parsed: undefined},
}
const PROVIDER_FAILURE_KEYS = Object.keys(PROVIDER_FAILURE_EXPECTED)
const providerRunId = (key: string): string => `run-fixture-index-${key.replaceAll('_', '-')}`

function lastStatusRecord(sse: string): Record<string, unknown> {
  const records = sse.split('\n\n').filter(record => record.startsWith('event: status'))
  return JSON.parse((records.at(-1) ?? '').split('data: ')[1] ?? '{}') as Record<string, unknown>
}

describe('provider failure fixture scenarios — registry and manifest', () => {
  it('registers the seven scenarios, in order, and lists them in the manifest', async () => {
    expect(FIXTURE_PROVIDER_FAILURE_SCENARIO_ROWS.map(row => row.scenario)).toEqual(PROVIDER_FAILURE_KEYS)
    expect(Object.values(FIXTURE_SCENARIO_NAMES)).toEqual(expect.arrayContaining(PROVIDER_FAILURE_KEYS))
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const body = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}`)).json() as {scenarios: string[]}
    for (const key of PROVIDER_FAILURE_KEYS) expect(body.scenarios).toContain(key)
  })

  it('the scenario select in Operator.tsx lists every provider failure scenario', async () => {
    const fs = await import('node:fs/promises')
    const source = await fs.readFile('web/src/views/Operator.tsx', 'utf8')
    const block = source.slice(source.indexOf('QUESTION_FIXTURE_SCENARIOS'), source.indexOf('interface OperatorProps'))
    const values = [...block.matchAll(/value: '([a-z0-9_]+)'/g)].map(match => match[1])
    expect(values.filter(value => value?.startsWith('provider_failure_'))).toEqual(PROVIDER_FAILURE_KEYS)
  })

  it('each scenario has a failed session-error summary row carrying the matching reason', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
    const {runs} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)).json() as {runs: Record<string, unknown>[]}
    for (const key of PROVIDER_FAILURE_KEYS) {
      const row = runs.find(candidate => candidate.runId === providerRunId(key))
      expect(row, key).toBeDefined()
      expect(row?.status, key).toBe('failed')
      expect(row?.failureKind, key).toBe('session-error')
      expect(row?.repo).toMatch(/fixture/)
      expect(row?.providerFailureReason, key).toBe(PROVIDER_FAILURE_EXPECTED[key]?.emitted)
      expect('prompt' in (row ?? {}), key).toBe(false)
    }
  })
})

describe('provider failure fixture scenarios — frames', () => {
  for (const key of PROVIDER_FAILURE_KEYS) {
    it(`${key}: a FAILED session-error terminal frame, and both parsers keep or drop the reason`, () => {
      const expected = PROVIDER_FAILURE_EXPECTED[key]
      const sse = serializeScenarioToSse(FIXTURE_SCENARIO_NAMES[key as keyof typeof FIXTURE_SCENARIO_NAMES], providerRunId(key))

      const terminal = lastStatusRecord(sse)
      expect(terminal.phase).toBe('FAILED')
      expect(terminal.status).toBe('failed')
      expect(terminal.failureKind).toBe('session-error')
      expect(terminal.providerFailureReason).toBe(expected?.emitted)
      expect('providerFailureReason' in terminal).toBe(expected?.emitted !== undefined)

      // The reason rides only on the terminal frame; the running frame has none.
      const statuses = sse.split('\n\n').filter(record => record.startsWith('event: status'))
      expect(statuses.slice(0, -1).every(record => !record.includes('providerFailureReason'))).toBe(true)

      const serverTerminal = serverParseSseChunk(sse).findLast(result => result.success && result.frame.type === 'status')
      const serverData = serverTerminal?.success && serverTerminal.frame.type === 'status' ? serverTerminal.frame.data : undefined
      expect(serverData?.providerFailureReason).toBe(expected?.parsed)
      expect(browserTerminalStatus(sse)?.providerFailureReason).toBe(expected?.parsed)
    })
  }

  it('the unknown scenario uses a fixture-prefixed value outside the known set', () => {
    expect(FIXTURE_UNKNOWN_PROVIDER_FAILURE_REASON.startsWith('fixture-')).toBe(true)
    expect(isOperatorProviderFailureReason(FIXTURE_UNKNOWN_PROVIDER_FAILURE_REASON)).toBe(false)
  })

  it('every non-fixture reason a scenario emits is a known wire value', () => {
    for (const key of PROVIDER_FAILURE_KEYS) {
      const emitted = PROVIDER_FAILURE_EXPECTED[key]?.emitted
      if (emitted === undefined || emitted === FIXTURE_UNKNOWN_PROVIDER_FAILURE_REASON) continue
      expect(isOperatorProviderFailureReason(emitted), key).toBe(true)
    }
  })
})

async function fetchRuns(): Promise<Record<string, unknown>[]> {
  const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
  const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
  const {runs} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)).json() as {runs: Record<string, unknown>[]}
  return runs
}

describe('launch prompt fixture rows', () => {
  const byId = (runs: Record<string, unknown>[], runId: string): Record<string, unknown> | undefined =>
    runs.find(candidate => candidate.runId === runId)

  it('a Markdown prompt row carries a heading, a list, fenced code and a link', async () => {
    const prompt = String(byId(await fetchRuns(), 'run-fixture-index-prompt-markdown')?.prompt)
    expect(prompt).toMatch(/^## /m)
    expect(prompt).toMatch(/^- /m)
    expect(prompt).toContain('```')
    expect(prompt).toMatch(/\]\(https:\/\/docs\.fixture\.invalid\//)
  })

  it('the limit row is exactly the contract maximum in UTF-16 units and keeps its emoji whole', async () => {
    const prompt = String(byId(await fetchRuns(), 'run-fixture-index-prompt-limit')?.prompt)
    expect(prompt.length).toBe(OPERATOR_LAUNCH_PROMPT_MAX_LENGTH)
    expect(prompt.startsWith('\u{1F600}')).toBe(true)
    expect(prompt.at(-1)).toBe('.')
  })

  it('the HTML row carries raw HTML and an unsafe link as plain strings', async () => {
    const prompt = String(byId(await fetchRuns(), 'run-fixture-index-prompt-html')?.prompt)
    expect(prompt).toContain('<img src=x onerror=alert(1)>')
    expect(prompt).toContain('[click](javascript:alert(1))')
  })

  it('the no-prompt row has no prompt key', async () => {
    const row = byId(await fetchRuns(), 'run-fixture-index-prompt-none')
    expect(row).toBeDefined()
    expect('prompt' in (row ?? {})).toBe(false)
  })

  it('every prompt row is a succeeded fixture run that sorts after the scenario rows and before the transition row', async () => {
    const runs = await fetchRuns()
    const ids = runs.map(run => String(run.runId))
    const promptIds = ids.filter(id => id.startsWith('run-fixture-index-prompt-'))
    expect(promptIds).toHaveLength(4)
    for (const id of promptIds) expect(byId(runs, id)?.status).toBe('succeeded')
    expect(ids.indexOf(promptIds[0] ?? '')).toBeGreaterThan(ids.indexOf(providerRunId('provider_failure_no_reason')))
    expect(ids.at(-1)).toBe('run-fixture-index-transition-question')
    const created = runs.map(run => String(run.createdAt))
    expect(created.slice(9)).toEqual(created.slice(9).toSorted().toReversed())
  })

  it('the prompt rows serve the default success stream', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
    await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/run-fixture-index-prompt-markdown/stream?fixtureSessionId=${fixtureSessionId}`)
    expect(res.status).toBe(200)
    expect(lastStatusRecord(await res.text()).status).toBe('succeeded')
  })
})

describe('provider failure and prompt fixtures — production artifacts carry no scenario names or row IDs', () => {
  it('web/dist, the service worker, and the shipped browser modules contain neither', async () => {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const files = ['web/dist/sw.js', 'web/dist/index.html', 'public/operator-stream.js', 'public/operator-launch.js', 'public/operator-run-index.js', 'public/operator-time.js']
    for (const file of await fs.readdir('web/dist/assets')) {
      if (file.endsWith('.js') || file.endsWith('.css')) files.push(path.join('web/dist/assets', file))
    }
    const needles = [
      ...PROVIDER_FAILURE_KEYS,
      ...PROVIDER_FAILURE_KEYS.map(providerRunId),
      FIXTURE_UNKNOWN_PROVIDER_FAILURE_REASON,
      'run-fixture-index-prompt-',
    ]
    for (const file of files) {
      const src = await fs.readFile(file, 'utf8')
      for (const needle of needles) expect(src, `${file} must not contain ${needle}`).not.toContain(needle)
    }
  })
})

// ---------------------------------------------------------------------------
// Wait reason scenarios: a draining run explains why it has not finished
// ---------------------------------------------------------------------------

const WAIT_REASON_KEYS = FIXTURE_WAIT_REASON_SCENARIO_ROWS.map(row => row.scenario)
const waitReasonRunId = (key: string): string => `run-fixture-index-${key.replaceAll('_', '-')}`
const WAIT_REASON_APPROVAL_REQUEST_ID = 'req-fixture-harness-001'

function statusDataOf(frames: WireFrame[]): Record<string, unknown>[] {
  return frames.filter(frame => frame.type === 'status').map(frame => frame.data)
}

function decodeChunk(value: unknown): string {
  return new TextDecoder().decode(value as Uint8Array)
}

/** Collects a response body as it arrives; `state.done` is set once the stream ends. */
function probeStream(res: Response) {
  if (res.body === null) throw new Error('expected a streaming body')
  const reader = res.body.getReader()
  const state = {text: '', done: false}
  const pump = (async () => {
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      state.text += decodeChunk(result.value)
    }
    state.done = true
  })()
  return {reader, state, pump}
}

/** Reads a response body to its end, advancing fake timers so paced records arrive. */
async function readToEnd(res: Response, stepMs: number): Promise<string> {
  const probe = probeStream(res)
  while (!probe.state.done) await vi.advanceTimersByTimeAsync(stepMs)
  await probe.pump
  return probe.state.text
}

async function decideApproval(app: Awaited<ReturnType<typeof buildFixtureTestApp>>, fixtureSessionId: string, key: string): Promise<Response> {
  return app.request(
    `${FIXTURE_OPERATOR_PREFIX}/runs/${waitReasonRunId(key)}/approvals/${WAIT_REASON_APPROVAL_REQUEST_ID}/decision?fixtureSessionId=${fixtureSessionId}`,
    {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({decision: 'once'})},
  )
}

async function waitReasonHarness() {
  const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
  const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
  const {runs} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs?fixtureSessionId=${fixtureSessionId}`)).json() as {runs: Record<string, unknown>[]}
  const url = (key: string, suffix: string): string => `${FIXTURE_OPERATOR_PREFIX}/runs/${waitReasonRunId(key)}/${suffix}?fixtureSessionId=${fixtureSessionId}`
  return {app, fixtureSessionId, runs, url}
}

describe('wait reason fixture scenarios — registry and manifest', () => {
  it('registers the three scenarios, in order, each with a running fixture-prefixed row that carries no wait reason', async () => {
    expect(WAIT_REASON_KEYS).toEqual(['wait_reason_draining', 'wait_reason_with_approval', 'wait_reason_unknown'])
    expect(Object.values(FIXTURE_SCENARIO_NAMES)).toEqual(expect.arrayContaining(WAIT_REASON_KEYS))

    const {app, runs} = await waitReasonHarness()
    const body = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}`)).json() as {scenarios: string[]}
    for (const key of WAIT_REASON_KEYS) expect(body.scenarios).toContain(key)
    expect(WAIT_REASON_KEYS.map(waitReasonRunId)).toEqual([
      'run-fixture-index-wait-reason-draining',
      'run-fixture-index-wait-reason-with-approval',
      'run-fixture-index-wait-reason-unknown',
    ])
    for (const key of WAIT_REASON_KEYS) {
      const row = runs.find(candidate => candidate.runId === waitReasonRunId(key))
      expect(row, key).toBeDefined()
      expect(row?.status, key).toBe('running')
      expect(row?.repo).toMatch(/fixture/)
      expect('waitReason' in (row ?? {}), `${key} row carries no waitReason`).toBe(false)
    }
  })

  it('the scenario select in Operator.tsx lists the wait reason scenarios', async () => {
    const fs = await import('node:fs/promises')
    const source = await fs.readFile('web/src/views/Operator.tsx', 'utf8')
    const block = source.slice(source.indexOf('QUESTION_FIXTURE_SCENARIOS'), source.indexOf('interface OperatorProps'))
    const values = [...block.matchAll(/value: '([a-z0-9_]+)'/g)].map(match => match[1])
    expect(values.filter(value => value?.startsWith('wait_reason_'))).toEqual(WAIT_REASON_KEYS)
  })

  it('paces the draining and approval scenarios at 2 to 3 seconds per frame, and sends the unknown scenario at once', () => {
    for (const key of ['wait_reason_draining', 'wait_reason_with_approval']) {
      const pace = fixtureStreamPaceMs(key)
      expect(pace, key).toBeGreaterThanOrEqual(2000)
      expect(pace, key).toBeLessThanOrEqual(3000)
    }
    expect(fixtureStreamPaceMs('wait_reason_unknown')).toBeUndefined()
  })

  it('holds the approval and unknown scenarios open and ends the draining one; only the unknown one lists no approval', () => {
    expect(isHeldOpenScenario('wait_reason_draining')).toBe(false)
    expect(isHeldOpenScenario('wait_reason_with_approval')).toBe(true)
    expect(isHeldOpenScenario('wait_reason_unknown')).toBe(true)
    expect(isNoApprovalScenario('wait_reason_draining')).toBe(true)
    expect(isNoApprovalScenario('wait_reason_with_approval')).toBe(false)
    expect(isNoApprovalScenario('wait_reason_unknown')).toBe(true)
  })

  it('the unknown constant is fixture-prefixed and outside the known wire set', () => {
    expect(FIXTURE_UNKNOWN_WAIT_REASON).toBe('fixture-unknown-reason')
    expect(isOperatorWaitReason(FIXTURE_UNKNOWN_WAIT_REASON)).toBe(false)
  })
})

describe('wait reason fixture scenarios — frames', () => {
  it('wait_reason_draining: the four reasons in order, then none, then output and a terminal succeeded', () => {
    const runId = waitReasonRunId('wait_reason_draining')
    const sse = serializeScenarioToSse('wait_reason_draining', runId)
    const server = serverFrames(sse)
    const browser = browserFrames(sse)

    expect(server[0]?.data.contractVersion).toBe(OPERATOR_CONTRACT_VERSION)
    expect(server.map(frame => frame.type)).toEqual(['ready', 'status', 'status', 'status', 'status', 'status', 'output', 'output', 'status'])
    expect(browser).toEqual(server)
    for (const frame of server.slice(1)) expect(frame.data.runId).toBe(runId)

    const statuses = statusDataOf(server)
    expect(statuses.map(status => status.status)).toEqual(['running', 'running', 'running', 'running', 'running', 'succeeded'])
    expect(statuses.map(status => status.waitReason)).toEqual([
      'agent-working',
      'awaiting-reply',
      'awaiting-background-task',
      'confirming-completion',
      undefined,
      undefined,
    ])
    // The fifth running frame is a real frame with the key absent, not a null or an empty string.
    expect(statuses[4] !== undefined && 'waitReason' in statuses[4]).toBe(false)
    expect(browserTerminalStatus(sse)?.status).toBe('succeeded')
  })

  it('wait_reason_draining: the browser reducer ends terminal with no wait reason on the entry', () => {
    const runId = waitReasonRunId('wait_reason_draining')
    let state: StreamState = {connection: 'connecting', runs: {}, retryCount: 0, shouldReconnect: false}
    const seen: (string | undefined)[] = []
    for (const frame of browserStreamFrames(serializeScenarioToSse('wait_reason_draining', runId))) {
      state = nextStreamState(state, frame)
      if (frame.type === 'status') seen.push((state.runs[runId] as {waitReason?: string} | undefined)?.waitReason)
    }
    expect(seen).toEqual(['agent-working', 'awaiting-reply', 'awaiting-background-task', 'confirming-completion', undefined, undefined])
    expect((state.runs[runId] as {terminal?: boolean} | undefined)?.terminal).toBe(true)
  })

  it('wait_reason_with_approval: a reason, an open approval, then waiting_for_approval with no reason', () => {
    const runId = waitReasonRunId('wait_reason_with_approval')
    const sse = serializeScenarioToSse('wait_reason_with_approval', runId)
    const server = serverFrames(sse)

    expect(server.map(frame => frame.type)).toEqual(['ready', 'status', 'approval', 'status'])
    expect(browserFrames(sse)).toEqual(server)
    const [running, waiting] = statusDataOf(server)
    expect(running?.status).toBe('running')
    expect(isOperatorWaitReason(running?.waitReason)).toBe(true)
    expect(waiting?.status).toBe('waiting_for_approval')
    // The raw record has no reason either, so the parser did not just drop it.
    expect(sse.split('\n\n').findLast(record => record.startsWith('event: status'))).not.toContain('waitReason')
    const approval = server[2]?.data
    expect(approval?.settled).toBe(false)
    expect(approval?.requestID).toBe(WAIT_REASON_APPROVAL_REQUEST_ID)
  })

  it('wait_reason_with_approval: the browser reducer drops the stored reason on waiting_for_approval', () => {
    const runId = waitReasonRunId('wait_reason_with_approval')
    let state: StreamState = {connection: 'connecting', runs: {}, retryCount: 0, shouldReconnect: false}
    const seen: (string | undefined)[] = []
    for (const frame of browserStreamFrames(serializeScenarioToSse('wait_reason_with_approval', runId))) {
      state = nextStreamState(state, frame)
      if (frame.type === 'status') seen.push((state.runs[runId] as {waitReason?: string} | undefined)?.waitReason)
    }
    expect(seen).toEqual(['awaiting-background-task', undefined])
  })

  it('wait_reason_unknown: one running frame with the unknown value on the wire, kept by neither parser', () => {
    const runId = waitReasonRunId('wait_reason_unknown')
    const sse = serializeScenarioToSse('wait_reason_unknown', runId)
    const server = serverFrames(sse)

    expect(server.map(frame => frame.type)).toEqual(['ready', 'status'])
    expect(browserFrames(sse)).toEqual(server)
    expect(sse).toContain(`"waitReason":"${FIXTURE_UNKNOWN_WAIT_REASON}"`)
    expect(server[1]?.data.status).toBe('running')
    expect(server[1]?.data.runId).toBe(runId)
    expect('waitReason' in (server[1]?.data ?? {})).toBe(false)
    expect(browserTerminalStatus(sse)?.waitReason).toBeUndefined()
  })

  it('the settle bytes are an approval settle frame then a running status with a known reason, in the wire shape', async () => {
    const {fixtureApprovalSettleBytes} = await import('../src/gateway/operator-fixture-sse.ts')
    const runId = waitReasonRunId('wait_reason_with_approval')
    const bytes = fixtureApprovalSettleBytes('wait_reason_with_approval', runId)
    expect(bytes).toBeDefined()
    const frames = serverFrames(bytes ?? '')
    expect(frames.map(frame => frame.type)).toEqual(['approval', 'status'])
    expect(browserFrames(bytes ?? '')).toEqual(frames)
    expect(frames[0]?.data).toEqual({runId, requestID: WAIT_REASON_APPROVAL_REQUEST_ID, settled: true})
    expect(frames[1]?.data.status).toBe('running')
    expect(isOperatorWaitReason(frames[1]?.data.waitReason)).toBe(true)
    expect(fixtureApprovalSettleBytes('wait_reason_draining', runId)).toBeUndefined()
    expect(fixtureApprovalSettleBytes('approval_flow', runId)).toBeUndefined()
    expect(fixtureApprovalSettleBytes('not_a_scenario', runId)).toBeUndefined()
  })
})

describe('wait reason fixture scenarios — routes', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('wait_reason_draining: paced two to three seconds per frame, then the stream ends normally with the scenario bytes', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    const {app, url} = await waitReasonHarness()
    const res = await app.request(url('wait_reason_draining', 'stream'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const pace = fixtureStreamPaceMs('wait_reason_draining') ?? 0
    const runId = waitReasonRunId('wait_reason_draining')
    const sse = serializeScenarioToSse('wait_reason_draining', runId)
    const records = sse.split('\n\n').filter(record => record !== '').map(record => `${record}\n\n`)
    const probe = probeStream(res)

    // The ready and first status records go out at once.
    await vi.advanceTimersByTimeAsync(0)
    expect(probe.state.text).toBe(records.slice(0, 2).join(''))
    expect(probe.state.text).toContain('"waitReason":"agent-working"')

    // The third record waits one pace; one millisecond short of it, nothing more has arrived.
    await vi.advanceTimersByTimeAsync(pace - 1)
    expect(probe.state.text).toBe(records.slice(0, 2).join(''))
    await vi.advanceTimersByTimeAsync(1)
    expect(probe.state.text).toBe(records.slice(0, 3).join(''))
    expect(probe.state.text).toContain('"waitReason":"awaiting-reply"')

    // Every later record is one pace apart too, and the stream then ends.
    await vi.advanceTimersByTimeAsync(pace * records.length)
    await probe.pump
    expect(probe.state.done).toBe(true)
    expect(probe.state.text).toBe(sse)
    expect(probe.state.text.trimEnd().split('\n\n').at(-1)).toContain('"status":"succeeded"')
  })

  it('wait_reason_draining: the whole paced stream equals the scenario bytes', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    const {app, url} = await waitReasonHarness()
    const res = await app.request(url('wait_reason_draining', 'stream'))
    expect(await readToEnd(res, 500)).toBe(serializeScenarioToSse('wait_reason_draining', waitReasonRunId('wait_reason_draining')))
  })

  it('wait_reason_unknown: serves the scenario bytes and holds the stream open', async () => {
    const {app, url} = await waitReasonHarness()
    const res = await app.request(url('wait_reason_unknown', 'stream'))
    expect(res.status).toBe(200)
    const {text, endedAfterBytes} = await firstChunkThenOpen(res)
    expect(text).toBe(serializeScenarioToSse('wait_reason_unknown', waitReasonRunId('wait_reason_unknown')))
    expect(endedAfterBytes).toBe(false)
  })

  it('wait_reason_with_approval: paced frames, then the stream stays open; the approvals list returns the approval', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    const {app, url} = await waitReasonHarness()
    const approvals = await app.request(url('wait_reason_with_approval', 'approvals'))
    expect(approvals.status).toBe(200)
    expect((await approvals.json() as {approvals: {requestID: string}[]}).approvals.map(approval => approval.requestID)).toEqual([WAIT_REASON_APPROVAL_REQUEST_ID])

    const probe = probeStream(await app.request(url('wait_reason_with_approval', 'stream')))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(probe.state.text).toBe(serializeScenarioToSse('wait_reason_with_approval', waitReasonRunId('wait_reason_with_approval')))

    // After the paced frames nothing more arrives, however long it waits, and the stream does not end.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(probe.state.done).toBe(false)
    expect(probe.state.text).toBe(serializeScenarioToSse('wait_reason_with_approval', waitReasonRunId('wait_reason_with_approval')))
    await probe.reader.cancel()
  })

  it('wait_reason_with_approval: settling the approval emits a settle frame and then running with a reason', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    const {app, fixtureSessionId, url} = await waitReasonHarness()
    const probe = probeStream(await app.request(url('wait_reason_with_approval', 'stream')))
    await vi.advanceTimersByTimeAsync(10_000)
    const beforeSettle = probe.state.text
    expect(statusDataOf(serverFrames(beforeSettle)).map(status => status.status)).toEqual(['running', 'waiting_for_approval'])

    const decision = await decideApproval(app, fixtureSessionId, 'wait_reason_with_approval')
    expect(decision.status).toBe(200)
    expect(await decision.json()).toEqual({state: 'claimed'})
    await vi.advanceTimersByTimeAsync(0)

    const followUp = probe.state.text.slice(beforeSettle.length)
    const frames = serverFrames(followUp)
    expect(frames.map(frame => frame.type)).toEqual(['approval', 'status'])
    expect(frames[0]?.data.settled).toBe(true)
    expect(frames[1]?.data.status).toBe('running')
    expect(isOperatorWaitReason(frames[1]?.data.waitReason)).toBe(true)
    expect(browserFrames(followUp)).toEqual(frames)
    expect(probe.state.done).toBe(false)
    await probe.reader.cancel()
  })

  it('wait_reason_with_approval: a decision made before the paced frames finish is held until they have, then emitted once', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    const {app, fixtureSessionId, url} = await waitReasonHarness()
    const probe = probeStream(await app.request(url('wait_reason_with_approval', 'stream')))

    expect((await decideApproval(app, fixtureSessionId, 'wait_reason_with_approval')).status).toBe(200)
    expect((await decideApproval(app, fixtureSessionId, 'wait_reason_with_approval')).status).toBe(200)
    await vi.advanceTimersByTimeAsync(0)
    expect(statusDataOf(serverFrames(probe.state.text)).map(status => status.status)).toEqual(['running'])

    await vi.advanceTimersByTimeAsync(20_000)
    expect(probe.state.done).toBe(false)
    const frames = serverFrames(probe.state.text)
    expect(frames.map(frame => frame.type)).toEqual(['ready', 'status', 'approval', 'status', 'approval', 'status'])
    expect(statusDataOf(frames).map(status => status.status)).toEqual(['running', 'waiting_for_approval', 'running'])
    await probe.reader.cancel()
  })

  it('reopening the stream replays the scenario, and a decision then settles only the new stream', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    const {app, fixtureSessionId, url} = await waitReasonHarness()
    const first = probeStream(await app.request(url('wait_reason_with_approval', 'stream')))
    await vi.advanceTimersByTimeAsync(10_000)
    const second = probeStream(await app.request(url('wait_reason_with_approval', 'stream')))
    await vi.advanceTimersByTimeAsync(10_000)
    const firstBytes = first.state.text

    await decideApproval(app, fixtureSessionId, 'wait_reason_with_approval')
    await vi.advanceTimersByTimeAsync(0)
    expect(second.state.text.length).toBeGreaterThan(firstBytes.length)
    expect(serverFrames(second.state.text).map(frame => frame.type).at(-1)).toBe('status')
    expect(first.state.text).toBe(firstBytes)
    await first.reader.cancel()
    await second.reader.cancel()
  })

  it('a decision on a run with no live stream still answers claimed', async () => {
    const {app, fixtureSessionId} = await waitReasonHarness()
    const decision = await app.request(
      `${FIXTURE_OPERATOR_PREFIX}/runs/${waitReasonRunId('wait_reason_with_approval')}/approvals/${WAIT_REASON_APPROVAL_REQUEST_ID}/decision?fixtureSessionId=${fixtureSessionId}`,
      {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({decision: 'once'})},
    )
    expect(decision.status).toBe(200)
    expect(await decision.json()).toEqual({state: 'claimed'})
  })

  it('a launched run with a wait reason scenario is served its own bytes', async () => {
    const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
    const {fixtureSessionId} = await (await app.request(`${FIXTURE_OPERATOR_PREFIX}/session`)).json() as {fixtureSessionId: string}
    const launch = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({scenario: 'wait_reason_unknown', idempotencyKey: 'fixture-idem-key-wait-reason-001', fixtureSessionId, csrfToken: 'fixture-csrf-placeholder', repo: 'fixture-org/fixture-repo', prompt: '[Fixture prompt]'}),
    })
    expect(launch.status).toBe(200)
    const {runId} = await launch.json() as {runId: string}
    const res = await app.request(`${FIXTURE_OPERATOR_PREFIX}/runs/${runId}/stream?fixtureSessionId=${fixtureSessionId}`)
    const {text, endedAfterBytes} = await firstChunkThenOpen(res)
    expect(text).toBe(serializeScenarioToSse('wait_reason_unknown', runId))
    expect(endedAfterBytes).toBe(false)
  })
})

describe('wait reason fixture scenarios — production artifacts carry no scenario names or row IDs', () => {
  it('web/dist, the service worker, and the shipped browser modules contain neither', async () => {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const files = ['web/dist/sw.js', 'web/dist/index.html', 'public/operator-stream.js', 'public/operator-launch.js', 'public/operator-run-index.js', 'public/operator-time.js']
    for (const file of await fs.readdir('web/dist/assets')) {
      if (file.endsWith('.js') || file.endsWith('.css')) files.push(path.join('web/dist/assets', file))
    }
    const needles = [...WAIT_REASON_KEYS, ...WAIT_REASON_KEYS.map(waitReasonRunId), FIXTURE_UNKNOWN_WAIT_REASON]
    for (const file of files) {
      const src = await fs.readFile(file, 'utf8')
      for (const needle of needles) expect(src, `${file} must not contain ${needle}`).not.toContain(needle)
    }
  })
})

it('simulates workflow acceptance only for fixture repositories', async () => {
  const app = await buildFixtureTestApp({fixtureHarnessEnabled: true, bindHost: '127.0.0.1'})
  const post = async (repo: string) => app.request(`${FIXTURE_OPERATOR_PREFIX}/dispatch`, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-csrf-token': 'fixture-csrf-placeholder'},
    body: JSON.stringify({repo, task: 'check', idempotencyKey: 'key'}),
  })
  const response = await post('fixture-org/fixture-repo')
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({outcome: {outcome: 'accepted', owner: 'fixture-org', repo: 'fixture-repo'}})
  expect((await post('other/repo')).status).toBe(404)
})
