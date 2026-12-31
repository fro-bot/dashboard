/**
 * Launching into a thread through the real browser launch client. Only `fetch` is a stub.
 */

import {afterEach, describe, expect, it, vi} from 'vitest'
import {buildLaunchClient, submitHeldLaunch, submitLaunch} from '../public/operator-launch.js'

interface Reply {
  status: number
  body: unknown
}

function stubGateway(replies: Reply[]) {
  const launches: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/session/csrf')) return new Response(JSON.stringify({csrfToken: 'tok'}))
    launches.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    const reply = replies[launches.length - 1] ?? replies.at(-1) ?? {status: 500, body: {}}
    return new Response(JSON.stringify(reply.body), {status: reply.status})
  })
  return launches
}

const accepted = {status: 202, body: {runId: 'run-waiting-turn', threadId: '1000'}}
const params = {repo: 'octo/repo', prompt: 'go', threadId: '1000'}

afterEach(() => vi.unstubAllGlobals())

describe('launch into a thread', () => {
  it('sends the thread, and answers with the run and thread the gateway named', async () => {
    const launches = stubGateway([accepted])

    const outcome = await submitLaunch(buildLaunchClient(), params, 'key-1')

    expect(launches).toEqual([{repo: 'octo/repo', prompt: 'go', threadId: '1000', idempotencyKey: 'key-1'}])
    expect(outcome).toEqual({kind: 'launched', runId: 'run-waiting-turn', threadId: '1000'})
  })

  it('opens a new thread when none is named', async () => {
    const launches = stubGateway([accepted])
    await submitLaunch(buildLaunchClient(), {repo: 'octo/repo', prompt: 'go'}, 'key-new')
    expect(launches[0]).not.toHaveProperty('threadId')
  })

  it('accepts an answer with no thread id, which a repeated key can get', async () => {
    stubGateway([{status: 202, body: {runId: 'run-1'}}])
    expect(await submitLaunch(buildLaunchClient(), params, 'key-echo')).toEqual({kind: 'launched', runId: 'run-1'})
  })

  it('keeps the thread on the CSRF retry, with the same key', async () => {
    const launches = stubGateway([{status: 400, body: {error: 'bad request'}}, accepted])
    const outcome = await submitLaunch(buildLaunchClient(), params, 'key-retry')
    expect(launches.map(body => [body.threadId, body.idempotencyKey])).toEqual([['1000', 'key-retry'], ['1000', 'key-retry']])
    expect(outcome.kind).toBe('launched')
  })

  it.each([
    [404, {error: 'not-found'}, {kind: 'not-found'}],
    [409, {error: 'conflict', reason: 'thread-closed'}, {kind: 'thread-closed'}],
    [409, {error: 'conflict'}, {kind: 'failure'}],
    [503, {error: 'unavailable', reason: 'discord-unavailable'}, {kind: 'discord-unavailable'}],
    [503, {error: 'unavailable'}, {kind: 'unavailable'}],
    [503, 'proxy page', {kind: 'failure', indeterminate: true}],
    [429, {error: 'rate limited'}, {kind: 'rate-limited'}],
  ])('answers a %i %j as its own outcome', async (status, body, expected) => {
    stubGateway([{status, body}])
    expect(await submitLaunch(buildLaunchClient(), params, 'key')).toEqual(expected)
  })

  it.each([
    [409, {error: 'conflict', reason: 'thread-closed'}, 'thread-closed'],
    [503, {error: 'unavailable', reason: 'discord-unavailable'}, 'discord-unavailable'],
    [503, {error: 'unavailable'}, 'unavailable'],
  ])('keeps a %i refusal on the CSRF retry', async (status, body, kind) => {
    stubGateway([{status: 400, body: {}}, {status, body}])
    expect(await submitLaunch(buildLaunchClient(), params, 'key')).toEqual({kind})
  })
})

describe('the held idempotency key', () => {
  const keys = (launches: Record<string, unknown>[]) => launches.map(body => body.idempotencyKey)

  it('keeps an unanswered launch while sending in another conversation, then releases just that key', async () => {
    const launches = stubGateway([{status: 502, body: {}}, accepted])
    const client = buildLaunchClient()
    const first = {...params, threadId: '801'}
    await submitHeldLaunch(client, first)
    await submitHeldLaunch(client, {...first, threadId: '802'})
    await submitHeldLaunch(client, first)
    await submitHeldLaunch(client, first)
    const [original, other, retry, next] = keys(launches)
    expect(other).not.toBe(original)
    expect(retry).toBe(original)
    expect(next).not.toBe(original)
  })

  it.each([
    ['at capacity', {status: 503, body: {error: 'unavailable'}}],
    ['Discord away', {status: 503, body: {error: 'unavailable', reason: 'discord-unavailable'}}],
    ['rate limited', {status: 429, body: {}}],
  ])('is reused after %s, and released once the launch is accepted', async (_name, refusal) => {
    const launches = stubGateway([refusal, accepted, accepted])
    const client = buildLaunchClient()
    for (let attempt = 0; attempt < 3; attempt++) await submitHeldLaunch(client, params)
    const [first, second, third] = keys(launches)
    expect(second).toBe(first)
    expect(third).not.toBe(second)
  })

  it('is not reused for another thread', async () => {
    const launches = stubGateway([{status: 503, body: {error: 'unavailable'}}])
    const client = buildLaunchClient()
    await submitHeldLaunch(client, params)
    await submitHeldLaunch(client, {...params, threadId: '1001'})
    const [first, second] = keys(launches)
    expect(second).not.toBe(first)
  })

  it('separates exact prompts and repositories and evicts the least recently used key', async () => {
    const launches = stubGateway([{status: 502, body: {}}])
    const client = buildLaunchClient()
    const base = {...params, threadId: '8020'}
    const submit = async (prompt: string) => submitHeldLaunch(client, {...base, prompt})
    await submit('go')
    await submit(' go')
    await submitHeldLaunch(client, {...base, repo: 'other/repo'})
    for (let n = 0; n < 13; n++) await submit(`message ${n}`)
    await submit('go')
    await submit('extra')
    await submit(' go')
    const sent = keys(launches)
    expect(new Set(sent.slice(0, 16)).size).toBe(16)
    expect(sent[16]).toBe(sent[0])
    expect(sent[18]).not.toBe(sent[1])
  })

  it('is released by a closed thread', async () => {
    const launches = stubGateway([{status: 409, body: {reason: 'thread-closed'}}])
    const client = buildLaunchClient()
    await submitHeldLaunch(client, params)
    await submitHeldLaunch(client, params)
    const [first, second] = keys(launches)
    expect(second).not.toBe(first)
  })

  it('is kept when the accepted launch arrives after the page has gone', async () => {
    const launches = stubGateway([accepted])
    const client = buildLaunchClient()
    await submitHeldLaunch(client, params, () => true)
    await submitHeldLaunch(client, params)
    const [first, second] = keys(launches)
    expect(second).toBe(first)
  })
})
