import type {SessionRun} from './runtime.ts'
import type {ThreadMessage} from './threads.ts'

export interface Attachment {
  readonly id: string
  readonly start: number
  readonly state: 'streaming' | 'finished' | 'broken'
  readonly label: string
  /** Mutable only by the stream painter, so token deltas never rerender React. */
  readonly snapshot: {text: string}
  readonly stored?: string
}

export type AttachmentEvent =
  | {readonly type: 'list'; readonly runs: readonly SessionRun[]}
  | {readonly type: 'enter'; readonly runs: readonly SessionRun[]}
  | {readonly type: 'launch'; readonly id: string}
  | {readonly type: 'started'; readonly id: string; readonly start: number}
  | {readonly type: 'history'; readonly messages: readonly ThreadMessage[]}
  | {readonly type: 'refresh'}
  | {readonly type: 'finished' | 'broken'; readonly id: string; readonly label: string}

const normalized = (text: string) => text.normalize().trim().replace(/\s+/gu, ' ')

export function transition(current: readonly Attachment[] = [], event: AttachmentEvent): readonly Attachment[] {
  const turns = new Map(current.map(turn => [turn.id, turn]))
  function join(id: string, start = Infinity) {
    const turn = turns.get(id)
    if (!turn) turns.set(id, {id, start, state: 'streaming', label: '', snapshot: {text: ''}})
    else if (turn.state === 'broken' && event.type !== 'list') turns.set(id, {...turn, state: 'streaming', label: ''})
  }
  if (event.type === 'refresh' || event.type === 'enter') current.forEach(turn => join(turn.id))
  if (event.type === 'list' || event.type === 'enter') {
    for (const run of [...event.runs].reverse()) join(run.runId, Date.parse(run.createdAt) || Infinity)
  } else if (event.type === 'launch') join(event.id)
  else if (event.type === 'history') {
    // Discord has no run IDs. Pair chronologically, consuming each message once.
    const used = new Set(current.map(turn => turn.stored))
    for (const turn of current) {
      if (turn.state !== 'finished' || !turn.snapshot.text) continue
      const output = normalized(turn.snapshot.text)
      const match = event.messages.find(m => m.bot && Date.parse(m.sentAt) > turn.start &&
        !used.has(m.messageId) && normalized(m.text) === output)
      if (!match) continue
      used.add(match.messageId)
      // Retain only a receipt so a stale active listing cannot reopen this run.
      turns.set(turn.id, {...turn, stored: match.messageId, snapshot: {text: ''}})
    }
  } else if (event.type !== 'refresh') {
    const turn = turns.get(event.id)
    if (turn?.state === 'streaming') turns.set(turn.id, event.type === 'started'
      ? {...turn, start: event.start} : {...turn, state: event.type, label: event.label})
  }
  const sorted = [...turns.values()].sort((a, b) => a.start - b.start)
  const expired = new Set(sorted.filter(t => t.state === 'finished').slice(0, -8))
  return sorted.filter(t => !expired.has(t))
}
