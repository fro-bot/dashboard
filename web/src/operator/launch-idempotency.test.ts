/**
 * Behavioral tests for the launch idempotency key in public/operator-launch.js. They run the real
 * submit path with the stream module import and fetch stubbed, and fake only the timer functions.
 * The key travels in the JSON body (the field the gateway reads) and in the header. One key is held
 * for a (repo, prompt) submission until a definitive answer, so a re-click after a timeout or
 * network failure repeats the same launch instead of starting a second one.
 */

import {afterEach, describe, expect, it, vi} from 'vitest'

type LaunchModule = typeof import('../../../public/operator-launch.js')

// The specifier initOperatorLaunch imports (the core test pins streamModuleSpecifier() to it).
const STREAM_SPECIFIER = '/static/operator-stream.js?manual=1'

// The gateway rejects a longer key.
const GATEWAY_KEY_MAX_LENGTH = 256

// Comfortably past the launch request deadline.
const LAUNCH_TIMEOUT_MS = 60_000

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}})
}

/** A promise that never settles, as a stalled connection would. */
function never<T>(): Promise<T> {
  return new Promise<T>(() => {})
}

type Handler = (attempt: number) => Response | Promise<Response>

interface SentRun {
  readonly bodyKey: unknown
  readonly headerKey: unknown
  readonly repo: unknown
  readonly prompt: unknown
}

describe('launch idempotency key', () => {
  let launchModule: LaunchModule | undefined

  afterEach(() => {
    launchModule?.resetLaunchState()
    launchModule = undefined
    document.body.innerHTML = ''
    vi.useRealTimers()
    vi.doUnmock(STREAM_SPECIFIER)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  /** Mount over a `/runs` handler that gets the 1-based attempt number; two repos are on offer. */
  async function mount(
    runs: Handler = () => jsonResponse(202, {runId: 'run-idem-001'}),
    csrf: Handler = () => jsonResponse(200, {csrfToken: 'tok'}),
  ) {
    vi.doMock(STREAM_SPECIFIER, () => ({
      initOperatorStream: vi.fn(),
      takeUsableFinishedRun: vi.fn(() => undefined),
      pruneFinishedRuns: vi.fn(),
      clearFinishedRuns: vi.fn(),
      resetOutputView: vi.fn(),
    }))
    // The held key is module state: a fresh copy per test keeps one test's key out of the next.
    vi.resetModules()
    launchModule = await import('../../../public/operator-launch.js')

    const sent: SentRun[] = []
    const dispatches: RequestInit[] = []
    let csrfCalls = 0
    vi.stubGlobal('confirm', vi.fn(() => true))
    // Node's SHA-256 settles on the thread pool, outside the fake clock; an identity digest settles at once.
    vi.spyOn(globalThis.crypto.subtle, 'digest').mockImplementation(async (_, data) => (data as Uint8Array).slice().buffer)
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
      if (input.endsWith('/session/csrf')) return csrf(++csrfCalls)
      if (input.endsWith('/repos')) {
        return jsonResponse(200, [{owner: 'fro-bot', repo: 'agent'}, {owner: 'fro-bot', repo: 'dashboard'}])
      }
      if (input.endsWith('/dispatch') || input.endsWith('/runs')) {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        if (input === '/operator/dispatch') dispatches.push(init)
        sent.push({
          bodyKey: body.idempotencyKey,
          headerKey: (init.headers as Record<string, string>)['idempotency-key'],
          repo: body.repo,
          prompt: body.prompt,
        })
        return runs(sent.length)
      }
      return jsonResponse(404, {})
    }))
    document.body.innerHTML = `
      <div id="repo-picker-container"></div>
      <form id="launch-form">
        <fieldset id="launch-mode"><input type="radio" name="mode" value="workflow"></fieldset>
        <textarea id="launch-prompt" name="prompt"></textarea>
        <div id="launch-prompt-status" role="status"></div>
        <div id="launch-error" role="alert" hidden></div>
        <button type="submit" disabled>Launch</button>
      </form>
      <div data-role="run-index-list"></div>`

    const mountInit = () => launchModule?.initOperatorLaunch({onRunLaunched: vi.fn()})
    await mountInit()
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})

    const form = document.querySelector<HTMLFormElement>('#launch-form') as HTMLFormElement
    const textarea = document.querySelector<HTMLTextAreaElement>('#launch-prompt') as HTMLTextAreaElement
    const results: unknown[] = []
    form.addEventListener('workflow-result', event => results.push((event as CustomEvent).detail))
    const starts: unknown[] = []
    form.addEventListener('workflow-start', event => starts.push((event as CustomEvent).detail))
    const timeoutMs = launchModule.LAUNCH_FETCH_TIMEOUT_MS

    const flush = async () => {
      for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(0)
    }
    return {
      sent,
      dispatches,
      results,
      starts,
      form,
      textarea,
      remount: async () => {
        vi.useRealTimers()
        await mountInit()
        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
      },
      /** Submit and let the request settle; `stall` runs the clock past the deadline first. */
      submit: async (prompt = 'a prompt', options: {repo?: string; stall?: boolean} = {}) => {
        const select = document.querySelector<HTMLSelectElement>('#launch-repo-select')
        if (options.repo !== undefined && select !== null) select.value = options.repo
        textarea.value = prompt
        form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}))
        await flush()
        if (options.stall === true) await vi.advanceTimersByTimeAsync(timeoutMs + 1)
        await flush()
      },
    }
  }

  const keysOf = (sent: readonly SentRun[]) => sent.map(run => run.bodyKey)

  const workflow = () => document.querySelector('[value="workflow"]') as HTMLInputElement
  const accepted = {outcome: {outcome: 'accepted', owner: 'fro-bot', repo: 'agent', runUrl: 'https://evil.example'}}

  it('reuses the dispatch key after CSRF refresh and a lost reply without streaming', async () => {
    const m = await mount(attempt => {
      if (attempt === 1) return jsonResponse(400, {})
      if (attempt === 2) throw new Error('lost')
      return jsonResponse(200, accepted)
    })
    workflow().checked = true
    await m.submit()
    expect(m.results).toEqual([{repo: 'fro-bot/agent', accepted: false}])
    await m.submit()
    expect(m.dispatches).toHaveLength(3)
    for (const request of m.dispatches) {
      expect(request).toMatchObject({method: 'POST', credentials: 'include', redirect: 'error', headers: {'x-csrf-token': 'tok'}})
      expect(JSON.parse(String(request.body))).toEqual({repo: 'fro-bot/agent', task: 'a prompt', idempotencyKey: expect.any(String)})
    }
    expect(new Set(keysOf(m.sent)).size).toBe(1)
    expect(m.results[1]).toEqual({repo: 'fro-bot/agent', accepted: true, priorUncertain: true})
    expect(globalThis.confirm).toHaveBeenCalledOnce()
    expect(m.form.querySelector('button')?.textContent).toBe('Launch')
    expect(document.querySelector('[data-testid="run-card"]')).toBeNull()
    expect(m.textarea.value).toBe('')
  })

  it('retains the key if a refresh fails between a lost dispatch response and its retry', async () => {
    const m = await mount(attempt => attempt === 1 ? jsonResponse(502, {}) : jsonResponse(200, accepted))
    workflow().checked = true
    await m.submit()
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new Error('offline'))
    await m.submit()
    await m.submit()
    expect(m.dispatches).toHaveLength(2)
    expect(new Set(keysOf(m.sent)).size).toBe(1)
  })

  it('blocks concurrent workflow submissions and separates gateway retry identity', async () => {
    const m = await mount(() => never<Response>())
    workflow().checked = true
    await m.submit()
    await m.submit('a prompt', {stall: true})
    expect(m.sent).toHaveLength(1)
    workflow().checked = false
    await m.submit('a prompt', {stall: true})
    expect(new Set(keysOf(m.sent)).size).toBe(2)
  })

  it.each([
    [404, {}, 'Workflow dispatch is unavailable.'],
    [429, {}, 'rate limit'],
    [500, {}, 'uncertain'],
    [200, {outcome: {outcome: 'workflow-not-found'}}, 'Workflow not found'],
    [200, {outcome: {outcome: 'github-unavailable'}}, 'uncertain'],
    [200, {outcome: {outcome: 'accepted'}}, 'uncertain'],
    [200, {outcome: {outcome: 'future'}}, 'The workflow request was not accepted.'],
    [200, {outcome: {outcome: ''}}, 'uncertain'],
    [200, {}, 'uncertain'],
    [200, {outcome: {...accepted.outcome, repo: 'other'}}, 'uncertain'],
    [200, {outcome: {outcome: 'missing-actions-permission'}}, 'permission to run Actions'],
    [400, {}, 'rejected'],
  ] as const)('does not announce acceptance for %s %j', async (status, body, text) => {
    const m = await mount(() => jsonResponse(status, body))
    workflow().checked = true
    await m.submit()
    if (text === 'uncertain') expect(m.results).toEqual([{repo: 'fro-bot/agent', accepted: false}])
    else {
      expect(m.form.textContent).toContain(text)
      expect(m.results).toEqual([])
    }
    expect(m.textarea.value).toBe('a prompt')
    expect(m.form.textContent).not.toContain('future')
    expect(m.form.textContent).not.toContain('earlier')
  })

  it('keeps an uncertain dispatch key across a gateway launch and another accepted workflow', async () => {
    const m = await mount(attempt => {
      if (attempt === 1) return jsonResponse(500, {})
      if (attempt === 2) return jsonResponse(202, {runId: 'run-idem-001'})
      return jsonResponse(200, accepted)
    })
    workflow().checked = true
    await m.submit()
    workflow().checked = false
    await m.submit()
    expect(document.querySelector('[data-testid="run-card"]')).not.toBeNull()
    workflow().checked = true
    await m.submit('another task')
    workflow().checked = true
    await m.submit()
    const keys = keysOf(m.sent)
    expect(keys[3]).toBe(keys[0])
    expect(new Set(keys.slice(0, 3)).size).toBe(3)
  })

  it.each([
    [404, {}, 'Workflow dispatch is unavailable.'],
    [429, {}, 'rate limit'],
    [200, {outcome: {outcome: 'workflow-not-found'}}, 'Workflow not found'],
    [200, {outcome: {outcome: 'future'}}, 'was not accepted'],
  ] as const)('keeps an uncertain key and the uncertainty through a later %s %j', async (status, body, text) => {
    const m = await mount(attempt => {
      if (attempt === 1) throw new Error('lost')
      if (attempt === 2) return jsonResponse(status, body)
      return jsonResponse(200, accepted)
    })
    workflow().checked = true
    await m.submit()
    await m.submit()
    expect(m.form.textContent).toContain(text)
    expect(m.form.textContent).not.toContain('earlier')
    expect(m.results.at(-1)).toEqual({repo: 'fro-bot/agent', accepted: false, priorUncertain: true})
    await m.submit()
    expect(m.results.at(-1)).toEqual({repo: 'fro-bot/agent', accepted: true, priorUncertain: true})
    expect(new Set(keysOf(m.sent)).size).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(globalThis.confirm).toHaveBeenCalledTimes(2)
    workflow().checked = true
    await m.submit()
    expect(new Set(keysOf(m.sent)).size).toBe(2)
    expect(m.results.at(-1)).toEqual({repo: 'fro-bot/agent', accepted: true})
    expect(globalThis.confirm).toHaveBeenCalledTimes(2)
  })

  it.each([
    [500, {}],
    [200, {outcome: {outcome: 'github-unavailable'}}],
  ] as const)('asks before retrying an unresolved %s %j, and a cancel sends nothing', async (status, body) => {
    const m = await mount(attempt => attempt === 2 ? jsonResponse(404, {}) : jsonResponse(status, body))
    workflow().checked = true
    await m.submit()
    await m.submit()
    const error = m.form.textContent
    expect(error).toContain('Workflow dispatch is unavailable.')
    expect(m.results.at(-1)).toEqual({repo: 'fro-bot/agent', accepted: false, priorUncertain: true})
    const results = [...m.results]
    const calls = vi.mocked(globalThis.fetch).mock.calls.length
    vi.mocked(globalThis.confirm).mockReturnValueOnce(false)
    await m.submit()
    expect(globalThis.confirm).toHaveBeenLastCalledWith(
      'Retrying may start a second workflow run. Check GitHub Actions for the earlier attempt first. Retry anyway?',
    )
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(calls)
    expect(m.form.textContent).toBe(error)
    expect(m.results).toEqual(results)
    expect(m.starts).toEqual([{priorUncertain: false}, {priorUncertain: true}])
    expect(m.form.querySelector('button')?.disabled).toBe(false)
    await m.submit()
    expect(m.dispatches).toHaveLength(3)
    expect(new Set(keysOf(m.sent)).size).toBe(1)
  })

  it('retries a fresh 429 with the same key and no prior-uncertainty event', async () => {
    const m = await mount(attempt => attempt === 1 ? jsonResponse(429, {}) : jsonResponse(200, accepted))
    workflow().checked = true
    await m.submit()
    expect(m.results).toEqual([])
    await m.submit()
    expect(new Set(keysOf(m.sent)).size).toBe(1)
    expect(globalThis.confirm).not.toHaveBeenCalled()
  })

  it.each([
    [200, accepted],
    [200, {outcome: {outcome: 'workflow-not-found'}}],
    [200, {outcome: {outcome: 'future'}}],
    [404, {}],
  ] as const)('releases a fresh key and its timer after %s %j', async (status, body) => {
    const m = await mount(() => jsonResponse(status, body))
    workflow().checked = true
    await m.submit()
    expect(vi.getTimerCount()).toBe(0)
    workflow().checked = true
    await m.submit()
    expect(new Set(keysOf(m.sent)).size).toBe(2)
    expect(globalThis.confirm).not.toHaveBeenCalled()
    expect(m.starts).toEqual([{priorUncertain: false}, {priorUncertain: false}])
  })

  it('expires an idle uncertain key 10 minutes after its last reply, not after minting', async () => {
    const m = await mount(attempt => {
      if (attempt === 1) throw new Error('lost')
      if (attempt === 2) return jsonResponse(429, {})
      return jsonResponse(500, {})
    })
    workflow().checked = true
    await m.submit()
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    await m.submit()
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    await m.submit()
    expect(new Set(keysOf(m.sent)).size).toBe(1)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(vi.getTimerCount()).toBe(0)
    const calls = vi.mocked(globalThis.fetch).mock.calls.length
    vi.mocked(globalThis.confirm).mockReturnValueOnce(false)
    await m.submit()
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(calls)
    expect(m.starts).toHaveLength(3)
    await m.submit()
    expect(globalThis.confirm).toHaveBeenCalledTimes(4)
    expect(m.starts.at(-1)).toEqual({priorUncertain: true})
    expect(new Set(keysOf(m.sent)).size).toBe(2)
  })

  it('does not expire a key while a request using it is in flight', async () => {
    const m = await mount(attempt => attempt === 2 ? never<Response>() : jsonResponse(500, {}))
    workflow().checked = true
    await m.submit()
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
    await m.submit('a prompt', {stall: true})
    await m.submit()
    expect(new Set(keysOf(m.sent)).size).toBe(1)
  })

  it('keeps an uncertain key across many other tasks that hit the rate limit', async () => {
    const m = await mount(attempt => {
      if (attempt === 1) throw new Error('lost')
      return attempt < 18 ? jsonResponse(429, {}) : jsonResponse(200, accepted)
    })
    workflow().checked = true
    await m.submit()
    for (let i = 0; i < 16; i++) await m.submit(`task ${i}`)
    await m.submit()
    const keys = keysOf(m.sent)
    expect(keys).toHaveLength(18)
    expect(keys[17]).toBe(keys[0])
    expect(new Set(keys).size).toBe(17)
  })

  it('an accepted workflow does not drop a held gateway key', async () => {
    const m = await mount(attempt => {
      if (attempt === 1) throw new Error('lost')
      if (attempt === 2) return jsonResponse(200, accepted)
      return jsonResponse(202, {runId: 'run-idem-030'})
    })
    await m.submit()
    workflow().checked = true
    await m.submit('another task')
    expect(m.results).toEqual([{repo: 'fro-bot/agent', accepted: true}])
    await m.submit()
    const keys = keysOf(m.sent)
    expect(keys[2]).toBe(keys[0])
    expect(keys[1]).not.toBe(keys[0])
  })

  it.each([
    ['accepted', jsonResponse(200, accepted)],
    ['github-unavailable', jsonResponse(200, {outcome: {outcome: 'github-unavailable'}})],
    ['lost', undefined],
  ] as const)('a remount cannot resend a pending workflow, and its stale %s reply needs confirmation', async (_, stale) => {
    let answerStale: (response: Response) => void = () => {}
    let loseStale: (error: Error) => void = () => {}
    const m = await mount(attempt => {
      if (attempt === 1) {
        return new Promise<Response>((resolve, reject) => {
          answerStale = resolve
          loseStale = reject
        })
      }
      return jsonResponse(200, accepted)
    })
    workflow().checked = true
    await m.submit()
    launchModule?.resetLaunchState()
    await m.remount()
    expect(m.form.querySelector('button')?.textContent).toBe('Launch')
    const calls = vi.mocked(globalThis.fetch).mock.calls.length
    await m.submit()
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(calls)
    expect(m.form.textContent).toContain('This workflow request is still in progress.')
    expect(m.starts).toEqual([{priorUncertain: false}])

    if (stale === undefined) loseStale(new Error('lost'))
    else answerStale(stale)
    await vi.advanceTimersByTimeAsync(0)
    expect(m.results).toEqual([])
    vi.mocked(globalThis.confirm).mockReturnValueOnce(false)
    await m.submit()
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(calls)
    expect(m.starts).toHaveLength(1)
    await m.submit()

    expect(globalThis.confirm).toHaveBeenCalledTimes(2)
    expect(m.starts.at(-1)).toEqual({priorUncertain: true})
    expect(m.results.at(-1)).toEqual({repo: 'fro-bot/agent', accepted: true, priorUncertain: true})
    expect(new Set(keysOf(m.sent)).size).toBe(1)
    expect(m.sent).toHaveLength(2)
    expect((m.form.querySelector('#launch-mode') as HTMLFieldSetElement).disabled).toBe(false)
  })

  it.each([
    ['a fresh submit', false, 1],
    ['a retry of an unresolved request', true, 1],
    ['the automatic retry after a 400', false, 2],
  ] as const)('a teardown during the CSRF refresh before %s sends nothing more', async (_, unresolved, heldCsrf) => {
    let releaseCsrf: (response: Response) => void = () => {}
    let csrfCount = 0
    const m = await mount(
      attempt => (unresolved && attempt === 1) ? jsonResponse(500, {}) : jsonResponse(400, {}),
      () => {
        csrfCount++
        const target = (unresolved ? 1 : 0) + heldCsrf
        if (csrfCount !== target) return jsonResponse(200, {csrfToken: 'tok'})
        return new Promise<Response>(resolve => {
          releaseCsrf = resolve
        })
      },
    )
    workflow().checked = true
    if (unresolved) await m.submit()
    const before = m.dispatches.length
    await m.submit()
    launchModule?.resetLaunchState()
    const button = m.form.querySelector('button') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    releaseCsrf(jsonResponse(200, {csrfToken: 'tok'}))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(m.dispatches).toHaveLength(before + heldCsrf - 1)
    expect(button.disabled).toBe(true)
    expect(button.textContent).toBe('Requesting workflow…')
    await m.remount()
    expect(button.disabled).toBe(false)
    await m.submit()
    const keys = keysOf(m.sent)
    if (unresolved) expect(keys.at(-1)).toBe(keys[0])
    if (heldCsrf === 2) expect(keys.at(-1)).not.toBe(keys[0])
  })

  it('enables Launch only once the submit listener is attached', async () => {
    const m = await mount()
    launchModule?.resetLaunchState()
    const button = m.form.querySelector('button') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    const original = m.form.addEventListener.bind(m.form)
    const enabledAt: boolean[] = []
    vi.spyOn(m.form, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'submit') enabledAt.push(!button.disabled)
      original(type, listener, options)
    })
    await m.remount()
    expect(enabledAt).toEqual([false])
    expect(button.disabled).toBe(false)
  })

  it('matches retries on the trimmed task and still sends the task as typed', async () => {
    const m = await mount(() => jsonResponse(500, {}))
    workflow().checked = true
    await m.submit('  a prompt\n')
    await m.submit('a prompt')
    expect(new Set(keysOf(m.sent)).size).toBe(1)
    expect(m.dispatches.map(request => JSON.parse(String(request.body)).task)).toEqual(['  a prompt\n', 'a prompt'])
    expect(vi.mocked(globalThis.crypto.subtle.digest).mock.calls.map(([algorithm]) => algorithm)).toEqual(['SHA-256', 'SHA-256'])
  })

  it('sends the key in the JSON body, outside fixture mode, and in the header', async () => {
    const m = await mount()
    await m.submit()

    expect(m.sent).toHaveLength(1)
    const [run] = m.sent
    expect(typeof run?.bodyKey).toBe('string')
    expect((run?.bodyKey as string).length).toBeGreaterThan(0)
    expect((run?.bodyKey as string).length).toBeLessThanOrEqual(GATEWAY_KEY_MAX_LENGTH)
    expect(run?.headerKey).toBe(run?.bodyKey)
  })

  it('a re-click with the same repo and prompt after a timeout sends the same key', async () => {
    const m = await mount(attempt => (attempt === 1 ? never<Response>() : jsonResponse(202, {runId: 'run-idem-002'})))
    await m.submit('same prompt', {stall: true})
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(2)
    expect(typeof m.sent[0]?.bodyKey).toBe('string')
    expect(m.sent[1]?.bodyKey).toBe(m.sent[0]?.bodyKey)
    expect(m.sent[1]?.headerKey).toBe(m.sent[0]?.bodyKey)
  })

  it('a re-click after a network failure sends the same key', async () => {
    const m = await mount(attempt => {
      if (attempt === 1) throw new TypeError('network down')
      return jsonResponse(202, {runId: 'run-idem-003'})
    })
    await m.submit('same prompt')
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(2)
    expect(typeof m.sent[0]?.bodyKey).toBe('string')
    expect(m.sent[1]?.bodyKey).toBe(m.sent[0]?.bodyKey)
  })

  it('a re-click that times out again keeps the same key for the next try', async () => {
    const m = await mount(attempt => (attempt <= 2 ? never<Response>() : jsonResponse(202, {runId: 'run-idem-004'})))
    await m.submit('same prompt', {stall: true})
    await m.submit('same prompt', {stall: true})
    await m.submit('same prompt')

    expect(typeof m.sent[0]?.bodyKey).toBe('string')
    expect(new Set(keysOf(m.sent)).size).toBe(1)
    expect(m.sent).toHaveLength(3)
  })

  it('a changed prompt after a timeout gets a new key', async () => {
    const m = await mount(attempt => (attempt === 1 ? never<Response>() : jsonResponse(202, {runId: 'run-idem-005'})))
    await m.submit('first prompt', {stall: true})
    await m.submit('first prompt!')

    expect(m.sent).toHaveLength(2)
    expect(m.sent[1]?.bodyKey).not.toBe(m.sent[0]?.bodyKey)
  })

  it('a changed repo after a timeout gets a new key', async () => {
    const m = await mount(attempt => (attempt === 1 ? never<Response>() : jsonResponse(202, {runId: 'run-idem-006'})))
    await m.submit('same prompt', {repo: 'fro-bot/agent', stall: true})
    await m.submit('same prompt', {repo: 'fro-bot/dashboard'})

    expect(m.sent).toHaveLength(2)
    expect(m.sent[0]?.repo).toBe('fro-bot/agent')
    expect(m.sent[1]?.repo).toBe('fro-bot/dashboard')
    expect(m.sent[1]?.bodyKey).not.toBe(m.sent[0]?.bodyKey)
  })

  it('going back to the original prompt after a change does not revive the old key', async () => {
    const m = await mount(attempt => (attempt <= 2 ? never<Response>() : jsonResponse(202, {runId: 'run-idem-007'})))
    await m.submit('first prompt', {stall: true})
    await m.submit('second prompt', {stall: true})
    await m.submit('first prompt')

    expect(new Set(keysOf(m.sent)).size).toBe(3)
  })

  it.each([
    ['a generic 400', () => jsonResponse(400, {error: 'bad request'})],
    ['a prompt rejection', () => jsonResponse(400, {error: 'bad request', reason: 'prompt-too-long'})],
    ['a 404', () => jsonResponse(404, {})],
    ['a 500', () => jsonResponse(500, {})],
    ['a 202 without a run id', () => jsonResponse(202, {})],
  ])('after %s the next submit gets a new key', async (_name, respond) => {
    const m = await mount(() => respond())
    await m.submit('same prompt')
    const firstAnswerCount = m.sent.length
    await m.submit('same prompt')

    const first = keysOf(m.sent.slice(0, firstAnswerCount))
    const second = keysOf(m.sent.slice(firstAnswerCount))
    expect(new Set(first).size).toBe(1)
    expect(new Set(second).size).toBe(1)
    expect(second[0]).not.toBe(first[0])
  })

  it('after a timeout followed by a definitive answer, the next submit gets a new key', async () => {
    const m = await mount(attempt => {
      if (attempt === 1) return never<Response>()
      return jsonResponse(404, {})
    })
    await m.submit('same prompt', {stall: true})
    await m.submit('same prompt')
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(3)
    expect(m.sent[1]?.bodyKey).toBe(m.sent[0]?.bodyKey)
    expect(m.sent[2]?.bodyKey).not.toBe(m.sent[1]?.bodyKey)
  })

  it('after a successful launch the next launch gets a new key', async () => {
    const m = await mount()
    await m.submit('same prompt')
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(2)
    expect(m.sent[1]?.bodyKey).not.toBe(m.sent[0]?.bodyKey)
  })

  it('a timeout followed by success releases the key', async () => {
    const m = await mount(attempt => (attempt === 1 ? never<Response>() : jsonResponse(202, {runId: 'run-idem-009'})))
    await m.submit('same prompt', {stall: true})
    await m.submit('same prompt')
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(3)
    expect(m.sent[1]?.bodyKey).toBe(m.sent[0]?.bodyKey)
    expect(m.sent[2]?.bodyKey).not.toBe(m.sent[1]?.bodyKey)
  })

  it('the CSRF retry carries the same key in the body as the first request', async () => {
    const m = await mount(attempt => (attempt === 1 ? new Response(null, {status: 400}) : jsonResponse(202, {runId: 'run-idem-010'})))
    await m.submit()

    expect(m.sent).toHaveLength(2)
    expect(typeof m.sent[0]?.bodyKey).toBe('string')
    expect(m.sent[1]?.bodyKey).toBe(m.sent[0]?.bodyKey)
    expect(m.sent[1]?.headerKey).toBe(m.sent[0]?.headerKey)
  })

  it('a timeout on the CSRF retry keeps the key for the next click', async () => {
    const m = await mount(attempt => {
      if (attempt === 1) return new Response(null, {status: 400})
      if (attempt === 2) return never<Response>()
      return jsonResponse(202, {runId: 'run-idem-011'})
    })
    await m.submit('same prompt', {stall: true})
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(3)
    expect(typeof m.sent[0]?.bodyKey).toBe('string')
    expect(new Set(keysOf(m.sent)).size).toBe(1)
  })

  it('resetting the form drops the held key', async () => {
    const m = await mount(attempt => (attempt === 1 ? never<Response>() : jsonResponse(202, {runId: 'run-idem-012'})))
    await m.submit('same prompt', {stall: true})
    m.form.reset()
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(2)
    expect(m.sent[1]?.bodyKey).not.toBe(m.sent[0]?.bodyKey)
  })

  it('a 429 keeps the key, shows the rate-limited copy, and the next click reuses the key', async () => {
    const m = await mount(attempt => (attempt === 1 ? jsonResponse(429, {}) : jsonResponse(202, {runId: 'run-idem-014'})))
    await m.submit('same prompt')

    expect(document.querySelector('#launch-error')?.textContent).toBe('Too many launch requests. Please wait before trying again.')
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(2)
    expect(typeof m.sent[0]?.bodyKey).toBe('string')
    expect(m.sent[1]?.bodyKey).toBe(m.sent[0]?.bodyKey)
  })

  it.each([502, 503, 504])('a %i keeps the key, and the next click reuses it', async status => {
    const m = await mount(attempt => (attempt === 1 ? jsonResponse(status, {}) : jsonResponse(202, {runId: 'run-idem-020'})))
    await m.submit('same prompt')
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(2)
    expect(typeof m.sent[0]?.bodyKey).toBe('string')
    expect(m.sent[1]?.bodyKey).toBe(m.sent[0]?.bodyKey)
  })

  it('a launch that succeeds after teardown keeps its key, so the same repo and prompt after a remount dedupes', async () => {
    let answerStale: (response: Response) => void = () => {}
    const m = await mount(attempt => {
      if (attempt === 1) {
        return new Promise<Response>(resolve => {
          answerStale = resolve
        })
      }
      return jsonResponse(202, {runId: 'run-idem-021'})
    })
    await m.submit('same prompt')
    launchModule?.resetLaunchState()
    await m.remount()

    answerStale(jsonResponse(202, {runId: 'run-idem-021'}))
    await vi.advanceTimersByTimeAsync(0)
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(2)
    expect(typeof m.sent[0]?.bodyKey).toBe('string')
    expect(m.sent[1]?.bodyKey).toBe(m.sent[0]?.bodyKey)
  })

  it('a launch torn down in flight keeps its key for the same repo and prompt after a remount', async () => {
    const m = await mount(attempt => (attempt === 1 ? never<Response>() : jsonResponse(202, {runId: 'run-idem-015'})))
    await m.submit('same prompt')
    launchModule?.resetLaunchState()
    await m.remount()
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(2)
    expect(typeof m.sent[0]?.bodyKey).toBe('string')
    expect(m.sent[1]?.bodyKey).toBe(m.sent[0]?.bodyKey)
  })

  it('a changed prompt after a teardown and remount still gets a new key', async () => {
    const m = await mount(attempt => (attempt === 1 ? never<Response>() : jsonResponse(202, {runId: 'run-idem-016'})))
    await m.submit('first prompt')
    launchModule?.resetLaunchState()
    await m.remount()
    await m.submit('another prompt')

    expect(m.sent).toHaveLength(2)
    expect(m.sent[1]?.bodyKey).not.toBe(m.sent[0]?.bodyKey)
  })

  it('a definitive answer that reaches the stale submit after a remount releases its key', async () => {
    let answerStale: (response: Response) => void = () => {}
    const m = await mount(attempt => {
      if (attempt === 1) {
        return new Promise<Response>(resolve => {
          answerStale = resolve
        })
      }
      return jsonResponse(202, {runId: 'run-idem-017'})
    })
    await m.submit('same prompt')
    launchModule?.resetLaunchState()
    await m.remount()

    answerStale(jsonResponse(404, {}))
    await vi.advanceTimersByTimeAsync(0)
    await m.submit('same prompt')

    expect(m.sent).toHaveLength(2)
    expect(typeof m.sent[0]?.bodyKey).toBe('string')
    expect(m.sent[1]?.bodyKey).not.toBe(m.sent[0]?.bodyKey)
  })

  it('a stale submit does not release or clear the key a newer submit holds', async () => {
    let answerStale: (response: Response) => void = () => {}
    const m = await mount(attempt => {
      if (attempt === 1) {
        return new Promise<Response>(resolve => {
          answerStale = resolve
        })
      }
      return attempt === 2 ? never<Response>() : jsonResponse(202, {runId: 'run-idem-018'})
    })
    await m.submit('stale prompt')
    launchModule?.resetLaunchState()
    await m.remount()
    await m.submit('newer prompt')

    // The stale submit ends with a definitive answer for a different key, then the newer one times out.
    answerStale(jsonResponse(404, {}))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(LAUNCH_TIMEOUT_MS + 1)
    await m.submit('newer prompt')

    expect(m.sent).toHaveLength(3)
    expect(typeof m.sent[1]?.bodyKey).toBe('string')
    expect(m.sent[2]?.bodyKey).toBe(m.sent[1]?.bodyKey)
    expect(m.sent[1]?.bodyKey).not.toBe(m.sent[0]?.bodyKey)
  })

  it('a stale submit that times out does not clear the key a newer submit holds', async () => {
    const m = await mount(attempt => (attempt <= 2 ? never<Response>() : jsonResponse(202, {runId: 'run-idem-019'})))
    await m.submit('stale prompt')
    launchModule?.resetLaunchState()
    await m.remount()
    await m.submit('newer prompt')

    // Both requests pass their deadline together; both are indeterminate.
    await vi.advanceTimersByTimeAsync(LAUNCH_TIMEOUT_MS + 1)
    await m.submit('newer prompt')

    expect(m.sent).toHaveLength(3)
    expect(typeof m.sent[1]?.bodyKey).toBe('string')
    expect(m.sent[2]?.bodyKey).toBe(m.sent[1]?.bodyKey)
  })
})
