Source: fro-bot/agent
Path: packages/gateway/src/operator-contract/ (contract barrel). `sse-frames.ts` is dashboard-authored from the
events packages/gateway/src/web/sse/run-stream-route.ts writes.
Contract version: exported as `OPERATOR_CONTRACT_VERSION` in `version.ts`, the single source. No other file, comment,
or test hand-types a version or release tag; tests compare against the constant.
Vendored copy — do not hand-edit behavior. Refresh by re-copying upstream and
re-applying the documented import rewrites (@fro-bot/runtime → ../../result.ts;
inlined boundary types for RunPhase/Surface/RunState).

## Files and their upstream sources

- `dispatch.ts` — dispatch wire types from fro-bot/agent commit `a025c19a93040d538e3b9a4108459410e25a3676`,
  with the version comment removed. The gateway already serves this route. Keep the stream pin matched to
  the deployed gateway independently of these types.

- `run-status.ts`, `approval.ts`, `identity.ts`, `parse.ts`, `redaction.ts`,
  `responses.ts`, `version.ts` — vendored from the operator-contract barrel
  (packages/gateway/src/operator-contract/).
- `threads.ts` — vendored from the operator-contract barrel, whole, with one comment reworded so no version
  literal remains. It has no parsers, upstream or here. The page's client is `web/src/operator/threads.ts`, which
  keeps its own copy of the read shapes (`web/` cannot import `src/`) and parses them;
  `test/operator-threads-contract.test.ts` fails the type check when the two differ.
- `launch-prompt.ts` — vendored from the operator-contract barrel, wire constants and the rejection
  reason type only: `OPERATOR_LAUNCH_PROMPT_MAX_LENGTH`, `OPERATOR_LAUNCH_PROMPT_TOO_LONG` and
  `OperatorLaunchPromptRejectionReason`. Upstream's projection helper and storage key are gateway-side
  and are omitted.
- `provider-failure-reason.ts` — vendored from the operator-contract barrel, wire values only:
  `OPERATOR_PROVIDER_FAILURE_REASONS` and `OperatorProviderFailureReason`. The dashboard adds
  `isOperatorProviderFailureReason`, a `Set`-backed membership guard for untrusted input, in the
  same way `run-status.ts` keeps `isOperatorFailureKind`. Upstream's internal-reason mapping and
  projection helpers are gateway-side and are omitted.
- `wait-reason.ts` — vendored from the operator-contract barrel, wire values only:
  `OPERATOR_WAIT_REASONS` and `OperatorWaitReason`. The dashboard adds `isOperatorWaitReason`, a
  `Set`-backed membership guard for untrusted input (the upstream guard has the same shape). The
  mapping from the gateway's internal completion-gate codes is gateway-side and is omitted.
- `provenance.ts` — vendored from the operator-contract barrel, whole: it keeps
  upstream's types and parsers (`parseOperatorCheckoutProvenance`,
  `parseOperatorCheckoutPreparation`) as-is. Beyond the comment rewording below,
  the dashboard applies exactly three edits:
  - `export` is added to the existing vocabulary sets (`CHECKOUT_OPERATIONS`,
    `LAYOUT_REFUSAL_REASONS`, `OBSTRUCTION_KINDS`, `UPDATE_FAILURE_REASONS`), so
    coverage tests can read them at runtime.
  - `CHECKOUT_REFUSAL_REASONS` is added, an exported list of the refusal reasons.
    A compile-time check (`CheckoutRefusalReasonsAreExact`) fails the type check if
    the list and `OperatorCheckoutPreparationRefused['reason']` differ in either
    direction.
  - Both parsers return freshly constructed objects holding only contract fields, never
    the input or its nested parts, so extra input keys cannot reach the reader's frames.
  Comments that name contract versions are reworded so no version literal remains.
  Accept/reject behavior is unchanged. The dashboard server reader calls both parsers on status
  frames. For these two fields the server applies no length caps or sanitizing: the browser is the
  sanitization boundary, so any future server-side consumer must apply the same caps first.
- `output.ts` — carries upstream's note that after `reset` (`no-snapshot`) a terminal run sends
  only the terminal status frame and no output frame, reworded to fit the dashboard's existing
  comment. `run-status.ts` adds `waiting_for_question` to `OperatorWebStatus`, in upstream's
  position and wording (precedence: `waiting_for_approval` wins).
- `question-frame.ts` — vendored from the operator-contract barrel. The upstream file is
  types only, so its types are copied verbatim, apart from one comment reworded so no
  version literal remains and whitespace changes from the repo's lint autofix. Everything after the marker comment near the end of the file is
  dashboard-authored and has no upstream counterpart. The deviations, all additions:
  - `QUESTION_DECISION_STATES` and `QUESTION_INVALID_REASONS` are exported runtime lists of the
    decision states and invalid-answer reasons (a union is erased at runtime, so coverage tests
    and the browser need values to read). Compile-time checks
    (`QuestionDecisionStatesAreExact`, `QuestionInvalidReasonsAreExact`) fail the type check if a
    list and its union differ in either direction.
  - The upstream bounds are exported as constants (`QUESTION_HEADER_MAX_LENGTH`,
    `QUESTION_TEXT_MAX_LENGTH`, `QUESTION_OPTION_LABEL_MAX_LENGTH`,
    `QUESTION_OPTION_DESCRIPTION_MAX_LENGTH`, `MAX_QUESTIONS_PER_REQUEST`,
    `MAX_OPTIONS_PER_QUESTION`). They come from the gateway's `approvals/question-detail.ts`
    build site, not from the contract barrel.
  - `sanitizeQuestionText` applies the shared text rule: tab, newline and carriage return become
    spaces; other C0 and C1 controls, DEL, and every Unicode bidi control (including U+061C and
    the marks U+200E/U+200F) are removed. The upstream build site removes a narrower set (it keeps
    the marks and U+061C), so the dashboard removes strictly more. It is the same bidi set the
    browser's checkout sanitizer uses.
  - `parseQuestionFrame` validates a `question` frame payload. The gateway builds the same frames
    but ships no parser, so this is locally authored. It is closed at every level: a key outside
    the contract (including an own `__proto__`) rejects the frame, and the result is rebuilt field
    by field, so no input object reaches a caller. It enforces the bounds above on the sanitized
    text and rejects, never truncates, an over-bound or malformed frame. A request with zero
    questions and a question with zero options both parse. This differs from the checkout
    parsers, which drop extra keys; a question frame is a closed wire shape.
  - `PendingQuestionDTO`, the decision request types, and the decision response types are
    copied as upstream has them. The dashboard server has no caller for them yet.
- `run-summary.ts` — vendored from the operator-contract barrel. The deviations are additions.
  `RUN_SUMMARY_STATUSES` is an exported `as const` list of the summary statuses, and the
  parser's private allowlist is built from it (it was a hand-listed `Set`). A compile-time check
  (`RunSummaryStatusesAreExact`) fails the type check if the list and `RunSummaryStatus` differ
  in either direction. The union itself is left as upstream has it, so this needs no upstream
  coordination to keep working. The summary carries three further optional fields, which the parser
  copies into its closed result under fixed rules. A malformed or misplaced value is omitted and the
  summary stays valid; neither field can reject it:
  - `providerFailureReason` is kept only when it is a known wire value, the status is `failed` and
    `failureKind` is `session-error`.
  - `threadId` is kept only when it is a string of 1 to 20 digits.
  - `prompt` is kept only when it is a string, is not empty after `trim()`, and has a raw `.length`
    of at most `OPERATOR_LAUNCH_PROMPT_MAX_LENGTH`.

  The caps the server applies are exactly that prompt length bound. It applies no sanitizing and
  never trims or truncates: a kept prompt is stored exactly as received. The prompt is untrusted
  text, and the browser is the sanitization boundary, so any server-side consumer must render it
  inertly. The status frame never carries a prompt.
- `run-status.ts` also adds `providerFailureReason` to `OperatorRunStatus`. The server status-frame
  reader copies it under the same rule as the summary: a known value on a `FAILED` phase with
  `failureKind` `session-error`, otherwise omitted.
- `run-status.ts` also adds `waitReason` to `OperatorRunStatus`. The server status-frame reader copies
  it only when the status is `running` and the value is a known wire reason; on any other status, or
  for an unknown or non-string value, it is omitted and the frame is kept. `RunSummary` never carries it.
- `sse-frames.ts` — dashboard-authored; upstream has no matching file. It types the named
  events that `packages/gateway/src/web/sse/run-stream-route.ts` writes on the run stream
  (`ready`, `status`, `reset`, `output`, `approval`, `question`). `ResetReason` copies the union
  declared in that file and in `manager.ts`; `ReadyFrame`, `StatusFrameData`, `ResetFrameData`
  and `RunStreamFrame` are local names for those wire shapes. The dashboard's contract barrel
  re-exports them. When upstream changes what the route writes, update this file by hand.
- `repo-summary.ts` — locally authored (PR #968 adds RepoSummary to the upstream
  contract, but no upstream parse helper exists). The type definition
  is faithful to the upstream interface; the parse guards follow the same
  hand-rolled type-guard + fixed-reason-string pattern as parse.ts.
- `push.ts` — locally authored for the dashboard's operator Web Push companion
  feature (`docs/plans/2026-07-08-001-feat-operator-push-notifications-dashboard-plan.md`).
  `VapidKeyResponse` mirrors the Gateway's `GET /operator/push/vapid-key`
  response and deliberately omits any version field beyond `keyVersion` — the
  Gateway returns only `{publicKey, keyVersion}`, no `contractVersion`.
  `PushSubscriptionListResponse` mirrors the Gateway's
  `GET /operator/push/subscriptions` response, `{subscriptions: [...]}`, and
  `PushSubscriptionMetadata` is one entry: opaque `endpointHash` only — never the
  raw endpoint, `p256dh`, or `auth` keys — with epoch-millisecond numeric
  `createdAt`/`updatedAt`. `parsePushSubscriptionListResponse` drops invalid
  entries and an unknown `inactiveReason`. `PushHandoffState` is client-derived,
  not a wire field: the Gateway exposes no handoff-state route, so the
  dashboard computes it from subscription metadata plus local browser state.
  It is defined here so the vendored contract and the web-side duplicate
  (`web/src/push/push-types.ts`) share one canonical string set.

## Moving the pin

The server reader and the browser each compare the stream's `ready` frame to the pin with strict equality and stop on
a mismatch, and the browser's drift state does not recover. A pin change therefore deploys in one window with the
Gateway release that serves the new version:

1. Deploy the Gateway first. From then until step 2, new and reconnecting dashboard streams stop with a drift error.
   Runs keep going, and Discord is not affected.
2. Deploy the dashboard release that carries the new pin.
3. Open a run and confirm its stream reaches `live`.
4. Refresh every dashboard tab that was open before step 2. It still holds the old pin.

## Listing routes can answer 503

`GET /operator/repos` and `GET /operator/runs` answer `503 {error: 'redaction-policy-unavailable'}` while the
gateway holds no usable redaction policy, where they used to answer an empty `200`. The change is a new status
on existing routes, with no field changes, and it is part of the pinned contract. The server client's
`listRepos` treats it as an ordinary non-2xx and never reads the body. The browser's `listRepos` and
`fetchRunIndex` read `body.error` for that status only: `redaction-policy-unavailable` routes to a distinct
`policy-unavailable` state with fixed copy, and any other 503 stays a generic failure. Neither renders an empty
list for a gateway that has no policy. Tests pin the server client's `listRepos`
(`test/operator-client.test.ts`) and the browser's policy state (`web/src/operator/listing-policy.test.ts`,
`test/operator-run-index-core.test.js`). (This README carries no version literal; the conformance test enforces that.)

## Omissions vs upstream

The following upstream exports are omitted because they depend on upstream-only types:

- `toOperatorDecisionState` — requires `DecisionOutcome` from `../approvals/registry.js`
- `toOperatorRunStatus` — requires `RunState` from `@fro-bot/runtime`
- `toOperatorFailureKind` and the internal error-kind mapping — require
  `RunCoreErrorKind` from gateway-only execute code. `run-status.ts` keeps a local
  `OPERATOR_FAILURE_KINDS` set and `isOperatorFailureKind` instead.
- `DecisionInput` — requires `ApprovalActor` from `../approvals/registry.js`
- `toRunSummary` — requires `RunState` from `@fro-bot/runtime`
- `OperatorPushVapidKeyResponse`, the subscription metadata and request types — not vendored from `responses.ts`;
  `push.ts` is the dashboard's own copy of those shapes.
- `projectOperatorLaunchPrompt` and the prompt storage key (`launch-prompt.ts`) — require `Surface` from
  `@fro-bot/runtime`.
- `toOperatorProviderFailureReason`, `parseOperatorProviderFailureReason`, `projectProviderFailureReason`,
  the internal-reason mapping and the details key (`provider-failure-reason.ts`) — require `RunPhase` from
  `@fro-bot/runtime` and the gateway's internal reason type from `../execute/`.
- `DRAIN_REJECT_CODE_TO_WAIT_REASON` and `toOperatorWaitReason` (`wait-reason.ts`) — require the gateway's
  `DrainRejectCode` from `../execute/drain-completion.js`.

The PUBLIC frozen types (OperatorDecisionState, OperatorWebStatus, OperatorRunStatus,
OperatorSessionInfo, OperatorCsrfToken, OperatorOk, OperatorError, OperatorIdentity,
RunPhase, Surface, PermissionReply, RedactionContext, and the checkout provenance and
preparation types) are all present and correct.

## Import rewrites applied

- `parse.ts`: `import type {Result} from '@fro-bot/runtime'` → `import type {Result} from '../../result.ts'`
- `parse.ts`: `import {err, ok} from '@fro-bot/runtime'` → `import {err, ok} from '../../result.ts'`
- `run-status.ts`: `import type {RunPhase, RunState, Surface} from '@fro-bot/runtime'` → inlined as local type definitions
- `run-status.ts`: `import type {RunCoreErrorKind} from '../execute/run-core.js'` → removed (projection helpers omitted)
- `run-status.ts`: the relative import of `./provenance.js` → `./provenance.ts`
- `approval.ts`: `import type {ApprovalActor, DecisionOutcome} from '../approvals/registry.js'` → removed (dependent helpers omitted)
- `launch-prompt.ts`: `import type {Surface} from '@fro-bot/runtime'` → removed (projection helper omitted)
- `provider-failure-reason.ts`: `import type {RunPhase} from '@fro-bot/runtime'` and
  `import type {ProviderFailureReason} from '../execute/provider-failure.js'` → removed (mapping and projection helpers omitted)
- `wait-reason.ts`: `import type {DrainRejectCode} from '../execute/drain-completion.js'` → removed (mapping helpers omitted)
- `run-status.ts` and `run-summary.ts`: `import type {OperatorProviderFailureReason} from './provider-failure-reason.js'` → `./provider-failure-reason.ts`
- `run-status.ts`: `import type {OperatorWaitReason} from './wait-reason.js'` → `./wait-reason.ts`
