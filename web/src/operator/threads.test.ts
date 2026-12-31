import {afterEach, describe, expect, it, vi} from 'vitest'
import {listThreads, readThreadMessages} from './threads.ts'

const THREAD = {threadId: '1000', name: '<b>name</b>', lastActivityAt: '2026-06-28T10:00:00.000Z', archived: false}
const MESSAGE = {
  messageId: '2000',
  author: 'octocat',
  bot: false,
  sentAt: '2026-06-28T10:00:00.000Z',
  text: '<script>x</script>',
  attachments: ['answer.md'],
}

function answer(status: number, body: unknown) {
  const fetchStub = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), {status}))
  vi.stubGlobal('fetch', fetchStub)
  return fetchStub
}

afterEach(() => vi.unstubAllGlobals())

describe('listThreads', () => {
  it('reads one page from the same origin with the session cookie, and passes the cursor on', async () => {
    const fetchStub = answer(200, {threads: [THREAD], nextCursor: '17-1000'})

    const result = await listThreads('octo/repo', {before: '18-1001'})

    expect(result).toEqual({kind: 'ok', threads: [THREAD], truncated: false, nextCursor: '17-1000'})
    expect(fetchStub.mock.calls[0]?.[0]).toBe('/operator/repos/octo/repo/threads?before=18-1001')
    expect(fetchStub.mock.calls[0]?.[1]).toMatchObject({credentials: 'include', redirect: 'error'})
  })

  it('keeps an empty list and a cut list apart', async () => {
    answer(200, {threads: []})
    expect(await listThreads('octo/repo')).toEqual({kind: 'ok', threads: [], truncated: false})
    answer(200, {threads: [], truncated: true})
    expect(await listThreads('octo/repo')).toEqual({kind: 'ok', threads: [], truncated: true})
  })

  it.each([
    [404, {error: 'not-found'}, 'not-found'],
    [503, {error: 'unavailable', reason: 'discord-unavailable'}, 'discord-unavailable'],
    [503, {error: 'unavailable'}, 'unavailable'],
    [503, 'proxy page', 'failed'],
    [429, {error: 'rate limited'}, 'rate-limited'],
    [401, {error: 'unauthorized'}, 'signed-out'],
    [403, {error: 'forbidden'}, 'signed-out'],
    [400, {error: 'bad request'}, 'failed'],
  ])('answers a %i %j as %s, never as an empty list', async (status, body, kind) => {
    answer(status, body)
    expect(await listThreads('octo/repo')).toEqual({kind})
  })

  it.each([
    ['not an object', []],
    ['no threads', {}],
    ['a malformed thread', {threads: [{...THREAD, archived: 'no'}]}],
    ['a thread id that is not a Discord id', {threads: [{...THREAD, threadId: '../x'}]}],
    ['a malformed cursor', {threads: [], nextCursor: 5}],
  ])('fails on %s', async (_name, body) => {
    answer(200, body)
    expect(await listThreads('octo/repo')).toEqual({kind: 'failed'})
  })

  it('fails on a transport error', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline')
    })
    expect(await listThreads('octo/repo')).toEqual({kind: 'failed'})
  })

  it.each(['octo', 'octo/..', 'octo/repo/more', '/repo'])('sends nothing for the repository name %s', async repo => {
    const fetchStub = answer(200, {threads: []})
    expect(await listThreads(repo)).toEqual({kind: 'not-found'})
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it('copies only contract fields', async () => {
    answer(200, {threads: [{...THREAD, extra: 1}], extra: 2})
    expect(await listThreads('octo/repo')).toStrictEqual({kind: 'ok', threads: [THREAD], truncated: false})
  })
})

describe('readThreadMessages', () => {
  const page = {threadId: '1000', name: 'n', archived: true, messages: [MESSAGE], nextCursor: '1999'}

  it('reads one page of a thread, under the configured base, with text exactly as sent', async () => {
    const fetchStub = answer(200, page)

    const result = await readThreadMessages('octo/repo', '1000', {before: '3000', endpointBase: '/__fixture/operator'})

    expect(result).toEqual({kind: 'ok', ...page})
    expect(fetchStub.mock.calls[0]?.[0]).toBe('/__fixture/operator/repos/octo/repo/threads/1000/messages?before=3000')
  })

  it.each([
    [404, {error: 'not-found'}, 'not-found'],
    [503, {error: 'unavailable', reason: 'discord-unavailable'}, 'discord-unavailable'],
    [429, {error: 'rate limited'}, 'rate-limited'],
  ])('answers a %i as %s', async (status, body, kind) => {
    answer(status, body)
    expect(await readThreadMessages('octo/repo', '1000')).toEqual({kind})
  })

  it('fails the whole page on one malformed message', async () => {
    answer(200, {...page, messages: [MESSAGE, {...MESSAGE, attachments: [1]}]})
    expect(await readThreadMessages('octo/repo', '1000')).toEqual({kind: 'failed'})
  })

  it('sends nothing for a thread id that is not a Discord id', async () => {
    const fetchStub = answer(200, page)
    expect(await readThreadMessages('octo/repo', 'a/b')).toEqual({kind: 'not-found'})
    expect(fetchStub).not.toHaveBeenCalled()
  })
})
