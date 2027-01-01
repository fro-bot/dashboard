/**
 * The page's thread client against the fixture harness, and its web-local types against the vendored contract.
 */

import type {OperatorThreadMessage, OperatorThreadSummary} from '../src/gateway/operator-contract/index.ts'
import type {ThreadMessage, ThreadSummary} from '../web/src/operator/threads.ts'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {buildLaunchClient, submitLaunch} from '../public/operator-launch.js'
import {fetchRunIndex, parseRunSummaryItem} from '../public/operator-run-index.js'
import {parseRunSummary} from '../src/gateway/operator-contract/index.ts'
import {buildFixtureHarnessRouter, resetFixtureHarnessForTesting} from '../src/routes/operator-fixture-harness.ts'
import {listThreads, readThreadMessages} from '../web/src/operator/threads.ts'

// The type check is the assertion: each line stops compiling when the two shapes differ.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const summaryMatches: Equal<ThreadSummary, OperatorThreadSummary> = true
const messageMatches: Equal<ThreadMessage, OperatorThreadMessage> = true

const REPO = 'fixture-org/fixture-repo-2'
const EMPTY_REPO = 'fixture-org/fixture-repo'
const options = {endpointBase: ''}

beforeEach(() => {
  resetFixtureHarnessForTesting()
  const harness = buildFixtureHarnessRouter()
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => harness.request(url, init))
})
afterEach(() => vi.unstubAllGlobals())

async function threads() {
  const list = await listThreads(REPO, options)
  if (list.kind !== 'ok') throw new Error(list.kind)
  return list
}

async function pages(threadId: string) {
  const all: ThreadMessage[] = []
  let before: string | undefined
  let count = 0
  do {
    const page = await readThreadMessages(REPO, threadId, {...options, ...(before === undefined ? {} : {before})})
    if (page.kind !== 'ok') throw new Error(page.kind)
    all.unshift(...page.messages)
    before = page.nextCursor
    count++
  } while (before !== undefined)
  return {all, count}
}

async function launch(prompt: string, threadId?: string, repo = REPO) {
  const session = await (await fetch('/session')).json() as {fixtureSessionId: string}
  const client = buildLaunchClient({endpointBase: '', fixtureSessionId: session.fixtureSessionId})
  return submitLaunch(client, {repo, prompt, ...(threadId === undefined ? {} : {threadId})}, `key-${prompt}`)
}

describe('fixture threads, read by the page client', () => {
  it('has a repository with none, and a cut list in the other', async () => {
    expect(summaryMatches && messageMatches).toBe(true)
    expect(await listThreads(EMPTY_REPO, options)).toEqual({kind: 'ok', threads: [], truncated: false})
    const list = await threads()
    expect(list.truncated).toBe(true)
    expect(list.threads.some(thread => thread.archived)).toBe(true)
    expect(list.threads.map(thread => thread.lastActivityAt)).toEqual(
      list.threads.map(thread => thread.lastActivityAt).toSorted().toReversed(),
    )
  })

  it('has a long conversation that pages back to its start, and code, a list, a person and the bot', async () => {
    const conversations = await Promise.all((await threads()).threads.map(async thread => pages(thread.threadId)))
    const long = conversations.find(conversation => conversation.count > 1)
    expect(long?.all.length).toBeGreaterThan(100)
    expect(new Set(long?.all.map(message => message.messageId)).size).toBe(long?.all.length)
    const messages = conversations.flatMap(conversation => conversation.all)
    expect(messages.find(message => message.attachments.includes('response.md'))).toMatchObject({
      bot: true, text: '_(response too long — full output attached as a file)_',
    })
    expect(messages.some(message => message.bot && message.text.includes('```') && /^- /m.test(message.text))).toBe(true)
    expect(messages.some(message => !message.bot)).toBe(true)
  })

  it('has a running turn and a queued follow-up that a new launch joins', async () => {
    const {runs} = await (await fetch('/runs')).json() as {runs: unknown[]}
    const running = runs.map(parseRunSummary).flatMap(run =>
      run.success && run.data.threadId !== undefined && run.data.status === 'running' ? [run.data] : [],
    )
    expect(running).toHaveLength(1)
    const [turn] = running

    const outcome = await launch('join', turn?.threadId)

    const waiting = runs.map(parseRunSummary).find(run => run.success && run.data.threadId === turn?.threadId && run.data.status === 'queued')
    if (waiting?.success !== true) throw new Error('Missing waiting turn')
    expect(outcome).toEqual({kind: 'launched', runId: waiting.data.runId, threadId: turn?.threadId})
  })

  it('keeps the thread id through the browser run index', async () => {
    const result = await fetchRunIndex({endpointBase: ''})
    expect(result.kind === 'loaded' && result.summaries.some(run => run.threadId !== undefined)).toBe(true)
  })

  it('offers a named wildcard tool and an approval that can only be rejected', async () => {
    const {fixtureSessionId} = await (await fetch('/session')).json() as {fixtureSessionId: string}
    const list = await fetchRunIndex({fixtureSessionId, ...options})
    const turn = list.kind === 'loaded' ? list.summaries.find(row => row.threadId !== undefined && row.status === 'running') : undefined
    if (turn === undefined) throw new Error('Missing fixture turn')
    const path = `/runs/${turn.runId}/approvals`
    const headers = {'x-fixture-session-id': fixtureSessionId, 'content-type': 'application/json'}
    const {approvals} = await (await fetch(path, {headers})).json() as {approvals: {requestID: string}[]}
    expect(approvals[0]).toMatchObject({permission: 'fixture_read_issue', target: '*'})
    const decide = async (decision: string) => fetch(`${path}/${approvals[1]?.requestID}/decision`, {
      method: 'POST', headers, body: JSON.stringify({decision}),
    })
    const denied = await decide('once')
    expect(denied.status).toBe(409)
    expect(await denied.json()).toEqual({error: 'reject only'})
    expect((await decide('reject')).ok).toBe(true)
  })

  it('opens a new thread, lists it first and holds the prompt', async () => {
    const outcome = await launch('a new session')
    if (outcome.kind !== 'launched' || outcome.threadId === undefined) throw new Error(outcome.kind)

    expect((await threads()).threads[0]?.threadId).toBe(outcome.threadId)
    expect((await pages(outcome.threadId)).all.map(message => message.text)).toEqual(['a new session'])
  })

  it('refuses the closed thread, an unknown thread and an unknown repository', async () => {
    const closed = (await threads()).threads.find(thread => thread.name.includes('Closed'))
    expect(await launch('reply', closed?.threadId)).toEqual({kind: 'thread-closed'})
    expect(await launch('reply', '999')).toEqual({kind: 'not-found'})
    expect(await readThreadMessages(REPO, '999', options)).toEqual({kind: 'not-found'})
    expect(await listThreads('fixture-org/none', options)).toEqual({kind: 'not-found'})
  })
})

describe('RunSummary threadId', () => {
  const summary = {runId: 'r', repo: 'o/r', status: 'running', createdAt: '2026-06-28T10:00:00Z'}

  it.each(['../x', '', 'a1', '1'.repeat(21), 12])('drops %j and keeps the run', threadId => {
    expect(parseRunSummary({...summary, threadId})).toEqual({success: true, data: summary})
    expect(parseRunSummaryItem({...summary, threadId})).toEqual({success: true, data: summary})
  })

  it('keeps a Discord id in both parsers', () => {
    const input = {...summary, threadId: '1100000000000000001'}
    expect(parseRunSummary(input)).toEqual({success: true, data: input})
    expect(parseRunSummaryItem(input)).toEqual({success: true, data: input})
  })
})
