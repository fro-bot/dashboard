/**
 * The approval prompt shows what a request names (`target`) as inert text, and a request the gateway will
 * only reject says so. Real stream module and real approval client; only `fetch` is a stub.
 */

import {afterEach, describe, expect, it, vi} from 'vitest'
import {
  buildApprovalClient,
  initOperatorStream,
  parseSseFrame,
  PINNED_CONTRACT_VERSION,
  renderApprovalPrompt,
} from '../../../public/operator-stream.js'

const RUN_ID = 'run-target'
const URL_TARGET = 'https://example.com/a?x=<img src=y>'
const sse = (event: string, payload: unknown) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

function stubGateway(frames: string, approvals: unknown[], decisions: {status: number; body: unknown}[] = []) {
  const sent: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/stream')) {
      const body = new ReadableStream({start: controller => controller.enqueue(new TextEncoder().encode(frames))})
      return new Response(body, {headers: {'content-type': 'text/event-stream'}})
    }
    if (url.endsWith('/session/csrf')) return new Response(JSON.stringify({csrfToken: 'tok'}))
    if (url.endsWith('/approvals')) return new Response(JSON.stringify({approvals}))
    if (url.endsWith('/decision')) {
      sent.push(JSON.parse(String(init?.body)))
      const reply = decisions[sent.length - 1] ?? {status: 200, body: {state: 'claimed'}}
      return new Response(JSON.stringify(reply.body), {status: reply.status})
    }
    return new Response('{}', {status: 404})
  })
  return sent
}

/** The action text of the prompt a live stream renders. */
async function promptFromStream(frames: string, approvals: unknown[]) {
  stubGateway(frames, approvals)
  const approvalsEl = document.createElement('div')
  document.body.append(approvalsEl)
  const handle = initOperatorStream({
    runId: RUN_ID,
    statusEl: document.createElement('span'),
    noticeEl: document.createElement('div'),
    // The declared type narrows `hidden`; the element is the real one.
    approvalsEl: approvalsEl as HTMLElement & {hidden: boolean},
  })
  try {
    return await vi.waitFor(() => {
      const action = approvalsEl.querySelector('.approval-prompt-action')
      expect(action).not.toBeNull()
      return action as HTMLElement
    })
  } finally {
    handle.close()
  }
}

const ready = sse('ready', {contractVersion: PINNED_CONTRACT_VERSION})
const status = sse('status', {
  runId: RUN_ID,
  entityRef: 'o/r',
  surface: 'web',
  phase: 'EXECUTING',
  status: 'waiting_for_approval',
  startedAt: '2026-06-20T10:00:00Z',
  stale: false,
})
const request = {requestID: 'req-1', permission: 'webfetch', target: URL_TARGET}

describe('approval target', () => {
  it('is shown as text from a live approval frame', async () => {
    const action = await promptFromStream(
      ready + status + sse('approval', {runId: RUN_ID, ...request, settled: false}),
      [],
    )
    expect(action.textContent).toBe(URL_TARGET)
    expect(action.parentElement?.textContent).toContain('webfetch')
    expect(action.children).toHaveLength(0)
  })

  it('is shown for an approval recovered from the pending list', async () => {
    const action = await promptFromStream(ready + status, [request])
    expect(action.textContent).toBe(URL_TARGET)
  })

  it('rejects a live frame whose target is not a string', () => {
    const frame = parseSseFrame(sse('approval', {runId: RUN_ID, ...request, target: 7, settled: false}).trim())
    expect(frame?.success).toBe(false)
  })
})

describe('a request that can only be rejected', () => {
  function mount(decisions: {status: number; body: unknown}[]) {
    const sent = stubGateway('', [], decisions)
    const prompt = renderApprovalPrompt(
      {runId: RUN_ID, ...request, settled: false},
      RUN_ID,
      buildApprovalClient(),
      () => {},
    ) as HTMLElement
    const button = (name: string) => prompt.querySelector<HTMLButtonElement>(`.approval-prompt-btn-${name}`)
    return {sent, prompt, button}
  }
  const rejectOnly = {status: 409, body: {error: 'reject only'}}

  it.each(['once', 'always'])('drops approve after a refused "%s" and still rejects', async decision => {
    const {sent, prompt, button} = mount([rejectOnly])
    button(decision)?.click()
    button('confirm')?.click()

    await vi.waitFor(() => expect(prompt.dataset.state).toBe('reject-only'))
    expect(prompt.querySelector('[role="status"]')?.textContent).toContain('can only be rejected')
    expect(button('once')).toBeNull()
    expect(button('always')).toBeNull()
    expect(prompt.querySelector<HTMLElement>('.approval-prompt-always-confirm')?.hidden).toBe(true)

    button('reject')?.click()
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]).toEqual({decision: 'reject'})
  })

  it('stays reject-only when the reject itself fails', async () => {
    const {prompt, button} = mount([rejectOnly, {status: 500, body: {}}])
    button('once')?.click()
    await vi.waitFor(() => expect(button('once')).toBeNull())
    button('reject')?.click()

    await vi.waitFor(() => expect(prompt.dataset.state).toBe('transport-failure'))
    expect(button('once')).toBeNull()
    expect(button('reject')?.disabled).toBe(false)
  })

  it('treats any other 409 as a retryable failure', async () => {
    const {prompt, button} = mount([{status: 409, body: {error: 'conflict'}}])
    button('once')?.click()
    await vi.waitFor(() => expect(prompt.dataset.state).toBe('transport-failure'))
    expect(button('once')).not.toBeNull()
  })
})
