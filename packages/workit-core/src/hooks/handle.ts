// The one host-hook implementation: every host maps its native events here.
import {
  changedTurnContext,
  seedTurnContext,
  sessionContextText,
  turnContextText,
} from "./context";
import fs from "node:fs";
import path from "node:path";
import type { ShellDialect } from "./shell-words";
import type { HostDescriptor, Support } from "./descriptor";
import { branchGuidance } from "../core/branch";
import { workspaceTrailers } from "../core/workspaces";
import {
  judgeBranch,
  pinIssuedRegistry,
  recordIssuedSession,
  verdictCommand,
} from "../host-session";
import { currentBranch, worktreeTop } from "../git/rev";
import { cdWorkitSplit, cwdRewrite, npxWorkit, verbFirst } from "./cwd-normalize";
import { withLookups } from "../core/lookups";
import { workitOnPath } from "../core/heavy";
import { approveCallDeny, approveCallIn } from "../approvals/call";
import { namesTicket, TICKET_DENY } from "../approvals/store";
import {
  askedWorkitCall,
  asksInWindow,
  userOnlyArgs,
  userOnlyWorkitCall,
  workitBypassFlag,
} from "./delivery-verbs";
import {
  autoRouteDenial,
  heavyDenial,
  heavyGate,
  retryDenial,
  rewriteNote,
  splitDenial,
} from "./heavy-gate";
import { shellPolicy } from "./policy";
import { ScriptDepthError } from "./shell-wrappers";
import {
  callKey,
  firstTime,
  NEXT_COMMAND,
  noteRawCommit,
  rawGitPost,
  rawGitPre,
  settlePendingCommit,
  unreadable,
} from "./raw-git";
import { withContextLine } from "./prompt-text";
import { recordSkillLoad, skillReadIn } from "./skill-load";
import { compactionRequest, recapAfterCompaction, recordCompaction } from "./compaction";
import { asksInThread, overviewOnReturn, settleSaid } from "./catch-up-show";
import { commentsIn } from "./catch-up-thread";
import { awayNote, awayShown, leavingNote, parkQuestions } from "./away";
import { noteTypedMeanwhile, recordPersonSeen } from "./person-seen";
import {
  forgetNote,
  openAsksNote,
  quotedAsksNote,
  toldByRecap,
  recordAnswerAsks,
  recordAnswers,
  recordQuestions,
  withoutQuotes,
} from "./needs-you";
import { spawnDecision } from "./spawn-gate";
import { helperRole, helperRoles, helperTold, noteHelperCall } from "./antigravity-helpers";
import {
  agentFailed,
  agentGoesOn,
  agentPlaced,
  agentsAtWork,
  agentsLeft,
  agentsOnEnd,
  agentSpawned,
  agentStopped,
} from "./helper-agents";
import { seedStanding, standingDelta } from "./standing";
import { takeProcNotice } from "./server-gate";
import { endSession, isHostEnd, reapAtStart } from "./teardown";
import { takeAutoGcNotice, triggerAutoGc } from "./auto-gc";
import { settleOldNotes, showOldNotes } from "./old-notes-told";
import { modelSwitchedOnDisk, trackJudge } from "./session-marker";
import { observeClaudeAnswer, parseUsageLimit, recordUsageLimit } from "./model-limit";
import { firstSighting } from "../core/model-fallback";
import { invariantBootstrap } from "../core/methods";
import { workitAt } from "../core/person-command";
import { HOOK_GIT_MS, judgeWithGit } from "./git-stopped";
import { withinCall } from "../git/facts";
import { whenAnswered, withGitBudget } from "../git/run";
import { stopDecision } from "./stop";
import { packedOfSession } from "../core/old-notes-back";
import { activityFile } from "../core/procs-stamp";
import { endLiveSession, hostPid, liveOwner } from "../core/live-session";
import { forgetActivity, stampActivity } from "../core/procs-activity";
import { canonical, liveNote, liveTargets, shellGate, writeGate } from "./write-gate";
import { settingsEnvGate } from "./settings-env";
import { runYtrackGate } from "./ytrack-loader";
import { spoolDenial } from "./deny-spool";
import { dropAgentStamps, noteAgentStamps } from "../agent-stamp";
import {
  confineImplementer,
  confineImplementerShell,
  confineJudge,
  confineJudgeShell,
} from "./worktree-confine";
import { agentSteering, judgeChecksLine, workitRole, type WorkitRole } from "./steering";
import type { HookDecision, HookEventKind, HookInput, HostAdapter, RenderedHook } from "./protocol";
import { workerOrders } from "../worker-orders";

export type HookDeps = {
  descriptor: HostDescriptor;
  addendum: string | null;
};

const usable = (value: Support) => value === "native" || value === "partial";
/** Hosts whose hooks stamp each `workit` call with its agent (#883): Claude Code, Codex. */
const stampsAgents = (descriptor: HostDescriptor): boolean =>
  descriptor.transport === "hook-process" && usable(descriptor.provenance.agentIdOnTool);
const NONE: HookDecision = { kind: "none" };
/**
 * The refused call as the user runs it from any directory: its own words and
 * checkout. When the shell decides either (a word it expands, a `cd` that is
 * not one literal path, a step before the call), none is named.
 */
const userTerminalCall = (
  cwd: string,
  command: string,
  dialect: ShellDialect | undefined,
  verb: readonly string[],
): string => {
  const name = verb.join(" ");
  if (!CHECKOUT_BOUND.has(name)) return "";
  const call = userOnlyArgs(command, dialect);
  const dir = call && (call.cwd && path.isAbsolute(call.cwd) ? call.cwd : call.from(cwd));
  return call && dir
    ? `, as \`${workitAt(path.resolve(dir, call.cwd ?? "."), name, call.rest)}\``
    : ", in the checkout it is about (or with its path in `--cwd`)";
};

/** The user-only calls that act on the checkout they run in; the others read the account's own files. */
const CHECKOUT_BOUND: ReadonlySet<string> = new Set(["release notes approve", "ledger void"]);

/**
 * A guard's reading of the command, or the answer to a script nested past
 * MAX_SCRIPT_DEPTH (ScriptDepthError): unanalyzable, never judged on part of it.
 */
const deepest = <T>(
  { event, session }: HookInput,
  read: () => T,
): T | { tooDeep: HookDecision } => {
  try {
    return read();
  } catch (error) {
    if (error instanceof ScriptDepthError && event.kind === "shell.pre")
      return { tooDeep: unreadable(error, event.command, session.agentType) };
    throw error;
  }
};

/**
 * Hosts whose subagent shell carries the subagent's own thread id (Codex:
 * CODEX_THREAD_ID, measured on codex-cli 0.171), so each subagent acts as its
 * own Workit session rather than `<lead>:<agent id>` (#994).
 */
const isAntigravityHost = (host: string): boolean =>
  host === "antigravity_cli" || host === "antigravity_t3";

const subagentShellIsOwnSession = (descriptor: HostDescriptor): boolean =>
  descriptor.host === "codex_cli" ||
  descriptor.host === "codex_desktop" ||
  isAntigravityHost(descriptor.host);

/**
 * Where a call's agent stamp is filed: on an own-shell host, under the calling
 * thread (the subagent's id, else the lead's session) with no agent part, so
 * the CLI claims it under that shell's own session; elsewhere under the lead's
 * session with the subagent's id.
 */
const stampKey = (
  input: HookInput,
  descriptor: HostDescriptor,
): { session: string | null; agentId: string | null } =>
  subagentShellIsOwnSession(descriptor) && input.session.agentId
    ? { session: input.session.agentId, agentId: null }
    : { session: input.session.id, agentId: input.session.agentId };

const resendsOnChange = (descriptor: HostDescriptor): boolean =>
  descriptor.context.turnResend === "on-change" && usable(descriptor.context.perTurn);

/** The input as seen from the folder the host named: where a relative path starts, also when it is gone. */
const asNamed = (input: HookInput): HookInput =>
  input.goneCwd ? { ...input, cwd: input.goneCwd } : input;

/** Sessions already offered unfinished tasks in this process. */
const offered = new Set<string>();

/** The Workit role of the subagent making a tool call (the host names its agent type). */
const agentRole = (input: HookInput, descriptor: HostDescriptor): WorkitRole | null =>
  input.session.agentId && input.session.agentType !== null
    ? workitRole(descriptor, input.session.agentType)
    : null;

/**
 * What the confinement of a subagent's role says of its call. While the host has not said which
 * of several roles it has, the call must pass each one: a moment later it is judged by its own.
 */
const confinedBy = (
  input: HookInput,
  descriptor: HostDescriptor,
  confine: Record<WorkitRole, () => HookDecision>,
): HookDecision => {
  const role = agentRole(input, descriptor);
  if (role) return confine[role]();
  const open = new Set((input.session.openTypes ?? []).map((type) => workitRole(descriptor, type)));
  for (const [may, name] of [
    ["judge", "a verifier or reviewer"],
    ["implementer", "an implementer"],
  ] as const)
    if (open.has(may) && confine[may]().kind === "deny") {
      const unblock =
        "Try the same call again in a few seconds: your role is known by then. If it stays refused, tell the lead.";
      return {
        kind: "deny",
        reason: `Workit does not know your role yet: several helpers were started at once, and one of them is ${name}, who may not write there.\n${unblock}`,
        unblock,
      };
    }
  return NONE;
};

/**
 * W2.19: a subagent that stops on a provider usage limit marks that provider
 * exhausted at once, so the next spawn of its role already runs on the next
 * model in the role's list (model-fallback). The stop is never blocked.
 */
const LIMIT_TEXT_MAX = 1000;

const usageLimitOnStop = (input: HookInput, agentId: string | null, text: string): void => {
  try {
    // A provider error is one short line; a worker's report that discusses limits is not one.
    if (text.length > LIMIT_TEXT_MAX || !parseUsageLimit(text)) return;
    if (!firstSighting(`subagent-stop:${input.session.id}:${agentId ?? ""}`)) return;
    recordUsageLimit(text, {
      cwd: input.cwd,
      host: input.host,
      model: input.model ?? null,
    });
  } catch {
    // The transcript scan on the next spawn notices the limit instead.
  }
};

/** `<lead session>:<agent id>`, safe for the ledger's session grammar. */
const subagentSession = (session: string | null, agentId: string): string =>
  [session, agentId]
    .filter((part): part is string => Boolean(part))
    .join(":")
    .replace(/[^A-Za-z0-9_.:@/+-]/g, "-")
    .slice(0, 128);

/**
 * Claude Code's worktree isolation refuses any command that wraps git
 * (`workit git …` included) and cannot be turned off, so an isolated agent
 * runs git itself and workit for everything else.
 */
const isolatedGit = (cwd: string): string =>
  `Run git as plain, separate commands inside your worktree (\`git switch -c <branch> <base>\`, ${
    workspaceTrailers(cwd).enabled
      ? '`git commit --trailer "Workit-Session=<your session>"`, `git push`; `workit doctor --fix` can install a prepare-commit-msg hook that adds the trailer'
      : "`git commit` (this workspace sets trailers: false: add no Workit-Session trailer), `git push`"
  }; add Co-Authored-By with \`git commit --trailer\` in the same commit, never by amending), never \`workit git …\`: Claude Code's worktree isolation refuses a command that wraps git and cannot be turned off (https://code.claude.com/docs/en/worktrees#how-claude-code-enforces-isolation). Never dodge that check by renaming or re-wrapping git. Use workit for the non-git verbs (\`workit check\`, \`workit ledger\`, \`workit pr\`).`;

type SubagentStart = Extract<HookInput["event"], { kind: "subagent.start" }>;

/** A Workit role's start text opens with the worker orders every host's workers share. */
const subagentStartText = (
  input: HookInput,
  descriptor: HostDescriptor,
  event: SubagentStart,
): string => {
  const text =
    whenAnswered(() => roleStartText(input, descriptor, event)) ??
    "[workit diagnostic: git did not answer, so what this worker may do here and its session are not told]";
  // `delegation.maxDepth` governs OpenCode's depth-2 helper enforcement; Claude
  // Code and Codex SubagentStart stay on base worker orders so always-loaded
  // subagent hook context (and judges) pay zero extra tokens.
  return workitRole(descriptor, event.agentType)
    ? `${workerOrders(null, { maxDepth: 1 })}\n${text}`
    : text;
};

const roleStartText = (
  input: HookInput,
  descriptor: HostDescriptor,
  event: SubagentStart,
): string => {
  const session = input.session.id ?? null;
  const { role, isolated, git } = agentSteering(descriptor, input.cwd, {
    type: event.agentType,
    id: event.agentId,
  });
  const who = `${descriptor.label} subagent ${event.agentId} (${event.agentType})`;
  const guide = role === "implementer" ? branchGuidance(input.cwd) : null;
  if (git === "plain")
    return `Workit observed ${who} working in its own git worktree: it may edit and commit there, within its brief's scope. ${isolatedGit(input.cwd)} Plain git is expected here; use a policy-compliant branch name.${guide ? ` ${guide}` : " (e.g. feature/<slug>)"}`;
  if (isolated)
    return `${isolatedGit(input.cwd)}\n${roleStartText({ ...input, cwd: "" }, descriptor, event)}`;
  if (git === "workit")
    // No host isolation: the lead makes the worktree, Workit's hooks confine
    // the implementer to it (worktree-confine.ts), and workit git works there.
    return `Workit observed ${who} as an implementer: it edits and commits only in its own git worktree, the one its brief names (the lead makes it with \`workit fanout worktree create <slice>\` before spawning), never in the lead's checkout, within its brief's scope. Workit binds it to the first Workit worktree it changes: from then on an edit or a mutating git command outside that worktree is denied, and before then so is one outside every Workit worktree. Its commands look like \`workit git --cwd <worktree> commit -m "<message>" -- <paths>\` and \`workit check --cwd <worktree> <name>\` (verb first, so host allow rules match). The worktree is on the brief's branch once the lead made it; otherwise switch with \`workit git --cwd <worktree> branch <branch> --base <base>\` (or \`--kind <kind> --slug <slug>\`, which picks the base); \`workit git branch\` and \`workit git push\` refuse a protected or non-compliant name.${guide ? ` ${guide}` : " (e.g. feature/<slug>)"}`;
  const readOnly = `Workit observed ${who} as read-only/agent-guided.`;
  if (role !== "judge" || !event.agentId) return readOnly;
  const own = subagentSession(session, event.agentId);
  const cwd = input.cwd || process.cwd();
  const judge = event.agentType.endsWith("reviewer") ? "reviewer" : "verifier";
  const pick =
    judge === "verifier"
      ? ", --kind live when you drove the real surface, with --capture <file> per log or screenshot (or --evidence <evidence id of a passing check>)"
      : "";
  const branch = judgeBranch(cwd);
  // The hook's checkout, named on the verdict line (a judge's shell may sit elsewhere).
  const at = currentBranch(cwd) === null ? null : (worktreeTop(cwd) ?? null);
  const checks = judgeChecksLine(cwd);
  const checksText = checks ? ` ${checks}` : "";
  // Codex runs a subagent's shell with its own CODEX_THREAD_ID: the CLI already
  // acts as that session, so the line names no --session and no --token (a
  // token on a command line lands in the rollout, #427) and nothing is issued.
  if (subagentShellIsOwnSession(descriptor))
    return `${readOnly} Its shell already acts as its own Workit session, so the ledger tells its verdicts apart from the author's. Record the verdict with exactly this command (pick the result${pick}, name the candidate branch if it differs, say what you ran): \`${verdictCommand({ branch, judge, cwd: at })}\`. Add no session or token option to it, and never set WORKIT_SESSION_ID by hand.${checksText}`;
  // `ledger verdict` accepts `<lead>:<agent id>` only when this hook issued it,
  // and only with the token it hands to this subagent alone. Claude Code
  // subagents share the lead's environment, so no per-agent env var or file
  // can carry it: the token stays on the line (docs/agents/hosts.md, #427).
  // (An isolated judge's text is rebuilt with cwd "": the hook's own cwd then.)
  // Issued once: a replayed SubagentStart for the same id gets no token.
  const token = session ? recordIssuedSession(cwd, session, own) : null;
  // Already issued: without its token the id is refused (unbound_session).
  if (session && !token)
    return `${readOnly} ${own} was already issued to an earlier subagent, so no token is handed out again and a verdict under it would be refused (unbound_session). Record no verdict as ${own}: spawn a fresh verifier or reviewer, which gets its own session and token.`;
  const line = verdictCommand({ branch, judge, session: own, token, cwd: at });
  return `${readOnly} Its own Workit session is ${own}, so the ledger tells its verdicts apart from the author's. Record the verdict with exactly this command (pick the result${pick}, name the candidate branch if it differs, say what you ran): \`${line}\`.${token ? " The token is this subagent's alone: never write it into a report, a file or a commit. --token needs a workit CLI at least as new as this plugin; if it answers that --token is an unknown option, run workit upgrade --cli and record again." : ""}${checksText}`;
};

const PRE_TOOL = new Set<HookEventKind>(["shell.pre", "write.pre", "tool.pre"]);

/**
 * A running worker's standing-order delta and a background process's RSS notice
 * (server-gate.ts, once) ride any pre-tool answer that lets the call run. In-process hosts deliver them on their own channel
 * (OpenCode's system context), so they are never spent here
 * for them.
 */
export function handleHook(input: HookInput, deps: HookDeps): HookDecision {
  if (PRE_TOOL.has(input.event.kind))
    return withLookups(() =>
      withinCall(() => judgeWithGit(input, HOOK_GIT_MS, () => handled(input, deps))),
    );
  // What needs git is left out: a hook that gates nothing ends with what it has.
  return withGitBudget(HOOK_GIT_MS, () => whenAnswered(() => handled(input, deps)) ?? NONE).value;
}

function handled(input: HookInput, deps: HookDeps): HookDecision {
  const decision = decide(input, deps);
  if (PRE_TOOL.has(input.event.kind)) agentPlaced(input);
  if (deps.descriptor.transport === "hook-process") noteActivity(input, decision);
  if (
    deps.descriptor.transport !== "hook-process" ||
    decision.kind === "deny" ||
    decision.kind === "ask"
  )
    return decision;
  // Antigravity PreToolUse has no model-context output field; deliver pending
  // standing deltas and RSS notices on PreInvocation (`context.turn` / `prompt.submit`) instead.
  const canAttachDelta = isAntigravityHost(input.host)
    ? input.event.kind === "context.turn" || input.event.kind === "prompt.submit"
    : PRE_TOOL.has(input.event.kind);
  if (!canAttachDelta) return decision;
  const delta =
    [
      whenAnswered(() => standingDelta(input)),
      takeProcNotice(input.session.id),
      takeAutoGcNotice(),
      whenAnswered(() => awayNote(input)),
      isAntigravityHost(input.host) ? whenAnswered(() => liveNoteHere(input, deps)) : null,
    ]
      .filter(Boolean)
      .join("\n") || null;
  if (!delta) return decision;
  return decision.kind === "rewrite" || decision.kind === "update-input"
    ? { ...decision, text: [decision.text, delta].filter(Boolean).join("\n") }
    : withContextLine(decision, delta);
}

/** The live-session note for the checkout a turn runs in. */
const liveNoteHere = (input: HookInput, { descriptor }: HookDeps): string | null => {
  const owner = liveOwner(input, descriptor.transport);
  return owner && liveNote(owner, liveTargets(input.cwd, null));
};

/** Events after which a run is over; every other one but a compaction belongs to a run. */
const RUN_OVER: ReadonlySet<HookEventKind> = new Set<HookEventKind>([
  "session.start",
  "session.end",
  "subagent.stop",
  "stop",
]);

/**
 * Stamp what the session does, so the idle rule leaves its servers alone while
 * it works (core/procs-activity.ts). OpenCode's plugin stamps from its own events.
 */
const noteActivity = ({ event, session }: HookInput, decision: HookDecision): void => {
  if (!session.id || event.kind === "compact.pre" || event.kind === "compact.post") return;
  if (event.kind === "session.start") {
    if (event.source === "compact") return;
    forgetActivity(process.env, session.id, agentsAtWork(session.id));
  }
  const busy =
    !RUN_OVER.has(event.kind) ||
    decision.kind === "continue" ||
    (event.kind === "stop" && event.background === true);
  stampActivity(process.env, {
    session: session.id,
    agent: "agentId" in event ? event.agentId : session.agentId,
    busy,
    // Elsewhere the host's pid costs a `ps`: without it a busy session stays busy until it says otherwise.
    pid: () => (process.platform === "linux" ? hostPid("hook-process") : null),
  });
};

/** Nothing happened in the session for 7 days, so its folder may have been packed: its last stamp is `noteActivity`'s. */
const sleptLong = (session: string): boolean => {
  try {
    const { mtimeMs } = fs.statSync(activityFile(process.env, session, null));
    return Date.now() - mtimeMs >= 7 * 24 * 60 * 60 * 1000;
  } catch {
    return false;
  }
};

/** The session in which the person said it hears no prompt after: its answer's end shows the line. */
const withAwayShown = (input: HookInput, decision: HookDecision): HookDecision => {
  if (decision.kind !== "none" && decision.kind !== "continue") return decision;
  const shown = awayShown(input);
  if (!shown) return decision;
  return decision.kind === "continue"
    ? { ...decision, userMessage: shown }
    : { kind: "notice", userMessage: shown };
};

function decide(input: HookInput, deps: HookDeps): HookDecision {
  const { descriptor } = deps;
  const event = input.event;
  if (event.kind !== "context.turn") noteTypedMeanwhile(input);
  switch (event.kind) {
    case "session.start": {
      // Orphans of dead sessions go, once per interval per user (#328).
      reapAtStart(input.cwd);
      // Detached rate-limited automatic cleanup (#1248).
      triggerAutoGc(input.cwd);
      // No agent outlives its host process, and its stamp goes below (noteActivity).
      if (event.source !== "compact") agentsLeft(input, null);
      // This checkout's issued sessions are read from the host's state dir (#980).
      pinIssuedRegistry(input.cwd);
      if (event.source !== "startup") forgetNote(input);
      if (!usable(descriptor.context.sessionStart)) return NONE;
      // A session without an id cannot be told apart from another one, so it
      // is offered on every startup and never recorded.
      const key = input.session.id ? `${input.host}\0${input.session.id}` : null;
      const offer = event.source === "startup" && (key === null || !offered.has(key));
      if (offer && key !== null) offered.add(key);
      const addendum = deps.addendum || null;
      const {
        text: recap,
        open,
        theirs,
      } = event.source === "compact" ? recapAfterCompaction(input) : { text: "" };
      if (recap && open) toldByRecap(input, open, theirs);
      const text = [
        sessionContextText(input, descriptor, { offer, addendum }),
        ...(recap ? [`<workit-recap>\n${recap}\n</workit-recap>`] : []),
        whenAnswered(() => packedOfSession(input.session.id)),
        takeAutoGcNotice(),
        awayNote(input, { again: true }),
      ]
        .filter(Boolean)
        .join("\n");
      if (resendsOnChange(descriptor)) seedTurnContext(input, descriptor);
      return { kind: "context", text };
    }
    // The ended session's registered processes stop, detached (#328); nothing to answer.
    case "session.end":
      agentsOnEnd(input, isHostEnd(input.host, event.reason));
      endLiveSession(input.session.agentId || input.session.id);
      endSession({
        host: input.host,
        session: input.session.id,
        agentId: input.session.agentId,
        reason: event.reason,
        cwd: input.cwd,
      });
      triggerAutoGc(input.cwd);
      return NONE;
    case "context.turn": {
      const typed = event.scheduled ? null : event.prompt;
      const back = recordPersonSeen(input, typed, { isAnswer: !asksInThread(input) });
      if (!usable(descriptor.context.perTurn)) return NONE;
      const overview = overviewOnReturn(input, back);
      const asks = openAsksNote(input, typed);
      const comments = typed ? commentsIn(input, typed) : null;
      const current = turnContextText(input, descriptor);
      const turn = resendsOnChange(descriptor) ? changedTurnContext(input, current) : current;
      // A model switch (#435): the compact contract again, once.
      const text =
        input.model && modelSwitchedOnDisk(input)
          ? [invariantBootstrap({ cwd: input.cwd, host: input.host }), turn]
              .filter(Boolean)
              .join("\n")
          : turn;
      const old = typed ? showOldNotes(input, typed) : {};
      const decision = [
        old.note ?? null,
        // A host that runs on for weeks names no start when somebody goes on in an old session.
        typed && sleptLong(input.session.id)
          ? whenAnswered(() => packedOfSession(input.session.id))
          : null,
        asks,
        comments && quotedAsksNote(input, comments),
        overview?.note ?? null,
        whenAnswered(() => awayNote(input)),
        whenAnswered(() => leavingNote(input, typed && withoutQuotes(typed, comments))),
      ].reduce(withContextLine, text ? { kind: "context", text } : NONE);
      const shown = [overview?.text ?? (typed ? awayShown(input) : null), old.shown]
        .filter(Boolean)
        .join("\n");
      if (!shown) return decision;
      return decision.kind === "context"
        ? { ...decision, userMessage: shown }
        : { kind: "notice", userMessage: shown };
    }
    case "shell.pre": {
      // Claude Code's auto mode refuses a call whose input a hook changed after
      // its classifier reviewed it (#908): there no Bash call is rewritten; each
      // rewrite below is a deny naming the exact call to send instead.
      const auto = input.host === "claude_code" && input.permissionMode === "auto";
      // `npx @workit-dev/cli …` with `workit` on PATH is judged as the `workit …`
      // call it runs, by every gate below; only a pass becomes that call.
      const npx = npxWorkit(event.command);
      if (npx && workitOnPath()) {
        const canDeny = usable(descriptor.shellPolicy.deny);
        // Claude Code asks for and records an approval only on the plain call.
        const approve = approveCallIn(npx, event.dialect);
        if (approve && canDeny && input.host === "claude_code") {
          const fix = approve.plain ? `workit approve ${approve.ids.join(" ")}` : approve.fix;
          return { kind: "deny", reason: approveCallDeny(fix), unblock: fix };
        }
        const plain = decide({ ...input, event: { ...event, command: npx } }, deps);
        if (plain.kind !== "none" && plain.kind !== "context") return plain;
        if (auto && canDeny)
          return retryDenial("npx", "workit is on PATH, so run it directly", npx);
        if (usable(descriptor.shellPolicy.rewrite))
          return {
            kind: "rewrite",
            command: npx,
            input: event.toolInput ? { ...event.toolInput, command: npx } : null,
            text: plain.kind === "context" ? plain.text : null,
          };
        if (canDeny)
          return { kind: "deny", reason: `Run \`${npx}\`: workit is on PATH.`, unblock: npx };
        return plain;
      }
      const skillRead = skillReadIn(event.command, event.dialect);
      if (skillRead) recordSkillLoad(input, skillRead, "read");
      const canDeny = usable(descriptor.shellPolicy.deny);
      // Only a host's own prompt puts an approval ticket on a call (#864).
      if (canDeny && namesTicket(event.command))
        return { kind: "deny", reason: TICKET_DENY, unblock: null };
      const named = asNamed(input);
      const policy = canDeny ? shellPolicy(named.cwd, event.command, event.dialect) : NONE;
      // A raw `ytrack` write asks the user first (#780), only on YouTrack-configured workspaces.
      const ytrack = canDeny
        ? runYtrackGate(
            named.cwd,
            event.command,
            event.dialect ?? "posix",
            input.host === "claude_code",
          )
        : null;
      if (ytrack) return ytrack;
      // `cd <dir> && workit … || git …` (#793): no single --cwd rewrite, so name it.
      const split = canDeny ? cdWorkitSplit(event.command) : null;
      if (split)
        return {
          kind: "deny",
          reason: `Run one workit verb per call, with no raw-git fallback: \`${split}\`. If it fails, fix what its error names; do not retry with raw git.`,
          unblock: null,
        };
      // Without a post-tool event, the previous raw commit is recorded now.
      const postTool = usable(descriptor.events["shell.post"].support);
      if (!postTool) settlePendingCommit(input);
      // Only the user runs these (#615): a host rule cannot see a global
      // option before the verb, so the words are read here.
      const userOnly = userOnlyWorkitCall(event.command, event.dialect);
      // Where the call asks the person in a window itself, the host does not ask too.
      // After one `cd <dir> &&` it is judged as the `--cwd <dir>` call it becomes.
      const oneCall = userOnly ? (cwdRewrite(event.command) ?? verbFirst(event.command)) : null;
      if (userOnly && !asksInWindow(oneCall ?? event.command, event.dialect)) {
        if (input.host === "claude_code" || isAntigravityHost(input.host))
          return {
            kind: "ask",
            reason: `Only the user runs \`workit ${userOnly.join(" ")}\`: the user decides this call (its help: \`workit help ${userOnly.join(" ")}\`).`,
          };
        if (canDeny && ["codex_cli", "codex_desktop"].includes(input.host))
          return {
            kind: "deny",
            reason: `Only the user runs \`workit ${userOnly.join(" ")}\`: run it in your own terminal${userTerminalCall(input.cwd, event.command, event.dialect, userOnly)} (its help: \`workit help ${userOnly.join(" ")}\`).`,
            unblock: null,
          };
      }
      // Codex's sandbox lets no window open, and a rule takes a call out of it
      // only without the `cd`, with the verb first and no pipe or redirect: name that call.
      if (
        oneCall &&
        !/[|>]/u.test(oneCall) &&
        userOnly?.[0] !== "approve" &&
        canDeny &&
        ["codex_cli", "codex_desktop"].includes(input.host)
      )
        return {
          kind: "deny",
          reason: `Run \`${oneCall}\`: in this form a window can ask the user.`,
          unblock: oneCall,
        };
      // `workit feedback` (#777) is always the user's yes: host rules ask on
      // its plain spelling; an option or env prefix before it is read here.
      const askedRead = deepest(input, () => askedWorkitCall(event.command, event.dialect));
      if (askedRead && "tooDeep" in askedRead && canDeny && askedRead.tooDeep.kind === "deny")
        return askedRead.tooDeep;
      const asked = askedRead && "tooDeep" in askedRead ? null : askedRead;
      if (asked && (input.host === "claude_code" || isAntigravityHost(input.host)))
        return {
          kind: "ask",
          reason: `\`workit ${asked.verb}\` reports to the Workit tracker: the user decides this call.`,
        };
      if (asked && !asked.plain && canDeny && ["codex_cli", "codex_desktop"].includes(input.host))
        return {
          kind: "deny",
          reason: `Run \`workit ${asked.verb} …\` with nothing before the verb (no env, wrapper or global option), so Codex asks the user.`,
          unblock: null,
        };
      // An implementer stays in its Workit worktree (#310), a judge in its scratch dir (#790).
      const role = canDeny ? agentRole(input, descriptor) : null;
      const confined = canDeny
        ? confinedBy(input, descriptor, {
            implementer: () => confineImplementerShell(named, event.command, event.dialect),
            judge: () => confineJudgeShell(named, event.command, event.dialect),
          })
        : NONE;
      if (confined.kind === "deny") return confined;
      // After confinement: an implementer outside its worktree first hears where to work.
      const raw = canDeny ? rawGitPre(named, event.command, { nudge: false }) : NONE;
      if (raw.kind === "deny") return raw;
      // The before-write gate and the live-session note (#274); a judge, held
      // to its scratch dir above, neither meets nor claims a live checkout.
      const owner = role === "judge" ? null : liveOwner(input, descriptor.transport);
      const gate = usable(descriptor.events["write.pre"].support)
        ? shellGate(named.cwd, event.command, owner, event.dialect)
        : NONE;
      if (gate.kind === "deny") return gate;
      // A heavy command runs under the machine lease: rewritten where the
      // host can replace the command, else denied with the exact rewrite.
      // Every gate above passed on the original command (ruling mvid5onk).
      const plan = heavyGate(input.cwd, event.command, {
        host: input.host,
        dialect: event.dialect,
        permissionMode: input.permissionMode,
      });
      if (plan.kind === "split" && plan.server && canDeny) return splitDenial(plan);
      const rewrites = usable(descriptor.shellPolicy.rewrite);
      if (plan.kind === "rewrite" && !rewrites && canDeny) return heavyDenial(event.command, plan);
      if (plan.kind === "rewrite" && auto && canDeny) return autoRouteDenial(plan);
      const lease = plan.kind === "rewrite" && rewrites ? plan : null;
      // `cd <dir> && workit …` becomes `workit <verb> --cwd <dir> …` (issue
      // #388), and `workit --cwd <dir> <verb>` puts the verb first (#297), so
      // Workit's enumerated allow rules match. A workit command is never heavy
      // itself, so the lease plan wins when set. Under auto mode the `cd`
      // compound is denied with its --cwd call below, and the verb-first
      // reorder is skipped: that call already runs as written.
      const cwdCommand =
        !lease && rewrites && input.host === "claude_code"
          ? (cwdRewrite(event.command) ?? (auto ? null : verbFirst(event.command)))
          : null;
      const aside =
        [
          policy.kind === "context" ? firstTime(input, policy.text) : null,
          gate.kind === "context" ? gate.text : null,
          plan.kind === "passthrough"
            ? plan.note
            : plan.kind === "split"
              ? firstTime(input, plan.reason)
              : null,
        ]
          .filter(Boolean)
          .join("\n") || null;
      // The command will run: note HEAD so the post-tool hook (or the next
      // command, without one) can tell whether a raw commit moved it.
      noteRawCommit(
        named,
        event.command,
        postTool ? callKey(event.toolUseId, event.command) : NEXT_COMMAND,
      );
      // Claude Code: a Workit bypass flag always reaches the user, whatever
      // the allow rules match (issue #297). Words, not text, so quoting
      // cannot hide it; a deny above still wins. A leased command runs under
      // `workit lock run`, which no Workit rule allows.
      const bypass =
        !lease && input.host === "claude_code"
          ? workitBypassFlag(event.command, event.dialect)
          : null;
      // Each `workit` call carries its agent to the CLI (#883): Claude Code puts
      // no subagent id in its shell, and a changed command loses its allow rule.
      // A Codex subagent's shell is its own thread, so its stamp is filed there (#994).
      if (stampsAgents(descriptor)) {
        const key = stampKey(input, descriptor);
        noteAgentStamps(
          process.env,
          key.session,
          key.agentId,
          lease?.command ?? cwdCommand ?? event.command,
          { dialect: event.dialect, toolUseId: event.toolUseId },
        );
      }
      if (bypass) return { kind: "ask", reason: bypass };
      const rewrittenTo = lease?.command ?? cwdCommand;
      const rewritten = (text: string | null): HookDecision =>
        rewrittenTo
          ? {
              kind: "rewrite",
              command: rewrittenTo,
              input: event.toolInput ? { ...event.toolInput, command: rewrittenTo } : null,
              text,
            }
          : NONE;
      // An in-process plugin shows nudges on the tool result (shellNudge):
      // spending the once-per-session nudge here would lose it.
      if (descriptor.transport !== "hook-process") return rewritten(null);
      // An agent whose start text told it how to run git is not nudged to (#428).
      const { nudges } = agentSteering(descriptor, input.cwd, {
        type: input.session.agentType,
        id: input.session.agentId,
      });
      const nudge = canDeny ? rawGitPre(named, event.command, { nudge: nudges || "advice" }) : NONE;
      const nudged = withContextLine(nudge, aside);
      // A deny always wins over the cwd rewrite.
      if (!lease) {
        if (!cwdCommand || nudged.kind === "deny") return nudged;
        return auto
          ? retryDenial("cwd", "run one verb per call with --cwd", cwdCommand)
          : rewritten(nudged.kind === "context" ? nudged.text : null);
      }
      return rewritten(
        [rewriteNote(lease), nudged.kind === "context" ? nudged.text : null]
          .filter(Boolean)
          .join("\n"),
      );
    }
    case "shell.post":
      if (usable(descriptor.events["shell.post"].support))
        rawGitPost(asNamed(input), event.command, callKey(event.toolUseId, event.command));
      if (stampsAgents(descriptor))
        dropAgentStamps(
          process.env,
          stampKey(input, descriptor).session,
          event.toolUseId,
          event.command,
        );
      return NONE;
    case "write.pre": {
      if (!usable(descriptor.events["write.pre"].support)) return NONE;
      // Only a host's own prompt puts an approval ticket on a call (#864).
      if (event.text && namesTicket(event.text))
        return { kind: "deny", reason: TICKET_DENY, unblock: null };
      const named = asNamed(input);
      const role = agentRole(input, descriptor);
      const targets = () => liveTargets(named.cwd, event.paths);
      const confined = confinedBy(input, descriptor, {
        implementer: () => confineImplementer(named, targets()),
        judge: () => confineJudge(named, targets()),
      });
      if (confined.kind === "deny") return confined;
      const files = (event.paths ?? []).map((file) => canonical(path.resolve(named.cwd, file)));
      const steered = settingsEnvGate(files, event.text ?? "");
      if (steered.kind === "deny") return steered;
      return writeGate(
        named.cwd,
        event.paths,
        role === "judge" ? null : liveOwner(input, descriptor.transport),
      );
    }
    case "subagent.start": {
      if (workitRole(descriptor, event.agentType) === "judge")
        trackJudge(input, event.agentId, true);
      agentGoesOn(input, event.agentId);
      seedStanding({
        ...input,
        session: {
          ...input.session,
          agentId: event.agentId,
          agentType: event.agentType,
        },
      });
      const session = { ...input.session, agentId: event.agentId };
      const away = awayNote({ ...input, session }, { again: true });
      const text = subagentStartText(input, descriptor, event);
      if (isAntigravityHost(input.host) && helperRole(input.session.id, event.agentId))
        helperTold(input.session.id, event.agentId);
      return { kind: "context", text: away ? `${text}\n${away}` : text };
    }
    case "compact.pre": {
      const text = event.isAsked ? null : compactionRequest(input);
      return text ? { kind: "instructions", text } : NONE;
    }
    case "compact.post":
      recordCompaction(input, event.summary);
      return NONE;
    case "tool.pre":
      // Host permission policy owns other tools; a skill load is recorded.
      if (event.skill) recordSkillLoad(input, event.skill, "tool");
      if (event.questions) {
        const parked = parkQuestions(input, event.questions);
        if (parked) return { kind: "deny", reason: parked, unblock: null };
        recordQuestions(input, event.questions);
      }
      if (event.agentInput && (input.host === "claude_code" || isAntigravityHost(input.host))) {
        const decision = spawnDecision(
          descriptor,
          input.cwd,
          event.agentInput,
          input.permissionMode,
          input.session.id,
        );
        if (decision.kind !== "deny") {
          agentSpawned(input, event.agentInput);
          if (event.agentInput.spawn_tool === "invoke_subagent")
            noteHelperCall(input.session.id, event.toolUseId ?? "", helperRoles(event.agentInput));
        }
        return decision;
      }
      return NONE;
    case "question.post":
      recordAnswers(input, event.questions, event.answers);
      return NONE;
    case "stop": {
      if (input.host === "claude_code") observeClaudeAnswer(input.transcriptPath);
      recordAnswerAsks(input, event.lastMessage);
      settleSaid(input);
      settleOldNotes(input);
      if (event.backgroundIds) agentsLeft(input, event.backgroundIds);
      const stopDec = usable(descriptor.events.stop.support)
        ? withAwayShown(input, stopDecision(input, descriptor))
        : NONE;
      // Release this session's live-session markers once its turn ends with no
      // continuation or background work, so shared-PID hosts (Antigravity agy,
      // etc.) do not hold checkouts locked for 15 minutes (#1169).
      if (stopDec.kind !== "continue" && !event.background) {
        endLiveSession(input.session.agentId || input.session.id);
        triggerAutoGc(input.cwd);
      }
      return stopDec;
    }
    // A subagent's stop is never blocked; attestation and prompt control
    // arrive with the CLI-observed evidence model.
    case "subagent.stop":
      trackJudge(input, event.agentId, false);
      if (event.agentId) {
        endLiveSession(event.agentId);
        if (input.session.id) endLiveSession(subagentSession(input.session.id, event.agentId));
      }
      if (event.lastMessage) usageLimitOnStop(input, event.agentId, event.lastMessage);
      if (event.isFailure && event.agentId)
        agentFailed(input, event.agentId, event.lastMessage ?? "");
      if (event.isStopped && event.agentId) agentStopped(input, event.agentId);
      return NONE;
    case "prompt.submit":
      return NONE;
  }
}

/**
 * Fail policy for a hook that cannot be parsed or handled: a pre-tool gate
 * denies only on hosts whose descriptor declares it fail-closed; start events
 * keep a visible diagnostic; everything else fails open.
 */
export const failureDecision = (
  descriptor: HostDescriptor,
  event: HookEventKind | null,
  error: string,
): HookDecision => {
  if (event === "shell.pre" || event === "tool.pre" || event === "write.pre")
    return descriptor.shellPolicy.failClosed
      ? { kind: "deny", reason: error, unblock: null }
      : NONE;
  if (event === "session.start" || event === "subagent.start")
    return { kind: "context", text: `[workit diagnostic: ${error}]` };
  return NONE;
};

/** The files a host runs as Workit's hook: each launcher, bundle and npm bin, and the source runners. */
const HOST_ENTRY =
  /(?:^|[\\/])(?:workit-(?:(?:codex|antigravity)-)?hook(?:\.(?:m?js|ts))?|workit-(?:claude-code|codex|antigravity|core)[\\/](?:src|hooks)[\\/](?:hooks[\\/])?(?:run|hook|launcher)\.ts)$/;

/** Whether a host launched this process as a hook, not a probe or a test that calls dispatchHook. */
const inHostEntry = (): boolean => HOST_ENTRY.test(process.argv[1] ?? "");

/**
 * Renders `decision`; in a host's hook process a deny also appends its numeric
 * line to the denial spool (deny-spool.ts). Any other decision writes nothing.
 */
const rendered = (
  adapter: HostAdapter,
  host: string,
  decision: HookDecision,
  native: string | null,
  env: NodeJS.ProcessEnv,
): RenderedHook => {
  const out = adapter.render(decision, native);
  if (decision.kind === "deny" && inHostEntry()) spoolDenial(host, decision.reason, env);
  return out;
};

/** Parse, handle, and render one native payload. `error` is set on any failure. */
export const dispatchHook = (
  adapter: HostAdapter,
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): RenderedHook & { error: string | null } => {
  const parsed = adapter.parse(raw, env);
  if (!parsed.ok)
    return {
      ...rendered(
        adapter,
        adapter.descriptor.host,
        failureDecision(adapter.descriptor, parsed.event, parsed.error),
        parsed.native,
        env,
      ),
      error: parsed.error,
    };
  const descriptor = { ...adapter.descriptor, host: parsed.input.host };
  try {
    const decision = handleHook(parsed.input, {
      descriptor,
      addendum: adapter.addendum?.(parsed.input) ?? null,
    });
    return { ...rendered(adapter, descriptor.host, decision, parsed.native, env), error: null };
  } catch (error) {
    const message = `hook failure: ${String(error)}`;
    return {
      ...rendered(
        adapter,
        descriptor.host,
        failureDecision(descriptor, parsed.input.event.kind, message),
        parsed.native,
        env,
      ),
      error: message,
    };
  }
};
