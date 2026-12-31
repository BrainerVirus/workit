// What a return owes the person (docs/specs/catch-up.md, "When it shows"): it stays owed until it
// was on the screen, so no question is lost to a slow ledger, and none of it shows twice.
import { afterAll, afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs, {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { readAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import {
  noteAsked,
  overviewOnReturn,
  overviewOwed,
  settleAsked,
} from "@/packages/workit-core/src/hooks/catch-up-show";
import { holdReturn, recordPersonSeen } from "@/packages/workit-core/src/hooks/person-seen";
import { sessionMarkerFile } from "@/packages/workit-core/src/hooks/session-marker";
import { tempRoot } from "./hook-fixtures";
import {
  HOSTS,
  MINUTE,
  ask,
  askedIn,
  clockAt,
  input,
  leaves,
  merged,
  repo,
  roots,
  seen,
  types,
  wasHere,
  work,
} from "./catch-up-fixture";

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});
const saved = { ...process.env };
let home: ConfigHome;
let uptime: { mockRestore: () => void };
const stateDir = () => process.env.WORKIT_STATE_DIR!;
beforeEach(() => {
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  home = useConfigHome("workit-owed-home-");
  process.env.WORKIT_STATE_DIR = mkdtempSync(path.join(os.tmpdir(), "workit-owed-state-"));
  roots.push(stateDir());
  // The clock stands, so only `slowly` reaches the time limit.
  clockAt(12);
  uptime = spyOn(os, "uptime").mockReturnValue(30 * 86_400);
});
afterEach(() => {
  uptime.mockRestore();
  setSystemTime();
  home.restore();
  for (const key of ["CLAUDE_CODE_ENTRYPOINT", "WORKIT_STATE_DIR"])
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
});

/** Runs `run` while each read of a ledger takes `ms`; how many there were. */
const slowly = <T>(ms: number, run: () => T): { value: T; reads: number } => {
  const { openSync } = fs;
  let reads = 0;
  const opened = spyOn(fs, "openSync").mockImplementation((...args) => {
    if (String(args[0]).endsWith("ledger.jsonl") && args[1] === "r") {
      reads += 1;
      setSystemTime(new Date(Date.now() + ms));
    }
    return openSync(...args);
  });
  try {
    const value = run();
    return { value, reads };
  } finally {
    opened.mockRestore();
  }
};
const later = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * MINUTE));

const NEWS = [seen(300), merged(50), ask(50, "Pick a color")];
const OLD = [ask(340, "Pick a color"), seen(300)];
const GONE = { ...ask(350, "Approve the release text?"), item: "f1b2c3d4e5f6" };
const OWN = "Needs you (1)  1. Pick a color";

test("Given a question from before the absence and nothing new, When the person comes back first to the session that asked, Then it shows its own as it does when another one was first, once", () => {
  for (const [name, rows, shown] of [
    ["open", OLD, OWN],
    ["probably read", [seen(300), ask(295, "Pick a color")], OWN],
    [
      "left out",
      [GONE, leaves(320, GONE.item), seen(300)],
      "Left out of the newest list (1): Approve the release text?",
    ],
  ] as const)
    for (const isFirst of [true, false]) {
      const cwd = repo(rows);
      askedIn(cwd, "s-a");
      if (!isFirst) types(repo([seen(300)]), "s-b");
      expect(types(cwd).screen, `${name} ${isFirst}`).toBe(shown);
      expect(types(cwd).screen, name).toBeUndefined();
    }
});

test("Given a newer list that left a question out during the absence, and nothing else new, Then that is news, in the session of it and in another one", () => {
  for (const session of ["s-a", "s-b"]) {
    const cwd = repo([GONE, seen(300), leaves(50, GONE.item)]);
    expect(types(cwd, session).screen, session).toBe(
      "You were away 5 h.\nLeft out of the newest list (1): Approve the release text?",
    );
  }
});

test("Given a ledger that takes 0.9 s to read, Then the first message still shows it; one that takes 1.1 s shows it at the next message, once", () => {
  expect(slowly(900, () => types(repo(NEWS))).value.screen).toStartWith(OWN);
  const cwd = repo(NEWS);
  expect(slowly(1_100, () => types(cwd)).value.screen).toBeUndefined();
  expect(types(cwd).screen).toStartWith(OWN);
  expect(slowly(0, () => types(cwd))).toMatchObject({ value: { screen: undefined }, reads: 0 });
});

for (const [time, hours, minutes] of [
  ["noon", 12, 0],
  ["23:40, so over midnight", 23, 40],
] as const)
  test(`Given a first message at ${time} that was too slow, When the next one comes 45 minutes later in another session, Then it tells of the same absence, and the first session tells nothing twice`, () => {
    clockAt(hours, minutes);
    const cwd = repo(NEWS);
    slowly(1_100, () => types(cwd));
    later(45);
    const { screen } = types(cwd, "s-b");
    expect(screen).toContain("the last day counts");
    expect(screen).toContain("You were away 5 h.");
    expect(types(cwd, "s-b").screen).toBeUndefined();
  });

test("Given a session of another repository whose own questions were too slow, Then its next message shows them", () => {
  const cwd = repo(OLD);
  askedIn(cwd, "s-a");
  types(repo([seen(300)]), "s-b");
  expect(slowly(1_100, () => types(cwd)).value.screen).toBeUndefined();
  expect(types(cwd).screen).toBe(OWN);
  expect(types(cwd).screen).toBeUndefined();
});

const FAILED = "The catch-up could not be shown: workit catch-up shows it.";

test("Given a ledger that is always too slow, Then three messages try, the third says once that it could not be shown, and later ones do not read it for this", () => {
  // No question: the note for the agent reads the ledger for one.
  const cwd = repo([seen(300), merged(50)]);
  const tries = Array.from({ length: 5 }, () => slowly(1_100, () => types(cwd)));
  expect(tries.map(({ value }) => value.screen)).toEqual([
    undefined,
    undefined,
    FAILED,
    undefined,
    undefined,
  ]);
  expect(tries.map(({ reads }) => reads > 0)).toEqual([true, true, true, false, false]);
  expect(types(cwd).screen).toBeUndefined();
});

test("Given two sessions whose own questions are always too slow, Then the person hears it once for the absence", () => {
  const [one, two] = [repo(OLD), repo(OLD)];
  for (const cwd of [one, two]) askedIn(cwd, "s-a");
  types(repo([seen(300)]), "s-b");
  const screens = [one, one, one, two, two, two].map(
    (cwd) => slowly(1_100, () => types(cwd)).value.screen,
  );
  expect(screens.filter(Boolean)).toEqual([FAILED]);
  expect(types(two).screen).toBeUndefined();
});

test("Given a session that tried the return once in vain before another one told it, Then its own questions get two more tries, not three", () => {
  const cwd = repo(NEWS);
  askedIn(cwd, "s-a");
  slowly(1_100, () => types(cwd));
  expect(types(cwd, "s-b").screen).toContain("the last day counts");
  expect(slowly(1_100, () => types(cwd)).value.screen).toBeUndefined();
  expect(slowly(1_100, () => types(cwd)).value.screen).toBe(FAILED);
  expect(types(cwd).screen).toBeUndefined();
});

test("Given two windows in which the person types at the same moment, Then one of them finds that they were away and shows it", () => {
  const cwd = repo(NEWS);
  const { writeFileSync: write } = fs;
  let other: string | undefined;
  let isFirst = true;
  // The second one does all of its work right after the first one's first stamp.
  const wrote = spyOn(fs, "writeFileSync").mockImplementation((...args) => {
    write(...args);
    if (!isFirst || String(args[0]) !== path.join(stateDir(), "person.seen")) return;
    isFirst = false;
    other = types(cwd, "s-b").screen;
  });
  let first: string | undefined;
  try {
    first = types(cwd).screen;
  } finally {
    wrote.mockRestore();
  }
  expect(isFirst).toBe(false);
  expect([first, other].filter((screen) => screen?.includes("Pick a color"))).toHaveLength(1);
});

test("Given two windows that both read the old stamps, When one is too slow before the other goes on, Then it is one absence: without news its length alone does not show", () => {
  const cwd = repo([seen(300)]);
  const { writeFileSync: write } = fs;
  let isFirst = true;
  const wrote = spyOn(fs, "writeFileSync").mockImplementation((...args) => {
    write(...args);
    if (!isFirst || String(args[0]) !== path.join(stateDir(), "person.seen")) return;
    isFirst = false;
    // It read the old stamps too.
    wasHere(cwd, 300);
    slowly(1_100, () => types(cwd, "s-b"));
  });
  try {
    expect(types(cwd).screen).toBeUndefined();
  } finally {
    wrote.mockRestore();
  }
  expect(isFirst).toBe(false);
});

test("Given a clock that went back five hours and a return that is still owed, When a second long absence ends, Then its length counts from the return", () => {
  const cwd = repo([seen(0)]);
  later(-300);
  slowly(1_100, () => types(cwd));
  later(300);
  expect(types(cwd).screen).toBe("You were away 5 h.");
});

const announced = (ago: number) =>
  writeFileSync(
    path.join(stateDir(), "away.json"),
    JSON.stringify({ since: new Date(Date.now() - ago * MINUTE).toISOString(), until: null }),
  );

test("Given an announced absence whose end was too slow to tell, Then the next message tells of it from when they said so", () => {
  const cwd = repo([seen(300), seen(100)]);
  announced(200);
  slowly(1_100, () => types(cwd));
  expect(types(cwd).screen).toBe("You were away 3 h 20 min.");
  expect(types(cwd).screen).toBeUndefined();
});

test("Given a return that is still owed, When a second long absence ends, Then one text covers both from the first beginning, once, also after a message where Workit keeps nothing", () => {
  for (const isElsewhere of [false, true]) {
    const cwd = repo([seen(300), merged(50), ask(-200, "Pick a color")]);
    slowly(1_100, () => types(cwd));
    later(300);
    if (isElsewhere) {
      const other = tempRoot("workit-owed-other-");
      roots.push(other);
      types(other);
    }
    const { screen } = types(cwd);
    expect(screen).toStartWith(OWN);
    expect(screen).toContain("the last day counts");
    expect(screen).toContain("10 h");
    for (const session of ["s-a", "s-b"]) expect(types(cwd, session).screen).toBeUndefined();
  }
});

test("Given a return that is still owed, When an announced absence ends, or the owed one was announced, Then it tells from the first beginning", () => {
  const cwd = repo([seen(300), merged(50)]);
  slowly(1_100, () => types(cwd));
  later(60);
  announced(50);
  expect(types(cwd).screen).toBe("You were away 6 h. 1 thing is new.\nDone  the last day counts");

  clockAt(23, 40);
  const first = repo([seen(300), seen(100)]);
  announced(200);
  slowly(1_100, () => types(first));
  later(45);
  expect(types(first).screen).toBe("You were away 3 h 20 min.");
  expect(types(first).screen).toBeUndefined();

  clockAt(12);
  const long = repo([seen(300), seen(100)]);
  announced(200);
  slowly(1_100, () => types(long));
  later(300);
  expect(types(long).screen).toBe("You were away 8 h 20 min.");
});

test("Given a ledger that is always too slow, When a new absence ends between the tries, Then the third try is still the last, and a later absence is owed anew", () => {
  for (const minutes of [45, 300]) {
    clockAt(23, 40);
    const cwd = repo([seen(300), merged(50)]);
    const tries = Array.from({ length: 4 }, (_, at) => {
      if (at === 1) later(minutes);
      return slowly(1_100, () => types(cwd)).value.screen;
    });
    expect(tries, `${minutes}`).toEqual([undefined, undefined, FAILED, undefined]);
    later(300);
    expect(slowly(1_100, () => types(cwd)).value.screen).toBeUndefined();
    later(1);
    expect(slowly(1_100, () => types(cwd)).value.screen).toBeUndefined();
    expect(slowly(1_100, () => types(cwd)).value.screen).toBe(FAILED);
  }
});

test("Given a command for the catch-up that waits, When a short break over midnight or a long absence ends, Then no short one comes beside it, and it is owed again when the command fails", () => {
  for (const minutes of [45, 300]) {
    clockAt(23, 40);
    const cwd = repo(NEWS);
    slowly(1_100, () => types(cwd));
    const release = holdReturn();
    later(minutes);
    expect(types(cwd, "s-b").screen, `${minutes}`).toBeUndefined();
    release();
    expect(types(cwd, "s-b").screen).toContain("the last day counts");
  }
});

test("Given only work and commits during the absence, Then nothing shows; after an announced one the length alone does", () => {
  const rows = [seen(300), ...work(300, 0)];
  expect(types(repo(rows)).screen).toBeUndefined();
  // They left again after that.
  later(301);
  announced(300);
  expect(types(repo(rows)).screen).toBe("You were away 5 h.");
});

test("Given work of this session with nothing to tell and a merge of another one, Then the repository's news show", () => {
  const cwd = repo([seen(300), ...work(300, 0), merged(50, "s-b")]);
  expect(types(cwd).screen).toBe("You were away 5 h. 1 thing is new.\nDone  the last day counts");
});

/** A Codex transcript as 0.180 writes it, up to the prompt hook of its last turn. */
const transcript = (...triggers: string[]): string => {
  const file = path.join(tempRoot("workit-owed-codex-"), "rollout.jsonl");
  roots.push(path.dirname(file));
  mkdirSync(path.dirname(file), { recursive: true });
  const line = (type: string, payload: object) =>
    appendFileSync(
      file,
      `${JSON.stringify({ timestamp: "2026-05-04T10:00:00Z", type, payload })}\n`,
    );
  line("session_meta", { originator: "codex_exec", source: "exec" });
  for (const turn_trigger of triggers) {
    line("event_msg", { type: "task_started", turn_attribution: { turn_trigger } });
    line("response_item", { type: "message", text: 'a word on "task_started" and "exec"' });
    line("world_state", { full: "x".repeat(60_000) });
  }
  return file;
};

test("Given `codex exec`, also in a session that the person began, Then its prompt is not theirs, and they still get it after, also in a session that exec began", () => {
  const codex = HOSTS[1];
  const cwd = repo(NEWS);
  const by = (...triggers: string[]) =>
    types(cwd, "s-a", { transcript_path: transcript(...triggers) }, codex).screen;
  expect(by("exec")).toBeUndefined();
  expect(by("user", "exec")).toBeUndefined();
  expect(by("exec", "user")).toStartWith(OWN);
  // Nobody can tell without one: a person, as before.
  for (const transcript_path of [null, "/not/there.jsonl"])
    expect(types(repo(NEWS), "s-a", { transcript_path }, codex).screen).toStartWith(OWN);
});

/** The person comes back to the window of OpenCode Desktop and has written nothing yet. */
const looks = (cwd: string) =>
  overviewOnReturn(
    input(cwd),
    recordPersonSeen(input(cwd), "!", { isAnswer: false, isLook: true }),
  );
const writes = (cwd: string) => overviewOnReturn(input(cwd), recordPersonSeen(input(cwd), "go on"));
const rowsOf = (cwd: string, type: string) =>
  readFileSync(path.join(cwd, ".git/workit/ledger/ledger.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.includes(`"${type}"`));

test("Given a look at the window, Then one after three hours changes nothing, and one after five shows the catch-up, answers nothing and leaves none for the first message", () => {
  const short = repo([seen(180), merged(50), ask(50, "Pick a color")]);
  expect(looks(short)).toBeNull();
  expect(rowsOf(short, "person.seen")).toHaveLength(1);
  // It was no sign of life either: an hour later they are away for four hours.
  later(60);
  expect(writes(short)?.text).toStartWith(OWN);

  setSystemTime();
  clockAt(12);
  const long = repo(NEWS);
  expect(looks(long)?.text).toStartWith(OWN);
  expect(JSON.parse(rowsOf(long, "person.seen").at(-1)!)).toMatchObject({ answers: false });
  expect(looks(long)).toBeNull();
  later(1);
  expect(slowly(0, () => writes(long))).toEqual({ value: null, reads: 0 });
});

test("Given an announced absence, When they look at the window, Then the catch-up shows once, the absence goes on, and the message that ends it brings no second one", () => {
  const cwd = repo([seen(65), merged(50), ask(50, "Pick a color")]);
  setAway(process.env, null);
  const since = readAway()!.since;
  later(20);
  expect(looks(cwd)).toBeNull();
  later(40);
  expect(looks(cwd)?.text).toStartWith(OWN);
  expect(looks(cwd)).toBeNull();
  expect(readAway()?.since).toBe(since);
  expect(rowsOf(cwd, "away.ended")).toEqual([]);
  later(5);
  expect(writes(cwd)).toBeNull();
  expect(readAway()).toBeNull();
  expect(rowsOf(cwd, "away.ended")).toHaveLength(1);
});

test("Given a look whose card did not arrive, Then the first message has it, also after an announced absence", () => {
  for (const isAnnounced of [false, true]) {
    const cwd = repo(isAnnounced ? [seen(5), ask(4, "Pick a color")] : NEWS);
    if (isAnnounced) setAway(process.env, null);
    if (isAnnounced) later(60);
    const at = recordPersonSeen(input(cwd), "!", { isAnswer: false, isLook: true });
    overviewOwed(input(cwd), at)!.take()!();
    later(1);
    expect(writes(cwd)?.text, String(isAnnounced)).toStartWith(OWN);
  }
});

test("Given a look that had its catch-up, and hours without a word after it, Then the next one is a new absence", () => {
  const cwd = repo(NEWS);
  expect(looks(cwd)).not.toBeNull();
  later(299);
  appendFileSync(
    path.join(cwd, ".git/workit/ledger/ledger.jsonl"),
    `${JSON.stringify({ v: 1, id: "late", at: new Date(Date.now() - 60 * MINUTE).toISOString(), actor: { host: "opencode", session: "s-a", agentId: null }, branch: null, head: null, observer: "workit_cli", type: "pr.merged", pr: 8, title: "fix: the tide" })}\n`,
  );
  expect(looks(cwd)?.text).toStartWith(OWN);
});

test("Given a look in a folder where Workit keeps nothing, or at a helper's session, Then the person is not here for the others", () => {
  const cwd = repo(NEWS);
  const other = tempRoot("workit-look-");
  roots.push(other);
  expect(looks(other)).toBeNull();
  const helper = { ...input(cwd), session: { ...input(cwd).session, agentId: "s-a" } };
  expect(recordPersonSeen(helper, "!", { isAnswer: false, isLook: true })).toBeNull();
  expect(looks(cwd)?.text).toStartWith(OWN);
});

test("Given a machine that never saw the person, Then a look leaves it to their first message", () => {
  const cwd = repo(NEWS);
  rmSync(path.join(stateDir(), "person.seen"));
  rmSync(path.join(cwd, ".git/workit/hooks/person.seen"));
  expect(looks(cwd)).toBeNull();
  expect(writes(cwd)?.text).toStartWith(OWN);
});

/** Another machine, whose clock shows this hour. */
const startAt = (hours: number) => {
  for (const file of fs.readdirSync(stateDir()))
    rmSync(path.join(stateDir(), file), { recursive: true });
  setSystemTime();
  clockAt(hours);
};
// The orders around a look at the window (docs/specs/catch-up.md, "At the window"). Session `a` asks
// "Pick a color" ten minutes after the person left; `b` asks nothing. A number is minutes that pass.
// `all`: the catch-up of the absence; `own`: only what that session asks; null: nothing.
type Shows = { all: string } | { own: string } | null;
type Step =
  | number
  | ["look" | "write", "a" | "b", Shows]
  /** That session asks "Which font?" now. */
  | ["ask", "a" | "b"]
  /** `a` asked "Which font?" and its newest list left that out. */
  | "left out"
  /** A look at `a` whose card no window took yet, and the moment it is given up. */
  | "offer"
  | "lose"
  | ["command", "a" | "b"];
const COLOR = "Pick a color";
const FONT = "Which font?";
const ELSEWHERE = "1 waits in another session";
const ORDERS: [name: string, isAnnounced: boolean, ...Step[]][] = [
  // An announced absence: the look is at minute 40.
  [
    "look here, nothing new, write here",
    true,
    30,
    ["look", "a", { all: COLOR }],
    5,
    ["write", "a", null],
  ],
  [
    "a question just after the look, write here soon",
    true,
    30,
    ["look", "a", { all: COLOR }],
    5,
    ["ask", "a"],
    5,
    ["write", "a", { own: FONT }],
    1,
    ["write", "a", null],
  ],
  [
    "a question long after the look, write here soon",
    true,
    30,
    ["look", "a", { all: COLOR }],
    12,
    ["ask", "a"],
    8,
    ["write", "a", { all: FONT }],
    1,
    ["write", "a", null],
  ],
  [
    "a question just after the look, write here late",
    true,
    30,
    ["look", "a", { all: COLOR }],
    5,
    ["ask", "a"],
    30,
    ["write", "a", { all: FONT }],
    1,
    ["write", "a", null],
  ],
  [
    "a question just after the look, look here soon and late",
    true,
    30,
    ["look", "a", { all: COLOR }],
    5,
    ["ask", "a"],
    15,
    ["look", "a", null],
    15,
    ["look", "a", { all: FONT }],
    5,
    ["write", "a", null],
  ],
  [
    "a question just after the look, write elsewhere, then here",
    true,
    30,
    ["look", "a", { all: COLOR }],
    5,
    ["ask", "a"],
    5,
    ["write", "b", null],
    1,
    ["write", "a", { own: FONT }],
    1,
    ["write", "a", null],
  ],
  [
    "look elsewhere, write here soon",
    true,
    30,
    ["look", "b", { all: ELSEWHERE }],
    5,
    ["write", "a", { own: COLOR }],
    1,
    ["write", "a", null],
  ],
  [
    "look elsewhere, write here late",
    true,
    30,
    ["look", "b", { all: ELSEWHERE }],
    35,
    ["write", "a", { all: COLOR }],
    1,
    ["write", "a", null],
  ],
  [
    "look elsewhere, write there, then here",
    true,
    30,
    ["look", "b", { all: ELSEWHERE }],
    5,
    ["write", "b", null],
    1,
    ["write", "a", { own: COLOR }],
    1,
    ["write", "a", null],
  ],
  [
    "look elsewhere, look here, write here",
    true,
    30,
    ["look", "b", { all: ELSEWHERE }],
    5,
    ["look", "a", { own: COLOR }],
    5,
    ["write", "a", null],
  ],
  [
    "look elsewhere, look here, a question, write here",
    true,
    30,
    ["look", "b", { all: ELSEWHERE }],
    3,
    ["look", "a", { own: COLOR }],
    2,
    ["ask", "a"],
    5,
    ["write", "a", { own: FONT }],
    1,
    ["write", "a", null],
  ],
  [
    "a question that a list left out, asked again just after the look, write here soon",
    true,
    "left out",
    30,
    ["look", "a", { all: COLOR }],
    5,
    ["ask", "a"],
    5,
    ["write", "a", { own: `2. ${FONT}` }],
    1,
    ["write", "a", null],
  ],
  [
    "a question elsewhere just after the look, write here, then there",
    true,
    30,
    ["look", "a", { all: COLOR }],
    5,
    ["ask", "b"],
    5,
    ["write", "a", null],
    1,
    ["write", "b", { own: FONT }],
    1,
    ["write", "b", null],
  ],
  [
    "no window takes the card of the look, write here",
    true,
    30,
    "offer",
    "lose",
    1,
    ["write", "a", { all: COLOR }],
    1,
    ["write", "a", null],
  ],
  [
    "look here, then the command here",
    true,
    30,
    ["look", "a", { all: COLOR }],
    5,
    ["command", "a"],
    1,
    ["write", "a", null],
  ],
  // Told twice: the message that ends the absence is a return, and each session that asks tells its own after one.
  [
    "look here, write elsewhere, then here",
    true,
    30,
    ["look", "a", { all: COLOR }],
    3,
    ["write", "b", null],
    2,
    ["write", "a", { own: COLOR }],
    1,
    ["write", "a", null],
  ],
  ["no look, write here", true, 30, ["write", "a", { all: COLOR }], 1, ["write", "a", null]],
  [
    "no look, write elsewhere, then here",
    true,
    30,
    ["write", "b", { all: ELSEWHERE }],
    1,
    ["write", "a", { own: COLOR }],
    1,
    ["write", "a", null],
  ],
  // Nobody said that they leave: the look is after five hours, and from it on they are here, as after a message.
  ["a look after three hours", false, 170, ["look", "a", null], 60, ["write", "a", { all: COLOR }]],
  [
    "look here, a question just after, write here",
    false,
    290,
    ["look", "a", { all: COLOR }],
    5,
    ["ask", "a"],
    5,
    ["write", "a", null],
    300,
    ["write", "a", { own: FONT }],
  ],
  [
    "look elsewhere, write here",
    false,
    290,
    ["look", "b", { all: ELSEWHERE }],
    5,
    ["write", "a", { own: COLOR }],
    1,
    ["write", "a", null],
  ],
  [
    "look here, write elsewhere, then here",
    false,
    290,
    ["look", "a", { all: COLOR }],
    3,
    ["write", "b", null],
    2,
    ["write", "a", null],
  ],
  // A card on its way to a window, and the command.
  [
    "no window takes the card",
    false,
    290,
    "offer",
    "lose",
    1,
    ["write", "a", { all: COLOR }],
    1,
    ["write", "a", null],
  ],
  [
    "the command here before a window takes the card",
    false,
    290,
    "offer",
    0.1,
    ["command", "a"],
    "lose",
    1,
    ["write", "a", null],
  ],
  [
    "the command elsewhere before a window takes the card",
    false,
    290,
    "offer",
    0.1,
    ["command", "b"],
    "lose",
    1,
    ["write", "a", { all: COLOR }],
    1,
    ["write", "a", null],
  ],
  [
    "the command elsewhere after a window took the card",
    false,
    290,
    ["look", "a", { all: COLOR }],
    1,
    ["command", "b"],
    1,
    ["write", "a", null],
  ],
  // The command ends the absence there and tells all of it, so here only its own is left.
  [
    "an announced absence, the command elsewhere before a window takes the card",
    true,
    30,
    "offer",
    0.1,
    ["command", "b"],
    "lose",
    1,
    ["write", "a", { own: COLOR }],
    1,
    ["write", "a", null],
  ],
];

test.each(ORDERS)(
  "Given %s (announced: %p), Then no question is lost and none comes twice",
  (_, isAnnounced, ...steps) => {
    startAt(9);
    const cwd = repo([seen(1)]);
    if (isAnnounced) setAway(process.env, null);
    const at = (session: string) => ({
      ...input(cwd),
      session: { ...input(cwd).session, id: `s-${session}` },
    });
    const asks = (item: string, text: string, session = "a") => {
      appendFileSync(
        path.join(cwd, ".git/workit/ledger/ledger.jsonl"),
        `${JSON.stringify({ v: 1, id: item, at: new Date().toISOString(), actor: { host: "opencode", session: `s-${session}`, agentId: null }, branch: null, head: null, observer: "workit_cli", type: "needs.asked", item, text, via: "list" })}\n`,
      );
      // What the stop hook leaves once a session asked something.
      writeFileSync(
        `${sessionMarkerFile(at(session), `s-${session}`, path.join(cwd, ".git", "workit"))}.asks`,
        '{"due":true}',
      );
    };
    const looked = (session: string) =>
      recordPersonSeen(at(session), "!", { isAnswer: false, isLook: true });
    later(10);
    asks("a1a2a3a4a5a6", COLOR);
    let lose = (): unknown => null;
    const seenSoFar: string[] = [];
    for (const step of steps) {
      if (typeof step === "number") later(step);
      else if (step === "left out") {
        asks("b1b2b3b4b5b6", FONT);
        appendFileSync(
          path.join(cwd, ".git/workit/ledger/ledger.jsonl"),
          `${JSON.stringify({ v: 1, id: "left", at: new Date().toISOString(), actor: { host: "opencode", session: "s-a", agentId: null }, branch: null, head: null, observer: "workit_cli", type: "needs.settled", item: "b1b2b3b4b5b6", how: "left", keeps: true })}\n`,
        );
      } else if (step[0] === "ask") asks("b1b2b3b4b5b6", FONT, step[1]);
      else if (step === "offer") lose = overviewOwed(at("a"), looked("a"))!.take()!;
      else if (step === "lose") lose();
      else if (step[0] === "command") {
        noteAsked(at(step[1]))();
        settleAsked(at(step[1]));
      } else {
        const [how, session, shows] = step;
        const text = overviewOnReturn(
          at(session),
          how === "look" ? looked(session) : recordPersonSeen(at(session), "go on"),
        )?.text;
        const kind = text === undefined ? null : /away/i.test(text) ? "all" : "own";
        const where = `${seenSoFar.join(", ")} -> ${how} ${session}`;
        expect(kind, where).toBe(shows ? Object.keys(shows)[0] : null);
        if (shows) expect(text, where).toContain(Object.values(shows)[0]);
        seenSoFar.push(`${how} ${session}`);
      }
    }
  },
);

/** Another question, asked now. */
const asksNow = (cwd: string, item: string, text: string) =>
  appendFileSync(
    path.join(cwd, ".git/workit/ledger/ledger.jsonl"),
    `${JSON.stringify({ v: 1, id: item, at: new Date().toISOString(), actor: { host: "opencode", session: "s-a", agentId: null }, branch: null, head: null, observer: "workit_cli", type: "needs.asked", item, text, via: "list" })}\n`,
  );

test("Given a look that showed the catch-up, When a new question comes and they are back hours later, at the window or with a message, Then it is told, once", () => {
  for (const isAnnounced of [true, false])
    for (const comes of [looks, writes]) {
      startAt(9);
      const name = `${isAnnounced ? "announced" : "not"} ${comes.name}`;
      const cwd = repo(isAnnounced ? [seen(5), ask(4, "Pick a color")] : NEWS);
      if (isAnnounced) setAway(process.env, null);
      later(40);
      expect(looks(cwd)?.text, name).toStartWith("Needs you (1)");
      later(60);
      asksNow(cwd, "b1b2b3b4b5b6", "Which font?");
      // Three hours after they left; without a word of it only four hours count.
      later(isAnnounced ? 80 : 200);
      const { text = "" } = comes(cwd) ?? {};
      expect(text, name).toContain("Which font?");
      // It counts from the look, when they were told last.
      expect(text, name).toContain(isAnnounced ? "2 h 20 min" : "4 h 20 min");
      expect(looks(cwd), name).toBeNull();
      later(1);
      expect(writes(cwd), name).toBeNull();
      expect(readAway(), name).toBeNull();
    }
});
