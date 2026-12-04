/**
 * Root-level parity between the three hand-synced copies of `validateDynamicId`:
 *   - the server owner (src/gateway/operator-client.ts),
 *   - the web bundle copy (web/src/operator/validate-dynamic-id.ts),
 *   - the standalone browser module (public/operator-stream.js).
 *
 * The browser copies cannot import from `src/` (the Docker web-builder stage copies only
 * `web/`, and `public/` ships as-is), so they are re-implemented by hand and drift
 * silently. This test runs in Node, imports all three, and pins the browser copies' output
 * to the server owner's across a corpus. It lives in root `test/` for the same reason as
 * operator-push-trigger-parity.test.ts: `web/src` must not import `src/`.
 */

import {describe, expect, it} from 'vitest'
import {validateDynamicId as browserValidate} from '../public/operator-stream.js'
import {validateDynamicId as serverValidate} from '../src/gateway/operator-client.ts'
import {validateDynamicId as webValidate} from '../web/src/operator/validate-dynamic-id.ts'

const hex = (n: number): string => n.toString(16).padStart(2, '0')

/** Every rule the validator has, plus the accepted shapes, plus byte-level sweeps. */
function buildCorpus(): string[] {
  const fixed = [
    '',
    '   ',
    '\t',
    'a/b',
    String.raw`a\b`,
    '/',
    '\\',
    'a%2fb',
    'a%2Fb',
    'a%5cb',
    'a%5Cb',
    '.',
    '..',
    '...',
    '%2e',
    '%2E',
    '%2e%2e',
    '%2E%2E',
    'a%2e%2e',
    '%',
    '%zz',
    '%e0%a4%a',
    'a%00b',
    'a%0db',
    'a%0Db',
    'a%0ab',
    'a%0Ab',
    'a\u0000b',
    'a\rb',
    'a\nb',
    'a\u001Fb',
    'a\u007Fb',
    ' a ',
    '550e8400-e29b-41d4-a716-446655440000',
    'run_12345',
    'a.b',
    'a..b',
    '%41',
    '%C3%A9',
    'caf\u00E9',
  ]
  const sweeps: string[] = []
  for (let code = 0; code <= 0xFF; code++) {
    const char = String.fromCodePoint(code)
    sweeps.push(`a${char}b`, char, `a%${hex(code)}b`, `a%${hex(code).toUpperCase()}b`, `%${hex(code)}`)
  }
  return [...fixed, ...sweeps]
}

const corpus = buildCorpus()

describe('validateDynamicId parity (server owner vs browser copies)', () => {
  it('the corpus exercises both accept and reject paths', () => {
    const verdicts = new Set(corpus.map(serverValidate))
    expect(verdicts).toEqual(new Set([true, false]))
  })

  it('web/src copy agrees with the server owner on every corpus input', () => {
    const mismatches = corpus.filter(id => webValidate(id) !== serverValidate(id))
    expect(mismatches.map(id => JSON.stringify(id))).toEqual([])
  })

  it('public/operator-stream.js copy agrees with the server owner on every corpus input', () => {
    const mismatches = corpus.filter(id => browserValidate(id) !== serverValidate(id))
    expect(mismatches.map(id => JSON.stringify(id))).toEqual([])
  })
})
