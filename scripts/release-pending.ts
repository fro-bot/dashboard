import {Buffer} from 'node:buffer'
import {spawnSync} from 'node:child_process'
import {appendFileSync, mkdirSync, writeFileSync} from 'node:fs'
import process from 'node:process'

import {renderReleaseBatch} from './release-batch.ts'

export function baselineFromRelease(release: {tag_name: string; body: string}, tagSha: string): {source: string; digest: string} {
  const tag = /^\d{4}\.(\d{2})\.(?:0|[1-9]\d*)$/.exec(release.tag_name)
  const sources = [...release.body.matchAll(/^Source: ([^\r\n]*)\r?$/gm)]
  const digests = [...release.body.matchAll(/^Digest: ([^\r\n]*)\r?$/gm)]
  const source = sources[0]?.[1]
  const digest = /^ghcr\.io\/fro-bot\/dashboard@(sha256:[0-9a-f]{64})$/.exec(digests[0]?.[1] ?? '')?.[1]
  if (!tag || Number(tag[1]) < 1 || Number(tag[1]) > 12 ||
    sources.length !== 1 || source === undefined || !/^[0-9a-f]{40}$/.test(source) ||
    digests.length !== 1 || digest === undefined || source !== tagSha) {
    throw new Error('Latest release is incomplete or does not match its tag; investigate publication before continuing.')
  }
  return {source, digest}
}

const objectId = /^[0-9a-f]{40}$/

interface Pull {
  number: number
  state: string
  title: string
  body: string | null
  merged_at: string | null
  merge_commit_sha: string | null
  user: {id: number; login: string}
  head: {sha: string; ref: string; repo: {full_name: string}}
  base: {ref: string; repo: {full_name: string}}
  labels: {name: string}[]
}
type Runner = (command: string, args: string[], write?: boolean) => string

// The caller supplies only environment from a trusted main workflow and a local, full checkout.
// This only prepares the release/pending PR. The owner releases by merging it; nothing here
// waits for, holds or merges a batch.
export function runPending(env: NodeJS.ProcessEnv, run: Runner, render = renderReleaseBatch, write = (text: string) => {
  mkdirSync('docs/releases', {recursive: true})
  writeFileSync('docs/releases/batch.md', text)
}): string {
  const repo = env.GITHUB_REPOSITORY
  if (repo !== 'fro-bot/dashboard') throw new Error('Unexpected repository')
  const api = (path: string, paginate = false): unknown => JSON.parse(run('gh', ['api', ...(paginate ? ['--paginate', '--slurp'] : []), `repos/${repo}/${path}`]))
  const pages = (value: unknown): unknown[] => {
    if (!Array.isArray(value) || !value.every(Array.isArray)) throw new Error('Invalid paginated response')
    return value.flat()
  }
  const identity = (p: Pull): boolean => p.user?.id === 109017866 && p.user.login === 'fro-bot[bot]' &&
    p.head?.ref === 'release/pending' && p.head.repo?.full_name === repo &&
    p.base?.ref === 'main' && p.base.repo?.full_name === repo
  const all = pages(api('pulls?state=all&head=fro-bot%3Arelease%2Fpending&base=main&per_page=100', true)) as Pull[]
  if (all.some(p => !identity(p) || !Number.isSafeInteger(p.number) || p.number <= 0)) throw new Error('Ambiguous generated pull requests')
  const open = all.filter(p => p.state === 'open')
  if (open.length > 1) throw new Error('Ambiguous open pull requests')

  const release = api('releases/latest') as {tag_name: string; body: string}
  if (typeof release.tag_name !== 'string' || typeof release.body !== 'string' || !/^\d{4}\.(?:0[1-9]|1[0-2])\.(?:0|[1-9]\d*)$/.test(release.tag_name)) throw new Error('Invalid latest release')
  const tagSha = run('git', ['rev-parse', `refs/tags/${release.tag_name}^{commit}`]).trim()
  const {source} = baselineFromRelease(release, tagSha)

  const main = (api('git/ref/heads/main') as {object?: {sha?: string}}).object?.sha
  if (main === undefined || !objectId.test(main)) throw new Error('Invalid main ref')
  if (run('git', ['rev-parse', '--is-shallow-repository']).trim() !== 'false') throw new Error('Full Git history required')
  if (run('git', ['rev-parse', 'HEAD']).trim() !== main) return 'Main checkout is stale; preparation skipped.'
  const notes = render(process.cwd(), source, main)
  if (notes === null || notes.length === 0) return 'No release notes to prepare.'
  const version = run('node', ['scripts/compute-release-tag.ts']).trim()
  if (!/^\d{4}\.(?:0[1-9]|1[0-2])\.(?:0|[1-9]\d*)$/.test(version)) throw new Error('Invalid next release CalVer')
  const title = `chore: release ${version}`
  const body = `Release ${version}.\n\n${notes}\n**To release:** Squash and merge this pull request whenever you want to ship. Release publishes the merged commit.`
  const remote = run('git', ['remote', 'get-url', 'origin']).trim()
  if (remote !== 'https://github.com/fro-bot/dashboard' && remote !== 'https://github.com/fro-bot/dashboard.git') throw new Error('Unexpected origin; reconcile manually')
  const ref = 'refs/heads/release/pending'
  const remoteLine = run('git', ['ls-remote', '--refs', 'origin', ref]).trim()
  const parts = remoteLine === '' ? [] : remoteLine.split(/\s+/)
  if (parts.length !== 0 && (parts.length !== 2 || !objectId.test(parts[0] ?? '') || parts[1] !== ref)) throw new Error('Ambiguous pending ref; reconcile manually')
  const old = parts[0] ?? ''
  const existing = open[0]
  if (existing && (old !== existing.head.sha || !objectId.test(existing.head.sha))) throw new Error('Pending PR and branch disagree; reconcile manually')
  let unchanged = false
  if (old !== '') {
    try {
      unchanged = run('git', ['rev-list', '--parents', '-n', '1', old]).trim() === `${old} ${main}` &&
        run('git', ['diff', '--no-renames', '--name-only', main, old]).trim() === 'docs/releases/batch.md' &&
        run('git', ['show', `${old}:docs/releases/batch.md`]) === notes
    } catch { /* An unknown object is not safe to overwrite. */ }
    if (existing && !unchanged) {
      const parents = run('git', ['rev-list', '--parents', '-n', '1', old]).trim().split(' ')
      if (parents.length !== 2 || parents[0] !== old || !objectId.test(parents[1] ?? '') ||
        run('git', ['diff', '--no-renames', '--name-only', parents[1] ?? '', old]).trim() !== 'docs/releases/batch.md' ||
        run('git', ['show', '-s', '--format=%ae', old]).trim() !== '109017866+fro-bot[bot]@users.noreply.github.com') {
        throw new Error('Unknown pending PR head; reconcile manually')
      }
    }
    if (!existing && !unchanged && !all.some(p => p.state === 'closed' && p.head.sha === old)) throw new Error('Unknown pending branch; reconcile manually')
  }
  let head = old
  if (!unchanged) {
    if (run('git', ['status', '--porcelain']).trim() !== '') throw new Error('Checkout is not clean; preparation stopped')
    if ((api('git/ref/heads/main') as {object?: {sha?: string}}).object?.sha !== main) return 'Main advanced; preparation skipped.'
    write(notes)
    run('git', ['add', '--', 'docs/releases/batch.md'])
    const staged = run('git', ['diff', '--cached', '--name-only']).trim()
    // The notes already on main: nothing release-eligible landed since they were generated.
    if (staged === '' && !existing) return 'No new release-eligible changes since the last batch; nothing to prepare.'
    if (staged !== 'docs/releases/batch.md') throw new Error('Expected a notes-only change')
    run('git', ['-c', 'user.name=fro-bot[bot]', '-c', 'user.email=109017866+fro-bot[bot]@users.noreply.github.com', 'commit', '--no-gpg-sign', '-m', 'chore: prepare release notes'])
    head = run('git', ['rev-parse', 'HEAD']).trim()
    if (!objectId.test(head) || run('git', ['rev-list', '--parents', '-n', '1', head]).trim() !== `${head} ${main}`) throw new Error('Generated commit has unexpected parent')
    run('git', ['push', `--force-with-lease=${ref}:${old}`, 'origin', `${head}:${ref}`], true)
  }
  let pr = existing
  if (!pr) {
    pr = JSON.parse(run('gh', ['api', '--method', 'POST', `repos/${repo}/pulls`, '-f', `title=${title}`, '-f', 'head=release/pending', '-f', 'base=main', '-f', `body=${body}`], true)) as Pull
  }
  if (!identity(pr) || !Number.isSafeInteger(pr.number) || pr.number <= 0) throw new Error('Unexpected created PR; reconcile manually')
  let current = api(`pulls/${pr.number}`) as Pull
  const number = pr.number
  const validReadback = (p: Pull) => identity(p) && p.state === 'open' && p.number === number && Array.isArray(p.labels)
  // GitHub's PR head may briefly lag the successfully pushed branch ref.
  if (existing && !unchanged && old !== head) {
    for (let attempt = 0; attempt < 4 && validReadback(current) && current.head.sha === old; attempt++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000)
      current = api(`pulls/${pr.number}`) as Pull
    }
  }
  if (!validReadback(current) || current.head.sha !== head) throw new Error('Pending PR readback mismatch')
  if (existing && (current.title !== title || current.body !== body)) {
    run('gh', ['api', '--method', 'PATCH', `repos/${repo}/pulls/${pr.number}`, '-f', `title=${title}`, '-f', `body=${body}`], true)
  }
  return unchanged ? 'Pending release PR is up to date.' : 'Pending release PR prepared.'
}

if (import.meta.main) {
  try {
    const run: Runner = (command, args, write = false) => {
      const env = {...process.env}
      delete env.RELEASE_APP_TOKEN
      if (command === 'node') {
        delete env.GH_TOKEN
        delete env.GITHUB_TOKEN
        delete env.CALVER_MONTH
      }
      if (command === 'git' && args.includes('commit')) {
        env.GIT_AUTHOR_NAME = 'fro-bot[bot]'
        env.GIT_COMMITTER_NAME = 'fro-bot[bot]'
        env.GIT_AUTHOR_EMAIL = '109017866+fro-bot[bot]@users.noreply.github.com'
        env.GIT_COMMITTER_EMAIL = env.GIT_AUTHOR_EMAIL
      }
      if (write) {
        if ((process.env.RELEASE_APP_TOKEN?.length ?? 0) === 0) throw new Error('Missing release App token')
        env.GH_TOKEN = process.env.RELEASE_APP_TOKEN
        if (command === 'git') {
          const origin = spawnSync('git', ['remote', 'get-url', 'origin'], {encoding: 'utf8', env: {...env, GH_TOKEN: ''}})
          const url = origin.stdout.trim()
          if (origin.status !== 0 || !['https://github.com/fro-bot/dashboard', 'https://github.com/fro-bot/dashboard.git'].includes(url)) throw new Error('Unexpected origin for authenticated push')
          env.GIT_CONFIG_COUNT = '1'
          env.GIT_CONFIG_KEY_0 = `http.${url}.extraheader`
          env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${process.env.RELEASE_APP_TOKEN}`).toString('base64')}`
        }
      }
      const result = spawnSync(command, args, {encoding: 'utf8', env})
      if (result.error || result.status !== 0) {
        // gh returns nonzero for valid non-green check JSON; malformed output remains an error.
        if (command === 'gh' && args[0] === 'pr' && result.stdout) {
          const parsed: unknown = JSON.parse(result.stdout)
          if (Array.isArray(parsed) && parsed.length > 0) return result.stdout
        }
        throw new Error(`${command} failed: ${result.stderr || (result.error?.message ?? String(result.status))}`)
      }
      return result.stdout
    }
    const note = runPending(process.env, run)
    console.log(note)
    if (typeof process.env.GITHUB_STEP_SUMMARY === 'string' && process.env.GITHUB_STEP_SUMMARY.length > 0) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${note}\n`)
  } catch (error) {
    const note = `Release pending stopped: ${error instanceof Error ? error.message : String(error)}`
    console.error(note)
    if (typeof process.env.GITHUB_STEP_SUMMARY === 'string' && process.env.GITHUB_STEP_SUMMARY.length > 0) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${note}\n`)
    process.exitCode = 1
  }
}
