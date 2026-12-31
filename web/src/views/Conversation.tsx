import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react'
import type {StreamHandle} from '../../../public/operator-stream.js'
import type {Attachment} from '../operator/session-attachment.ts'
import {discoverCardStreamTargets} from '../operator/runtime.ts'
import {RUN_ID_PATTERN} from '../operator/run-id.ts'
import {readThreadMessages, type ThreadMessage, type ThreadMessagesResult} from '../operator/threads.ts'
import {navigateToGatewaySignIn} from '../operator/sign-in-recovery.ts'
import type {Workspace} from './Sessions.tsx'

const failures = {
  'not-found': 'Repository or session not found. Check the repository.',
  'discord-unavailable': 'Discord is unavailable. Try again later.',
  'rate-limited': 'Rate limit reached. Try again in a minute.',
  'signed-out': 'Signed out.',
  unavailable: 'Gateway unavailable. Try again later.',
  failed: 'Could not load data. Check your connection and try again.',
}

export function ReadError({kind}: {readonly kind: keyof typeof failures}) {
  return <p role="alert">{failures[kind]} {kind === 'signed-out' && (
    <button type="button" className="session-action" onClick={() => navigateToGatewaySignIn()}>Sign in with GitHub</button>
  )}</p>
}

export function stamp(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : <time dateTime={value} title={date.toLocaleString()}>
    {date.toLocaleString(undefined, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'})}
  </time>
}

interface ConversationProps extends Workspace {
  readonly title?: string
  readonly threadId: string
  readonly onLaunch: (id: string, runId: string) => void
}

type Page = Extract<ThreadMessagesResult, {kind: 'ok'}>

function format(node: HTMLElement, text: string, modules: Workspace['modules']) {
  try {
    node.replaceChildren(modules.render(text, {doc: document, origin: location.origin}))
  } catch {
    node.textContent = 'Message could not be formatted. Read it in Discord.'
  }
}

function Message({message, modules}: Pick<Workspace, 'modules'> & {readonly message: ThreadMessage}) {
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (body.current) format(body.current, message.text, modules)
  }, [message.text, modules])
  return <article className="session-message" data-who={message.bot ? 'bot' : 'person'}>
    <header>
      <strong>{message.bot ? 'Fro Bot' : <>@<bdi>{message.author}</bdi></>}</strong>
      {stamp(message.sentAt)}
    </header>
    <div ref={body} data-output-view="rendered" />
    {!message.text && !message.attachments.length && <p>Message content unavailable.</p>}
    {message.attachments.map((name, i) => <p key={i}>File in Discord: <code>{name}</code></p>)}
  </article>
}

function LiveTurn({attachment, modules, endpointBase, fixtureSessionId, dispatch, settled, runs, signedOut, conversation}:
  Pick<Workspace, 'modules' | 'endpointBase' | 'fixtureSessionId' | 'runs' | 'signedOut' | 'dispatch'> & {
  readonly attachment: Attachment
  readonly conversation: string
  readonly settled: (label: string) => void
}) {
  const {id: runId, snapshot} = attachment
  const active = !signedOut && attachment.state === 'streaming'
  const root = useRef<HTMLElement>(null)
  const stream = useRef<StreamHandle | null>(null)
  useLayoutEffect(() => {
    const node = root.current
    if (!node || !RUN_ID_PATTERN.test(runId)) return
    const targets = discoverCardStreamTargets(runId, node)
    if (!active) {
      // On return there is no stream DOM. On finish keep the existing paint in place.
      if (targets.outputEl && !targets.outputEl.hasChildNodes() && snapshot.text) {
        format(targets.outputEl, snapshot.text, modules)
        targets.outputEl.dataset.outputView = 'rendered'
        targets.outputEl.hidden = false
      }
      return
    }
    function stop(type: 'broken' | 'finished', label: string, heading = label) {
      dispatch(conversation, {type, id: runId, label: heading})
      settled(label)
    }
    const handle = modules.stream.initOperatorStream({
      runId, endpointBase, fixtureSessionId, renderOutput: modules.render, renderOnly: true, outputSnapshot: snapshot,
      ...targets,
      statusEl: node.querySelector('[data-role="run-status"]'),
      noticeEl: node.querySelector('[data-role="stream-status"]'),
      onStarted: time => dispatch(conversation, {type: 'started', id: runId, start: Date.parse(time)}),
      onInactive: () => stop('broken', 'Live updates stopped. Refresh to reconnect.'),
      onTerminal: (status, reason) => stop('finished', status === 'failed'
        ? `Turn failed${reason ? `: ${reason}` : ''}` : status === 'cancelled' ? 'Turn cancelled' : 'Turn finished',
        status === 'succeeded' ? 'Full output' : undefined),
    })
    stream.current = handle
    return () => {
      stream.current = null
      handle.close()
    }
  }, [runId, modules, endpointBase, fixtureSessionId, active, snapshot, conversation, dispatch, settled])

  useEffect(() => {
    const summary = runs.find(run => run.runId === runId)
    if (summary) stream.current?.updateSummaryStatus(summary.status)
  }, [runs, runId, active])

  const time = Number.isFinite(attachment.start) ? new Date(attachment.start).toISOString() : ''
  return <article ref={root} className="session-message" data-who="bot" aria-label={`Fro Bot turn ${time}`}>
    <header><strong>Fro Bot</strong><span hidden={!active} data-role="run-status" role="status">Waiting for output…</span>
      {attachment.state === 'finished' && <span>{attachment.label}</span>}
      {attachment.state === 'broken' && <span>Disconnected</span>}{stamp(time)}
    </header>
    <div data-role="stream-status" hidden />
    <div data-role="run-reason" />
    <div data-role="run-waiting" hidden />
    <div data-role="run-output" hidden />
    <div data-role="run-output-coalesced" hidden />
    <div hidden={!active}>
      <div data-role="run-approvals" hidden />
      <div data-role="run-questions" hidden />
      <div data-role="run-cancel" hidden />
    </div>
  </article>
}

const refusal = {
  'not-found': failures['not-found'],
  'thread-closed': 'This session is closed. Start a new session instead.',
  'discord-unavailable': 'Discord is unavailable. Try sending again later.',
  unavailable: 'Gateway at capacity or shutting down. Try again later.',
  'rate-limited': 'Rate limit reached. Try sending again in a minute.',
  'prompt-too-long': 'Message too long. Shorten it and try again.',
  'prompt-required': 'A message is required.',
  failure: 'Delivery unconfirmed. Check Runs before retrying.',
}

// Keep older pages only when they overlap the refreshed tail. Never bridge a gap silently.
function merge(old: Page | undefined, page: Page, older: boolean): Page {
  if (!old) return page
  const [head, tail] = older ? [page, old] : [old, page]
  const start = head.messages.findIndex(m => m.messageId === tail.messages[0]?.messageId)
  if (!older && (start < 0 || !page.nextCursor)) return page
  return {...tail, nextCursor: head.nextCursor,
    messages: [...head.messages.slice(0, start < 0 ? undefined : start), ...tail.messages]}
}

export function Conversation(props: ConversationProps) {
  const {route: {repo}, threadId, modules, endpointBase, fixtureSessionId, drafts, offline, signedOut, dispatch} = props
  const fresh = threadId === 'new'
  const key = `${repo}/${threadId}`
  const [page, setPage] = useState<Page>()
  const [readError, setReadError] = useState<Exclude<ThreadMessagesResult, Page>['kind']>()
  const [draft, setDraft] = useState(drafts.get(key) ?? '')
  const [sending, setSending] = useState(false)
  const [note, setNote] = useState('')
  const [closed, setClosed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [older, setOlder] = useState<string>()
  const alive = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const prepend = useRef(0)
  const turns = props.attachments.get(key) ?? []
  const broken = turns.find(t => t.state === 'broken')
  const pending = turns.filter(t => t.state === 'finished' && t.snapshot.text)
  const settled = useCallback((label: string) => {
    setNote(label)
    setOlder(undefined)
    setRefresh(n => n + 1)
  }, [])
  const tooLong = modules.launch.isPromptTooLong(draft)
  const disabled = signedOut || offline || sending || closed || tooLong || !draft.trim() || (!fresh && !page)

  useLayoutEffect(() => {
    alive.current = !signedOut
    return () => { alive.current = false }
  }, [signedOut])

  useLayoutEffect(() => {
    document.documentElement.scrollTop = 0
    heading.current?.focus()
    const node = scroll.current
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (node && pinned.current) node.scrollTop = node.scrollHeight
    })
    if (node?.firstElementChild) observer?.observe(node.firstElementChild)
    return () => {
      observer?.disconnect()
    }
  }, [])

  useLayoutEffect(() => {
    const node = scroll.current
    if (!node) return
    if (prepend.current) node.scrollTop += node.scrollHeight - prepend.current
    else if (pinned.current) node.scrollTop = node.scrollHeight
    prepend.current = 0
  }, [page, turns])

  // Only a matching reply replaces the final paint. A superseded page can never
  // paint over a newer read, and the history and live turn change in one commit.
  useEffect(() => {
    if (fresh || signedOut) return
    const controller = new AbortController()
    const before = older
    setBusy(true)
    void readThreadMessages(repo, threadId, {endpointBase, signal: controller.signal, before}).then(result => {
      if (controller.signal.aborted) return
      setBusy(false)
      if (result.kind !== 'ok' || result.threadId !== threadId) {
        if (result.kind === 'signed-out') props.signOut()
        else setReadError(result.kind === 'ok' ? 'failed' : result.kind)
        return
      }
      if (before) prepend.current = scroll.current?.scrollHeight ?? 0
      setReadError(undefined)
      setPage(old => merge(old, result, Boolean(before)))
      dispatch(key, {type: 'history', messages: result.messages})
    })
    return () => controller.abort()
  }, [repo, threadId, endpointBase, refresh, older, signedOut, dispatch, key])

  // A terminal frame can beat the Discord post. One delayed recheck, never a polling loop.
  const checked = useRef(new Set<string>())
  useEffect(() => {
    if (!pending.some(t => !checked.current.has(t.id)) || busy || older || offline || readError || signedOut) return
    const timer = setTimeout(() => {
      checked.current = new Set(pending.map(t => t.id))
      setRefresh(n => n + 1)
    }, 6000)
    return () => clearTimeout(timer)
  }, [turns, busy, older, offline, readError, signedOut])

  function reload(before?: string) {
    setOlder(before)
    setRefresh(n => n + 1)
  }

  async function send() {
    if (disabled) return
    setSending(true)
    setNote('')
    const opts = {endpointBase, fixtureSessionId}
    const client = modules.launch.buildLaunchClient({...opts, onSignedOut: props.signOut})
    try {
      const answer = await modules.launch.submitHeldLaunch(client, {repo, prompt: draft,
        ...(fresh ? {} : {threadId})}, () => !alive.current)
      if (!alive.current) return
      if (answer.kind !== 'launched') {
        setClosed(answer.kind === 'thread-closed')
        setNote(refusal[answer.kind])
        return
      }
      drafts.delete(key)
      setDraft('')
      let id = answer.threadId ?? (fresh ? undefined : threadId)
      if (!id) {
        const result = await modules.index.fetchRunIndex(opts)
        if (!alive.current) return
        if (result.kind === 'loaded') id = result.summaries.find(r => r.runId === answer.runId && r.repo === repo)?.threadId
      }
      if (!id) {
        setNote('Message accepted. No session returned. Follow the turn in Runs.')
        return
      }
      pinned.current = true
      setNote(turns.some(t => t.id === answer.runId) ? 'Message joined the waiting turn.' : 'Message sent.')
      props.onLaunch(id, answer.runId)
      if (id === threadId) reload()
    } catch {
      setNote(refusal.failure)
    } finally {
      setSending(false)
    }
  }

  return <section className="conversation" aria-labelledby="conversation-heading">
    <div className="session-bar">
      <button className="session-action session-back" onClick={() => props.navigate(repo)}>Sessions</button>
      <h2 tabIndex={-1} id="conversation-heading" ref={heading}>
        {fresh ? 'New session' : page?.name || props.title || 'Conversation'}
      </h2>
      {!fresh && <button className="session-action" aria-label="Refresh messages" disabled={busy || offline || signedOut}
        onClick={() => { dispatch(key, {type: 'refresh'}); setNote(''); reload() }}>Refresh</button>}
    </div>
    <div className="session-scroll" tabIndex={0} ref={scroll} role="region" aria-label="Conversation history"
      onScroll={({currentTarget: node}) => { pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 32 }}>
      <div>
        {fresh && <p>Your first message opens a Discord thread in {repo}.</p>}
        {page?.nextCursor && <div className="session-earlier">Earlier messages not shown. <button className="session-action" disabled={busy || offline || signedOut}
          onClick={() => reload(page.nextCursor)}>Older messages</button></div>}
        {page && !page.nextCursor && !page.messages.length && <p>No messages to show.</p>}
        {page?.messages.map(message => <Message key={message.messageId} modules={modules} message={message} />)}
        {turns.map(turn => (turn.state === 'streaming' || turn.snapshot.text !== '') &&
          <LiveTurn key={`turn:${turn.id}`} {...props} conversation={key} attachment={turn} settled={settled} />)}
      </div>
    </div>
    <form onSubmit={event => { event.preventDefault(); void send() }}>
      {readError && <ReadError kind={readError} />}
      <p role="status">{sending ? 'Sending…' : tooLong ? refusal['prompt-too-long'] : busy ? 'Loading messages…' : note || broken?.label}</p>
      <div className="session-bar">
        <textarea aria-label="Message" className="operator-input" placeholder="Message Fro Bot" rows={2} value={draft}
          readOnly={sending} onChange={event => {
            setDraft(event.target.value)
            drafts.set(key, event.target.value)
            if (!closed) setNote('')
          }} onKeyDown={event => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void send()
            }
          }} />
        <button type="submit" className="operator-primary-action" disabled={disabled}>{fresh ? 'Start session' : 'Send'}</button>
      </div>
    </form>
  </section>
}
