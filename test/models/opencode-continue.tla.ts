// Messages to an OpenCode subagent: a lead sends two to one child, whose runs
// start and end meanwhile, cancels its worker, and launches a rival in the same
// worktree. The host is a process of its own; the plugin can reload once.
// scripts/models.ts lists the code this copies, and what each constant breaks.
//
// A step begins at every `await` that asks the host; a read is in one step with
// its write only when nothing is awaited between them. `Code:` names the
// function. The table has every `await` of the functions that a step names,
// with how often it is there.
//
// | Function         | await                | In the model |
// | ---------------- | -------------------- | --- |
// | askAbout         | readSession 1        | `rivalLaunches`, whose answer can be late |
// | askAbout         | deps 1               | not modelled: a subagent of the child |
// | executeAfter     | settleCall 1         | then only `keepResults` |
// | executeAfter     | keepResults 1        | nothing comes after it |
// | executeBefore    | vetoLaunch 1         | nothing is read after it for a message |
// | findUnheard      | Promise 1            | `hear` or `leadGoesOn`, then `firstLook` |
// | handleEvent      | bindCreatedSession 1 | before any read; see opencode-launch.tla.ts |
// | handleEvent      | findUnheard 1        | `firstLook`, then `settleEvent` |
// | handleEvent      | handleEvent 1        | then only `keepResults` |
// | handleEvent      | keepResults 1        | nothing comes after it |
// | handleEvent      | settleDue 1          | `settleEvent`, then the event's own `settleEvent` |
// | handleEvent      | syncRow 3            | `settleEvent`; not modelled: a deletion, an event that is no start, end or step |
// | keepResults      | answerOf 1           | not modelled: it writes only the report of a stopped row, and no hold reads one |
// | keepResults      | Promise 1            | nothing comes after it |
// | keepResults      | readSession 1        | as `answerOf` |
// | messageAccepted  | readSession 1        | `result`, then `settleResult` |
// | messageAccepted  | syncRow 1            | `settleResult`, then `settleSync`; not modelled: a result with the child's report |
// | messageFailed    | readSession 1        | `failure`, then `settleFailure` |
// | messageFailed    | syncRow 1            | `settleFailure`, then `settleSync` |
// | readSession      | Promise 1            | the host is silent: `Answer` |
// | reconcilePending | reconcileOne 1       | before the rows are read; see opencode-launch.tla.ts |
// | reconcilePending | Promise 1            | not modelled: it reads only the agents that a refusal names |
// | settleDue        | Promise 1            | `hear`, `leadGoesOn` or `firstLook`, then `settleEvent` |
// | settleCall       | launchReturned 1     | in opencode-launch.tla.ts |
// | settleCall       | messageAccepted 1    | then only `keepResults` |
// | settleCall       | messageFailed 1      | then only `keepResults` |
// | syncRow          | readSession 1        | the step before `settleEvent` or `settleSync` |
// | trustedLead      | readSession 1        | before any read |
// | vetoLaunch       | trustedLead 3        | before any read |
// | vetoLaunch       | readSession 5        | two before `veto`, with one late answer for both; the others only word a refusal |
// | vetoLaunch       | settleDue 1          | the same look as after `leadGoesOn` |
// | vetoLaunch       | reconcilePending 2   | before the rows are read |
// | vetoLaunch       | withLook 3           | `veto` and `rivalLaunches` |
// | withLook         | setTimeout 1         | the refused launch comes again |
// | withLook         | Promise 1            | `rivalLaunches` |
//
// Not modelled, or let in only by a constant that scripts/models.ts sets:
// - a run that starts more than a second after its message was let through, unknown to a reloaded plugin (#1326; `STARTS`)
// - a message that the lead cancels and that runs all the same (#1326; `CANCELLED`)
// - a launch about whose child the host is silent (#1326; `SILENT`)
// - a run that a second server began and that died with it (#1326)
// - an older plugin beside this one, which writes no lease (#1326)
// - a host before 2.2.2, which does not say when a session runs (#1326)
// - a clock that is set back (#1326)
// - a call with no result for ten minutes, a run that is silent for three hours (#1326)
// - a run nobody sent a message for, also beside a rival (#1326)
// - a cancelled child that a second live server runs (#1326)
// - a message that a busy child does not take, though the host shows it running at the result
// - a dead run that the service starts again after the lead sent, launched or cancelled something (#1326)
// - a first look at a row about whose child the host is silent
// - two messages with a mishap, with a late answer but to the first one's result, or with a wait before the host has one
// - two mishaps in one search
// - more than two messages, one to the rival, a call that fails after the host took its message
// - a hook or event that waits on the host while the plugin reloads or the lead goes on
// - a row that changed and changed back while the host was asked, or three times in one look
// - a row that cannot be written: `syncRow` keeps it as it keeps one the host is silent about
// - a start and its cancel in one second before a reload, which the row cannot tell apart
// - a cancel from the CLI, reports, judges, other leads, tasks and worktrees

/** What goes wrong meanwhile; a search for each keeps them small. */
const MISHAP = "any" as
  | "any"
  | "nothing"
  | "a second message, the first fails"
  | "a second message, only it fails"
  | "a second message at once, none fails"
  | "a second message, the first joins a run"
  | "a second message before the first starts a run"
  | "a second message after the first starts a run"
  | "a cancel"
  | "a reload"
  | "a silent host"
  | "a server killed in a run"
  | "a server killed in a run, after a message"
  | "a server killed in a run, which goes on"
  | "a server killed between runs"
  | "a message before the first run";
/** Who holds the worktree (#1270, #1326). */
const HOLDER = "the host says" as "the host says" | "the row says" | "nobody";
/** What a message leaves on the row until its run came (#1309). */
const LEASE = "on the row" as "on the row" | "none";
/** A launch decides on rows that did not change while the host was asked. */
const LOOK = "of the rows now" as "of the rows now" | "of any rows";
/** What could not be written is due at a later event (#1298). */
const OWED = "is kept" as "is kept" | "is forgotten";
/** A call that failed gives its lease back (#1303). */
const FAILED_CALL = "lets go" as "lets go" | "changes nothing";
/** A run from before the server started, once its worker is cancelled. */
const DEAD_RUN = "is over" as "is over" | "is believed";
/** A plugin looks once at the rows it finds (#1298). */
const FIRST_LOOK = "at each row" as "at each row" | "never";
/** A cancelled message that runs all the same. */
const CANCELLED = "meets nobody" as "meets nobody" | "meets a rival";
/** The start of a run that the lead cancelled, handled after the cancel. */
const LATE_START = "changes nothing" as "changes nothing" | "runs again";
/** When the run of an accepted message comes. */
const STARTS = "within a second" as "within a second" | "at any time";

/** A launch about whose child the host is silent. */
const SILENT = "meets nobody" as "meets nobody" | "meets a run";
type Call = "a" | "b";
/** More than any run. */
const CUT = 100;

/** The searches with a second message; when the first call is let through, and what comes of it, splits them. */
const second = () =>
  MISHAP === "a second message, the first fails" ||
  MISHAP === "a second message, only it fails" ||
  noneFails();
const noneFails = () => MISHAP === "a second message at once, none fails" || later();
const later = () => MISHAP === "a second message, the first joins a run" || startsOne();
const startsOne = () =>
  MISHAP === "a second message before the first starts a run" ||
  MISHAP === "a second message after the first starts a run";
/** With two messages only the answer to the first result is late: the searches with one have the others. */
const late = () => !second();
const may = (what: Exclude<typeof MISHAP, "any">) => MISHAP === "any" || MISHAP === what;

/** The starts and ends of the child so far: it runs at an odd number. */
let emitted = MISHAP === "a message before the first run" ? 0 : 1;
/** How many of them the plugin has taken. */
let heard = MISHAP === "a message before the first run" ? 0 : 1;
/** A message waits at the idle child, whose next run it starts. */
let inbox = MISHAP === "a message before the first run";
/** The run that is shown died with its server. */
let dead = false;

let row = "running" as "running" | "stopped";
/**
 * The run that the host showed when the message was let through; -1 without a
 * lease. `CUT` and more: it names no run, and only a start after that many counts.
 */
let lease = { a: -1, b: -1 };
/** The lease is older than a second; `since asked`: it was not yet when the rival's launch asked the host. */
let aged = { a: "no", b: "no" } as Record<Call, "no" | "since asked" | "yes">;
/** The lease got older than a second after the event under way asked the host. */
let kept = { a: false, b: false };
/** The call that set the worker running again. */
let line = "none" as Call | "none";

/** The plugin's memory: the calls it knows of, and the look that is due at a later event. */
let calls = { a: "unknown", b: "unknown" } as Record<Call, "unknown" | "open" | "closed">;
let due = "nothing" as "nothing" | "a look" | "a start";
let looked = true;
let reloads = 0;

let hook = { a: "no", b: "no" } as Record<
  Call,
  | "no"
  | "asked"
  | "let through"
  | "accepted"
  | "result asked"
  | "result old"
  | "failure asked"
  | "syncs"
  | "syncs old"
  | "over"
>;
let event = "idle" as "idle" | "first look" | "due" | "syncs";
/** The event is the child's own, a start of it, or the lead's. */
let eventOf = "lead" as "lead" | "start" | "end";
let rival = "no" as "no" | "asks" | "there";
/** The child when the host was asked. */
let asked = { a: 0, b: 0, event: 0, rival: 0 };

/** The lead cancelled the worker in this run of its child. */
let cancelled = false;
/** The lead cancelled a message that is still on its way. */
let letGo = false;

/** What a question to the host keeps: nothing where every answer is of now. */
const ask = () => (late() ? emitted : 0);
const runs = (at: number) => at % 2 === 1;
/** The host's stamp of the last start, as a run number. */
const busy = (at: number) => (at + (at % 2)) / 2;
/** The host answers with what is now or, late, with what was when it was asked; or not at all. */
type Answer = "now" | "late" | "none";
const comes = (how: Answer, at: number) =>
  how === "none" ? may("a silent host") : how === "now" || (at !== 0 && at !== emitted);
const answer = (at: number, how: Answer) => (how === "late" ? at : emitted);

/** Code: `isAwaited` */
const awaited = (call: Call) => calls[call] !== "unknown" || aged[call] === "no";
/** Code: `keeperOf`, by the time at which the host was asked. */
const awaitedThen = (call: Call) => awaited(call) || aged[call] === "since asked";
/** Code: `isFollowed` */
const followed = (call: Call) => lease[call] >= 0 && calls[call] !== "unknown";
/** Code: `hasRun`; `starts` is the start that was heard, 0 for none. */
const hasRun = (call: Call, at: number, starts: number) => {
  if (calls[call] === "open") return false;
  if (lease[call] === 0) return starts > 0;
  return lease[call] >= CUT ? starts > lease[call] - CUT : busy(at) !== lease[call];
};
const waits = (call: Call, at: number, starts: number) =>
  lease[call] >= 0 && awaited(call) && !hasRun(call, at, starts);
const waited = (call: Call, at: number) =>
  lease[call] >= 0 && awaitedThen(call) && !hasRun(call, at, 0);

/** Code: `runsBy`; without a run yet, the host does not say. */
const runsBy = (at: number): "unsaid" | "busy" | "call" | "no" => {
  if (at === 0) return "unsaid";
  if (runs(at) && !(dead && row === "stopped" && cancelled && DEAD_RUN === "is over"))
    return "busy";
  return waited("a", at) || waited("b", at) ? "call" : "no";
};

const drop = (call: Call) => {
  lease[call] = -1;
  aged[call] = "no";
  kept[call] = false;
  // An accepted call says something only of its lease: one state with and without.
  if (calls[call] === "closed") calls[call] = "unknown";
};
/** The rival's launch is not on its way any more. */
const rivalStops = () => {
  rival = "no";
  asked.rival = 0;
  if (aged.a === "since asked") aged.a = "yes";
  if (aged.b === "since asked") aged.b = "yes";
};
const asksAgain = (call: Call) => {
  if (hook[call] !== "syncs" && hook[call] !== "syncs old") return;
  hook[call] = "syncs";
  asked[call] = ask();
};
/** The row is written: who asked the host about it before asks again. */
const rowChanges = () => {
  asksAgain("a");
  asksAgain("b");
  if (event === "due" || event === "syncs") asked.event = ask();
  kept = { a: false, b: false };
  if (rival === "asks" && LOOK === "of the rows now") rivalStops();
};
const stop = () => {
  row = "stopped";
  line = "none";
};
/** Nothing of a cancelled message is on its way any more. */
const tidy = () => {
  if (inbox || hook.a === "let through" || hook.b === "let through" || rival === "asks") return;
  letGo = false;
};

/** Code: `writeRow`: a start runs a stopped worker again, but not the start of a run that was cancelled since. */
const startsRow = (starts: number) =>
  starts > 0 && rival !== "there" && (!cancelled || LATE_START === "runs again");

/** Code: `writeRow`, and what `syncRow` keeps for a later event. */
const write = (at: number, starts: number) => {
  const follows =
    (followed("a") && !hasRun("a", at, starts)) || (followed("b") && !hasRun("b", at, starts));
  const said = runsBy(at);
  const now = said === "call" && !follows ? "no" : said;
  const keeps = {
    a: waits("a", at, starts) || (kept.a && !hasRun("a", at, starts)),
    b: waits("b", at, starts) || (kept.b && !hasRun("b", at, starts)),
  };
  if (now === "no" && row === "running") {
    rowChanges();
    stop();
    if (!keeps.a) drop("a");
    if (!keeps.b) drop("b");
  } else if (now === "busy" && (row === "running" || startsRow(starts))) {
    if (row === "stopped" || line !== "none") rowChanges();
    else if ((lease.a >= 0 && !keeps.a) || (lease.b >= 0 && !keeps.b)) rowChanges();
    row = "running";
    line = "none";
    if (!keeps.a) drop("a");
    if (!keeps.b) drop("b");
  }
  due = "nothing";
};

/**
 * A question to the host is a state of its own only when its answer comes late:
 * the next message, or a rival's launch, asked just before the host went on.
 */
const askedBefore = (message: boolean, launch: boolean) => {
  if (!late()) return;
  if (message && hook.a === "no") {
    hook.a = "asked";
    asked.a = ask();
  } else if (message && hook.b === "no" && MISHAP === "any") {
    hook.b = "asked";
    asked.b = ask();
  }
  if (launch && rival === "no") {
    rival = "asks";
    asked.rival = emitted;
  }
};

/** Code: `handleEvent` is told later that the run started. */
export const childStarts = (message: boolean, launch: boolean) => {
  if (dead ? !may("a server killed in a run, which goes on") : runs(emitted) || !inbox) return;
  askedBefore(message, launch);
  // The background service runs a dead run again by itself, with no message.
  emitted += dead ? 2 : 1;
  if (dead) heard += 1;
  dead = false;
  inbox = false;
  cancelled = false;
  tidy();
};

/** Code: `handleEvent` is told later that the run ended. */
export const childEnds = (message: boolean, launch: boolean) => {
  if (!runs(emitted) || dead) return;
  askedBefore(message, launch);
  emitted += 1;
  cancelled = false;
};

/** Code: `messageAccepted` by a child that was interrupted: its message stays in the inbox. */
export const messageStays = () => {
  if (!late()) return;
  if (!inbox || emitted === 0) return;
  inbox = false;
  tidy();
};

/**
 * Code: `vetoLaunch` asks for the child, and `sendTo`, for a running worker or by
 * `continueStopped`, lets the message through with its lease, unless `keeperOf`
 * finds another worker there.
 */
export const veto = (call: Call, how: Answer) => {
  if (how === "none" || !comes(how, asked[call]) || startsAgain()) return;
  if (how === "late" ? hook[call] !== "asked" : hook[call] !== "no" && hook[call] !== "asked")
    return;
  if (call === "b" && (hook.a === "no" || (MISHAP !== "any" && late()))) return;
  if (call === "b" && MISHAP === "a second message at once, none fails" && hook.a !== "let through")
    return;
  if (call === "b" && later() && hook.a === "let through") return;
  if (call === "b" && startsOne())
    if (
      emitted === 2
        ? MISHAP !== "a second message before the first starts a run"
        : MISHAP !== "a second message after the first starts a run"
    )
      return;
  const at = answer(asked[call], how);
  asked[call] = 0;
  if (row === "stopped" && rival === "there" && HOLDER !== "nobody") {
    hook[call] = "over";
    return;
  }
  hook[call] = "let through";
  calls[call] = "open";
  due = "nothing";
  rowChanges();
  if (row === "stopped") {
    if (lease.a >= 0 && !awaited("a")) drop("a");
    if (lease.b >= 0 && !awaited("b")) drop("b");
    row = "running";
    line = call;
    cancelled = false;
  }
  if (LEASE === "on the row") lease[call] = busy(at);
};

/** Code: `executeBefore` let the call through: a run that lasts takes the message. */
export const accept = (call: Call) => {
  if (hook[call] !== "let through") return;
  if (call === "a" && MISHAP === "a second message, the first fails") return;
  if (call === "b" && MISHAP === "a second message, only it fails") return;
  if (call === "a" && MISHAP === "a second message, the first joins a run" && !runs(emitted))
    return;
  if (call === "a" && startsOne() && runs(emitted)) return;
  hook[call] = "accepted";
  if (line === call) line = "none";
  if (!runs(emitted) || dead) inbox = true;
  tidy();
};

/** Code: `messageFailed` hears that a call let through failed, and asks for the child. */
export const failure = (call: Call) => {
  if (hook[call] !== "let through") return;
  if (call === "a" && MISHAP === "a second message, only it fails") return;
  if (noneFails()) return;
  hook[call] = "failure asked";
  if (FAILED_CALL === "lets go") calls[call] = "unknown";
  asked[call] = ask();
  tidy();
};

/** Code: `messageAccepted` asks for the child. */
export const result = (call: Call) => {
  if (hook[call] !== "accepted") return;
  hook[call] = "result asked";
  calls[call] = lease[call] < 0 ? "unknown" : "open";
  asked[call] = call === "a" ? emitted : ask();
};

/** Code: `rebased` */
const rebase = (call: Call, busyThen: number) => {
  if (lease[call] < 0) return;
  rowChanges();
  lease[call] = busyThen;
  aged[call] = "no";
};

/**
 * Code: `messageAccepted`: the run that lasts took the message, or its own is to
 * come from now on. It goes on to `syncRow` when an event was handled meanwhile.
 */
export const settleResult = (call: Call, how: Answer) => {
  if (hook[call] !== "result asked" && hook[call] !== "result old") return;
  if (!comes(how, asked[call])) return;
  const at = answer(asked[call], how);
  hook[call] = hook[call] === "result old" ? "syncs" : "over";
  asked[call] = hook[call] === "syncs" ? ask() : 0;
  // Without a run yet the host does not say, and the events heard do.
  const on = how !== "none" && (at === 0 ? heard === 0 || runs(heard) : runs(at));
  calls[call] = lease[call] < 0 ? "unknown" : "closed";
  if (!on) rebase(call, how === "none" || at === 0 ? lease[call] : busy(at));
  else {
    if (lease[call] >= 0) rowChanges();
    drop(call);
  }
};

/** Code: `messageFailed` stops a worker that ran again for this call alone, and goes on to `syncRow`. */
export const settleFailure = (call: Call, how: Answer) => {
  if (hook[call] !== "failure asked" || !comes(how, asked[call])) return;
  const at = answer(asked[call], how);
  if (FAILED_CALL === "changes nothing") {
    hook[call] = "over";
    asked[call] = 0;
    return;
  }
  const on = how !== "none" && (at === 0 ? runs(heard) : runs(at));
  const other = call === "a" ? "b" : "a";
  const alone = row === "running" && line === call && !followed(other);
  if (lease[call] >= 0 || (alone && !on)) rowChanges();
  drop(call);
  if (alone && !on) {
    stop();
    if (lease[other] >= 0 && !awaited(other)) drop(other);
  }
  hook[call] = "syncs";
  asked[call] = ask();
};

/** Code: `syncRow` after a failure, or after a result whose answer was old. */
export const settleSync = (call: Call, how: Answer) => {
  if (hook[call] !== "syncs" && hook[call] !== "syncs old") return;
  if (!comes(how, asked[call])) return;
  const at = answer(asked[call], how);
  const left = hook[call] === "syncs old" ? due : "nothing";
  hook[call] = "over";
  asked[call] = 0;
  if (how === "none") due = "a look";
  else {
    write(at, 0);
    // What a later look left open is not settled by this answer.
    due = left;
  }
};

/** A look is due once no call stands for a message on the row. */
const isDue = () =>
  (due !== "nothing" || lease.a >= 0 || lease.b >= 0) && !followed("a") && !followed("b");
/** Once the starts it does not count are handled, any start counts: one state for both. */
const forgets = (call: Call) => {
  if (lease[call] >= CUT && heard >= lease[call] - CUT) lease[call] = 0;
};
/** What `handleEvent` awaits next. */
const goOn = (from: "start" | "first look" | "due") => {
  asked.event = ask();
  kept = { a: false, b: false };
  if (from === "start" && !looked) event = "first look";
  else if (from !== "due" && isDue()) event = "due";
  else if (eventOf !== "lead" && event !== "syncs") event = "syncs";
  else {
    event = "idle";
    eventOf = "lead";
    asked.event = 0;
    forgets("a");
    forgets("b");
  }
};

/** Code: `handleEvent` takes the next start or end of the child. */
export const hear = () => {
  if (event !== "idle" || heard === emitted) return;
  heard += 1;
  eventOf = runs(heard) ? "start" : "end";
  goOn("start");
};

const underWay = (call: Call) => hook[call] === "let through" || hook[call] === "accepted";
const onHost = (call: Call) => hook[call] !== "no" && hook[call] !== "over" && !underWay(call);

/**
 * Code: `passCalls`: the lead steps, or a run of it starts or ends. Its calls
 * are over then, or cut off with no result.
 */
export const leadGoesOn = (what: "steps" | "runs") => {
  if (event !== "idle" || onHost("a") || onHost("b")) return;
  if (what === "steps" && (underWay("a") || underWay("b"))) return;
  const old = what === "runs" && !inbox;
  const closed = calls.a !== "unknown" || calls.b !== "unknown";
  if (looked && due === "nothing" && !closed && lease.a < 0 && lease.b < 0) return;
  if (underWay("a")) hook.a = "over";
  if (underWay("b")) hook.b = "over";
  if (calls.a === "open") rebase("a", CUT + emitted);
  if (calls.b === "open") rebase("b", CUT + emitted);
  if (calls.a === "open" || old) calls.a = "unknown";
  if (calls.b === "open" || old) calls.b = "unknown";
  tidy();
  eventOf = "lead";
  // A mere step makes no look that failed again.
  if (what === "steps" && due !== "nothing" && looked) return;
  goOn("start");
};

/** Code: `findUnheard`, then `settleDue`. */
export const firstLook = (how: Answer) => {
  if (event !== "first look" || !comes(how, asked.event)) return;
  const at = answer(asked.event, how);
  looked = true;
  const said = runsBy(at);
  const starts = said === "busy" && row === "stopped";
  const finds = row === "running" || lease.a >= 0 || lease.b >= 0;
  if (
    FIRST_LOOK === "at each row" &&
    how !== "none" &&
    finds &&
    due === "nothing" &&
    said !== "unsaid"
  )
    if (starts || said !== "busy") due = starts ? "a start" : "a look";
  goOn("first look");
};

/** Code: `messageAccepted` waits while an event looks at the child. An answer of now needs no other. */
const makesOld = () => {
  if (hook.a === "result asked" && asked.a !== emitted) hook.a = "result old";
  if (hook.b === "result asked" && asked.b !== 0 && asked.b !== emitted) hook.b = "result old";
};

/** Code: `syncRow`, by `settleDue` or for the event itself. */
export const settleEvent = (how: Answer) => {
  if (event !== "due" && event !== "syncs") return;
  if (!comes(how, asked.event)) return;
  const at = answer(asked.event, how);
  const heardOf = event === "due" ? due === "a start" : eventOf === "start";
  const starts = !heardOf ? 0 : event === "due" ? 2 * busy(at) - 1 : heard;
  if (how !== "none") write(at, starts);
  else if (OWED === "is kept") due = heardOf ? "a start" : "a look";
  else due = "nothing";
  makesOld();
  if (how === "none" && hook.a === "syncs") hook.a = "syncs old";
  if (how === "none" && hook.b === "syncs") hook.b = "syncs old";
  goOn("due");
};

/** Code: `keeperOf` asks for the child, and `prepareDispatch` goes on unless it is held; a launch that is refused can come again. */
export const rivalLaunches = (how: Answer) => {
  if (rival === "there" || !comes(how, asked.rival) || startsAgain()) return;
  const at = answer(asked.rival, how);
  const said = how === "none" ? "unsaid" : runsBy(at);
  rivalStops();
  if (how === "none" && (runs(emitted) || inbox) && row === "stopped" && SILENT === "meets nobody")
    return;
  if (letGo && CANCELLED === "meets nobody") {
    tidy();
    return;
  }
  if (HOLDER === "nobody") rival = "there";
  else if (HOLDER === "the row says" || said === "unsaid")
    rival = row === "running" ? "no" : "there";
  else if (said === "no") {
    write(at, 0);
    rival = "there";
  } else if (said === "call") {
    // A message that no call stands for holds for a second, one that was accepted for one refusal.
    if (!followed("a") && !followed("b")) return;
    if (calls.a === "closed" && lease.a >= 0) calls.a = "unknown";
    if (calls.b === "closed" && lease.b >= 0) calls.b = "unknown";
  }
  tidy();
};

/** Code: `keeperOf` finds the worktree free again. */
export const rivalEnds = () => {
  if (!late()) return;
  if (rival === "there" && !runs(emitted)) rival = "no";
};

/** A plugin that reloaded does not know that the call of this message can still give it to the host. */
const unheardOf = (call: Call) => calls[call] === "unknown" && hook[call] === "let through";
/** Code: `isAwaited` no longer counts a message that is older than a second. */
export const secondPasses = (call: Call) => {
  if (lease[call] < 0 || aged[call] !== "no") return;
  if ((inbox || unheardOf(call)) && STARTS === "within a second") return;
  // While its call is known only a wait before the host has it matters; the searches with one message have it.
  if (calls[call] !== "unknown" && (hook[call] !== "let through" || !late())) return;
  aged[call] = rival === "asks" ? "since asked" : "yes";
  kept[call] = late() && (event === "due" || event === "syncs");
};

/** Code: `heldByHost` and `heldWorktree` tell the lead to cancel the worker; its messages go with it, by `changeRows`. */
export const cancel = () => {
  if (cancelled || startsAgain() || !(may("a cancel") || dead)) return;
  if (row === "stopped" && !runs(emitted)) return;
  rowChanges();
  stop();
  drop("a");
  drop("b");
  cancelled = runs(emitted);
  if (due === "a start") due = "a look";
  if (event === "syncs" && eventOf === "start") eventOf = "end";
  letGo = true;
  tidy();
};

const starting = () => {
  reloads += 1;
  heard = emitted;
  calls = { a: "unknown", b: "unknown" };
  due = "nothing";
  looked = false;
};
/** The service starts a dead run again before anybody does anything about it. */
const startsAgain = () => dead && MISHAP === "a server killed in a run, which goes on";
const waitsOnHost = () => onHost("a") || onHost("b") || event !== "idle" || rival === "asks";

/** Code: `createV2Lifecycle` starts over; the results of calls that came meanwhile are unheard too. */
export const reload = (unheard: boolean) => {
  if (reloads > 0 || waitsOnHost() || !may("a reload")) return;
  const old = (call: Call) => underWay(call) && aged[call] === "yes";
  if ((old("a") || old("b")) && STARTS === "within a second") return;
  if (unheard && hook.a === "accepted") hook.a = "over";
  if (unheard && hook.b === "accepted") hook.b = "over";
  starting();
};

/** Code: `createV2Lifecycle` in a new server: the calls and runs of the old one died with it. */
export const kill = () => {
  if (reloads > 0 || waitsOnHost() || emitted === 0) return;
  const early =
    MISHAP === "a server killed in a run, which goes on" ? MISHAP : "a server killed in a run";
  const when = hook.a === "no" ? early : "a server killed in a run, after a message";
  if (!may(runs(emitted) ? when : "a server killed between runs")) return;
  dead = runs(emitted);
  inbox = false;
  if (hook.a !== "no") hook.a = "over";
  if (hook.b !== "no") hook.b = "over";
  rival = "no";
  letGo = false;
  starting();
};

/** Two busy children never share the worktree. */
export const oneRunner = () => rival !== "there" || !runs(emitted) || dead;

const over = (call: Call) => hook[call] === "no" || hook[call] === "over";
const handled = () => heard === emitted && event === "idle" && !inbox && over("a") && over("b");
/** The worktree is free once the child is idle, no call for it is open and all is handled. */
export const endedIsFree = () => {
  if (!handled() || (runs(emitted) && !(dead && cancelled))) return true;
  const said = runsBy(emitted);
  if (said === "no") return true;
  // A message that was accepted and starts no run holds for one refusal.
  return said === "call" && calls.a !== "open" && calls.b !== "open";
};

/**
 * The row follows the host once the child's events and one look are handled. It
 * says nothing while another look is due, a rival is there, a dead run is shown
 * or a message still has its lease; of a cancelled run, that the row is stopped.
 */
export const rowFollowsHost = () => {
  if (!handled() || !looked || due !== "nothing" || rival === "there") return true;
  if (cancelled) return row === "stopped";
  if (dead || lease.a >= 0 || lease.b >= 0) return true;
  return (row === "running") === runs(emitted);
};
