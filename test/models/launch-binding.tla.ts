// Binding OpenCode subagents to workers: two `subagent` calls of one lead that
// name one worktree, each an implementer, a judge, or an implementer from
// before the branch had a task. Children start late, never or after a failed
// call, run again when the lead continues them, and outlive a plugin reload.
// TLA-ts runs every order.
// scripts/models.ts lists the code it copies.
//
// Each exported step is one hook call or event, which that code handles
// without an await between reading the workers and writing one, or what the
// host does meanwhile. `Code:` names the function that does or handles it. The
// constants are what the code does; scripts/models.ts sets each to a bug that
// the model must find. Not modelled: workers the lead assigned by hand, one
// worker launched by two calls, other leads and other worktrees. As the code
// does, it takes it that no child starts more than ten minutes after its call
// failed, or after a reload that forgot the call.

/** A child that starts after its hold ran out looks for a holder first (#1270). */
const LATE_START = "any holder" as "any holder" | "only launches" | "none";
/** `session.created` binds a child when exactly one open launch fits it (#1281). */
const CREATED = "the only fit" as "the only fit" | "the first fit";
/** A child nobody says the agent of may be a judge. */
const UNKNOWN_AGENT = "refused" as "refused" | "adopted";
const FAILED = "lets go" as "lets go" | "keeps the hold";
const FAILED_CONTINUATION = "stops" as "stops" | "stays running";
const END = "stops" as "stops" | "is missed";
const CANCEL = "stops" as "stops" | "does nothing";
const RELOAD = "keeps the line" as "keeps the line" | "drops the line";
const EXPIRY = "ends the hold" as "ends the hold" | "is ignored";

type Call = "one" | "two";
/** `released`: stopped before any child was bound to it. */
type Worker = "none" | "assigned" | "running" | "stopped" | "released";

/** What was launched; `untracked` is an implementer without a worker. */
let launched = { one: "no", two: "no" } as Record<
  Call,
  "no" | "implementer" | "untracked" | "judge"
>;
/** The host has not said yet how the call ended. */
let open = { one: false, two: false } as Record<Call, boolean>;
let worker = { one: "none", two: "none" } as Record<Call, Worker>;
/** Whose child the worker is bound to. */
let bound = { one: "none", two: "none" } as Record<Call, "none" | Call>;
/** The launch line on the worker's row, which a reload keeps. */
let line = { one: false, two: false } as Record<Call, boolean>;
/** The launch in the plugin's memory: `bare` without a worker, `known` once its child is. */
let memory = { one: "none", two: "none" } as Record<
  Call,
  "none" | "open" | "bare" | "known" | "failed" | "failed bare"
>;
/** The ten minutes since the launch, or since it failed, are over. */
let over = { one: false, two: false } as Record<Call, boolean>;
let child = { one: "none", two: "none" } as Record<Call, "none" | "running" | "ended">;
/** The next run the lead asked the child for; a reload forgets a continuation. */
let more = { one: "none", two: "none" } as Record<
  Call,
  "none" | "continuation" | "follow-up" | "forgotten"
>;
/** The plugin started less than ten minutes ago. */
let reloaded = false;
/** A worker still held the worktree after the lead cancelled it. */
let cancelIgnored = false;

const other = (call: Call): Call => (call === "one" ? "two" : "one");

/** Code: `isLaunching`, or a launch whose child is `known` and not bound yet. */
const launching = (call: Call) =>
  worker[call] === "assigned" &&
  ((line[call] && (!over[call] || EXPIRY === "is ignored")) || memory[call] === "known");
/** Code: `holderOf` */
const holds = (call: Call) => worker[call] === "running" || launching(call);

const run = (call: Call) => {
  worker[call] = "running";
  line[call] = false;
  over[call] = false;
};

/** Code: `releaseLaunch` */
const release = (call: Call) => {
  if (worker[call] === "assigned") worker[call] = "released";
  line[call] = false;
  memory[call] = "failed";
  over[call] = false;
};

/** Code: `commitDispatchStart` binds the worker of a call to the child of the call "of". */
const start = (call: Call, of: Call) => {
  if (bound[other(call)] === of) return;
  if (LATE_START !== "none" && over[call]) {
    const taken = LATE_START === "any holder" ? holds(other(call)) : launching(other(call));
    if (taken) {
      release(call);
      return;
    }
  }
  memory[call] = "none";
  if (worker[call] !== "assigned") return;
  run(call);
  bound[call] = of;
  // From here its result only repeats what `childEnds` says.
  open[of] = false;
};

/** Code: `reconcileOne` for each launch: it lets go of a worker, or binds a child it knows. */
const reconcile = (call: Call) => {
  if (memory[call] === "known") finishResult(call);
  else if (memory[call] === "open" && (over[call] || worker[call] === "released"))
    memory[call] = "bare";
};

/** Code: `executeAfter` binds the child, and stops the worker of one that has ended. */
const finishResult = (call: Call) => {
  start(call, call);
  if (worker[call] === "running" && child[call] !== "running") worker[call] = "stopped";
};

/**
 * Code: `vetoLaunch` lets the call through, and `prepareDispatch` assigns its
 * worker. Only an implementer holds the worktree, so a launch that holds
 * nothing goes first: the other order adds nothing.
 */
export const launch = (call: Call, as: "implementer" | "untracked" | "judge") => {
  if (launched[call] !== "no") return;
  if (call === "two" && (launched.one === "no" || as !== "implementer")) return;
  if (call === "two") reconcile("one");
  if (as !== "judge" && holds(other(call))) return;
  launched[call] = as;
  open[call] = true;
  memory[call] = as === "implementer" ? "open" : "bare";
  if (as !== "implementer") return;
  worker[call] = "assigned";
  line[call] = true;
};

/** Code: `holdIsOver` */
export const holdExpires = (call: Call) => {
  if (memory[call] === "failed" || memory[call] === "failed bare") memory[call] = "none";
  if (worker[call] === "assigned") over[call] = true;
};

const waits = (call: Call) => memory[call] !== "none" && memory[call] !== "known";

/** Code: `settleLateChild` */
const settle = (call: Call, of: Call) => {
  memory[call] = "none";
  if (holds("one") || holds("two")) return;
  if (worker[call] === "released") worker[call] = "assigned";
  start(call, of);
};

/**
 * Code: `bindCreatedSession` hears of the child, at any time after the call.
 * Title and agent may not tell the two launches apart; "missed": the call's
 * result came first, or the event came while the plugin loaded.
 */
export const childStarts = (of: Call, event: "tells" | "fits both" | "missed") => {
  if (launched[of] === "no" || child[of] !== "none") return;
  if (memory[of] === "none" && !reloaded) return;
  child[of] = "running";
  const own = waits(of);
  const others = waits(other(of)) && event === "fits both";
  if (event === "missed" || reloaded || (!own && !others)) return;
  if (own && others && CREATED === "the only fit") return;
  const fit = own && !(others && of === "two") ? of : other(of);
  if (memory[fit] === "open") start(fit, of);
  else if (memory[fit] === "failed") settle(fit, of);
};

/** Code: `executeAfter` gets the child's id, for its launch or, after a reload, by `heldLaunch`. */
export const seeResult = (call: Call) => {
  if (!open[call] || child[call] === "none") return;
  open[call] = false;
  if (memory[call] === "open") memory[call] = "known";
  else if (worker[call] === "assigned" && line[call]) finishResult(call);
  else memory[call] = "none";
};

/** Code: `executeAfter` binds the child once `readSession` answered. */
export const bindResult = (call: Call) => {
  if (memory[call] === "known") finishResult(call);
};

/** Code: `executeAfter` hears that the call failed: `releaseLaunch`, or `rememberFailed` alone. */
export const callFails = (call: Call) => {
  if (!open[call]) return;
  open[call] = false;
  if (memory[call] === "open" || (worker[call] === "assigned" && line[call])) {
    if (FAILED === "lets go") release(call);
    else memory[call] = "failed";
  } else if (memory[call] !== "none" || reloaded) memory[call] = "failed bare";
};

/** Code: `unsettledLaunch` and `heldWorktree` tell the lead to cancel a worker that is gone. */
export const cancel = (call: Call) => {
  if (worker[call] !== "assigned" && worker[call] !== "running") return;
  if (CANCEL === "stops") {
    worker[call] = worker[call] === "running" ? "stopped" : "released";
    line[call] = false;
    over[call] = false;
    if (more[call] === "forgotten") more[call] = "none";
  }
  cancelIgnored = holds(call);
};

/** Code: `observeLifecycle` hears of the end and stops the worker the child is bound to. */
export const childEnds = (of: Call) => {
  // The end of a child without a worker changes nothing.
  if (child[of] !== "running" || (launched[of] !== "implementer" && bound[of] === "none")) return;
  child[of] = "ended";
  if (END !== "stops") return;
  if (bound.one === of && worker.one === "running") worker.one = "stopped";
  if (bound.two === of && worker.two === "running") worker.two = "stopped";
};

/**
 * Code: `vetoLaunch` for a call with a sessionID: `reconcilePending`, then
 * `continueStopped`, with `adoptedWorker` for a child that no worker covers.
 */
export const continueChild = (call: Call, agent: "known" | "unknown") => {
  if (child[call] === "none" || open[call] || more[call] !== "none") return;
  if (worker[call] !== "running") {
    reconcile("one");
    reconcile("two");
  }
  if (worker[call] === "running") {
    more[call] = "follow-up";
    return;
  }
  if (holds("one") || holds("two")) return;
  if (worker[call] !== "stopped") {
    if (agent === "known" ? launched[call] === "judge" : UNKNOWN_AGENT === "refused") return;
    bound[call] = call;
  }
  run(call);
  more[call] = "continuation";
};

/**
 * Code: `undoContinuation`. After a reload nobody remembers it: the worker
 * stays running until the lead continues or cancels it.
 */
export const continuationFails = (call: Call) => {
  if (more[call] === "none" || more[call] === "forgotten") return;
  if (more[call] === "continuation" && worker[call] === "running")
    if (FAILED_CONTINUATION === "stops") worker[call] = "stopped";
  more[call] = "none";
};

/** Code: `runFollowUp`: the child runs again, after its last run's end stopped the worker. */
export const childRunsAgain = (call: Call) => {
  if (more[call] === "none" || child[call] !== "ended") return;
  child[call] = "running";
  if (more[call] === "follow-up" && worker[call] === "stopped" && !holds(other(call))) run(call);
  more[call] = "none";
};

const waitsForChild = (call: Call) => launched[call] !== "no" && child[call] === "none";

/** Code: `createV2Lifecycle` starts over; only the workers' rows are left. */
export const reload = () => {
  if (RELOAD === "drops the line") line = { one: false, two: false };
  memory = { one: "none", two: "none" };
  more = {
    one: more.one === "continuation" || more.one === "forgotten" ? "forgotten" : "none",
    two: more.two === "continuation" || more.two === "forgotten" ? "forgotten" : "none",
  };
  // It matters only while a child may still start.
  reloaded = waitsForChild("one") || waitsForChild("two");
};

/** Code: `bindCreatedSession` trusts its memory again, ten minutes after `startedAt`. */
export const settleIn = () => {
  reloaded = false;
};

/** Two running workers never share the worktree. */
export const oneRunner = () => !(worker.one === "running" && worker.two === "running");

/** No worker is bound to the child of another call. */
export const ownChild = () => bound.one !== "two" && bound.two !== "one";

/** A judge never becomes the implementer of what it judged. */
export const judgeStaysJudge = () =>
  !(launched.one === "judge" && worker.one === "running") &&
  !(launched.two === "judge" && worker.two === "running");

const failedHolds = (call: Call) => memory[call] === "failed" && launching(call);
/** A launch that failed holds nothing. */
export const failedLetsGo = () => !failedHolds("one") && !failedHolds("two");

const ghost = (call: Call) =>
  child[call] === "ended" &&
  bound[call] === call &&
  worker[call] === "running" &&
  more[call] !== "continuation" &&
  more[call] !== "forgotten";
/** A child that ended is no running worker, unless the lead just continued it. */
export const endedIsStopped = () => !ghost("one") && !ghost("two");

/** A cancelled worker holds nothing. */
export const cancelledLetsGo = () => !cancelIgnored;

const lapsed = (call: Call) => over[call] && memory[call] !== "known" && launching(call);
/** A launch nothing was heard of for ten minutes holds nothing. */
export const lapsedLetsGo = () => !lapsed("one") && !lapsed("two");

const unheld = (call: Call) => worker[call] === "assigned" && !over[call] && !launching(call);
/** Until then it holds the worktree, a reload or not. */
export const openHolds = () => !unheld("one") && !unheld("two");
