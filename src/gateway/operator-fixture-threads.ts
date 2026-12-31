/**
 * Synthetic threads for the fixture harness. One repository starts with some; the harness's other one with none.
 * A launch adds its prompt to a thread, or opens a new one, until the process restarts.
 */

import type {
  OperatorThreadListResponse,
  OperatorThreadMessage,
  OperatorThreadMessagesResponse,
} from './operator-contract/index.ts'

const THREADS_REPO = 'fixture-org/fixture-repo-2'
const PAGE = 50

/** The thread whose turn is waiting, and that turn's run: a row of the harness run list. */
export const FIXTURE_RUNNING_THREAD_ID = '1100000000000000004'
export const FIXTURE_RUNNING_RUN_ID = 'run-fixture-index-running-002'

interface FixtureThread {
  readonly repo: string
  readonly threadId: string
  readonly name: string
  readonly archived: boolean
  readonly closed: boolean
  readonly messages: OperatorThreadMessage[]
}

const BOT_REPLY = `The release is ready. Before tagging:

- run the **full** test suite
- check the changelog at https://example.com/changelog
  1. breaking changes first

\`\`\`ts
export const ready = (checks: readonly boolean[]) => checks.every(Boolean)
\`\`\`
`

function message(
  id: number,
  text: string,
  options: {readonly bot?: boolean; readonly attachments?: readonly string[]} = {},
): OperatorThreadMessage {
  const bot = options.bot ?? false
  return {
    messageId: String(id),
    author: bot ? 'Fro Bot' : 'fixture-operator',
    bot,
    sentAt: new Date(Date.UTC(2026, 5, 20) + id * 60_000).toISOString(),
    text,
    attachments: options.attachments ?? [],
  }
}

function seedThreads(): FixtureThread[] {
  const thread = (
    threadId: string,
    name: string,
    messages: OperatorThreadMessage[],
    state: {readonly archived?: boolean; readonly closed?: boolean} = {},
  ): FixtureThread => ({
    repo: THREADS_REPO,
    threadId,
    name,
    messages,
    archived: state.archived ?? false,
    closed: state.closed ?? false,
  })

  return [
    thread('1100000000000000001', 'Closed: retire the old runner', [
      message(100, 'Can we retire the old runner?'),
      message(101, 'Yes. It has had no jobs for a month.', {bot: true}),
    ], {archived: true, closed: true}),
    thread('1100000000000000002', 'Long <b>investigation</b> of a flaky test @everyone', Array.from(
      {length: 120},
      (_, index) => message(
        1000 + index,
        index % 2 === 0 ? `Attempt ${index / 2 + 1}: what does the log say?` : 'Still the same timeout.',
        {bot: index % 2 === 1},
      ),
    )),
    thread('1100000000000000003', 'Release checklist', [
      message(2000, 'What is left before the release?'),
      message(2001, BOT_REPLY, {bot: true}),
      message(2002, '_(response too long — full output attached as a file)_', {bot: true, attachments: ['response.md']}),
    ]),
    thread(FIXTURE_RUNNING_THREAD_ID, 'Bump the Node version', [
      message(3000, 'Bump Node and tell me what breaks.'),
    ]),
  ]
}

let threads = seedThreads()
let nextThread = 0
let nextMessage = 0

export function resetFixtureThreads(): void {
  threads = seedThreads()
  nextThread = 0
  nextMessage = 0
}

const threadsOf = (repo: string): FixtureThread[] => threads.filter(thread => thread.repo === repo)

const lastMessageId = (thread: FixtureThread): number => Number(thread.messages.at(-1)?.messageId ?? 0)

export function listFixtureThreads(repo: string): OperatorThreadListResponse {
  return {
    threads: threadsOf(repo)
      .toSorted((a, b) => lastMessageId(b) - lastMessageId(a))
      .map(({threadId, name, archived, messages}) => ({
        threadId,
        name,
        archived,
        lastActivityAt: messages.at(-1)?.sentAt ?? '',
      })),
    ...(repo === THREADS_REPO ? {truncated: true} : {}),
  }
}

export function readFixtureThread(
  repo: string,
  threadId: string,
  before: string | undefined,
): OperatorThreadMessagesResponse | undefined {
  const thread = threadsOf(repo).find(candidate => candidate.threadId === threadId)
  if (thread === undefined) return undefined
  const older = thread.messages.filter(entry => before === undefined || Number(entry.messageId) < Number(before))
  const page = older.slice(-PAGE)
  const cursor = older.length > PAGE ? page[0]?.messageId : undefined
  return {
    threadId,
    name: thread.name,
    archived: thread.archived,
    messages: page,
    ...(cursor === undefined ? {} : {nextCursor: cursor}),
  }
}

/** Add a launch's prompt to the named thread, or to a new one. */
export function postToFixtureThread(
  repo: string,
  threadId: string | undefined,
  prompt: string,
): {readonly kind: 'ok'; readonly threadId: string} | {readonly kind: 'not-found' | 'closed'} {
  let thread = threadsOf(repo).find(candidate => candidate.threadId === threadId)
  if (threadId === undefined) {
    nextThread++
    const opened = `12${String(nextThread).padStart(17, '0')}`
    thread = {repo, threadId: opened, name: prompt.slice(0, 80), archived: false, closed: false, messages: []}
    threads.push(thread)
  }
  if (thread === undefined) return {kind: 'not-found'}
  if (thread.closed) return {kind: 'closed'}
  nextMessage++
  thread.messages.push(message(4000 + nextMessage, prompt))
  return {kind: 'ok', threadId: thread.threadId}
}
