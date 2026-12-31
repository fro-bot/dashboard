/**
 * The page's client for a repository's sessions, which are the Discord threads of its bound channel.
 * Launching into one is `submitHeldLaunch` in `public/operator-launch.js`.
 *
 * Thread names, authors, message text and attachment names come from Discord: render them as plain text.
 * Nothing here logs. The two reads share 30 requests a minute per operator, so do not poll quickly.
 *
 * The wire shapes are web-local copies of `src/gateway/operator-contract/threads.ts` (`web/` cannot import
 * `src/`); `test/operator-threads-contract.test.ts` holds the two equal.
 */

import {validateDynamicId} from './validate-dynamic-id.ts'

export interface ThreadSummary {
  readonly threadId: string
  readonly name: string
  readonly lastActivityAt: string
  readonly archived: boolean
}

export interface ThreadMessage {
  readonly messageId: string
  readonly author: string
  readonly bot: boolean
  readonly sentAt: string
  /** May be empty. A long answer is posted as a file, so only its name is in `attachments`. */
  readonly text: string
  readonly attachments: readonly string[]
}

export interface ThreadFailure {
  readonly kind:
    /** Unknown repository or thread: the gateway does not say which. */
    | 'not-found'
    /** Discord cannot be read. Offer to try again. */
    | 'discord-unavailable'
    /** The gateway is shutting down. */
    | 'unavailable'
    | 'rate-limited'
    | 'signed-out'
    | 'failed'
}

export type ThreadListResult =
  | {
      readonly kind: 'ok'
      /** Newest activity first, 50 a page. */
      readonly threads: readonly ThreadSummary[]
      /** Pass as `before` for the next, older page. */
      readonly nextCursor?: string
      /** Discord has older threads that the gateway does not read, so no page lists them. */
      readonly truncated: boolean
    }
  | ThreadFailure

export type ThreadMessagesResult =
  | {
      readonly kind: 'ok'
      readonly threadId: string
      readonly name: string
      readonly archived: boolean
      /** One page of 50, oldest first. */
      readonly messages: readonly ThreadMessage[]
      /** Pass as `before` for the next, older page. */
      readonly nextCursor?: string
    }
  | ThreadFailure

export interface ThreadReadOptions {
  readonly before?: string
  /** Defaults to `/operator`; fixture mode passes its own prefix. */
  readonly endpointBase?: string
  readonly signal?: AbortSignal
}

const DISCORD_ID = /^\d{1,20}$/
const TIMEOUT_MS = 10_000

type Json = Record<string, unknown>

function asRecord(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined
}

/** Every item parsed, or nothing: a partly read page would look like the whole one. */
function parseAll<T>(value: unknown, parse: (item: Json) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined
  const parsed: T[] = []
  for (const item of value) {
    const record = asRecord(item)
    const result = record === undefined ? undefined : parse(record)
    if (result === undefined) return undefined
    parsed.push(result)
  }
  return parsed
}

function parseThread(item: Json): ThreadSummary | undefined {
  const {threadId, name, lastActivityAt, archived} = item
  return typeof threadId === 'string' && DISCORD_ID.test(threadId) && typeof name === 'string' &&
    typeof lastActivityAt === 'string' && typeof archived === 'boolean'
    ? {threadId, name, lastActivityAt, archived}
    : undefined
}

function parseMessage(item: Json): ThreadMessage | undefined {
  const {messageId, author, bot, sentAt, text, attachments} = item
  return typeof messageId === 'string' && typeof author === 'string' && typeof bot === 'boolean' &&
    typeof sentAt === 'string' && typeof text === 'string' && Array.isArray(attachments) &&
    attachments.every(name => typeof name === 'string')
    ? {messageId, author, bot, sentAt, text, attachments: attachments.map(String)}
    : undefined
}

function failureFor(status: number, body: Json | undefined): ThreadFailure {
  if (status === 404) return {kind: 'not-found'}
  if (status === 429) return {kind: 'rate-limited'}
  if (status === 401 || status === 403) return {kind: 'signed-out'}
  if (status === 503 && body?.reason === 'discord-unavailable') return {kind: 'discord-unavailable'}
  if (status === 503 && body?.error === 'unavailable') return {kind: 'unavailable'}
  return {kind: 'failed'}
}

/** The threads path of an `owner/repo`, or undefined for a name that must not reach a URL. */
function threadsPath(repo: string): string | undefined {
  const parts = repo.split('/')
  return parts.length === 2 && parts.every(validateDynamicId)
    ? `/repos/${parts.map(encodeURIComponent).join('/')}/threads`
    : undefined
}

async function read(path: string, options: ThreadReadOptions): Promise<{readonly body: Json} | ThreadFailure> {
  const query = options.before === undefined ? '' : `?before=${encodeURIComponent(options.before)}`
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  try {
    const response = await fetch(`${options.endpointBase ?? '/operator'}${path}${query}`, {
      credentials: 'include',
      redirect: 'error',
      signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]),
    })
    const body = asRecord(await response.json().catch(() => null))
    if (!response.ok) return failureFor(response.status, body)
    // The body stays wrapped, so one with its own `kind` key cannot pass as a failure.
    return body === undefined ? {kind: 'failed'} : {body}
  } catch {
    return {kind: 'failed'}
  }
}

export async function listThreads(repo: string, options: ThreadReadOptions = {}): Promise<ThreadListResult> {
  const path = threadsPath(repo)
  if (path === undefined) return {kind: 'not-found'}
  const result = await read(path, options)
  if ('kind' in result) return result
  const {threads: rawThreads, nextCursor, truncated} = result.body
  const threads = parseAll(rawThreads, parseThread)
  if (threads === undefined || (nextCursor !== undefined && typeof nextCursor !== 'string')) return {kind: 'failed'}
  return {kind: 'ok', threads, truncated: truncated === true, ...(nextCursor === undefined ? {} : {nextCursor})}
}

export async function readThreadMessages(
  repo: string,
  threadId: string,
  options: ThreadReadOptions = {},
): Promise<ThreadMessagesResult> {
  const path = threadsPath(repo)
  if (path === undefined || !DISCORD_ID.test(threadId)) return {kind: 'not-found'}
  const result = await read(`${path}/${threadId}/messages`, options)
  if ('kind' in result) return result
  const {threadId: answeredId, name, archived, messages: rawMessages, nextCursor} = result.body
  const messages = parseAll(rawMessages, parseMessage)
  if (
    typeof answeredId !== 'string' || typeof name !== 'string' || typeof archived !== 'boolean' ||
    messages === undefined || (nextCursor !== undefined && typeof nextCursor !== 'string')
  ) {
    return {kind: 'failed'}
  }
  return {
    kind: 'ok',
    threadId: answeredId,
    name,
    archived,
    messages,
    ...(nextCursor === undefined ? {} : {nextCursor}),
  }
}
