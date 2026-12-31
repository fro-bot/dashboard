import {act, fireEvent, render, screen, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import App from '../App.tsx'
import {PINNED_CONTRACT_VERSION} from '../../../public/operator-stream.js'
import {setOutputRendererLoader} from '../operator/renderer-source.ts'
import type {ThreadMessage} from '../operator/threads.ts'
import {Sessions} from './Sessions.tsx'

const repo = 'owner/project'
const route = `/#/sessions/${repo}`
const thread = {name: 'Release <b>check</b>', threadId: '12', archived: true, lastActivityAt: '2026-01-01T00:00:00Z'}
const message = {author: 'sam', text: '**test**', bot: false, messageId: '1', sentAt: thread.lastActivityAt, attachments: []}
const run = {repo, runId: 'run-1', threadId: '12', status: 'running', createdAt: thread.lastActivityAt}
const posts: unknown[] = []
let streams: Map<string, ReadableStreamDefaultController<Uint8Array>>
let connections: string[]
let launch: Response | Promise<Response>
let historyStatus: number
let running: boolean
let messages: ThreadMessage[]
const reply = {...message, bot: true, messageId: '2', text: 'Stored reply'}
const attachmentNotice = '_(response too long — full output attached as a file)_'

function frame(event: string, data: unknown) {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

beforeEach(() => {
  setOutputRendererLoader()
  history.replaceState(null, '', route)
  posts.length = 0
  streams = new Map()
  connections = []
  launch = Response.json({runId: 'run-1', threadId: '12'}, {status: 202})
  historyStatus = 200
  running = false
  messages = [message]
  vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}))
  vi.doMock('/static/operator-launch.js?manual=1', () => import('../../../public/operator-launch.js'))
  vi.doMock('/static/operator-stream.js?manual=1', () => import('../../../public/operator-stream.js'))
  vi.doMock('/static/operator-run-index.js?manual=1', () => import('../../../public/operator-run-index.js'))
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/operator/repos') return Response.json([{owner: 'owner', repo: 'project'}])
    if (url === '/operator/session') return Response.json({login: 'sam'})
    if (url.endsWith('/csrf')) return Response.json({csrfToken: 'test'})
    if (url === '/operator/runs') {
      if (init?.method !== 'POST') return Response.json({runs: running ? [run] : []})
      posts.push(JSON.parse(String(init.body)))
      return launch
    }
    if (url.endsWith('/threads')) return Response.json({threads: [thread], truncated: true})
    if (url.includes('/messages')) {
      if (historyStatus !== 200) return Response.json({reason: 'discord-unavailable'}, {status: historyStatus})
      const older = url.endsWith('?before=1')
      return Response.json({...thread, messages: older ? [{...message, messageId: '0', author: 'pat', text: 'Earlier'}]
        : messages,
      nextCursor: older ? undefined : '1'})
    }
    if (url.endsWith('/stream')) {
      const runId = url.split('/').at(-2) ?? ''
      connections.push(runId)
      return new Response(new ReadableStream({start(controller) {
        streams.set(url, controller)
        controller.enqueue(frame('ready', {contractVersion: PINNED_CONTRACT_VERSION}))
        controller.enqueue(frame('status', {...status('running'), runId}))
      }}), {headers: {'content-type': 'text/event-stream'}})
    }
    if (url.endsWith('/approvals')) return Response.json({approvals: []})
    return Response.json({}, {status: 404})
  })
})

function status(state: string) {
  return {runId: run.runId, entityRef: repo, surface: 'web', phase: state === 'running' ? 'EXECUTING' : 'COMPLETED',
    status: state, startedAt: run.createdAt, stale: false}
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.doUnmock('/static/operator-launch.js?manual=1')
  vi.doUnmock('/static/operator-stream.js?manual=1')
  vi.doUnmock('/static/operator-run-index.js?manual=1')
  history.replaceState(null, '', '/')
})

async function open() {
  render(<App />)
  const link = await screen.findByRole('link', {name: /Release <b>/})
  fireEvent.click(link)
  await screen.findByText('test', {selector: 'strong'})
  return link
}

function write() {
  fireEvent.change(screen.getByRole('textbox', {name: 'Message'}), {target: {value: 'Ship it'}})
}

async function listedTurn() {
  const props = {route: {repo, threadId: thread.threadId}, drafts: new Map<string, string>(), signedOut: false, navigate: vi.fn()}
  const view = render(<Sessions {...props} runs={[{...run, status: 'running'}]} />)
  await screen.findByText('Running')
  await screen.findByText('test', {selector: 'strong'})
  const stream = streams.get('/operator/runs/run-1/stream')
  if (!stream) throw new Error('Missing live stream')
  return {
    stream,
    completeList: () => view.rerender(<Sessions {...props} runs={[{...run, status: 'succeeded'}]} />),
  }
}

// Apply the list observation, then the event. A is the original turn, B a newer
// listed one. With no attachment, A and B are both first sightings. An accepted
// launch is authoritative even for an old ID (a delayed or idempotent reply).
const events = ['list', 'refresh', 'launch A', 'launch C', 'return', 'sign out'] as const
const observations = ['absent', 'active', 'terminal', 'newer'] as const
const transitions = [
  // initial      absent       active       terminal      newer
  ['none',       'none',      'A',         'none',       'B'],
  ['streaming',  'A',         'A',         'A',          'B'],
  ['finished',   'finished',  'finished',  'finished',   'B'],
  ['broken',     'broken',    'broken',    'broken',     'B'],
] as const
const cases = transitions.flatMap(([initial, ...results]) => observations.flatMap((list, i) =>
  events.map(event => ({initial, list, event, observed: results[i]}))))

describe('conversation attachment', () => {
  it.each(cases)('$initial + $list + $event', async ({initial, list, event, observed}) => {
    const props = {route: {repo, threadId: '12'}, drafts: new Map<string, string>(), signedOut: false, navigate: vi.fn()}
    const a = {...run, status: 'running'} as const
    const b = {...a, runId: 'run-2'}
    const view = render(<Sessions {...props} runs={initial === 'none' ? [] : [a]} />)
    await screen.findByText('test', {selector: 'strong'})
    const first = streams.get('/operator/runs/run-1/stream')
    if (initial !== 'none') {
      if (!first) throw new Error('Missing initial stream')
      await act(async () => {
        first.enqueue(frame('output', {runId: a.runId, text: 'Answer A', final: initial === 'finished', seq: 0}))
        if (initial === 'broken') first.close()
        if (initial === 'finished') first.enqueue(frame('status', status('succeeded')))
      })
      expect(screen.getByText('Answer A')).toBeVisible()
    }

    const runs = {absent: [], active: [a], terminal: [{...a, status: 'succeeded' as const}], newer: [b, a]}[list]
    const show = () => view.rerender(<Sessions {...props} runs={runs} />)
    await act(async () => show())
    const before = connections.length
    const listed = observed === 'B' ? b.runId : a.runId
    const active = observed === 'A' || observed === 'B'
    if (active) {
      const live = streams.get(`/operator/runs/${listed}/stream`)
      if (!live) throw new Error('Listed run did not open')
      if (observed === 'B' || initial === 'none') {
        await act(async () => live.enqueue(frame('output', {runId: listed, text: `Answer ${observed}`, final: false, seq: 0})))
      }
    }

    const launchId = event === 'launch A' ? a.runId : event === 'launch C' ? 'run-3' : undefined
    if (launchId) {
      launch = Response.json({runId: launchId, threadId: '12'})
      write()
      fireEvent.click(screen.getByRole('button', {name: 'Send'}))
      await waitFor(() => expect(screen.getByRole('textbox', {name: 'Message'})).toHaveValue(''))
      // A list still reporting the previous turn must not roll back the launch.
      await act(async () => view.rerender(<Sessions {...props} runs={[...runs]} />))
    } else if (event === 'return') {
      view.rerender(<Sessions {...props} route={{repo}} runs={runs} />)
      await act(async () => show())
      await screen.findByText('test', {selector: 'strong'})
    } else if (event === 'refresh') {
      await act(async () => { fireEvent.click(screen.getByRole('button', {name: 'Refresh messages'})) })
    } else if (event === 'sign out') {
      view.rerender(<Sessions {...props} runs={runs} signedOut />)
      expect(screen.getByRole('button', {name: 'Send'})).toBeDisabled()
    }

    const retry = observed === 'broken' && (event === 'refresh' || event === 'return')
    const reconnect = retry || (active && event === 'return')
    expect(connections.slice(before)).toEqual(launchId ? [launchId] : reconnect ? [listed] : [])
    if (observed !== 'none' && (!launchId || launchId === listed)) {
      expect(screen.getByText(observed === 'B' ? 'Answer B' : 'Answer A')).toBeVisible()
    }
    const serving = event !== 'sign out' && (active || retry || launchId !== undefined)
    if (serving) {
      const id = launchId ?? listed
      const stream = streams.get(`/operator/runs/${id}/stream`)
      if (!stream) throw new Error('Missing active stream')
      await act(async () => stream.enqueue(frame('approval', {runId: id, requestID: 'tool', permission: 'read',
        filepath: 'notes', settled: false})))
      expect(screen.getByRole('button', {name: 'Once'})).toBeEnabled()
    } else {
      expect(screen.queryByRole('button', {name: 'Cancel run'})).toBeNull()
    }
  })
})

describe('Sessions', () => {
  it('reads a cut list, opens formatted history, pages back, restores focus and the draft', async () => {
    const link = await open()
    expect(screen.getByText(/older sessions are missing/i)).toBeVisible()
    expect(screen.getByRole('heading', {name: thread.name})).toHaveFocus()
    fireEvent.click(screen.getByRole('button', {name: 'Older messages'}))
    expect(await screen.findByText('Earlier')).toBeVisible()
    expect(screen.getByText('pat')).toBeVisible()
    write()
    await act(async () => history.back())
    await waitFor(() => expect(link).toHaveFocus())
    fireEvent.click(link)
    expect(await screen.findByDisplayValue('Ship it')).toBeVisible()
  })

  it('shows a matching Discord display name without claiming it is the operator', async () => {
    await open()
    expect(screen.queryByText('You')).toBeNull()
    expect(screen.getByText('sam')).toBeVisible()
    expect(screen.queryByTitle(/GitHub login/)).toBeNull()
  })

  it('keeps the draft, URL and retry key when a launch is accepted after sign-out', async () => {
    const props = {route: {repo, threadId: 'new'}, drafts: new Map<string, string>(), runs: [], navigate: vi.fn()}
    const view = render(<Sessions {...props} signedOut={false} />)
    let answer!: (value: Response) => void
    launch = new Promise(resolve => { answer = resolve })
    await screen.findByRole('button', {name: 'Start session'})
    write()
    fireEvent.click(screen.getByRole('button', {name: 'Start session'}))
    await waitFor(() => expect(posts).toHaveLength(1))
    view.rerender(<Sessions {...props} signedOut />)
    await act(async () => answer(Response.json({runId: 'run-1', threadId: '12'})))
    expect(props.navigate).not.toHaveBeenCalled()
    expect(screen.getByDisplayValue('Ship it')).toBeVisible()
    expect(props.drafts.get(`${repo}/new`)).toBe('Ship it')
    view.rerender(<Sessions {...props} signedOut={false} />)
    launch = Response.json({runId: 'run-1', threadId: '12'})
    fireEvent.click(screen.getByRole('button', {name: 'Start session'}))
    await waitFor(() => expect(props.navigate).toHaveBeenCalled())
    expect(posts[1]).toEqual(posts[0])
  })

  it('starts without a thread ID and opens the returned conversation', async () => {
    render(<App />)
    fireEvent.click(await screen.findByRole('button', {name: 'New session'}))
    write()
    fireEvent.click(screen.getByRole('button', {name: 'Start session'}))
    await waitFor(() => expect(location.hash).toBe(`#/sessions/${repo}/12`))
    expect(posts[0]).toMatchObject({repo, prompt: 'Ship it'})
    expect(posts[0]).not.toHaveProperty('threadId')
    expect(await screen.findByText('test', {selector: 'strong'})).toBeVisible()
  })

  it('joins the existing turn even without a returned thread ID, then replaces live output once', async () => {
    running = true
    launch = Response.json({runId: 'run-1'})
    await open()
    const url = '/operator/runs/run-1/stream'
    await waitFor(() => expect(streams.has(url)).toBe(true))
    const original = streams.get(url)
    write()
    fireEvent.click(screen.getByRole('button', {name: 'Send'}))
    expect(await screen.findByText(/joined/i)).toBeVisible()
    expect(posts[0]).toMatchObject({repo, threadId: '12', prompt: 'Ship it'})
    const stream = streams.get(url)
    expect(stream).not.toBe(original)
    stream?.enqueue(frame('output', {runId: 'run-1', text: 'Live reply', final: false, seq: 0}))
    await screen.findByText('Live reply')
    stream?.enqueue(frame('output', {runId: 'run-1', text: 'Stored   reply', final: true, seq: 1}))
    messages.push(reply)
    stream?.enqueue(frame('status', status('succeeded')))
    await screen.findByText('Turn finished')
    expect(screen.getByText('Stored reply')).toBeVisible()
    expect(screen.getAllByText('Stored reply')).toHaveLength(1)
    expect(screen.queryByText('Live reply')).toBeNull()
    expect(screen.getAllByText('test', {selector: 'strong'})).toHaveLength(1)
  })

  it.each([
    [404, {}, /repository or session/i], [409, {reason: 'thread-closed'}, /session is closed/i],
    [503, {error: 'unavailable', reason: 'discord-unavailable'}, /Discord is unavailable/i],
    [503, {error: 'unavailable'}, /capacity or shutting down/i], [429, {}, /minute/i],
    [401, {}, /signed out/i], [502, {}, /unconfirmed/i], [400, {reason: 'prompt-too-long'}, /too long/i],
    [400, {error: 'prompt is required'}, /message is required/i],
  ] as const)('keeps a draft after %s %j', async (code, body, copy) => {
    launch = Response.json(body, {status: code})
    await open()
    write()
    fireEvent.click(screen.getByRole('button', {name: 'Send'}))
    expect(await screen.findByText(copy)).toBeVisible()
    expect(screen.getByDisplayValue('Ship it')).toBeVisible()
  })

  it('opens from Runs and does not turn a failed read into an empty history', async () => {
    history.replaceState(null, '', '/')
    running = true
    historyStatus = 503
    render(<App />)
    fireEvent.click(await screen.findByRole('link', {name: 'Open session'}))
    expect(await screen.findByText(/Discord is unavailable/i)).toBeVisible()
    historyStatus = 200
    fireEvent.click(screen.getByRole('button', {name: 'Refresh messages'}))
    expect(await screen.findByText('test', {selector: 'strong'})).toBeVisible()
  })

  it('keeps a finished answer until Discord has the message', async () => {
    running = true
    await open()
    const stream = streams.get('/operator/runs/run-1/stream')
    stream?.enqueue(frame('output', {runId: run.runId, text: 'Last output', final: true, seq: 0}))
    await screen.findByText('Last output')
    stream?.enqueue(frame('status', status('succeeded')))
    await screen.findByText(/waiting for Discord/i)
    expect(screen.getByText('Last output')).toBeVisible()
    messages.push({...reply, text: 'Last output'})
    fireEvent.click(screen.getByRole('button', {name: 'Refresh messages'}))
    await screen.findByText('Turn finished')
    expect(screen.getAllByText('Last output')).toHaveLength(1)
  })

  it('keeps the answer over an approval card, ignoring matching replies before the prompt', async () => {
    running = true
    await open()
    const stream = streams.get('/operator/runs/run-1/stream')
    stream?.enqueue(frame('output', {runId: run.runId, text: 'Answer to this prompt', final: true, seq: 0}))
    const live = await screen.findByText('Answer to this prompt')
    messages = [{...reply, messageId: '0', text: 'Answer to this prompt'}, message, {...reply, text: 'Approval settled'}]
    stream?.enqueue(frame('status', status('succeeded')))
    await screen.findByText('Approval settled')
    expect(live).toBeVisible()
    messages.splice(2, 0, {...reply, messageId: '3', text: 'Answer to this prompt'})
    fireEvent.click(screen.getByRole('button', {name: 'Refresh messages'}))
    await waitFor(() => expect(live).not.toBeInTheDocument())
    expect(screen.getAllByText('Answer to this prompt')).toHaveLength(2)
  })

  it('keeps the stream when the list finishes first, then refreshes history on the last frame', async () => {
    const {stream, completeList} = await listedTurn()
    stream.enqueue(frame('output', {runId: run.runId, text: 'In progress', final: false, seq: 0}))
    const progress = await screen.findByText('In progress')
    completeList()
    expect(progress).toBeVisible()
    stream.enqueue(frame('output', {runId: run.runId, text: 'Final answer', final: true, seq: 1}))
    const final = await screen.findByText('Final answer')
    messages.push({...reply, text: 'Delivery pending'})
    stream.enqueue(frame('status', status('succeeded')))
    await screen.findByText('Delivery pending')
    expect(final).toBeVisible()
  })

  it('refreshes history and drops Live if the stream closes before a terminal frame', async () => {
    const {stream} = await listedTurn()
    messages.push(reply)
    stream.close()
    expect(await screen.findByText('Stored reply')).toBeVisible()
    expect(screen.queryByText('Running')).toBeNull()
    expect(screen.queryByRole('link', {name: /Live/})).toBeNull()
    expect(screen.getByText(/live updates stopped/i)).toBeVisible()
  })

  it('keeps partial text without presenting it as a complete file answer on disconnect', async () => {
    const {stream} = await listedTurn()
    stream.enqueue(frame('output', {runId: run.runId, text: 'Partial output', final: false, seq: 0}))
    await screen.findByText('Partial output')
    messages.push({...reply, text: attachmentNotice, attachments: ['response.md']})
    stream.close()
    await screen.findByText('response.md')
    expect(screen.getByText('Partial output')).toBeVisible()
    expect(screen.queryByText(/full output shown here/i)).toBeNull()
    expect(screen.getByText(/live updates stopped/i)).toBeVisible()
  })

  it('rejoins a disconnected waiting run and lets the operator approve the new request', async () => {
    const {stream} = await listedTurn()
    stream.enqueue(frame('status', {...status('running'), status: 'waiting_for_approval'}))
    stream.enqueue(frame('output', {runId: run.runId, text: 'Work so far', final: false, seq: 0}))
    await screen.findByText('Work so far')
    stream.close()
    await screen.findByText(/live updates stopped/i)
    write()
    fireEvent.click(screen.getByRole('button', {name: 'Send'}))
    await waitFor(() => expect(connections).toEqual([run.runId, run.runId]))
    const reopened = streams.get('/operator/runs/run-1/stream')
    expect(reopened).not.toBe(stream)
    reopened?.enqueue(frame('approval', {runId: run.runId, requestID: 'approval-new', permission: 'shell',
      command: 'echo approved', settled: false}))
    expect(await screen.findByRole('button', {name: 'Once'})).toBeEnabled()
    expect(screen.getByText('Work so far')).toBeVisible()
    reopened?.enqueue(frame('output', {runId: run.runId, text: 'New output', final: true, seq: 1}))
    await screen.findByText('New output')
    expect(screen.queryByText('Work so far')).toBeNull()
  })

  it('keeps a separate bot message with an unrelated file next to a pending answer', async () => {
    const {stream} = await listedTurn()
    stream.enqueue(frame('output', {runId: run.runId, text: 'Pending answer', final: true, seq: 0}))
    await screen.findByText('Pending answer')
    messages.push({...reply, text: 'See the **build log**', attachments: ['build.log']})
    stream.enqueue(frame('status', status('succeeded')))
    const file = await screen.findByText('build.log')
    expect(file.closest('article')).toHaveTextContent('See the build log')
    expect(screen.getByText('Pending answer')).toBeVisible()
    expect(screen.queryByText(/full output shown here/i)).toBeNull()
  })

  it.each(['before', 'after'])('recovers when no-snapshot arrives %s the terminal summary without a final frame', async order => {
    const {stream, completeList} = await listedTurn()
    if (order === 'after') completeList()
    messages.push(reply)
    await act(async () => stream.enqueue(frame('reset', {runId: run.runId, reason: 'no-snapshot'})))
    if (order === 'before') completeList()
    expect(await screen.findByText('Stored reply')).toBeVisible()
    expect(screen.queryByText('Running')).toBeNull()
  })

  it('does not replace a full answer with a bot message sharing its first 120 characters', async () => {
    const {stream} = await listedTurn()
    const prefix = 'x'.repeat(120)
    stream.enqueue(frame('output', {runId: run.runId, text: `${prefix} actual answer`, final: true, seq: 0}))
    const live = await screen.findByText(/actual answer/)
    messages.push({...reply, text: `${prefix} different answer`})
    stream.enqueue(frame('status', status('succeeded')))
    await screen.findByText(/different answer/)
    expect(live).toBeVisible()
  })

  it.each([attachmentNotice, ''])('keeps the full answer beside a file without repeating %j', async text => {
    running = true
    await open()
    const stream = streams.get('/operator/runs/run-1/stream')
    stream?.enqueue(frame('output', {runId: run.runId, text: `Long **answer**\n\n${'x'.repeat(2000)}`, final: true, seq: 0}))
    await screen.findByText('answer', {selector: 'strong'})
    messages.push({...reply, text, attachments: ['response.md']})
    stream?.enqueue(frame('status', status('succeeded')))
    const file = await screen.findByText('response.md')
    expect(file.closest('article')).toHaveTextContent('Long answer')
    expect(screen.queryByText(/response too long/)).toBeNull()
    fireEvent.click(screen.getByRole('button', {name: 'Refresh messages'}))
    await waitFor(() => expect(screen.getByRole('button', {name: 'Refresh messages'})).toBeEnabled())
    expect(screen.getAllByText('response.md')).toHaveLength(1)
    expect(screen.getByText('answer', {selector: 'strong'})).toBeVisible()
    launch = Response.json({runId: 'run-2', threadId: '12'})
    write()
    fireEvent.click(screen.getByRole('button', {name: 'Send'}))
    await waitFor(() => expect(screen.queryByText('answer', {selector: 'strong'})).toBeNull())
    expect(screen.getByText('response.md')).toBeVisible()
  })

  it('retains the last paint across Runs without reopening a finished run still listed as active', async () => {
    running = true
    await open()
    const stream = streams.get('/operator/runs/run-1/stream')
    stream?.enqueue(frame('output', {runId: run.runId, text: 'Last **answer**', final: true, seq: 0}))
    stream?.enqueue(frame('status', status('succeeded')))
    await screen.findByText(/waiting for Discord/i)
    fireEvent.click(screen.getByRole('button', {name: 'Runs'}))
    await act(async () => history.back())
    expect(await screen.findByText('answer', {selector: 'strong'})).toBeVisible()
    expect(connections).toEqual(['run-1'])
  })

  it('resumes a repeat from the run listing when a new launch omitted the thread', async () => {
    launch = Response.json({runId: run.runId})
    render(<App />)
    fireEvent.click(await screen.findByRole('button', {name: 'New session'}))
    running = true
    write()
    fireEvent.click(screen.getByRole('button', {name: 'Start session'}))
    await screen.findByRole('heading', {name: thread.name})
    expect(location.hash).toBe(`#/sessions/${repo}/12`)
  })

  it('keeps a draft offline, then enables sending after reconnect', async () => {
    await open()
    write()
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    fireEvent(window, new Event('offline'))
    expect(screen.getByRole('button', {name: 'Send'})).toBeDisabled()
    online.mockRestore()
    fireEvent(window, new Event('online'))
    expect(screen.getByRole('button', {name: 'Send'})).toBeEnabled()
    expect(screen.getByDisplayValue('Ship it')).toBeVisible()
  })
})
