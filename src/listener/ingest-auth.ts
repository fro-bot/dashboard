/**
 * HMAC signature verification for the operator listener ingest path.
 *
 * See docs/contracts/operator-listener-channel.md — signature scheme.
 * All error messages are generic ('unauthorized') — never echo body/signature.
 */
import type {Result} from '../result.ts'
import {Buffer} from 'node:buffer'
import {createHash, createHmac, timingSafeEqual} from 'node:crypto'
import {err, ok} from '../result.ts'
import {REPLAY_DEDUPE_KEY_PREFIX} from './contract.ts'

export interface IngestAuthInput {
  readonly key: string
  readonly rawBody: string
  readonly timestampHeader: string | null
  readonly signatureHeader: string | null
  readonly nowSeconds: number
  readonly windowSeconds?: number
}

const SIGNATURE_RE = /^sha256=([\da-f]+)$/i
const DEFAULT_WINDOW_SECONDS = 300

/**
 * Verifies the `x-listener-timestamp` / `x-listener-signature` HMAC pair over
 * the raw request body. Constant-time comparison via `timingSafeEqual`
 * (length-guarded to avoid a throw on mismatched lengths).
 */
export function verifyIngestSignature(input: IngestAuthInput): Result<true, Error> {
  const windowSeconds = input.windowSeconds ?? DEFAULT_WINDOW_SECONDS

  if (input.timestampHeader === null || input.signatureHeader === null) {
    return err(new Error('unauthorized'))
  }

  if (!/^\d+$/.test(input.timestampHeader)) {
    return err(new Error('unauthorized'))
  }
  const timestamp = Number.parseInt(input.timestampHeader, 10)
  if (!Number.isSafeInteger(timestamp)) {
    return err(new Error('unauthorized'))
  }

  if (Math.abs(input.nowSeconds - timestamp) > windowSeconds) {
    return err(new Error('unauthorized'))
  }

  const sigMatch = SIGNATURE_RE.exec(input.signatureHeader)
  if (sigMatch === null) {
    return err(new Error('unauthorized'))
  }
  const providedHex = sigMatch[1] ?? ''

  const expectedHex = createHmac('sha256', input.key).update(`${input.timestampHeader}.${input.rawBody}`).digest('hex')

  const expectedBuf = Buffer.from(expectedHex, 'hex')
  const providedBuf = Buffer.from(providedHex, 'hex')

  if (expectedBuf.length !== providedBuf.length) {
    return err(new Error('unauthorized'))
  }
  if (!timingSafeEqual(expectedBuf, providedBuf)) {
    return err(new Error('unauthorized'))
  }

  return ok(true)
}

/**
 * Derives a `dedupeKey` for a verified request that carried none, so a byte-identical
 * replay inside the signature window upserts the same message instead of inserting a
 * duplicate. The key is a digest of exactly what the HMAC covers (timestamp header
 * string + raw body), so it is the same for a replay however the signature header is
 * cased or padded, and different for any request the producer signs afresh. A digest,
 * never the signature itself: the key is stored and listed, and a signature is a replay
 * credential until its window closes. Call only after `verifyIngestSignature` succeeds.
 *
 * Retention is not a TTL: the row holding the key lives until the store's retention
 * prune (30 days, or 500 newer rows), well past the 300 s window.
 */
export function deriveReplayDedupeKey(timestampHeader: string, rawBody: string): string {
  return `${REPLAY_DEDUPE_KEY_PREFIX}${createHash('sha256').update(`${timestampHeader}.${rawBody}`).digest('hex')}`
}
