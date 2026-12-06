import {describe, expect, it, vi} from 'vitest'

import {baselineFromRelease, runPending} from '../scripts/release-pending.ts'

const sha = 'a'.repeat(40)
const other = 'b'.repeat(40)

describe('release baseline', () => {
  const release = {tag_name: '2026.11.1', body: `Source: ${sha}\nDigest: ghcr.io/fro-bot/dashboard@sha256:${'c'.repeat(64)}`}

  it('requires matching tag and complete metadata', () => {
    expect(baselineFromRelease(release, sha)).toEqual({source: sha, digest: `sha256:${'c'.repeat(64)}`})
    expect(() => baselineFromRelease(release, other)).toThrow()
    expect(() => baselineFromRelease({...release, body: `Source: ${sha}`}, sha)).toThrow()
    expect(() => baselineFromRelease({...release, body: `${release.body}\nSource: ${sha}`}, sha)).toThrow()
  })
})

it('prepares an unheld PR and reuses its unchanged head', () => {
  const main = 'b'.repeat(40)
  let ref = ''
  let open = false
  let held = false
  let committed = false
  let notes = '# Release changes\n\n- Fix release\n'
  let unrelated = false
  let version = '2026.11.2'
  let title = ''
  let body = ''
  let nextHead = sha
  let readbackHeads: string[] = []
  const commands: string[] = []
  const writes: string[][] = []
  const pr = () => ({number: 42, state: 'open', merged_at: null, title, body, user: {id: 109017866, login: 'fro-bot[bot]'}, head: {sha: ref || sha, ref: 'release/pending', repo: {full_name: 'fro-bot/dashboard'}}, base: {ref: 'main', repo: {full_name: 'fro-bot/dashboard'}}, labels: held ? [{name: 'release-hold'}] : []})
  const prior = (number: number, mergeSha: string, mergedAt: string) => ({...pr(), number, state: 'closed', merged_at: mergedAt, merge_commit_sha: mergeSha, labels: []})
  const human = () => prior(873, sha, '2026-11-18T15:00:00Z')
  const app = () => prior(872, main, '2026-11-17T15:00:00Z')
  const run = (cmd: string, args: string[], write = false): string => {
    commands.push(`${cmd} ${args.join(' ')}`)
    if (write) writes.push([cmd, ...args])
    if (cmd === 'node' && args[0] === 'scripts/compute-release-tag.ts') return `${version}\n`
    if (cmd === 'git') {
      if (args[0] === 'rev-parse' && args[1]?.startsWith('refs/tags/')) return main
      if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') return 'false'
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return committed ? nextHead : main
      if (args[0] === 'ls-remote') return ref ? `${ref}\trefs/heads/release/pending\n` : ''
      if (args[0] === 'remote') return 'https://github.com/fro-bot/dashboard.git'
      if (args[0] === 'rev-list') return `${args[4]} ${main}`
      if (args[0] === 'show') return args[1] === '-s' ? '109017866+fro-bot[bot]@users.noreply.github.com\n' : '# Release changes\n\n- Fix release\n'
      if (args[0] === 'diff') return unrelated ? 'other.txt' : 'docs/releases/batch.md'
      if (args[0] === 'status') return ''
      if (args.includes('commit')) {
        committed = true
        return ''
      }
      if (args[0] === 'add') return ''
      if (args[0] === 'push') {
        ref = nextHead
        return ''
      }
      throw new Error(`Unexpected git: ${args.join(' ')}`)
    }
    const path = args.find(arg => arg.startsWith('repos/')) ?? ''
    if (write && path.endsWith('/pulls')) {
      open = true
      title = args.find(arg => arg.startsWith('title='))?.slice(6) ?? ''
      body = args.find(arg => arg.startsWith('body='))?.slice(5) ?? ''
      return JSON.stringify(pr())
    }
    if (write && path.endsWith('/pulls/42')) {
      title = args.find(arg => arg.startsWith('title='))?.slice(6) ?? ''
      body = args.find(arg => arg.startsWith('body='))?.slice(5) ?? ''
      return JSON.stringify(pr())
    }
    if (write && path.endsWith('/issues/42/labels')) {
      held = true
      return JSON.stringify([{name: 'release-hold'}])
    }
    if (path.includes('/pulls?')) return JSON.stringify([[...(open ? [pr()] : []), human(), app()]])
    if (path.endsWith('/pulls/42')) {
      const value = readbackHeads.shift() ?? ref
      if (value === 'failure') throw new Error('GET failed')
      const current = pr()
      if (value === 'identity') current.user.id = 1
      if (value === 'closed') current.state = 'closed'
      return JSON.stringify({...current, labels: value === 'labels' ? null : current.labels, head: {...current.head, sha: ['identity', 'closed', 'labels'].includes(value) ? sha : value}})
    }
    if (path.endsWith('/git/ref/heads/main')) return JSON.stringify({object: {sha: main}})
    if (path.endsWith('/releases/latest')) return JSON.stringify({tag_name: '2026.11.1', body: `Source: ${main}\nDigest: ghcr.io/fro-bot/dashboard@sha256:${'c'.repeat(64)}`})
    throw new Error(`Unexpected gh: ${args.join(' ')}`)
  }
  const env = {GITHUB_REPOSITORY: 'fro-bot/dashboard'}
  const files: string[] = []
  const prepare = () => runPending(env, run, () => notes, text => files.push(text))
  notes = ''
  expect(prepare()).toMatch(/no release notes/i)
  expect(commands.some(line => line.startsWith('node '))).toBe(false)
  notes = '# Release changes\n\n- Fix release\n'
  version = 'not-calver'
  expect(() => prepare()).toThrow(/calver/i)
  expect(writes).toEqual([])
  expect(files).toEqual([])
  version = '2026.11.2'
  expect(prepare()).toMatch(/prepared/i)
  expect(held).toBe(false)
  expect(writes.some(write => write.join(' ').includes('labels'))).toBe(false)
  expect(files).toEqual(['# Release changes\n\n- Fix release\n'])
  const instruction = '**To release:** Squash and merge this pull request whenever you want to ship. Release publishes the merged commit.'
  expect.soft(writes).toContainEqual(['gh', 'api', '--method', 'POST', 'repos/fro-bot/dashboard/pulls', '-f', 'title=chore: release 2026.11.2', '-f', 'head=release/pending', '-f', 'base=main', '-f', `body=Release 2026.11.2.\n\n${notes}\n${instruction}`])
  expect(commands.some(line => line.includes('--force-with-lease=refs/heads/release/pending:'))).toBe(true)
  commands.length = 0
  committed = false
  version = '2026.12.0'
  writes.length = 0
  expect(prepare()).toMatch(/up.to.date/i)
  expect(commands.some(line => line.startsWith('git push'))).toBe(false)
  expect.soft(writes).toEqual([['gh', 'api', '--method', 'PATCH', 'repos/fro-bot/dashboard/pulls/42', '-f', 'title=chore: release 2026.12.0', '-f', `body=Release 2026.12.0.\n\n${notes}\n${instruction}`]])
  writes.length = 0
  expect(prepare()).toMatch(/up.to.date/i)
  expect(writes).toEqual([])
  commands.length = 0
  notes = 'updated notes\n'
  nextHead = 'd'.repeat(40)
  readbackHeads = [sha, nextHead]
  const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
  expect(prepare()).toMatch(/prepared/i)
  expect(wait).toHaveBeenCalledTimes(1)
  expect(wait.mock.calls[0]?.[3]).toBe(2000)
  expect(readbackHeads).toEqual([])
  expect(commands.filter(line => line === 'gh api repos/fro-bot/dashboard/pulls/42')).toHaveLength(2)
  expect(commands.some(line => line.includes(`--force-with-lease=refs/heads/release/pending:${sha}`))).toBe(true)
  expect(writes).toEqual([
    ['git', 'push', `--force-with-lease=refs/heads/release/pending:${sha}`, 'origin', `${nextHead}:refs/heads/release/pending`],
    ['gh', 'api', '--method', 'PATCH', 'repos/fro-bot/dashboard/pulls/42', '-f', 'title=chore: release 2026.12.0', '-f', `body=Release 2026.12.0.\n\n${notes}\n${instruction}`],
  ])
  expect(commands.some(line => line.includes('--method POST repos/fro-bot/dashboard/pulls'))).toBe(false)
  ref = sha
  committed = false
  readbackHeads = [nextHead]
  writes.length = 0
  wait.mockClear()
  expect(prepare()).toMatch(/prepared/i)
  expect(wait).not.toHaveBeenCalled()
  expect(writes).toEqual([['git', 'push', `--force-with-lease=refs/heads/release/pending:${sha}`, 'origin', `${nextHead}:refs/heads/release/pending`]])
  for (const [reads, expectedGets, expectedWaits, error] of [
    [[sha, sha, sha, sha, sha], 5, 4, /readback mismatch/i],
    [['identity'], 1, 0, /readback mismatch/i],
    [[sha, 'closed'], 2, 1, /readback mismatch/i],
    [['labels'], 1, 0, /readback mismatch/i],
    [[sha, 'e'.repeat(40)], 2, 1, /readback mismatch/i],
    [[sha, 'failure'], 2, 1, /GET failed/i],
  ] as const) {
    ref = sha
    committed = false
    readbackHeads = [...reads]
    commands.length = 0
    writes.length = 0
    wait.mockClear()
    expect(() => prepare()).toThrow(error)
    expect(commands.filter(line => line === 'gh api repos/fro-bot/dashboard/pulls/42')).toHaveLength(expectedGets)
    expect(wait).toHaveBeenCalledTimes(expectedWaits)
    expect(writes).toEqual([['git', 'push', `--force-with-lease=refs/heads/release/pending:${sha}`, 'origin', `${nextHead}:refs/heads/release/pending`]])
  }
  wait.mockRestore()
  committed = false
  unrelated = true
  commands.length = 0
  expect(() => prepare()).toThrow(/unknown|reconcile/i)
  expect(commands.some(line => line.startsWith('git push'))).toBe(false)
})

it('prepares a replacement right after a failed batch without waiting on its Release run', () => {
  const main = 'b'.repeat(40)
  const source = 'c'.repeat(40)
  const head = 'd'.repeat(40)
  const failed = 'f'.repeat(40)
  let staged = 'docs/releases/batch.md'
  let ref = ''
  let committed = false
  let created = false
  const renders: string[][] = []
  const writes: string[][] = []
  const reads: string[] = []
  const user = {id: 109017866, login: 'fro-bot[bot]'}
  const base = {ref: 'main', repo: {full_name: 'fro-bot/dashboard'}}
  // Merged a minute ago; its Release run failed (or was deleted) and nothing was published.
  const failedPr = {number: 911, state: 'closed', title: '', body: '', merged_at: '2026-12-06T04:00:00Z', merge_commit_sha: failed, user, head: {sha: 'e'.repeat(40), ref: 'release/pending', repo: {full_name: 'fro-bot/dashboard'}}, base, labels: []}
  const pr = () => ({number: 990, state: 'open', title: '', body: '', merged_at: null, merge_commit_sha: null, user, head: {sha: head, ref: 'release/pending', repo: {full_name: 'fro-bot/dashboard'}}, base, labels: []})
  const run = (cmd: string, args: string[], write = false): string => {
    if (write) writes.push([cmd, ...args])
    if (cmd === 'node') return '2026.12.1\n'
    if (cmd === 'git') {
      if (args[0] === 'rev-parse' && args[1]?.startsWith('refs/tags/')) return source
      if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') return 'false'
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return committed ? head : main
      if (args[0] === 'remote') return 'https://github.com/fro-bot/dashboard.git'
      if (args[0] === 'ls-remote') return ref ? `${ref}\trefs/heads/release/pending\n` : ''
      if (args[0] === 'status' || args[0] === 'add') return ''
      if (args[0] === 'diff') return args[1] === '--cached' ? staged : 'docs/releases/batch.md'
      if (args[0] === 'rev-list') return `${args[4]} ${main}`
      if (args.includes('commit')) {
        committed = true
        return ''
      }
      if (args[0] === 'push') {
        ref = head
        return ''
      }
      throw new Error(`Unexpected git: ${args.join(' ')}`)
    }
    const path = args.find(arg => arg.startsWith('repos/')) ?? ''
    reads.push(path)
    if (write && path.endsWith('/pulls')) {
      created = true
      return JSON.stringify(pr())
    }
    if (path.includes('/pulls?')) return JSON.stringify([[...(created ? [pr()] : []), failedPr]])
    if (path.endsWith('/pulls/990')) return JSON.stringify(pr())
    if (path.endsWith('/releases/latest')) return JSON.stringify({tag_name: '2026.12.0', body: `Source: ${source}\nDigest: ghcr.io/fro-bot/dashboard@sha256:${'c'.repeat(64)}`})
    if (path.endsWith('/git/ref/heads/main')) return JSON.stringify({object: {sha: main}})
    throw new Error(`Unexpected gh: ${args.join(' ')}`)
  }
  const prepare = () => runPending({GITHUB_REPOSITORY: 'fro-bot/dashboard'}, run, (_dir, from, to) => {
    renders.push([from, to])
    return '# Release changes\n\n- Fix image\n'
  }, () => {})
  // No fix landed yet: the notes match the failed batch already on main.
  staged = ''
  expect(prepare()).toMatch(/no new release-eligible changes/i)
  expect(writes).toEqual([])
  // A fix landed: the replacement opens at once, counted from the last published release.
  staged = 'docs/releases/batch.md'
  renders.length = 0
  expect(prepare()).toMatch(/prepared/i)
  expect(renders).toEqual([[source, main]])
  expect(writes.map(write => write.slice(0, 4))).toEqual([
    ['git', 'push', '--force-with-lease=refs/heads/release/pending:', 'origin'],
    ['gh', 'api', '--method', 'POST'],
  ])
  expect(writes.flat().some(arg => arg.includes('release-hold'))).toBe(false)
  expect(reads.some(path => path.includes('/actions/') || path.includes('/pulls/911'))).toBe(false)
})
