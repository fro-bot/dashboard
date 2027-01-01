/**
 * Single public import authority for the operator API contract (vendored copy).
 *
 * Vendored from fro-bot/agent packages/gateway/src/operator-contract/index.ts
 * (PR #952).
 *
 * Omissions vs upstream barrel:
 * - toOperatorDecisionState: omitted — requires DecisionOutcome (upstream-only registry type)
 * - toOperatorRunStatus: omitted — requires RunState (upstream-only coordination type)
 * - DecisionInput: omitted — requires ApprovalActor (upstream-only registry type)
 * - toRunSummary: omitted — requires RunState (upstream-only coordination type)
 *
 * The PUBLIC frozen types (unions + response interfaces + parse helpers) are all present.
 *
 * Design constraints:
 * - Effect Schema is never part of the exported surface (plain TS + Result only).
 * - All exported types are transport-stable; internal coordination fields are excluded
 *   by construction.
 * - The contract version is build-time pinned and never negotiated over the wire.
 */

export type {OperatorApprovalFrame} from './approval-frame.ts'
export type {OperatorDecisionState, PermissionReply} from './approval.ts'
export type {OperatorDispatchErrorBody, OperatorDispatchOutcome, OperatorDispatchRequest, OperatorDispatchResponse} from './dispatch.ts'
export type {OperatorIdentity} from './identity.ts'
export {OPERATOR_LAUNCH_PROMPT_MAX_LENGTH, OPERATOR_LAUNCH_PROMPT_TOO_LONG} from './launch-prompt.ts'
export type {OperatorLaunchPromptRejectionReason} from './launch-prompt.ts'
export type {OperatorOutputFrame} from './output.ts'
export {
  parseOperatorCancelResponse,
  parseOperatorCsrfToken,
  parseOperatorError,
  parseOperatorOk,
  parseOperatorSessionInfo,
} from './parse.ts'
export type {
  CheckoutRefusalReasonsAreExact,
  OperatorCheckoutHead,
  OperatorCheckoutObservation,
  OperatorCheckoutOperation,
  OperatorCheckoutPreparation,
  OperatorCheckoutPreparationFailed,
  OperatorCheckoutPreparationRefused,
  OperatorCheckoutProvenance,
  OperatorLayoutRefusalReason,
  OperatorObstructionKind,
  OperatorRemoteFreshness,
  OperatorUpdateFailureReason,
  OperatorWorktreeState,
} from './provenance.ts'
export {
  CHECKOUT_OPERATIONS,
  CHECKOUT_REFUSAL_REASONS,
  LAYOUT_REFUSAL_REASONS,
  OBSTRUCTION_KINDS,
  parseOperatorCheckoutPreparation,
  parseOperatorCheckoutProvenance,
  UPDATE_FAILURE_REASONS,
} from './provenance.ts'
export type {OperatorProviderFailureReason} from './provider-failure-reason.ts'
export {OPERATOR_PROVIDER_FAILURE_REASONS} from './provider-failure-reason.ts'
export type {PushHandoffState, PushInactiveReason, PushSubscriptionListResponse, PushSubscriptionMetadata, VapidKeyResponse} from './push.ts'
export {parsePushHandoffState, parsePushSubscriptionListResponse, parseVapidKeyResponse} from './push.ts'
export type {
  PendingQuestionDTO,
  PendingQuestionsResponse,
  QuestionAnswerChoice,
  QuestionAnswerRequest,
  QuestionDecisionErrorResponse,
  QuestionDecisionInvalidReason,
  QuestionDecisionRequest,
  QuestionDecisionResponse,
  QuestionDecisionStatesAreExact,
  QuestionFrameData,
  QuestionInvalidReasonsAreExact,
  QuestionOptionDetail,
  QuestionPromptDetail,
  QuestionRequestDetail,
  QuestionSkipRequest,
} from './question-frame.ts'
export {
  MAX_OPTIONS_PER_QUESTION,
  MAX_QUESTIONS_PER_REQUEST,
  parseQuestionFrame,
  QUESTION_DECISION_STATES,
  QUESTION_HEADER_MAX_LENGTH,
  QUESTION_INVALID_REASONS,
  QUESTION_OPTION_DESCRIPTION_MAX_LENGTH,
  QUESTION_OPTION_LABEL_MAX_LENGTH,
  QUESTION_TEXT_MAX_LENGTH,
  sanitizeQuestionText,
} from './question-frame.ts'
export {assertRedactionApplied, AUTHORIZATION_OBLIGATION, REDACTION_OBLIGATION} from './redaction.ts'
export type {RedactionContext} from './redaction.ts'
export type {RepoSummary} from './repo-summary.ts'
export {parseRepoSummary, parseRepoSummaryList} from './repo-summary.ts'
export type {
  OperatorCancelResponse,
  OperatorCsrfToken,
  OperatorError,
  OperatorOk,
  OperatorPushHealth,
  OperatorPushHealthStatus,
  OperatorPushTriggerKind,
  OperatorSessionInfo,
} from './responses.ts'
export {OPERATOR_PUSH_HEALTH_STATUSES, OPERATOR_PUSH_TRIGGER_KINDS} from './responses.ts'
export {PHASE_TO_WEB_STATUS} from './run-status.ts'
export type {
  OperatorFailureKind,
  OperatorRunStatus,
  OperatorWebStatus,
  RunPhase,
  Surface,
  TerminalPhase,
} from './run-status.ts'
export type {RunsListResponse, RunSummary, RunSummaryStatus} from './run-summary.ts'
export {parseRunsListResponse, parseRunSummary, parseRunSummaryList, RUN_INDEX_CAP, RUN_SUMMARY_STATUSES} from './run-summary.ts'
export type {ReadyFrame, ResetFrameData, ResetReason, RunStreamFrame, StatusFrameData} from './sse-frames.ts'
export {OPERATOR_DISCORD_UNAVAILABLE, OPERATOR_THREAD_CLOSED} from './threads.ts'
export type {
  OperatorLaunchRequest,
  OperatorLaunchResponse,
  OperatorThreadListResponse,
  OperatorThreadMessage,
  OperatorThreadMessagesResponse,
  OperatorThreadSummary,
} from './threads.ts'
export {OPERATOR_CONTRACT_VERSION} from './version.ts'
export type {OperatorWaitReason} from './wait-reason.ts'
export {OPERATOR_WAIT_REASONS} from './wait-reason.ts'
