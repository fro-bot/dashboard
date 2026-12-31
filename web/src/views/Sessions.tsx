import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {sessionModules, type SessionRun} from '../operator/runtime.ts'
import {sessionUrl, type SessionRoute} from '../operator/session-location.ts'
import {listThreads, type ThreadListResult, type ThreadFailure} from '../operator/threads.ts'
import {isPlainClick} from '../wiki/location.ts'
import {Conversation, ReadError, stamp} from './Conversation.tsx'

interface SessionsProps {
  readonly route: SessionRoute
  readonly navigate: (repo: string, threadId?: string, replace?: boolean) => void
  readonly drafts: Map<string, string>
  readonly runs: readonly SessionRun[]
  readonly signedOut: boolean
  readonly endpointBase?: string
  readonly fixtureSessionId?: string
}

export interface Workspace extends SessionsProps {
  readonly modules: Awaited<ReturnType<typeof sessionModules>>
  readonly login?: string
  readonly offline: boolean
  readonly signOut: () => void
}

function activeTurn(runs: readonly SessionRun[], repo: string, threadId: string) {
  return runs.find(run => run.repo === repo && run.threadId === threadId &&
    !['succeeded', 'failed', 'cancelled'].includes(run.status))?.runId
}

export function Sessions(props: SessionsProps) {
  const {endpointBase = '/operator', route: {repo}, navigate} = props
  const [modules, setModules] = useState<Workspace['modules']>()
  const [repos, setRepos] = useState<string[]>([])
  const [login, setLogin] = useState<string>()
  const [offline, setOffline] = useState(!navigator.onLine)
  const [error, setError] = useState<ThreadFailure['kind']>()
  const [attempt, setAttempt] = useState(0)
  const [expired, setExpired] = useState(false)
  const signedOut = expired || props.signedOut

  useEffect(() => {
    const update = () => setOffline(!navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])

  useEffect(() => {
    let gone = false
    setError(undefined)
    void sessionModules().then(async loaded => {
      if (gone) return
      loaded.index.collapseExpandedRun()
      // The API supplies display names, not user IDs. Login matching is only a visual hint.
      void fetch(`${endpointBase}/session`, {credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(10000)})
        .then(async response => {
          const identity = response.ok ? await response.json() : null
          if (!gone && typeof identity?.login === 'string') setLogin(identity.login)
        }).catch(() => {})
      const result = await loaded.launch.buildLaunchClient({endpointBase}).listRepos()
      if (gone) return
      if (result.success) {
        setRepos(result.data.map(item => `${item.owner}/${item.repo}`))
        setModules(loaded)
      } else {
        const failure = result.error
        setError(failure.kind !== 'http' ? 'failed' : failure.status === 429 ? 'rate-limited'
          : [401, 403].includes(failure.status) ? 'signed-out' : 'unavailable')
      }
    }).catch(() => { if (!gone) setError('failed') })
    return () => { gone = true }
  }, [endpointBase, attempt])

  return <section className="sessions" aria-labelledby="sessions-title">
    <div className="session-bar">
      <h1 id="sessions-title" className="operator-headline">Sessions</h1>
      {props.fixtureSessionId && <span>Fixture mode</span>}
      {modules && <select aria-label="Repository" className="operator-input" value={repos.includes(repo) ? repo : ''}
        onChange={event => navigate(event.target.value)}>
        <option value="" disabled>Choose a repository</option>
        {repos.map(name => <option key={name}>{name}</option>)}
      </select>}
    </div>
    {offline && <p role="status">Offline. Reconnect to refresh or send.</p>}
    {signedOut && <ReadError kind="signed-out" />}
    {error ? <div><ReadError kind={error} /><button className="session-action" onClick={() => setAttempt(n => n + 1)}>Try again</button></div>
      : !modules ? <p role="status">Loading repositories…</p>
      : repos.length === 0 ? <p role="status">No repositories available.</p>
      : repo === '' ? <p>Choose a repository to see its Discord threads.</p>
      : !repos.includes(repo) ? <ReadError kind="not-found" />
      : <Repository key={repo} {...props} modules={modules} offline={offline} signedOut={signedOut}
          login={login} signOut={() => setExpired(true)} />}
  </section>
}

type List = Extract<ThreadListResult, {kind: 'ok'}>

function Repository(props: Workspace) {
  const {route: {repo, threadId}, runs, navigate, endpointBase} = props
  const [list, setList] = useState<List>()
  const [error, setError] = useState<ThreadFailure['kind']>()
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const previous = useRef(threadId)
  const [turns, setTurns] = useState<Record<string, string>>({})
  const [stored, setStored] = useState<ReadonlySet<string>>(new Set())
  const live = (id: string) => {
    const turn = turns[id] ?? activeTurn(runs, repo, id)
    return turn && !stored.has(turn) ? turn : undefined
  }

  async function load(before?: string) {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    const page = await listThreads(repo, {endpointBase, before, signal: controller.signal})
    if (controller.signal.aborted) return
    setBusy(false)
    if (page.kind === 'signed-out') {
      props.signOut()
      return
    }
    setError(page.kind === 'ok' ? undefined : page.kind)
    if (page.kind === 'ok') setList(old => {
      if (!before || !old) return page
      const ids = new Set(old.threads.map(t => t.threadId))
      return {...page, truncated: old.truncated || page.truncated,
        threads: [...old.threads, ...page.threads.filter(t => !ids.has(t.threadId))]}
    })
  }

  useEffect(() => {
    void load()
    return () => request.current?.abort()
  }, [repo, endpointBase])

  useLayoutEffect(() => {
    const listNode = listRef.current
    if (previous.current && !threadId && listNode) {
      const target = listNode.querySelector<HTMLElement>(`[data-thread="${previous.current}"]`)
      ;(target ?? listNode).focus()
    }
    previous.current = threadId
  }, [threadId])

  const title = list?.threads.find(t => t.threadId === threadId)?.name
  return <div className="session-panes" data-open={threadId !== undefined}>
    <div ref={listRef} className="session-list" tabIndex={-1}>
      <div className="session-bar">
        <button className="session-action" disabled={busy || props.offline || props.signedOut} onClick={() => void load()}>Refresh sessions</button>
        <button className="session-action" data-thread="new" onClick={() => navigate(repo, 'new')}>New session</button>
      </div>
      {busy && <p role="status">Loading sessions…</p>}
      {error && <ReadError kind={error} />}
      {list?.threads.length === 0 && !list.truncated && !list.nextCursor && <p>No sessions yet. Start one in this repository.</p>}
      {list?.threads.map(thread => <a className="session-row" key={thread.threadId} data-thread={thread.threadId}
        aria-current={threadId === thread.threadId ? 'page' : undefined} href={sessionUrl(repo, thread.threadId)}
        onClick={event => {
          if (!isPlainClick(event)) return
          event.preventDefault()
          navigate(repo, thread.threadId)
        }}>
        <strong>{thread.name || 'Untitled session'}</strong>
        <span>{stamp(thread.lastActivityAt)} {thread.archived && 'Archived'}
          {live(thread.threadId) && ' • Live'}</span>
      </a>)}
      {list?.nextCursor && <button className="session-action" disabled={busy || props.offline || props.signedOut} onClick={() => void load(list.nextCursor)}>Older sessions</button>}
      {list?.truncated && <p>Some older sessions are missing. Check Discord for the full archive.</p>}
    </div>
    {threadId ? <Conversation key={threadId} {...props} threadId={threadId} title={title}
      runId={live(threadId)} onStored={id => {
        setStored(old => new Set([...old, id]))
        setTurns(old => Object.fromEntries(Object.entries(old).filter(([, value]) => value !== id)))
      }}
      onLaunch={(id, runId) => {
        setTurns(old => ({...old, [id]: runId}))
        if (id !== threadId) navigate(repo, id, true)
        void load()
      }} /> : <p className="session-hint">Open a session or start a new one.</p>}
  </div>
}
