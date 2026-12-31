import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react'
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
  readonly runId?: string
  readonly onLaunch: (id: string, runId: string) => void
  readonly onStored: (runId: string) => void
}

type Page = Extract<ThreadMessagesResult, {kind: 'ok'}>
type End = {readonly id: string; readonly label: string; readonly expectReply: boolean}

function Message({message, login, modules}: Pick<Workspace, 'modules' | 'login'> & {readonly message: ThreadMessage}) {
  const body = useRef<HTMLDivElement>(null)
  const who = message.bot ? 'bot' : login && message.author === login ? 'you' : 'person'
  useLayoutEffect(() => {
    const node = body.current
    if (!node) return
    try {
      node.replaceChildren(modules.render(message.text, {doc: document, origin: location.origin}))
    } catch {
      node.textContent = 'Message could not be formatted. Read it in Discord.'
    }
  }, [message.text, modules])
  return <article className="session-message" data-who={who}>
    <header>
      <strong>{who === 'you' ? 'You' : who === 'bot' ? 'Fro Bot' : <bdi>{message.author}</bdi>}</strong>
      {who === 'you' && <span title="Display name matches your GitHub login">@{message.author}</span>}
      {who === 'person' && <span>Discord</span>}
      {stamp(message.sentAt)}
    </header>
    <div ref={body} data-output-view="rendered" />
    {!message.text && !message.attachments.length && <p>Message content unavailable.</p>}
    {message.attachments.map((name, i) => <p key={i}>File in Discord: <code>{name}</code></p>)}
  </article>
}

function LiveTurn({runId, modules, endpointBase, fixtureSessionId, finish}: Pick<Workspace, 'modules' | 'endpointBase' | 'fixtureSessionId'> & {
  readonly runId: string
  readonly finish: (end: End) => void
}) {
  const root = useRef<HTMLElement>(null)
  useEffect(() => {
    const node = root.current
    if (!node || !RUN_ID_PATTERN.test(runId)) return
    const handle = modules.stream.initOperatorStream({
      runId, endpointBase, fixtureSessionId, renderOutput: modules.render, renderOnly: true,
      ...discoverCardStreamTargets(runId, node),
      statusEl: node.querySelector('[data-role="run-status"]'),
      noticeEl: node.querySelector('[data-role="stream-status"]'),
      onTerminal: (status, reason, hasOutput) => finish({id: runId, expectReply: status === 'succeeded' && hasOutput, label: status === 'failed'
        ? `Turn failed${reason ? `: ${reason}` : ''}` : status === 'cancelled' ? 'Turn cancelled' : 'Turn finished'}),
    })
    return () => handle.close()
  }, [runId, modules, endpointBase, fixtureSessionId, finish])

  return <article ref={root} className="session-message" data-who="bot">
    <header><strong>Fro Bot</strong><span data-role="run-status" role="status">Waiting for output…</span></header>
    <div data-role="stream-status" hidden />
    <div data-role="run-reason" />
    <div data-role="run-waiting" hidden />
    <div data-role="run-output" hidden />
    <div data-role="run-output-coalesced" hidden />
    <div data-role="run-approvals" hidden />
    <div data-role="run-questions" hidden />
    <div data-role="run-cancel" hidden />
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
  const {route: {repo}, threadId, runId, modules, endpointBase, fixtureSessionId, drafts, offline, signedOut} = props
  const fresh = threadId === 'new'
  const key = `${repo}/${threadId}`
  const [page, setPage] = useState<Page>()
  const [readError, setReadError] = useState<Exclude<ThreadMessagesResult, Page>['kind']>()
  const [draft, setDraft] = useState(drafts.get(key) ?? '')
  const [sending, setSending] = useState(false)
  const [note, setNote] = useState('')
  const [closed, setClosed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [end, setEnd] = useState<End>()
  const [waiting, setWaiting] = useState<End>()
  const [refresh, setRefresh] = useState(0)
  const [older, setOlder] = useState<string>()
  const alive = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const prepend = useRef(0)
  const current = runId ?? waiting?.id
  const ending = end?.id === current ? end : undefined
  const finish = useCallback((result: End) => {
    setOlder(undefined)
    setEnd(result)
  }, [])
  const tooLong = modules.launch.isPromptTooLong(draft)
  const disabled = signedOut || offline || sending || closed || tooLong || !draft.trim() || (!fresh && !page)

  useLayoutEffect(() => {
    alive.current = true
    document.documentElement.scrollTop = 0
    heading.current?.focus()
    const node = scroll.current
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (node && pinned.current) node.scrollTop = node.scrollHeight
    })
    if (node?.firstElementChild) observer?.observe(node.firstElementChild)
    return () => {
      alive.current = false
      observer?.disconnect()
    }
  }, [])

  useLayoutEffect(() => {
    const node = scroll.current
    if (!node) return
    if (prepend.current) node.scrollTop += node.scrollHeight - prepend.current
    else if (pinned.current) node.scrollTop = node.scrollHeight
    prepend.current = 0
  }, [page, runId])

  // Keep the final paint until a successful read. The history and live turn then
  // change in the same commit. A superseded page can never paint over a newer read.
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
      if (ending && !before) {
        if (ending.expectReply && !result.messages.at(-1)?.bot) {
          setWaiting(ending)
          setNote('Turn finished. Waiting for Discord. Refresh to check again.')
          return
        }
        setWaiting(undefined)
        props.onStored(ending.id)
        setNote(ending.label)
      }
    })
    return () => controller.abort()
  }, [repo, threadId, endpointBase, refresh, older, end, signedOut])

  // A terminal frame can beat the Discord post. One delayed recheck, never a polling loop.
  useEffect(() => {
    if (!waiting || waiting !== ending || older || offline || readError) return
    const timer = setTimeout(() => setRefresh(n => n + 1), 6000)
    return () => clearTimeout(timer)
  }, [waiting, ending, older, offline, readError])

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
      setWaiting(undefined)
      setNote(answer.runId === runId ? 'Message joined the waiting turn.' : 'Message sent.')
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
        onClick={() => reload()}>Refresh</button>}
    </div>
    <div className="session-scroll" tabIndex={0} ref={scroll} role="region" aria-label="Conversation history"
      onScroll={({currentTarget: node}) => { pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 32 }}>
      <div>
        {fresh && <p>Your first message opens a Discord thread in {repo}.</p>}
        {page?.nextCursor && <div className="session-earlier">Earlier messages not shown. <button className="session-action" disabled={busy || offline || signedOut}
          onClick={() => reload(page.nextCursor)}>Older messages</button></div>}
        {page && !page.nextCursor && !page.messages.length && <p>No messages to show.</p>}
        {page?.messages.map(message => <Message key={message.messageId} modules={modules} login={props.login} message={message} />)}
        {current && !signedOut && <LiveTurn key={current} {...props} runId={current} finish={finish} />}
      </div>
    </div>
    <form onSubmit={event => { event.preventDefault(); void send() }}>
      {readError && <ReadError kind={readError} />}
      <p role="status">{sending ? 'Sending…' : tooLong ? refusal['prompt-too-long'] : busy ? 'Loading messages…' : note}</p>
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
