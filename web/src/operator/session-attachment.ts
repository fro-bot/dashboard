export interface Attachment {
  readonly id: string
  readonly attempt: number
  readonly state: 'streaming' | 'finished' | 'broken'
  readonly label: string
  /** Mutable only by the stream painter, so token deltas never rerender React. */
  readonly snapshot: {text: string}
  /** The list can still show the turn this one replaced. */
  readonly replaces?: string
}

export type AttachmentEvent =
  | {readonly type: 'list' | 'enter'; readonly listed?: string}
  | {readonly type: 'launch'; readonly id: string; readonly listed?: string}
  | {readonly type: 'refresh'}
  | {readonly type: 'finished' | 'broken'; readonly source: Attachment; readonly label: string}

export function transition(current: Attachment | undefined, event: AttachmentEvent): Attachment | undefined {
  function connect(id: string, replaces?: string): Attachment {
    const same = current?.id === id
    return {
      id, attempt: (current?.attempt ?? 0) + 1, state: 'streaming', label: '',
      snapshot: same ? current.snapshot : {text: ''},
      replaces: replaces && replaces !== id ? replaces : same ? current.replaces : current?.id,
    }
  }

  switch (event.type) {
    case 'finished':
    case 'broken':
      // A late callback from the previous stream cannot settle its replacement.
      return current === event.source ? {...current, state: event.type, label: event.label} : current
    case 'launch':
      return connect(event.id, event.listed)
    case 'list':
    case 'enter':
      if (event.listed && event.listed !== current?.id && event.listed !== current?.replaces) return connect(event.listed)
      if (event.type === 'list') return current
      return current?.state === 'broken' ? connect(current.id) : current
    case 'refresh':
      return current?.state === 'broken' ? connect(current.id) : current
  }
}
