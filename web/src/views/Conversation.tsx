import {useEffect, useLayoutEffect, useRef, useState} from 'react'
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
  readonly attachment?: Attachment
  readonly onLaunch: (id: string, runId: string) => void
}

type Page = Extract<ThreadMessagesResult, {kind: 'ok'}>
const FILE_NOTICE = '_(response too long — full output attached as a file)_'

// Discord supplies no run ID on a message. Compare only after the most recent
// human prompt; if it is outside this page, keep the live text rather than guess.
function replies(messages: readonly ThreadMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.bot === false) return messages.slice(i + 1)
  }
  return []
}

function normalized(text: string) {
  return text.normalize().trim().replace(/\s+/gu, ' ')
}

function Files({names}: {readonly names: readonly string[]}) {
  return names.map((name, i) => <p key={i}>File in Discord: <code>{name}</code></p>)
}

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
    <Files names={message.attachments} />
  </article>
}

function LiveTurn({attachment, modules, endpointBase, fixtureSessionId, dispatch, file, runs, signedOut, conversation}:
  Pick<Workspace, 'modules' | 'endpointBase' | 'fixtureSessionId' | 'runs' | 'signedOut' | 'dispatch'> & {
  readonly attachment: Attachment
  readonly conversation: string
  readonly file?: ThreadMessage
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
    const handle = modules.stream.initOperatorStream({
      runId, endpointBase, fixtureSessionId, renderOutput: modules.render, renderOnly: true, outputSnapshot: snapshot,
      ...targets,
      statusEl: node.querySelector('[data-role="run-status"]'),
      noticeEl: node.querySelector('[data-role="stream-status"]'),
      onInactive: () => dispatch(conversation, {type: 'broken', source: attachment,
        label: 'Live updates stopped. Refresh to reconnect.'}),
      onTerminal: (status, reason) => dispatch(conversation, {type: 'finished', source: attachment, label: status === 'failed'
        ? `Turn failed${reason ? `: ${reason}` : ''}` : status === 'cancelled' ? 'Turn cancelled' : 'Turn finished'}),
    })
    stream.current = handle
    return () => {
      stream.current = null
      handle.close()
    }
  }, [runId, modules, endpointBase, fixtureSessionId, active, attachment, snapshot, conversation, dispatch])

  useEffect(() => {
    const summary = runs.find(run => run.runId === runId)
    if (summary) stream.current?.updateSummaryStatus(summary.status)
  }, [runs, runId, active])

  return <article ref={root} className="session-message" data-who="bot">
    <header><strong>Fro Bot</strong><span hidden={!active} data-role="run-status" role="status">Waiting for output…</span></header>
    <div data-role="stream-status" hidden />
    <div data-role="run-reason" />
    <div data-role="run-waiting" hidden />
    <div data-role="run-output" hidden />
    {file && <Files names={file.attachments} />}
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
  const {route: {repo}, threadId, attachment, modules, endpointBase, fixtureSessionId, drafts, offline, signedOut} = props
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
  const stopped = attachment && attachment.state !== 'streaming' ? attachment : undefined
  const candidates = stopped && page ? replies(page.messages) : []
  const output = stopped && normalized(stopped.snapshot.text)
  const keep = output && !candidates.some(m => normalized(m.text) === output)
  const file = keep ? candidates.find(m => m.attachments.length > 0 && (m.text === '' || m.text === FILE_NOTICE)) : undefined
  const turnNote = stopped?.state === 'finished' && keep
    ? `${stopped.label}. ${file ? 'Full output shown here.' : 'Waiting for Discord. Refresh to check again.'}`
    : stopped?.label
  useLayoutEffect(() => {
    if (stopped) {
      setNote('')
      setOlder(undefined)
    }
  }, [stopped])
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
  }, [page, attachment])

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
    })
    return () => controller.abort()
  }, [repo, threadId, endpointBase, refresh, older, signedOut, stopped])

  // A terminal frame can beat the Discord post. One delayed recheck, never a polling loop.
  const checked = useRef<Attachment | undefined>(undefined)
  useEffect(() => {
    if (!keep || stopped?.state !== 'finished' || checked.current === stopped || busy || older || offline || readError || signedOut) return
    const timer = setTimeout(() => {
      checked.current = stopped
      setRefresh(n => n + 1)
    }, 6000)
    return () => clearTimeout(timer)
  }, [keep, stopped, busy, older, offline, readError, signedOut])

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
      setNote(answer.runId === attachment?.id ? 'Message joined the waiting turn.' : 'Message sent.')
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
        onClick={() => { props.dispatch(key, {type: 'refresh'}); reload() }}>Refresh</button>}
    </div>
    <div className="session-scroll" tabIndex={0} ref={scroll} role="region" aria-label="Conversation history"
      onScroll={({currentTarget: node}) => { pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 32 }}>
      <div>
        {fresh && <p>Your first message opens a Discord thread in {repo}.</p>}
        {page?.nextCursor && <div className="session-earlier">Earlier messages not shown. <button className="session-action" disabled={busy || offline || signedOut}
          onClick={() => reload(page.nextCursor)}>Older messages</button></div>}
        {page && !page.nextCursor && !page.messages.length && <p>No messages to show.</p>}
        {page?.messages.map(message => message !== file && <Message key={message.messageId} modules={modules} message={message} />)}
        {attachment && (!stopped || keep) && <LiveTurn key={`${attachment.id}:${attachment.attempt}`} {...props}
          conversation={key} attachment={attachment} file={file} />}
      </div>
    </div>
    <form onSubmit={event => { event.preventDefault(); void send() }}>
      {readError && <ReadError kind={readError} />}
      <p role="status">{sending ? 'Sending…' : tooLong ? refusal['prompt-too-long'] : busy ? 'Loading messages…' : note || turnNote}</p>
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
