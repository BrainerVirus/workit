// Shared host-hook protocol. Hook bundles import this, not the core barrel.
export * from "./protocol";
export {
  capabilitiesFor,
  support,
  type Axis,
  type CapabilityRule,
  type HostDescriptor,
  type Support,
} from "./descriptor";
export {
  changedTurnContext,
  currentTaskEntry,
  seedTurnContext,
  sessionCompactContext,
  sessionContextText,
  turnContextText,
  unfinishedTaskOffer,
  type SessionHandle,
} from "./context";
export { shellPolicy } from "./policy";
export {
  isAllowedWorkitCall,
  isAllowedWorkitCommand,
  WORKIT_ALLOWED_VERBS,
  WORKIT_BYPASS_FLAGS,
} from "./delivery-verbs";
export { heavyDenial, heavyGate, splitDenial } from "./heavy-gate";
export { shellGate, shellWrites, writeGate } from "./write-gate";
export { endLiveSession, liveOwner } from "../core/live-session";
export { asksUser, stopDecision, stopObligation, type StopObligation } from "./stop";
export { callKey, noteRawCommit, rawGitPost, rawGitPre } from "./raw-git";
export { recordPersonSeen } from "./person-seen";
export { markSaidOnce, saidOnce } from "./said-once";
export {
  forgetNote,
  noteMayCome,
  openAsksNote,
  type Recapped,
  recordAnswerAsks,
  recordRunAsks,
  type Answer,
  recordAnswers,
  recordQuestions,
  reopenSince,
} from "./needs-you";
export { promptNudge, recordSkillLoad, shellNudge, skillFileIn } from "./skill-nudge";
export { isWriteTool, writePaths } from "./hosts/fields";
export { seedStanding, standingDelta, standingSinceStart } from "./standing";
export { dispatchHook, failureDecision, handleHook, type HookDeps } from "./handle";
export { runAdapterHook } from "./process";
export { HOOK_ADAPTERS, runHookProcess } from "./run";
export { CLAUDE_CODE_DESCRIPTOR, claudeCodeAdapter } from "./hosts/claude-code";
export {
  CODEX_DESCRIPTOR,
  codexAdapter,
  codexDescriptor,
  detectCodexSurface,
  parseCodexHookInput,
  type CodexHookEvent,
  type CodexHookInput,
  type CodexHost,
} from "./hosts/codex";
export {
  ANTIGRAVITY_DESCRIPTOR,
  antigravityAdapter,
  antigravityDescriptor,
  createAntigravityAdapter,
  detectAntigravitySurface,
  parseAntigravityHookInput,
  type AntigravityHookEvent,
  type AntigravityHookInput,
  type AntigravityHost,
  type T3StateReader,
} from "./hosts/antigravity";
export { OPENCODE_DESCRIPTOR } from "./hosts/opencode";
export {
  compactionRequest,
  keepRecap,
  keptRecap,
  RECAP_HEAD,
  recapAfterCompaction,
  recordCompaction,
  type KeptRecap,
} from "./compaction";
export type { HostWork } from "../catch-up-agent";
export { overviewOnReturn, type Overview } from "./catch-up-show";
export {
  awayNote,
  awayNoteWaits,
  awayShown,
  forgetAwayNote,
  leavingNote,
  parkQuestions,
} from "./away";
export {
  endRequests,
  markUnread,
  nextRequestReading,
  noteRequestMessage,
  REQUEST_TIMEOUT_MS,
  requestFailure,
  requestModel,
  takeRequests,
  waitingRequests,
  waitingSessions,
  undoRequests,
  type RequestReading,
} from "./requests";
export { mayNotAsk } from "./requests-ask";
