// Keep repository and thread out of HTTP requests for the shell. The leading slash
// makes these fragments invalid run IDs, even on a direct load.
export interface SessionRoute {
  readonly repo: string
  readonly threadId?: string
}

export function sessionUrl(repo = '', threadId?: string): string {
  return `/#/sessions${repo === '' ? '' : `/${repo}`}${threadId === undefined ? '' : `/${threadId}`}`
}

export function currentSession(): SessionRoute | null {
  if (location.pathname !== '/') return null
  const match = /^#\/sessions(?:\/([\w-]+\/[\w.-]+)(?:\/(new|\d{1,20}))?)?$/.exec(location.hash)
  return match ? {repo: match[1] ?? '', threadId: match[2]} : null
}

export function seedSessionHistory() {
  const route = currentSession()
  if (!route?.threadId || history.state?.session === true) return
  history.replaceState(null, '', sessionUrl(route.repo))
  history.pushState({session: true}, '', sessionUrl(route.repo, route.threadId))
}
