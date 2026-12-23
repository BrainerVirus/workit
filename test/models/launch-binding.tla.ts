// Binding OpenCode subagents to workers: two launches on one worktree, whose
// children start late, never or after a failed call, run again when the lead
// continues them, and outlive a plugin reload. TLA-ts runs every order.
// Source: packages/workit-opencode/src/v2/lifecycle.ts
//
// Each exported step is one hook call or event, which that file handles
// without an await between reading the workers and writing one, or what the
// host does meanwhile. `Code:` names the function that does or handles it. Not modelled: workers the lead assigned by
// hand, titles, and a worker that two calls launch.

/** A child that starts after its hold ran out looks for another holder first (#1270). */
const LATE_START = "checks holder" as "checks holder" | "just starts";
/** A child nobody says the agent of may be a judge. */
const UNKNOWN_AGENT = "refused" as "refused" | "adopted";

type Call = "one" | "two";
/** `released`: stopped before any child was bound to it. */
type Worker = "none" | "assigned" | "running" | "stopped" | "released";

/** What was launched; `untracked` is an implementer from before the branch had a task. */
let launched: Record<Call, "no" | "implementer" | "untracked" | "judge"> = { one: "no", two: "no" };
let worker: Record<Call, Worker> = { one: "none", two: "none" };
/** The launch line on the worker's row, which a reload keeps. */
let line: Record<Call, boolean> = { one: false, two: false };
/** What the plugin remembers of the call; a reload forgets it. */
let memory: Record<Call, "none" | "open" | "failed"> = { one: "none", two: "none" };
/** The ten minutes since the launch, or since it failed, are over. */
let over: Record<Call, boolean> = { one: false, two: false };
let child: Record<Call, "none" | "running" | "ended"> = { one: "none", two: "none" };
/** The next run the lead asked the child for. */
let more: Record<Call, "none" | "continuation" | "follow-up"> = { one: "none", two: "none" };

const launching = (call: Call) =>
  !over[call] && worker[call] === "assigned" && (line[call] || memory[call] === "open");
/** Code: `holderOf` finds the other call's worker in the worktree. */
const heldByOther = (call: Call) => {
  const other = call === "one" ? "two" : "one";
  return worker[other] === "running" || launching(other);
};

/** Code: `releaseLaunch` */
const release = (call: Call) => {
  if (worker[call] === "assigned") worker[call] = "released";
  line[call] = false;
  memory[call] = "failed";
  over[call] = false;
};

/** Code: `commitDispatchStart` */
const start = (call: Call) => {
  if (LATE_START === "checks holder" && over[call] && heldByOther(call)) {
    release(call);
    return;
  }
  if (worker[call] !== "assigned") return;
  worker[call] = "running";
  line[call] = false;
  memory[call] = "none";
};

/** Code: `vetoLaunch` lets the call through; `prepareDispatch` assigns and holds. */
export const launch = (call: Call, as: "implementer" | "untracked" | "judge") => {
  if (launched[call] !== "no" || (as !== "judge" && heldByOther(call))) return;
  launched[call] = as;
  if (as !== "implementer") return;
  worker[call] = "assigned";
  line[call] = true;
  memory[call] = "open";
};

/** Code: `holdIsOver` */
export const holdExpires = (call: Call) => {
  if (line[call] || memory[call] !== "none") over[call] = true;
};

/** Code: `lapsed`, by which `reconcileOne` forgets a launch. */
export const forget = (call: Call) => {
  if (memory[call] === "open" && (over[call] || worker[call] === "released")) memory[call] = "none";
};

/** Code: `bindCreatedSession` hears of the child only later. */
export const childStarts = (call: Call) => {
  if (launched[call] !== "no" && child[call] === "none") child[call] = "running";
};

/** Code: `bindCreatedSession`, or `settleLateChild` after a failed call. */
export const seeChild = (call: Call) => {
  if (child[call] === "none") return;
  if (memory[call] === "open") start(call);
  else if (memory[call] === "failed" && !over[call]) {
    memory[call] = "none";
    if (heldByOther(call)) return;
    if (worker[call] === "released") worker[call] = "assigned";
    start(call);
  }
};

/** Code: `executeAfter` binds the child its result names, by `heldLaunch` after a reload. */
export const seeResult = (call: Call) => {
  if (child[call] === "none") return;
  if (memory[call] === "open" || (worker[call] === "assigned" && line[call])) start(call);
};

/** Code: `executeAfter` hears that the call failed, and `releaseLaunch` lets go. */
export const launchFails = (call: Call) => {
  if (memory[call] === "open" || (worker[call] === "assigned" && line[call])) release(call);
};

/** Code: `unsettledLaunch` tells the lead to cancel a launch it does not see. */
export const cancel = (call: Call) => {
  if (worker[call] === "assigned") worker[call] = "released";
};

/** Code: `observeLifecycle` hears of the end only later, or never. */
export const childEnds = (call: Call) => {
  if (child[call] === "running") child[call] = "ended";
};

/** Code: `observeLifecycle` */
export const seeEnd = (call: Call) => {
  if (child[call] === "ended" && worker[call] === "running") worker[call] = "stopped";
};

/** Code: `continueStopped`, with `adoptedWorker` for a child that no worker covers. */
export const continueChild = (call: Call, agent: "known" | "unknown") => {
  if (child[call] === "none" || more[call] !== "none") return;
  if (worker[call] === "running") {
    more[call] = "follow-up";
    return;
  }
  if (launching(call) || heldByOther(call)) return;
  if (worker[call] !== "stopped") {
    if (agent === "known" && launched[call] === "judge") return;
    if (agent === "unknown" && UNKNOWN_AGENT === "refused") return;
  }
  worker[call] = "running";
  line[call] = false;
  more[call] = "continuation";
};

/** Code: `undoContinuation`: the call that continues the child failed. */
export const continuationFails = (call: Call) => {
  if (more[call] === "continuation" && worker[call] === "running") worker[call] = "stopped";
  more[call] = "none";
};

/** Code: `runFollowUp`: the child runs again, after its last run stopped the worker. */
export const childRunsAgain = (call: Call) => {
  if (child[call] !== "ended" || more[call] === "none") return;
  child[call] = "running";
  if (more[call] === "follow-up" && worker[call] === "stopped" && !heldByOther(call))
    worker[call] = "running";
  more[call] = "none";
};

/** Code: `createV2Lifecycle` starts over; only the workers' rows are left. */
export const reload = () => {
  memory = { one: "none", two: "none" };
  more = { one: "none", two: "none" };
};

/** Two running workers never share the worktree. */
export const oneRunner = () => !(worker.one === "running" && worker.two === "running");

/** While a launch holds the worktree, no other worker runs or launches there. */
export const holdIsAlone = () =>
  !(launching("one") && heldByOther("one")) && !(launching("two") && heldByOther("two"));

/** A judge never becomes the implementer of what it judged. */
export const judgeStaysJudge = () =>
  !(launched.one === "judge" && worker.one === "running") &&
  !(launched.two === "judge" && worker.two === "running");
