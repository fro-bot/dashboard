/**
 * Operator — root operator app shell view.
 *
 * Renders the operator surface at `/`. Accepts an optional `state` prop
 * from the canonical operator state classifier. Defaults to `loading`.
 *
 * When state is `ready`, renders the operator DOM skeleton and mounts the
 * existing browser-direct operator runtimes (public/operator-*.js) via the
 * runtime seam. The runtime seam owns CSRF refresh and idempotency-key
 * generation; React does not generate or persist keys.
 *
 * Accessibility:
 * - aria-live="polite" region for state changes (announced to screen readers).
 * - Visible action-disabled reason when actions are not available.
 *
 * Security invariants:
 * - No raw response body, URL, prompt, token, cookie, CSRF value, repo name,
 *   run ID, or stack trace in rendered text.
 * - All copy comes from the fixed copy module — never interpolated from signals.
 * - No dangerouslySetInnerHTML.
 * - Dynamic Gateway data flows through safe text paths only (operator-*.js).
 */

import {useEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {sessionUrl} from '../operator/session-location.ts'
import {getStateActionReason, getStateDetail, getStateHeadline, getStateRecoveryHint, LISTING_FAILURE_COPY} from '../operator/copy.ts'
import {clearFinishedRunCache, createOperatorRuntime} from '../operator/runtime.ts'
import type {OperatorRuntimeHandle, OperatorRuntimeOptions} from '../operator/runtime.ts'
import {navigateToGatewaySignIn} from '../operator/sign-in-recovery.ts'
import {isActionDisabled} from '../operator/state.ts'
import type {OperatorState} from '../operator/state.ts'

// Question, expired-snapshot, waiting, Markdown-output, provider-failure and wait-reason fixture scenarios. Gated on DEV (replaced at build time) so their
// names never reach the production bundle; the fixture build and tests keep them.
const QUESTION_FIXTURE_SCENARIOS: readonly {readonly value: string; readonly label: string}[] = import.meta.env.DEV
  ? [
      {value: 'question_single', label: 'Question: single'},
      {value: 'question_multi_shapes', label: 'Question: every shape'},
      {value: 'question_settled_elsewhere', label: 'Question: settled elsewhere'},
      {value: 'question_terminal_pending', label: 'Question: run ends while open'},
      {value: 'question_already_claimed_reopens', label: 'Question: already claimed, reopens'},
      {value: 'question_failed_to_settle', label: 'Question: failed to settle'},
      {value: 'question_invalid_answer', label: 'Question: invalid answer'},
      {value: 'question_masked_404', label: 'Question: masked 404'},
      {value: 'question_text_sentinels', label: 'Question: text sentinels'},
      {value: 'question_no_approval', label: 'Question: no approval prompt'},
      {value: 'expired_completed_terminal_frame', label: 'Expired run: terminal frame after reset'},
      {value: 'expired_completed_silent', label: 'Expired run: silent after reset'},
      {value: 'running_after_no_snapshot', label: 'Running run after reset'},
      {value: 'waiting_no_output', label: 'Waiting: running, no output yet'},
      {value: 'waiting_queued', label: 'Waiting: queued'},
      {value: 'markdown_streamed', label: 'Markdown: streamed in pieces'},
      {value: 'markdown_malicious', label: 'Markdown: malicious output'},
      {value: 'provider_failure_auth_unavailable', label: 'Provider failure: auth unavailable'},
      {value: 'provider_failure_model_not_available', label: 'Provider failure: model not available'},
      {value: 'provider_failure_quota_exceeded', label: 'Provider failure: quota exceeded'},
      {value: 'provider_failure_rejected_request', label: 'Provider failure: request rejected'},
      {value: 'provider_failure_unclassified', label: 'Provider failure: unclassified'},
      {value: 'provider_failure_unknown_reason', label: 'Provider failure: unknown reason'},
      {value: 'provider_failure_no_reason', label: 'Provider failure: no reason'},
      {value: 'wait_reason_draining', label: 'Wait reason: draining, reason changes'},
      {value: 'wait_reason_with_approval', label: 'Wait reason: approval mid-drain'},
      {value: 'wait_reason_unknown', label: 'Wait reason: unknown value'},
    ]
  : []

interface OperatorProps {
  readonly onRuns?: OperatorRuntimeOptions['onRuns']
  /** Current operator state from the canonical classifier. Defaults to `loading`. */
  readonly state?: OperatorState
  /**
   * Called when the runtime seam changes the operator state (e.g. unavailable
   * when the runtime module is absent). Allows the parent to update its state.
   */
  readonly onRuntimeStateChange?: (state: OperatorState) => void
  /**
   * When true, the operator shell is in fixture mode. Renders a visible
   * fixture-mode indicator and a scenario selector. Only active in dev builds.
   */
  readonly fixtureMode?: boolean
  /**
   * The fixture endpoint base to use when fixtureMode is true.
   * Passed through to the runtime seam.
   */
  readonly fixtureEndpointBase?: string
  /**
   * The fixture session ID from the fixture session response.
   * Passed through to the runtime seam for inclusion in launch requests.
   */
  readonly fixtureSessionId?: string
  /** False while another view shows; the operator stays mounted but hidden. Defaults to true. */
  readonly isActive?: boolean
}

export function Operator({state = 'loading', onRuntimeStateChange, onRuns, fixtureMode, fixtureEndpointBase, fixtureSessionId, isActive = true}: OperatorProps) {
  const headline = getStateHeadline(state)
  const detail = getStateDetail(state)
  const actionReason = getStateActionReason(state)
  const recoveryHint = getStateRecoveryHint(state)
  const actionsDisabled = isActionDisabled(state)

  // Controlled scenario state so getScenario() reads the current value at submit time.
  const [scenario, setScenario] = useState('success')
  // Stable ref so getScenario closure always reads the latest value without
  // causing the runtime effect to re-run on every scenario change.
  const scenarioRef = useRef(scenario)
  scenarioRef.current = scenario

  const contentRef = useRef<HTMLDivElement>(null)
  const [links, setLinks] = useState<readonly {card: Element; url: string; runId: string}[]>([])
  const runtimeHandleRef = useRef<OperatorRuntimeHandle | null>(null)
  // Stable ref for the callback so effect does not re-run on callback identity changes
  const onRuntimeStateChangeRef = useRef(onRuntimeStateChange)
  onRuntimeStateChangeRef.current = onRuntimeStateChange

  const [isLaunchOpen, setIsLaunchOpen] = useState(false)
  const [workflowResult, setWorkflowResult] = useState<{repo: string; accepted: boolean; priorUncertain?: boolean} | null>(null)
  const triggerBtnRef = useRef<HTMLButtonElement>(null)
  const drawerRef = useRef<HTMLDivElement>(null)
  const formRef = useRef<HTMLFormElement>(null)

  // Single source of truth for closing the drawer and returning focus to the
  // trigger button — used by the close button, the backdrop, and Escape alike
  // so the three affordances can't drift out of sync.
  const closeDrawer = () => {
    setIsLaunchOpen(false)
    triggerBtnRef.current?.focus()
  }

  // Escape closes the drawer; Tab is trapped in it. The trap listens on the window: once an in-flight
  // request disables the focused submit button, key events no longer reach the drawer.
  // A hidden or non-ready operator closes the drawer without moving focus to its hidden trigger.
  useEffect(() => {
    if (!isLaunchOpen) return
    if (!isActive || state !== 'ready') {
      setIsLaunchOpen(false)
      return
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeDrawer()
        return
      }
      if (e.key !== 'Tab') return
      const container = drawerRef.current
      if (!container) return
      // :disabled also matches the controls of a disabled fieldset.
      const focusables = Array.from(container.querySelectorAll<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      )).filter(el => !el.matches(':disabled') && el.closest('[hidden]') === null)
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement as HTMLElement | null
      const outside = active === null || !focusables.includes(active)
      if (!first || !last || outside || active === (e.shiftKey ? first : last)) {
        e.preventDefault()
        ;(e.shiftKey ? last : first)?.focus()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isLaunchOpen, isActive, state])

  // Focus the first enabled control inside the drawer when opened, else Close: a pending request
  // disables the form, and :disabled also matches the controls of a disabled fieldset.
  useEffect(() => {
    if (isLaunchOpen && isActive && state === 'ready') {
      const container = drawerRef.current
      if (container) {
        const first = Array.from(container.querySelectorAll<HTMLElement>(
          'input, select, textarea, button:not([data-testid="close-drawer-btn"])'
        )).find(el => !el.matches(':disabled') && el.closest('[hidden]') === null)
        ;(first ?? container.querySelector<HTMLElement>('[data-testid="close-drawer-btn"]'))?.focus()
      }
    }
  }, [isLaunchOpen, isActive, state])

  // Handle successful launch (close drawer & focus new card)
  useEffect(() => {
    const form = formRef.current
    if (!form) return
    const handleSuccess = () => {
      // Capture focus-eligibility BEFORE the drawer closes and steals focus itself —
      // otherwise activeElement would always read as something inside the (about
      // to be hidden) drawer by the time the timeout fires.
      const submitBtn = form.querySelector('[type="submit"]')
      const focusWasOnLaunchAffordance =
        document.activeElement === submitBtn || document.activeElement === triggerBtnRef.current
      setIsLaunchOpen(false)
      setTimeout(() => {
        // Focus-steal guard: only move focus to the new card if the operator
        // hasn't already moved on to something else since submitting.
        if (!focusWasOnLaunchAffordance) return
        const topCard = document.querySelector('[data-role="run-index-list"] [data-testid="run-card"]') as HTMLElement | null
        if (topCard) {
          topCard.focus()
        } else {
          triggerBtnRef.current?.focus()
        }
      }, 50)
    }
    const handleWorkflow = (event: Event) => {
      if (event instanceof CustomEvent) setWorkflowResult(event.detail)
    }
    // A fresh request clears the last result; a retry of an unresolved one keeps its warning and link.
    const handleWorkflowStart = (event: Event) => {
      if (event instanceof CustomEvent && event.detail?.priorUncertain !== true) setWorkflowResult(null)
    }
    form.addEventListener('workflow-start', handleWorkflowStart)
    form.addEventListener('workflow-result', handleWorkflow)
    form.addEventListener('launch-success', handleSuccess)
    return () => {
      form.removeEventListener('workflow-start', handleWorkflowStart)
      form.removeEventListener('workflow-result', handleWorkflow)
      form.removeEventListener('launch-success', handleSuccess)
      setWorkflowResult(null)
    }
  }, [state])

  useEffect(() => {
    if (state !== 'ready') {
      if (runtimeHandleRef.current !== null) {
        runtimeHandleRef.current.cleanup()
        runtimeHandleRef.current = null
      }
      return
    }

    const container = contentRef.current
    if (container === null) return

    if (runtimeHandleRef.current !== null) {
      return
    }

    const handle = createOperatorRuntime({
      onRuns: runs => {
        onRuns?.(runs)
        // Navigation belongs to React, not to the stream's output DOM. The index
        // has applied its diff before this callback, including optimistic cards.
        setLinks(runs.flatMap(({repo, threadId, runId}) => {
          if (!threadId || !/^[\w-]+\/[\w.-]+$/.test(repo)) return []
          const card = container.querySelector(`[data-run-id="${CSS.escape(runId)}"]`)
          return card ? [{card, url: sessionUrl(repo, threadId), runId}] : []
        }))
      },
      container,
      onStateChange: (newState) => {
        onRuntimeStateChangeRef.current?.(newState)
      },
      fixtureMode,
      fixtureEndpointBase,
      fixtureSessionId,
      getScenario: fixtureMode === true ? () => scenarioRef.current : undefined,
    })

    runtimeHandleRef.current = handle

    return () => {
      handle.cleanup()
      runtimeHandleRef.current = null
    }
  }, [state, fixtureMode, fixtureEndpointBase, fixtureSessionId, onRuns])

  // One status region: inside the open drawer, else above Recent Runs, so a result that settles while
  // the drawer is closed stays visible.
  const dispatchStatus = (
    <div id="dispatch-status" role="status" className={isLaunchOpen ? undefined : 'operator-dispatch-status-runs'}>
      {workflowResult && (
        <>
          {workflowResult.priorUncertain === true
            ? `${workflowResult.accepted ? 'Retry accepted. ' : ''}The earlier request is still unconfirmed and may have started a run. Check GitHub Actions. `
            : workflowResult.accepted ? 'Workflow accepted. ' : 'Delivery uncertain. Check GitHub Actions before retrying. '}
          <a
            href={`https://github.com/${workflowResult.repo.split('/').map(encodeURIComponent).join('/')}/actions`}
            target="_blank"
            rel="noopener noreferrer"
          >
            View {workflowResult.repo} runs
          </a>
        </>
      )}
    </div>
  )

  return (
    <div data-testid="operator-shell" data-state={state} {...(fixtureMode === true ? {'data-fixture-mode': 'true'} : {})}>
      {fixtureMode === true && (
        <div
          data-testid="fixture-mode-indicator"
          role="status"
          aria-label="Fixture mode active"
          className="operator-fixture-indicator"
        >
          <span aria-hidden="true">⚠</span>
          <span>Local fixture mode — all data is synthetic</span>
        </div>
      )}
      <div className="operator-header-container">
        <div className="operator-header-main">
          <h1 className="operator-headline">
            {headline}
          </h1>

          <div
            aria-live="polite"
            aria-atomic="true"
            data-testid="operator-status-region"
            className="operator-status-region"
          >
            <p>{detail}</p>
            {recoveryHint.length > 0 && (
              <p className="operator-recovery-hint">{recoveryHint}</p>
            )}
          </div>
        </div>

        {state === 'ready' && (
          <button
            type="button"
            ref={triggerBtnRef}
            data-testid="launch-trigger-btn"
            className="operator-primary-action operator-launch-trigger"
            onClick={() => setIsLaunchOpen(true)}
          >
            <span className="operator-btn-icon" aria-hidden="true">⚡</span>
            <span>Launch Run</span>
          </button>
        )}
      </div>

      {actionsDisabled && actionReason !== null && (
        <div
          data-testid="operator-action-reason"
          role="status"
          className={`operator-warning-panel operator-failure-state-${state}`}
        >
          {actionReason}
        </div>
      )}

      {state === 'auth-required' && (
        <button
          type="button"
          className="operator-primary-action operator-sign-in-action"
          onClick={() => navigateToGatewaySignIn()}
        >
          Sign in with GitHub
        </button>
      )}

      {state === 'ready' && (
        <div
          ref={contentRef}
          data-testid="operator-content"
        >
          {links.map(({card, url, runId}) => createPortal(<a className="run-session" href={url}>Open session</a>, card, runId))}
          {!isLaunchOpen && dispatchStatus}
          <section
            data-testid="recent-runs-section"
            data-role="run-index"
            className="operator-panel"
            aria-label="Recent runs"
          >
            <h2 className="operator-section-heading">
              Recent Runs
            </h2>

            {/* A jump can leave the run open in the background while this fixed-copy notice stays visible. */}
            <div
              data-role="run-jump-notice"
              hidden
              className="operator-warning-panel operator-run-jump-notice"
            >
              <div
                data-role="run-jump-miss"
                role="status"
                aria-live="polite"
                hidden
              />
              <button
                type="button"
                data-role="run-jump-dismiss"
                className="operator-run-jump-dismiss"
                aria-label="Dismiss notice"
              >
                <span aria-hidden="true">×</span>
              </button>
            </div>

            <div
              data-role="run-index-loading"
              aria-live="polite"
              aria-atomic="true"
              aria-label="Recent runs loading"
              className="operator-status-text run-index-skeleton-container"
            >
            <div className="run-card-skeleton" data-testid="run-card-skeleton">
              <span className="skeleton-item skeleton-pill" aria-hidden="true" />
              <span className="skeleton-item skeleton-repo" aria-hidden="true" />
              <span className="skeleton-item skeleton-time" aria-hidden="true" />
            </div>
            <div className="run-card-skeleton" data-testid="run-card-skeleton">
              <span className="skeleton-item skeleton-pill" aria-hidden="true" />
              <span className="skeleton-item skeleton-repo" aria-hidden="true" />
              <span className="skeleton-item skeleton-time" aria-hidden="true" />
            </div>
            <div className="run-card-skeleton" data-testid="run-card-skeleton">
              <span className="skeleton-item skeleton-pill" aria-hidden="true" />
              <span className="skeleton-item skeleton-repo" aria-hidden="true" />
              <span className="skeleton-item skeleton-time" aria-hidden="true" />
            </div>
            </div>

            <div
              data-role="run-index-list"
              aria-label="Recent run list"
            />

            <div
              data-role="run-index-empty"
              hidden
              className="operator-empty-state"
            >
              <div className="operator-empty-icon" aria-hidden="true"></div>
              <p className="operator-empty-title">Ready to launch</p>
              <p className="operator-empty-desc">Describe a task to deploy an operator instance.</p>
            </div>

            <div
              data-role="run-index-unavailable"
              hidden
              className="operator-list-failure"
              data-failure="unavailable"
              role="alert"
            >
              <div data-list-failure="unavailable">
                <h3>{LISTING_FAILURE_COPY.unavailable.headline}</h3>
                <p>{LISTING_FAILURE_COPY.unavailable.detail}</p>
              </div>
              <div data-list-failure="policy-unavailable">
                <h3>{LISTING_FAILURE_COPY['policy-unavailable'].headline}</h3>
                <p>{LISTING_FAILURE_COPY['policy-unavailable'].detail}</p>
              </div>
              <button type="button" data-role="run-index-retry">Try again</button>
            </div>

            <div
              data-role="stream-status"
              role="status"
              aria-live="polite"
              hidden
              className="operator-stream-status"
            />

            {/* Separate from stream-status, which the stream rewrites on every frame. */}
            <div
              data-role="run-jump-announcer"
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="sr-only"
            />
          </section>

          {/* Persistent Launch Drawer */}
          <div
            ref={drawerRef}
            data-testid="launch-drawer"
            className={`operator-drawer-container ${isLaunchOpen ? 'open' : ''}`}
            style={{ display: isLaunchOpen ? 'block' : 'none' }}
          >
            {/* Backdrop */}
            <div
              className="operator-drawer-backdrop"
              onClick={closeDrawer}
            />

            {/* Panel */}
            <div
              className="operator-drawer-panel"
              role="dialog"
              aria-modal="true"
              aria-labelledby="drawer-title"
            >
              <div className="operator-drawer-header">
                <h2 id="drawer-title" className="operator-section-heading" style={{ marginBottom: 0 }}>
                  Launch Run
                </h2>
                <button
                  type="button"
                  data-testid="close-drawer-btn"
                  className="operator-drawer-close"
                  onClick={closeDrawer}
                  aria-label="Close launch panel"
                >
                  ✕
                </button>
              </div>

              <div className="operator-drawer-body">
                {fixtureMode === true && (
                  <div className="operator-form-group">
                    <label
                      htmlFor="fixture-scenario-select"
                      className="operator-label"
                    >
                      Fixture scenario
                    </label>
                    <select
                      id="fixture-scenario-select"
                      data-testid="fixture-scenario-select"
                      className="operator-input operator-select-inline"
                      value={scenario}
                      // A finished run's record is keyed by fixture session, not scenario, so a switch drops them all.
                      onChange={e => { setScenario(e.target.value); clearFinishedRunCache() }}
                    >
                      <option value="success">Success</option>
                      <option value="terminal_failure">Terminal failure</option>
                      <option value="terminal_failure_known_reason">Terminal failure, known reason</option>
                      <option value="terminal_failure_unknown_reason">Terminal failure, unknown reason</option>
                      <option value="non_failed_with_reason">Non-failed with ignored reason</option>
                      <option value="contract_drift">Contract drift</option>
                      <option value="malformed_unavailable">Malformed / unavailable</option>
                      <option value="no_output">No output</option>
                      <option value="stream_reset">Stream reset</option>
                      <option value="approval_flow">Approval flow</option>
                      {QUESTION_FIXTURE_SCENARIOS.map(option => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                  </div>
                )}

                <div
                  id="repo-picker-container"
                  className="operator-form-group"
                  data-policy-headline={LISTING_FAILURE_COPY['policy-unavailable'].headline}
                  data-policy-detail={LISTING_FAILURE_COPY['policy-unavailable'].detail}
                />

                {/* The runtime owns submit; this stops a native GET carrying the prompt before it attaches. */}
                <form id="launch-form" ref={formRef} className="operator-form" onSubmit={e => e.preventDefault()}>
                  <fieldset id="launch-mode" className="operator-launch-mode">
                    <legend className="operator-label">Run type</legend>
                    <label><input type="radio" name="mode" value="gateway" defaultChecked /> Gateway</label>
                    <label><input type="radio" name="mode" value="workflow" aria-describedby="workflow-access" /> Workflow</label>
                    <p id="workflow-access">
                      Workflow uses the repository’s credentials. It can push a branch and open a pull request. Follow it in GitHub Actions.
                    </p>
                  </fieldset>
                  <label
                    htmlFor="launch-prompt"
                    className="operator-label"
                  >
                    Prompt
                  </label>
                  <textarea
                    id="launch-prompt"
                    name="prompt"
                    className="operator-input"
                    rows={3}
                    placeholder="Describe what you want the agent to do…"
                    aria-describedby="launch-prompt-status"
                    style={{ resize: 'vertical' }}
                  />
                  <div
                    id="launch-prompt-status"
                    role="status"
                    className="operator-launch-prompt-status"
                  />
                  <div
                    id="launch-error"
                    role="alert"
                    hidden
                    className="operator-launch-error"
                  />
                  {isLaunchOpen && dispatchStatus}
                  {/* Enabled by the runtime once its submit handler is attached. */}
                  <button
                    type="submit"
                    className="operator-primary-action operator-submit-btn"
                    disabled
                  >
                    Launch
                  </button>
                </form>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
