// Launching OpenCode subagents: two `subagent` calls of one lead that name one
// worktree, each an implementer, a judge, or an implementer from before the
// branch had a task. Children start late, never or after a failed call; the
// plugin can reload, and the lead cancels, and continues a child with no worker.
// scripts/models.ts lists the code this copies, and what each constant breaks.
//
// A step begins at every `await` that asks the host; a read is in one step with
// its write only when nothing is awaited between them. `Code:` names the
// function. The table has every `await` of the functions that a step names,
// with how often it is there.
//
// | Function           | await         | In the model |
// | ------------------ | ------------- | --- |
// | bindCreatedSession | readSession 1 | before any read: `childIsCreated` is what comes after it |
// | launchReturned     | readSession 1 | `seeResult`, then `bindResult` |
// | launchReturned     | syncRow 1     | it writes the row, which holds nothing: in opencode-continue.tla.ts |
// | readSession        | Promise 1     | the host is silent: `bindResult` |
// | reconcileOne       | readSession 1 | before `reconcile`, which reads the launch again |
// | reconcileOne       | syncRow 1     | as in `launchReturned` |
//
// Not modelled:
// - a late answer about who holds the worktree: opencode-continue.tla.ts
// - whether a row says `running` or `stopped`, and a child's next runs: opencode-continue.tla.ts
// - the child of a launch that failed, was cancelled or ran out, and that has no worker: its session goes on (#1270)
// - a child from before the branch had a task: it holds nothing until the lead continues it (#1270)
// - a child that comes more than ten minutes after its call failed, or after a reload that forgot the call
// - a launch from before a reload once the lead's own run has ended (#1298)
// - a hook that waits on the host while the plugin reloads
// - for two implementers, a cancel and a reload in one search (`FIRST`)
// - workers the lead assigned by hand, one worker launched by two calls
// - other leads, tasks and worktrees, two servers
/** A launch looks for who holds its worktree (#1270). */
const HOLDER = "is refused" as "is refused" | "is ignored";
/** A child that starts after its hold ran out looks for a holder first (#1270). */
const LATE_START = "any holder" as "any holder" | "no holder";
/** The holder it finds: by the rows, which do not say that a cancelled worker's child still runs. */
const LATE_HOLDER = "was not cancelled" as "was not cancelled" | "is any";
/** `session.created` binds a child when exactly one open launch fits it (#1281). */
const CREATED = "the only fit" as "the only fit" | "the first fit";
/** A child nobody says the agent of may be a judge (#1270). */
const UNKNOWN_AGENT = "refused" as "refused" | "adopted";
/** What a reload leaves of a launch (#1270). */
const RELOAD = "keeps the line" as "keeps the line" | "drops the line";
/** A launch that failed frees its worktree. */
const FAILED_CALL = "lets go" as "lets go" | "changes nothing";
/** What the first call launched; a search for each keeps them small. */
const FIRST = "any" as
  | "any"
  | "implementer, no reload"
  | "implementer, no cancel"
  | "untracked"
  | "judge";

type Call = "one" | "two";
type Kind = "implementer" | "untracked" | "judge";

/** What was launched; `untracked` is an implementer without a worker. */
let launched = { one: "no", two: "no" } as Record<Call, "no" | Kind>;
/** The call, whose result asks the host for the child. */
let call = { one: "open", two: "open" } as Record<Call, "open" | "asked" | "failed" | "over">;
/** The worker of the call; `released` and `cancelled` are both `stopped`, without a child and with one. */
let worker = { one: "none", two: "none" } as Record<
  Call,
  "none" | "assigned" | "running" | "released" | "cancelled"
>;
/** Whose child the worker is bound to. */
let bound = { one: "none", two: "none" } as Record<Call, "none" | Call>;
/** The launch line on the worker's row, which a reload keeps. */
let line = { one: false, two: false };
/** The launch in the plugin's memory: `bare` without a worker, `known` once its child is. */
let memory = { one: "none", two: "none" } as Record<
  Call,
  "none" | "open" | "bare" | "known" | "failed" | "failed bare"
>;
/** The ten minutes since the launch, or since it failed, are over. */
let over = { one: false, two: false };
/** What the host shows of the child; one that has yet to start its run counts as one that runs. */
let child = { one: "none", two: "none" } as Record<Call, "none" | "runs" | "idle">;
/** The plugin has handled `session.created`. */
let told = { one: false, two: false };
/** The plugin started less than ten minutes ago. */
let reloaded = false;

const may = (what: "a cancel" | "a reload") =>
  FIRST !== (what === "a cancel" ? "implementer, no cancel" : "implementer, no reload");
const mayBe = (as: Kind) =>
  FIRST === "any" ||
  FIRST === as ||
  (as === "implementer" && FIRST !== "untracked" && FIRST !== "judge");
const other = (of: Call): Call => (of === "one" ? "two" : "one");

/** Code: `isLaunching`, or a launch whose child is `known` and not bound yet. */
const launching = (of: Call) =>
  worker[of] === "assigned" && ((line[of] && !over[of]) || memory[of] === "known");
/** Code: `holds`: the host says whether a child runs, whatever its row does. */
const held = (of: Call) => {
  const whose = bound[of];
  return launching(of) || (whose !== "none" && child[whose] === "runs");
};
/** Code: `isTaken`: by the rows alone. */
const taken = (of: Call) => {
  if (worker[of] === "cancelled" && LATE_HOLDER === "was not cancelled") return held(of);
  return launching(of) || worker[of] === "running";
};

/** Code: `releaseLaunch` */
const release = (of: Call) => {
  if (worker[of] === "assigned") worker[of] = "released";
  line[of] = false;
  memory[of] = "failed";
  over[of] = false;
};

/** Code: `commitDispatchStart` binds the worker of a call to a child, unless `childTakenElsewhere`. */
const start = (to: Call, of: Call) => {
  if (bound[other(to)] === of || bound[to] !== "none" || worker[to] !== "assigned") return;
  if (over[to] && LATE_START === "any holder" && taken(other(to))) {
    release(to);
    return;
  }
  worker[to] = "running";
  bound[to] = of;
  line[to] = false;
  memory[to] = "none";
  over[to] = false;
};

/** Code: `prepareDispatch` assigns the worker and records its launch, or `heldTarget` finds none to assign. */
export const launch = (of: Call, as: Kind) => {
  if (launched[of] !== "no" || (of === "two" && launched.one === "no")) return;
  if (of === "two" ? as !== "implementer" : !mayBe(as)) return;
  if (as !== "judge" && held(other(of)) && HOLDER === "is refused") return;
  launched[of] = as;
  memory[of] = as === "implementer" ? "open" : "bare";
  if (as !== "implementer") return;
  worker[of] = "assigned";
  line[of] = true;
};

/** Code: `holdIsOver` */
export const holdExpires = (of: Call) => {
  const failed = memory[of] === "failed" || memory[of] === "failed bare";
  if (failed && (child[of] === "none" || told[of])) memory[of] = "none";
  if (worker[of] === "assigned") over[of] = true;
};

/** Code: `bindCreatedSession` hears later that the call has a child. */
export const childComes = (of: Call) => {
  if (launched[of] === "no" || child[of] !== "none") return;
  // Forgotten: its call failed, or the plugin reloaded, more than ten minutes ago.
  if (memory[of] === "none" && !reloaded) return;
  child[of] = "runs";
};

/** Code: `readSession` shows that the run of the child is over. */
export const childEnds = (of: Call) => {
  if (child[of] === "runs") child[of] = "idle";
};

const waits = (of: Call) =>
  memory[of] === "open" ||
  memory[of] === "bare" ||
  memory[of] === "failed" ||
  memory[of] === "failed bare";

/** Code: `settleLateChild` */
const settleLate = (to: Call, of: Call) => {
  memory[to] = "none";
  if (taken("one") || taken("two")) return;
  if (worker[to] === "released") worker[to] = "assigned";
  start(to, of);
};

/**
 * Code: `bindCreatedSession`, all of it after its question. If alike, title
 * and agent fit both launches.
 */
export const childIsCreated = (of: Call, alike: boolean) => {
  if (child[of] === "none" || told[of]) return;
  told[of] = true;
  // Its call's result came first and says whose it is.
  if (call[of] === "asked" || call[of] === "over") return;
  // How the call of a child that is known ended decides nothing more: one state for both.
  if (call[of] === "failed") call[of] = "over";
  if (reloaded) return;
  const own = waits(of);
  const others = alike && waits(other(of));
  if (!own && !others) return;
  if (own && others && CREATED === "the only fit") return;
  const fit = own && !(others && of === "two") ? of : other(of);
  if (memory[fit] === "failed") settleLate(fit, of);
  else if (memory[fit] === "open") start(fit, of);
};

/** Code: `launchReturned` gets the child's id for its launch, or by `heldLaunch` after a reload, and asks for the child. */
export const seeResult = (of: Call) => {
  if (call[of] !== "open" || child[of] === "none") return;
  call[of] = "asked";
  if (memory[of] === "open") memory[of] = "known";
  else if (memory[of] === "bare") memory[of] = "none";
};

/** Code: `launchReturned` binds the child; if the host is silent, the next launch does. */
export const bindResult = (of: Call, silent: boolean) => {
  if (call[of] !== "asked") return;
  call[of] = "over";
  if (!silent && (memory[of] === "known" || line[of])) start(of, of);
};

/** Code: `launchReturned` hears that the call failed: `releaseLaunch`, or `rememberFailed` alone. */
export const callFails = (of: Call) => {
  if (call[of] !== "open" || launched[of] === "no") return;
  call[of] = told[of] ? "over" : "failed";
  if (FAILED_CALL === "changes nothing") return;
  if (memory[of] === "open" || (worker[of] === "assigned" && line[of])) release(of);
  else if (memory[of] === "bare" || reloaded) memory[of] = "failed bare";
};

/** Code: `reconcileOne`, before the lead's next launch: it lets a launch go, or has asked for the child it knows. */
export const reconcile = (of: Call) => {
  if (memory[of] === "known" && worker[of] === "assigned") start(of, of);
  else if (memory[of] !== "open" && memory[of] !== "known") return;
  else if (worker[of] !== "assigned" || over[of]) memory[of] = "bare";
};

/** Code: `unsettledLaunch` and `heldWorktree` tell the lead to cancel a worker that is gone. */
export const cancel = (of: Call) => {
  if (!may("a cancel")) return;
  if (worker[of] === "assigned") worker[of] = "released";
  else if (worker[of] === "running") worker[of] = "cancelled";
  line[of] = false;
  over[of] = false;
};

/**
 * Code: `continueStopped`, by `adoptWorker`, after the host was asked for a
 * child that no worker covers: only what runs as an implementer becomes one.
 * The host may not say the agent.
 */
export const adopt = (of: Call, known: boolean) => {
  if (call[of] !== "over" || launched[of] === "implementer" || worker[of] !== "none") return;
  if (held("one") || held("two")) return;
  if (known ? launched[of] === "judge" : UNKNOWN_AGENT === "refused") return;
  worker[of] = "running";
  bound[of] = of;
  child[of] = "runs";
};

/** Code: `createV2Lifecycle` starts over; only the workers' rows are left. */
export const reload = () => {
  if (!may("a reload")) return;
  if (call.one === "asked" || call.two === "asked") return;
  if (RELOAD === "drops the line") line = { one: false, two: false };
  memory = { one: "none", two: "none" };
  // It matters only while a child may still come or be created.
  reloaded = launched.one !== "no";
};

/** Code: `bindCreatedSession` trusts its memory again, ten minutes after `startedAt`. */
export const settleIn = () => {
  if (child.one !== "none" && !told.one) return;
  if (child.two !== "none" && !told.two) return;
  reloaded = false;
};

/** The child runs in the worktree: a worker's, or one whose launch is in its ten minutes. */
const works = (of: Call) =>
  child[of] === "runs" &&
  (bound.one === of || bound.two === of || (worker[of] === "assigned" && !over[of]));
/** Two busy children never share the worktree. */
export const oneRunner = () => !works("one") || !works("two");

/** A child never gets the worker of another call. */
export const ownChild = () => bound.one !== "two" && bound.two !== "one";

/** A judge never becomes the implementer of what it judged. */
export const judgeStaysJudge = () => launched.one !== "judge" || worker.one === "none";

const gone = (of: Call) => call[of] === "failed" && child[of] === "none" && bound[of] === "none";
/** The worktree is free once the launch failed and no child came. */
export const endedIsFree = () => !(gone("one") && held("one")) && !(gone("two") && held("two"));
