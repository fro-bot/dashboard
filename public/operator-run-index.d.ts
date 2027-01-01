/**
 * Type declarations for public/operator-run-index.js.
 * Loaded only by web/src/operator/runtime.ts via dynamic import with ?manual=1.
 */

/** The status set a run summary can carry. The stream-only blocked status is excluded. */
export type RunSummaryStatus =
  | 'queued'
  | 'running'
  | 'waiting_for_approval'
  | 'waiting_for_question'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

/**
 * Run-summary status ↔ hyphenated CSS class token (`waiting_for_question` → `status-waiting-for-question`).
 * The card emitter writes through it; web/src/operator/runtime.ts mirrors it to read a card's class back.
 */
export declare const RUN_STATUS_CLASS_TOKENS: Readonly<Record<RunSummaryStatus, string>>

/** Operator-safe failure-reason code. */
export type FailureKind =
  | 'inactivity-timeout'
  | 'max-duration-timeout'
  | 'stream-ended'
  | 'workspace-unreachable'
  | 'session-error'
  | 'checkout-substituted'
  | 'workspace-unavailable'
  | 'unknown'

/** Why a `session-error` run failed at the provider. Later gateway versions may add values; parsers drop any not listed. */
export type ProviderFailureReason =
  | 'provider-auth-unavailable'
  | 'model-not-available'
  | 'provider-quota-exceeded'
  | 'provider-rejected-request'
  | 'unclassified'

/** Parsed run summary — closed DTO with only declared fields. */
export interface ParsedRunSummary {
  readonly runId: string
  readonly repo: string
  /** The Discord thread the run is a turn in. */
  readonly threadId?: string
  readonly status: RunSummaryStatus
  readonly createdAt: string
  readonly updatedAt?: string
  readonly failureKind?: FailureKind
  /** Present only on a failed `session-error` run with a known reason. */
  readonly providerFailureReason?: ProviderFailureReason
  /**
   * The operator's launch prompt exactly as submitted: non-empty after trim(), at most 8000 UTF-16 units.
   * Untrusted text; render it inertly.
   */
  readonly prompt?: string
}

/** Closed safe-view for rendering — adds statusLabel, excludes unknown fields. */
export interface RunSafeView {
  readonly runId: string
  readonly repo: string
  /** The Discord thread the run is a turn in. */
  readonly threadId?: string
  readonly status: RunSummaryStatus
  readonly statusLabel: string
  readonly createdAt: string
  readonly updatedAt?: string
  /** Pre-resolved dashboard display label for a known failure reason. Never the raw failureKind. */
  readonly reasonLabel?: string
  /** The launch prompt exactly as parsed. Untrusted text: render it with `textContent` or the prompt renderer. */
  readonly prompt?: string
}

/**
 * Builds the DOM for a prompt body. It has the shape of the output renderer: it receives the document and
 * the page origin and returns a fragment. It may throw; the body then stays plain text.
 */
export type PromptRenderer = (text: string, context: {readonly doc: Document; readonly origin: string}) => DocumentFragment

export type RunIndexResult =
  | {readonly kind: 'loaded'; readonly summaries: ParsedRunSummary[]}
  | {readonly kind: 'policy-unavailable'}
  | {readonly kind: 'unavailable'; readonly authFailure?: boolean}

export declare const RUN_INDEX_CAP: 100
export declare const VALID_RUN_SUMMARY_STATUSES: ReadonlySet<string>

/**
 * Dashboard-owned display labels for known failure reasons, keyed by FailureKind.
 * Must stay identical (keys and label values) to the map exported from
 * public/operator-stream.js — parity is enforced by tests.
 */
export declare const FAILURE_REASON_LABELS: Readonly<Record<FailureKind, string>>

/**
 * Dashboard-owned display labels for known provider failure reasons. `unclassified` has no entry and
 * keeps the session-error label. Must stay identical to the map exported from
 * public/operator-stream.js — parity is enforced by tests.
 */
export declare const PROVIDER_FAILURE_REASON_LABELS: ReadonlyMap<ProviderFailureReason, string>

export declare function parseRunSummaryItem(
  input: unknown,
): {success: true; data: ParsedRunSummary} | {success: false; error: string}

export declare function parseRunSummaryList(
  input: unknown,
): {success: true; data: ParsedRunSummary[]} | {success: false; error: string}

export declare function buildRunSafeView(summary: ParsedRunSummary): RunSafeView

export declare const FETCH_TIMEOUT_MS: number

/** Longest launch prompt a run summary keeps, in UTF-16 units. Equals the vendored contract's limit. */
export declare const LAUNCH_PROMPT_MAX_LENGTH: number

export declare function fetchRunIndex(opts?: {endpointBase?: string; fixtureSessionId?: string}): Promise<RunIndexResult>

/** Increment generation to invalidate pending inits. Called by the React runtime seam cleanup. */
export declare function resetRunIndexState(): void

/**
 * Mark a runId as stream-attached. Called by the runtime seam after attaching a stream.
 * The marker describes the currently active stream, not historical attachment — it
 * drives the `data-stream-attached` attribute used for styling/testing, not click
 * suppression. Card activation (click/Enter/Space) always calls onSelectRun; the
 * runtime seam's onSelectRun callback decides attach vs collapse.
 */
export declare function markRunStreamAttached(runId: string): void

/**
 * Mark a run's card expanded without toggling it (single-open: any other expanded card collapses).
 * Used by the launch handoff and by a notification jump. Idempotent; does nothing when the card is
 * absent or already expanded.
 */
export declare function markCardExpandedForLaunch(runId: string): void

/**
 * Set the renderer that expanding a card uses to render its prompt body as Markdown, or clear it with
 * `undefined`. Nothing repaints: a card renders its body the next time it expands, and a body already
 * rendered for the current prompt text is kept. Without a renderer, or when it throws, the body stays plain
 * text. Resetting the run index does not clear it.
 */
export declare function setPromptRenderer(renderer: PromptRenderer | undefined): void

/**
 * Refresh the run list in place: fetch, then diff without the loading toggle. Single-flight — a
 * request while a refresh is in flight joins ONE more refresh that starts after it, so a joined
 * request is never answered with data fetched before it was made, and responses apply in order.
 *
 * Never writes the stream-attached card; updates the empty/unavailable states from the result;
 * refocuses the card that had focus (preventScroll). A 401/403 routes to the `onAuthRequired` given
 * to init and stops further refreshes; a 429, network failure or any other failure keeps the current
 * list. Does not touch the init generation. Resolves false without fetching before init has loaded.
 *
 * The promise settles once its data has been applied (or dropped) and never rejects: true when fresh
 * data was applied, false otherwise.
 */
export declare function refreshOperatorRunIndex(): Promise<boolean>

/**
 * How an init ended: 'loaded' (cards shown), 'empty' (no runs), 'unavailable' (a non-auth failure),
 * 'auth-required' (401/403, after `onAuthRequired`), 'stale' (a reset or a newer init replaced it
 * while it fetched; it rendered no result and left the loading state to the newer owner).
 */
export type RunIndexInitOutcome = 'loaded' | 'empty' | 'unavailable' | 'policy-unavailable' | 'auth-required' | 'stale'

export declare function initOperatorRunIndex(opts?: {
  endpointBase?: string
  fixtureSessionId?: string
  /**
   * Called when a run card is activated (click/Enter/Space). The DOM shell toggles
   * the card's `data-expanded` and per-card substructure visibility (single-open:
   * expanding one card collapses whichever other card was expanded) before calling
   * this. The runtime seam owns the actual stream attach/close decision — a repeat
   * call for the currently-attached runId means "collapse and close the stream."
   */
  onSelectRun?: (runId: string) => void
  /**
   * A pre-sanitized runId (length-capped + validateDynamicId-checked by the caller)
   * to restore on this mount, e.g. from location.hash after a hard refresh. This is
   * a cold-boot restore, not a click toggle — it is handled by a distinct
   * expand-only path, never by re-invoking onSelectRun's toggle semantics.
   */
  restoreRunId?: string
  /**
   * Called once the restore target is confirmed present in the fetched list and has
   * been expanded. Receives the card element and its safe-view status so the caller
   * can decide reconnect (non-terminal) vs read-only (terminal) without querying the
   * DOM for status again.
   */
  onRestoreRun?: (runId: string, card: Element, status: RunSummaryStatus) => void
  /**
   * Called when restoreRunId is set but absent from the resolved fetch (aged out of
   * the cap or otherwise gone). The caller is responsible for clearing the hash and
   * showing a fixed, path-unaware notice — never echoing the runId.
   */
  onRestoreMiss?: () => void
  /**
   * Called when the /operator/runs fetch itself signals expired/absent auth
   * (401/403). The caller must reclassify to auth-required and skip any restore.
   */
  onAuthRequired?: () => void
  /**
   * Called after each successfully applied list (init, and every refresh that applies), with the
   * run IDs the fetch returned. These are the fetched IDs, not the cards left in the DOM: a card
   * the list dropped can stay on the page while it is protected. Not called for a failed, stale or
   * auth-failed fetch. Lets the caller drop state it keeps for runs that left the list.
   */
  onListApplied?: (runIds: readonly string[], sessions?: readonly Pick<RunSafeView, 'repo' | 'threadId' | 'runId' | 'status' | 'createdAt'>[]) => void
}): Promise<RunIndexInitOutcome>
export declare function collapseExpandedRun(): void
