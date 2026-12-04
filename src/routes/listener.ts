/**
 * Operator listener channel routes.
 *
 * See docs/contracts/operator-listener-channel.md — mounted at `/api/listener`
 * by server.ts. `/ingest` is HMAC-gated and public-before-session; `/messages*`
 * and `/ack-all` sit behind the operator session (server.ts auth middleware).
 */
import type {ListenerStore} from '../listener/store.ts'
import {Hono} from 'hono'
import {readBoundedBody} from '../bounded-body.ts'
import {parseIngestBody} from '../listener/contract.ts'
import {deriveReplayDedupeKey, verifyIngestSignature} from '../listener/ingest-auth.ts'

const MAX_INGEST_BODY_BYTES = 16384

export interface ListenerRouterDeps {
  readonly store: ListenerStore
  readonly ingestKey: string | null
}

export function buildListenerRouter(deps: ListenerRouterDeps): Hono {
  const router = new Hono()

  router.post('/ingest', async c => {
    if (deps.ingestKey === null) {
      return c.notFound()
    }

    // Bounded read: the stream is cancelled at the cap instead of being buffered whole.
    const body = await readBoundedBody(c.req.raw, MAX_INGEST_BODY_BYTES)
    if (!body.ok) {
      return c.json({error: 'payload too large'}, 413)
    }
    const rawBody = body.text

    const timestampHeader = c.req.header('x-listener-timestamp') ?? null
    const authResult = verifyIngestSignature({
      key: deps.ingestKey,
      rawBody,
      timestampHeader,
      signatureHeader: c.req.header('x-listener-signature') ?? null,
      nowSeconds: Math.floor(Date.now() / 1000),
    })
    if (!authResult.success) {
      return c.json({error: 'unauthorized'}, 401)
    }

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawBody)
    } catch {
      return c.json({error: 'invalid request body'}, 400)
    }

    const parseResult = parseIngestBody(parsedJson)
    if (!parseResult.success) {
      return c.json({error: 'invalid request body'}, 400)
    }

    // A signature only bounds how long a captured request stays valid. Without a producer
    // dedupeKey, key the message on the signed request and insert it once: a replay inside the
    // window returns the existing id and leaves the stored message (read state, receivedAt)
    // untouched. A producer-supplied dedupeKey keeps its upsert-and-reset-to-unread semantics.
    // verifyIngestSignature has already required a non-null timestamp, so the fallback is unreachable.
    const {id, receivedAt} =
      parseResult.data.dedupeKey === null
        ? deps.store.insertOnce({...parseResult.data, dedupeKey: deriveReplayDedupeKey(timestampHeader ?? '', rawBody)})
        : deps.store.insert(parseResult.data)
    return c.json({id, receivedAt}, 202)
  })

  router.get('/messages', c => {
    const unreadOnly = c.req.query('unreadOnly') === 'true'
    const rawLimit = c.req.query('limit')
    const limit = rawLimit === undefined ? undefined : Number.parseInt(rawLimit, 10)

    const response = deps.store.list({
      unreadOnly,
      limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
    })
    return c.json(response, 200)
  })

  router.post('/messages/:id/ack', c => {
    const id = c.req.param('id')
    const result = deps.store.ack(id)
    if (!result.acked) {
      return c.json({error: 'not found'}, 404)
    }
    return c.json({id, readAt: result.readAt}, 202)
  })

  router.post('/ack-all', c => {
    const acked = deps.store.ackAll()
    return c.json({acked}, 202)
  })

  return router
}
