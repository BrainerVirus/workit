// Who is at work, against a plain model, over random histories: what runs must
// show, and what was stopped or is done and has nobody else there must not
// (docs/specs/catch-up.md). WORKIT_FUZZ_SEEDS runs more of them.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { handsOn } from "@/packages/workit-core/src/catch-up-helpers";
import {
  activityFile,
  besideOf,
  MAYBE,
  PLACED,
  WHOLE,
} from "@/packages/workit-core/src/core/procs-stamp";
import { processStartOf } from "@/packages/workit-core/src/core/store-lock";
import type { StoredRow } from "@/packages/workit-core/src/ledger";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

// Thousands of histories, each with files of its own: over 5 s on a busy machine.
setDefaultTimeout(spawnHeavyTimeout());

const SEEDS = Number(process.env.WORKIT_FUZZ_SEEDS ?? 2000);
const states: string[] = [];
/** A state of its own: what one history leaves is nothing to the next. */
const newState = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-hands-"));
  states.push(dir);
  return { WORKIT_STATE_DIR: dir };
};
afterAll(() => {
  for (const dir of states) rmSync(dir, { recursive: true, force: true });
});
/** An end as this version writes it. */
const DONE = `idle - ${WHOLE}`;
const LEAD = "ses_lead";
const LEADS = [LEAD, "ses_lead_2"] as const;
const BRANCHES = ["fix/a", "fix/b"];
const BEGAN = 1_800_000_000_000;
/** No system has a process with this id. */
const GONE = 2 ** 31 - 2;
const ALIVE = `${process.pid} ${processStartOf(process.pid) ?? "-"}`;

const HOUR = 60 * 60_000;
/**
 * The rule before a finished helper left: the same stamps with no word that an
 * end is the whole, as 4.3.0 wrote them, and nothing beside a helper.
 */
const asBefore = (env: { WORKIT_STATE_DIR: string }, leads: readonly string[] = [LEAD]) => {
  const old = newState();
  for (const lead of leads) {
    const from = path.dirname(activityFile(env, lead, "x"));
    const to = path.dirname(activityFile(old, lead, "x"));
    try {
      cpSync(from, to, { recursive: true });
    } catch {
      continue;
    }
    for (const name of readdirSync(to)) {
      const file = path.join(to, name);
      if (name.includes("+")) rmSync(file);
      else writeFileSync(file, readFileSync(file, "utf8").replace(DONE, "idle - -"));
    }
  }
  return old;
};

/** What the catch-up takes for still at work after the last step. */
const QUIET_MS = HOUR / 2;

/** Numbers from 0 to 1, the same ones for the same seed. */
const seededRandom = (seed: number) => {
  let state = seed;
  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

type Model = {
  lead: string;
  id: string;
  /** The branch of its WORKTREE line. */
  home: string | null;
  /** `silent`: stopped, and no hook told of it. */
  state: "new" | "works" | "stopped" | "killed" | "done" | "silent";
  /** When it last was on each branch. */
  touched: Map<string, number>;
  last: string | null;
  /** Whether its host's word of it can be read. */
  hasSign: boolean;
  signAt: number;
  /** It committed right after its stop: only its host's word tells that from work. */
  hasTail: boolean;
  /** Its host told that it is at work: a row, or a readable sign. */
  isTold: boolean;
  /** Its newest step or end. */
  at: number;
  /** Its commands, or helpers, that go on while it is idle itself; each says when it was stamped. */
  besides: Map<string, { at: number; isAlive: boolean }>;
  /** In a second server on the same checkout, which nobody kills. */
  isElsewhere: boolean;
  /** At work, and no row says yet where: a new agent of Claude Code, or one without a WORKTREE line. */
  hidden: string | null;
  /** Its host cannot tell whether something of it goes on. */
  isMaybe: boolean;
  /** Its stamp is there and cannot be read. */
  isTorn: boolean;
  /** A row named its worktree. */
  isPlaced: boolean;
};

const history = (seed: number, env: { WORKIT_STATE_DIR: string }) => {
  const random = seededRandom(seed);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)];
  for (const lead of LEADS) {
    const stateDir = path.dirname(activityFile(env, lead, "x"));
    rmSync(stateDir, { recursive: true, force: true });
    mkdirSync(stateDir, { recursive: true });
  }
  let now = BEGAN;
  const rows: StoredRow[] = [];
  const log: string[] = [];
  const row = (type: string, branch: string | null, session: string, more = {}) =>
    rows.push({
      id: String(rows.length),
      at: new Date(now).toISOString(),
      type,
      branch,
      actor: { host: "opencode", session, agentId: null },
      ...more,
    } as unknown as StoredRow);
  const life = (type: string, helper: Model) => {
    const { lead, id, home } = helper;
    if (home) helper.isPlaced = true;
    row(type, home, lead, { helper: id, actor: { host: "opencode", session: lead, agentId: id } });
  };
  const stamp = (helper: Model, line: string) => {
    writeFileSync(activityFile(env, helper.lead, helper.id), `${line} ${now}\n`);
    helper.hasSign = true;
    helper.isTorn = false;
    helper.signAt = now;
  };
  const helpers = ["ses_1", "ses_2", "ses_3"].map((id, index): Model => ({
    // Ensure a second lead appears often while keeping single-lead histories too.
    lead: index === 0 ? LEADS[0] : pick(LEADS),
    id,
    home: random() < 0.5 ? pick(BRANCHES) : null,
    state: "new",
    touched: new Map(),
    last: null,
    hasSign: false,
    signAt: 0,
    hasTail: false,
    isTold: false,
    at: 0,
    besides: new Map(),
    isMaybe: false,
    hidden: null,
    isPlaced: false,
    isTorn: false,
    isElsewhere: random() < 0.2,
  }));
  const besideFile = ({ lead, id }: Model, work: string) =>
    activityFile(env, lead, besideOf(id, work));
  const runsBeside = ({ besides }: Model): boolean =>
    [...besides.values()].some(({ isAlive }) => isAlive);
  const beside = (helper: Model, work: string) => {
    writeFileSync(besideFile(helper, work), `busy ${ALIVE} ${now}\n`);
    helper.besides.set(work, { at: now, isAlive: true });
  };
  const leads = new Map<string, number>();
  for (const lead of LEADS) row("person.seen", null, lead);
  for (const branch of BRANCHES) row("fanout.worktree.created", branch, LEAD);

  const starts = (helper: Model) => {
    helper.hidden = null;
    // The host that stopped it tells of its next start; a new server only stamps it.
    const isTold = helper.home !== null || helper.state === "stopped";
    helper.state = "works";
    helper.hasTail = false;
    stamp(helper, `busy ${ALIVE}`);
    if (isTold) life("helper.started", helper);
    if (helper.home) {
      helper.touched.set(helper.home, now);
      helper.last ??= helper.home;
    }
    helper.isTold = true;
  };
  const step = (helper: Model) => {
    const branch = helper.home && random() < 0.8 ? helper.home : pick(BRANCHES);
    if (helper.hasSign && random() < 0.5) stamp(helper, `busy ${ALIVE}`);
    row("commit.recorded", branch, `${helper.lead}:${helper.id}`);
    helper.touched.set(branch, now);
    helper.last = branch;
    helper.isTold = true;
    helper.at = now;
  };
  const ops: Record<string, (helper: Model) => boolean> = {
    start: (helper) => {
      if (helper.state === "works") return false;
      starts(helper);
      return true;
    },
    step: (helper) => {
      if (helper.state !== "works") return false;
      step(helper);
      return true;
    },
    // In a place that another one may have used, before anybody can say where.
    quiet: (helper) => {
      if (helper.state !== "new") return false;
      helper.state = "works";
      helper.hidden = helper.home ?? pick(BRANCHES);
      stamp(helper, `busy ${ALIVE}`);
      return true;
    },
    // Its first tool call: a WORKTREE line, or none.
    placed: (helper) => {
      if (helper.state !== "works" || !helper.hidden || !helper.home) return false;
      life("helper.started", helper);
      helper.hidden = null;
      helper.isTold = true;
      helper.touched.set(helper.home, now);
      helper.last = helper.home;
      return true;
    },
    // One command, and no word from it: only the stamp of its start tells of the work.
    long: (helper) => {
      if (helper.state !== "works") return false;
      now += QUIET_MS + Math.floor(random() * 14 * HOUR);
      return true;
    },
    esc: (helper) => {
      if (helper.state !== "works" || !helper.hasSign) return false;
      helper.state = "silent";
      return true;
    },
    // The end of a turn, also in the session after a /clear, names who still works.
    turn: () => {
      for (const helper of helpers)
        if (helper.state === "silent" && helper.hasSign) {
          helper.state = "stopped";
          life("helper.stopped", helper);
          stamp(helper, DONE);
        } else if (helper.state === "works" && helper.hasSign) stamp(helper, `busy ${ALIVE}`);
      return true;
    },
    stop: (helper) => {
      if (helper.state !== "works") return false;
      helper.state = "stopped";
      life("helper.stopped", helper);
      const isMute = !helper.hasSign;
      if (!isMute) stamp(helper, DONE);
      if (random() < 0.4 && helper.last) {
        now += 1000;
        const cut = { type: "check", result: "interrupted" };
        // A commit so late is told from work only by the host's word.
        row("commit.recorded", helper.last, `${helper.lead}:${helper.id}`, isMute ? cut : {});
        helper.hasTail = !isMute;
      }
      return true;
    },
    done: (helper) => {
      if (helper.state !== "works") return false;
      helper.state = "done";
      if (random() < 0.3) row("commit.recorded", helper.last, `${helper.lead}:${helper.id}`);
      if (random() < 0.2) {
        writeFileSync(besideFile(helper, MAYBE), `${DONE} ${now}\n`);
        helper.isMaybe = true;
      }
      stamp(helper, DONE);
      helper.at = now;
      return true;
    },
    // Over before the row of its start was written.
    short: (helper) => {
      if (helper.state === "works" || !helper.home || helper.besides.size) return false;
      const began = now;
      now += 300;
      stamp(helper, DONE);
      now += 300;
      const actor = { host: "opencode", session: helper.lead, agentId: helper.id };
      row("helper.started", helper.home, helper.lead, { helper: helper.id, actor, began });
      helper.isPlaced = true;
      helper.state = "done";
      helper.touched.set(helper.home, now);
      helper.last = helper.home;
      helper.at = now;
      return true;
    },
    command: (helper) => {
      if (helper.state !== "works") return false;
      beside(helper, "sh_1");
      return true;
    },
    nested: (helper) => {
      if (helper.state !== "works") return false;
      beside(helper, "ses_9");
      return true;
    },
    ends: (helper) => {
      const [work] = helper.besides.keys();
      if (!work) return false;
      // What a command wrote as its last word, long after the helper's own run.
      if (work === "sh_1" && helper.besides.get(work)!.isAlive && helper.last) {
        row("check", helper.last, `${helper.lead}:${helper.id}`, { result: "passed" });
        helper.touched.set(helper.last, now);
        helper.hasTail ||= helper.state === "stopped";
      }
      rmSync(besideFile(helper, work));
      helper.besides.delete(work);
      if (["done", "stopped"].includes(helper.state) && helper.hasSign) stamp(helper, DONE);
      return true;
    },
    lead: () => {
      const branch = pick(BRANCHES);
      row("commit.recorded", branch, pick(LEADS));
      leads.set(branch, now);
      return true;
    },
    kill: () => {
      const hit = helpers.filter(({ isElsewhere }) => !isElsewhere);
      for (const helper of hit)
        if (helper.state === "works") {
          helper.state = "killed";
          if (helper.hasSign) stamp(helper, `busy ${GONE} 1`);
        }
      for (const helper of hit)
        for (const [work, { at }] of helper.besides) {
          writeFileSync(besideFile(helper, work), `busy ${GONE} 1 ${at}\n`);
          helper.besides.set(work, { at, isAlive: false });
        }
      return true;
    },
    // The next server goes on with some of those that were cut off, and says so.
    resume: () => {
      const cut = helpers.filter(({ state }) => state === "killed");
      for (const helper of cut) if (random() < 0.5) starts(helper);
      return cut.length > 0;
    },
    mute: (helper) => {
      if (!helper.hasSign) return false;
      if (random() < 0.5) rmSync(activityFile(env, helper.lead, helper.id));
      else {
        writeFileSync(activityFile(env, helper.lead, helper.id), "bu");
        helper.isTorn = true;
      }
      helper.hasSign = false;
      // Only a row can tell of it now: one after its last start, or a step.
      if (helper.state === "works") {
        const own = rows.findLast(
          ({ type, helper: of, actor }) =>
            of === helper.id && actor.session === helper.lead && type.startsWith("helper."),
        );
        helper.isTold = own?.type === "helper.started" || helper.at >= startOf(helper);
      }
      return true;
    },
  };
  const startsAt = new Map<string, number>();
  const startOf = ({ id }: Model): number => startsAt.get(id) ?? 0;

  for (let turn = 0; turn < 20; turn += 1) {
    now += 6000 + Math.floor(random() * 50_000);
    const name = pick([
      "start",
      "start",
      "quiet",
      "quiet",
      "placed",
      "step",
      "step",
      "step",
      "long",
      "esc",
      "turn",
      "stop",
      "stop",
      "done",
      "done",
      "short",
      "command",
      "nested",
      "ends",
      "lead",
      "kill",
      "resume",
      "mute",
    ]);
    const helper = pick(helpers);
    const at = now;
    if (!ops[name](helper)) continue;
    if (name === "start") startsAt.set(helper.id, at);
    log.push(
      `${name} ${["lead", "kill", "resume", "turn"].includes(name) ? "" : `${helper.id} (${helper.home})`}`,
    );
    const atWork = handsOn(rows, env, { now, booted: 0 });
    const isRecent = (time = 0): boolean => now - time <= QUIET_MS;
    /** Half a day after its last sign of life nobody believes a busy stamp. */
    const isBelieved = ({ signAt, touched }: Model): boolean =>
      now - Math.max(signAt, ...touched.values()) <= 12 * HOUR;
    const waits = (each: Model): boolean =>
      ["works", "silent", "done"].includes(each.state) &&
      runsBeside(each) &&
      now -
        Math.max(
          ...[...each.besides.values()].map(({ at: since }) => since),
          ...each.touched.values(),
        ) <=
        12 * HOUR;
    const isBusy = (each: Model): boolean =>
      waits(each) || (each.state === "works" && each.hasSign && isBelieved(each));
    for (const branch of BRANCHES) {
      const shows = isRecent(atWork(branch).last);
      const there = helpers.filter(({ touched }) => touched.has(branch));
      const where = `seed ${seed}, ${branch}: ${log.join(", ")}`;
      const isAtWork = there.some(
        (each) =>
          isBusy(each) ||
          (each.state === "works" && each.isTold && isRecent(each.touched.get(branch))),
      );
      if (isRecent(leads.get(branch)) || isAtWork) expect(shows, `must show: ${where}`).toBe(true);
      if (
        !isRecent(leads.get(branch)) &&
        !isRecent(BEGAN) &&
        !there.some((each) => isBelieved(each) || waits(each))
      )
        expect(shows, `must not show for ever: ${where}`).toBe(false);
      // Never less work that runs than before.
      const isThere = ({ state, hidden, hasSign, isTorn }: Model): boolean =>
        state === "works" && hidden === branch && (hasSign || isTorn);
      if (!shows && helpers.some(isThere)) {
        const old = asBefore(env, LEADS);
        const was = handsOn(rows, old, { now, booted: 0 })(branch).last;
        rmSync(states.pop()!, { recursive: true, force: true });
        expect(isRecent(was), `less than before: ${where}`).toBe(false);
      }
      const isUnsure = helpers.some((each) => {
        const runs = (each.state === "works" || each.state === "silent") && each.hasSign;
        return !each.isPlaced && (runs || each.isTorn || runsBeside(each));
      });
      const isOver = there.every(
        (each) =>
          !runsBeside(each) &&
          !(each.isMaybe && (each.state !== "stopped" || each.hasTail)) &&
          ((each.state === "stopped" && ((each.hasSign && !isUnsure) || !each.hasTail)) ||
            (each.state === "killed" && each.hasSign) ||
            (each.state === "done" && each.hasSign && !isUnsure)),
      );
      const wasThere = there.some(
        ({ state, home, last, isPlaced }) =>
          ["stopped", "killed", "done"].includes(state) && (isPlaced ? home : last) === branch,
      );
      if (!leads.has(branch) && wasThere && isOver)
        expect(shows, `must not show: ${where}`).toBe(false);
    }
  }
};

test(`Given ${SEEDS} random histories of helpers and their lead, Then what runs shows, and what was stopped or is done with nobody else there does not`, () => {
  const env = newState();
  for (let seed = 1; seed <= SEEDS; seed += 1) history(seed, env);
});

test("Given a helper hours in one command, Then it is at work while its host lives, until half a day after its last step or stamp, not through a restart, and not without a process", () => {
  const env = newState();
  const now = 1_800_000_000_000;
  const branch = BRANCHES[0];
  const actor = { host: "opencode", session: LEAD, agentId: "ses_1" };
  const file = activityFile(env, LEAD, "ses_1");
  mkdirSync(path.dirname(file), { recursive: true });
  const shows = (host: string, hours: number, { booted = 0, step = 20 } = {}): boolean => {
    const at = new Date(now - step * HOUR).toISOString();
    const rows = [{ id: "0", at, type: "helper.started", helper: "ses_1", branch, actor }];
    writeFileSync(file, `busy ${host} ${now - hours * HOUR}\n`);
    const { last } = handsOn(rows as unknown as StoredRow[], env, { now, booted })(branch);
    return now - last <= QUIET_MS;
  };
  const { platform } = process;
  try {
    if (platform === "linux") {
      expect(shows(ALIVE, 11)).toBe(true);
      expect(shows(ALIVE, 13)).toBe(false);
      // It goes on step by step, and its host stamped it once.
      expect(shows(ALIVE, 13, { step: 2 })).toBe(true);
      expect(shows(`${process.pid} 1`, 1)).toBe(false);
    }
    for (const value of ["darwin", "win32"]) {
      Object.defineProperty(process, "platform", { value });
      const bare = `${process.pid} -`;
      expect(shows(bare, 11)).toBe(true);
      expect(shows(bare, 13)).toBe(false);
      expect(shows(bare, 11, { booted: now - 10 * HOUR })).toBe(false);
      expect(shows(`${GONE} -`, 1)).toBe(false);
      // Claude Code there: no process is named, so nothing says that it lives.
      expect(shows("- -", 1)).toBe(false);
      expect(shows("- -", 0.4)).toBe(true);
    }
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
});

type Case = {
  how: string;
  /** What the hosts leave of the second helper, `b`, while it works in the place of `a`, which is done. */
  rows?: (at: { row: Write; now: number }) => void;
  stamps?: Record<string, string>;
  /** Whether nobody but `b` is told to be there, so that only doubt keeps the piece. */
  helper?: string;
  /** With the piece last touched hours ago, before anybody could show it. */
  isLong?: boolean;
};
type Write = (type: string, helper: string, branch: string | null, more?: object) => void;
const BUSY = `busy ${ALIVE}`;
const begins = ({ row }: { row: Write }) => row("helper.started", "ses_b", BRANCHES[0]);
const STARTS: Case[] = [
  // Foreground and background differ in who waits for it, not in what is left here.
  {
    how: "OpenCode, WORKTREE line",
    rows: begins,
    stamps: { ses_b: BUSY },
    helper: "ses_b",
    isLong: true,
  },
  { how: "OpenCode, WORKTREE line, before its row", stamps: { ses_b: BUSY } },
  { how: "OpenCode, before its first stamp", rows: begins, helper: "ses_b" },
  { how: "OpenCode, no WORKTREE line, no step yet", stamps: { ses_b: BUSY } },
  {
    how: "OpenCode, no WORKTREE line, a step elsewhere",
    rows: ({ row }) => row("commit.recorded", "ses_b", BRANCHES[1]),
    stamps: { ses_b: BUSY },
  },
  { how: "Claude Code, before its first tool call", stamps: { b1: BUSY } },
  {
    how: "Claude Code, WORKTREE line, from its first tool call on",
    rows: ({ row }) => row("helper.started", "b1", BRANCHES[0]),
    stamps: { b1: BUSY, [besideOf("b1", PLACED)]: DONE },
    helper: "b1",
    isLong: true,
  },
  { how: "Claude Code, no WORKTREE line", stamps: { b1: BUSY, [besideOf("b1", PLACED)]: DONE } },
  { how: "Claude Code off Linux", stamps: { b1: "busy - -" } },
  {
    how: "resumed by a new server",
    rows: (at) => {
      begins(at);
      at.row("helper.started", "ses_b", BRANCHES[0]);
    },
    stamps: { ses_b: BUSY },
    helper: "ses_b",
    isLong: true,
  },
  {
    how: "sent on after its end: no row, only the stamp",
    stamps: { ses_a: BUSY },
    helper: "ses_a",
    isLong: true,
  },
  {
    how: "two at work in one place, one of them stopped",
    rows: (at) => {
      begins(at);
      at.row("helper.started", "ses_c", BRANCHES[0]);
      at.row("helper.stopped", "ses_c", BRANCHES[0]);
    },
    stamps: { ses_b: BUSY, ses_c: DONE },
    helper: "ses_b",
    isLong: true,
  },
  {
    how: "started by a helper, which waits",
    stamps: { [besideOf("ses_a", "ses_b")]: BUSY, ses_b: BUSY },
    helper: "ses_a",
    isLong: true,
  },
  {
    how: "a command in the background of the one that is done",
    stamps: { [besideOf("ses_a", "sh_1")]: BUSY },
    helper: "ses_a",
    isLong: true,
  },
  {
    how: "Claude Code, a command that may be of the one that is done",
    stamps: { [besideOf("ses_a", MAYBE)]: DONE },
  },
  { how: "a command, by the plugin of 4.3.0", stamps: { ses_a: "idle - -", sh_1: BUSY } },
];

test("Given each way that a helper starts in the place of one that is done, Then the piece shows at least as long as before; When nobody is there, Then it does not", () => {
  const now = BEGAN + 10 * HOUR;
  const look = ({ rows, stamps = {} }: Case, ago: number) => {
    const env = newState();
    mkdirSync(path.dirname(activityFile(env, LEAD, "x")), { recursive: true });
    const sign = (name: string, line: string, at: number) =>
      writeFileSync(activityFile(env, LEAD, name), `${line} ${at}\n`);
    const all: StoredRow[] = [];
    let at = now - ago;
    const row: Write = (type, helper, branch, more) =>
      all.push({
        id: String(all.length),
        at: new Date(at).toISOString(),
        type,
        branch,
        helper,
        actor: { host: "opencode", session: LEAD, agentId: helper },
        ...more,
      } as unknown as StoredRow);
    row("helper.started", "ses_a", BRANCHES[0]);
    row("commit.recorded", "ses_a", BRANCHES[0]);
    sign("ses_a", DONE, now - ago + 1000);
    at = now - Math.min(ago - 10_000, HOUR);
    rows?.({ row, now });
    for (const [name, line] of Object.entries(stamps)) sign(name, line, at);
    const seen = (of: { WORKIT_STATE_DIR: string }) => {
      const { last, helper } = handsOn(all, of, { now, booted: 0 })(BRANCHES[0]);
      return { shows: now - last <= QUIET_MS, helper: helper?.split(":")[1] };
    };
    return { is: seen(env), was: seen(asBefore(env)) };
  };
  expect(look({ how: "nobody" }, 60_000).is.shows).toBe(false);
  const other = {
    how: "elsewhere",
    rows: ({ row }: { row: Write }) => row("helper.started", "ses_b", BRANCHES[1]),
  };
  expect(look({ ...other, stamps: { ses_b: BUSY } }, 60_000).is.shows).toBe(false);
  // A command of the lead's own, in OpenCode, is nobody at work there.
  expect(look({ how: "server", stamps: { sh_9: BUSY } }, 60_000).is.shows).toBe(false);
  const table = STARTS.map((each) => {
    const [short, long] = [look(each, 60_000), look(each, 5 * HOUR)];
    if (each.helper) expect(short.is.helper, each.how).toBe(each.helper);
    expect(long.is.shows || !long.was.shows, each.how).toBe(true);
    return { how: each.how, minute: short.is.shows, hours: long.is.shows };
  });
  expect(table).toEqual(
    STARTS.map(({ how, isLong = false }) => ({ how, minute: true, hours: isLong })),
  );
});

// #1432: after /clear or in a second terminal, a new helper without a WORKTREE: line
// in a finished helper's worktree must keep the doubt in the repository view.
test("Given two sessions and a new helper without a worktree line in a finished helper's worktree, Then it shows in Now of the repository's view", () => {
  const env = newState();
  const now = BEGAN + 10 * HOUR;
  const lead1 = LEADS[0];
  const lead2 = LEADS[1];
  for (const lead of LEADS)
    mkdirSync(path.dirname(activityFile(env, lead, "x")), { recursive: true });
  const rows: StoredRow[] = [
    {
      id: "0",
      at: new Date(now - 120_000).toISOString(),
      type: "fanout.worktree.created",
      branch: BRANCHES[0],
      actor: { host: "claude_code", session: lead1, agentId: null },
    } as unknown as StoredRow,
    {
      id: "1",
      at: new Date(now - 90_000).toISOString(),
      type: "helper.started",
      branch: BRANCHES[0],
      helper: "a1",
      actor: { host: "claude_code", session: lead1, agentId: "a1" },
    } as unknown as StoredRow,
    {
      id: "2",
      at: new Date(now - 60_000).toISOString(),
      type: "commit.recorded",
      branch: BRANCHES[0],
      actor: { host: "claude_code", session: `${lead1}:a1`, agentId: null },
    } as unknown as StoredRow,
    // Second session (e.g. after /clear or in a second terminal) typed a prompt in the checkout.
    {
      id: "3",
      at: new Date(now - 20_000).toISOString(),
      type: "person.seen",
      branch: null,
      actor: { host: "claude_code", session: lead2, agentId: null },
    } as unknown as StoredRow,
  ];
  // Lead 1's helper finished cleanly.
  writeFileSync(activityFile(env, lead1, "a1"), `${DONE} ${now - 55_000}\n`);
  // Without Lead 2's unplaced helper, the finished piece leaves Now.
  expect(now - handsOn(rows, env, { now, booted: 0 })(BRANCHES[0]).last <= QUIET_MS).toBe(false);
  // Lead 2 starts a helper without a WORKTREE: line in the used worktree (busy stamp, no row yet).
  writeFileSync(activityFile(env, lead2, "b1"), `${BUSY} ${now - 10_000}\n`);
  writeFileSync(activityFile(env, lead2, besideOf("b1", PLACED)), `${DONE} ${now - 9_000}\n`);
  expect(now - handsOn(rows, env, { now, booted: 0 })(BRANCHES[0]).last <= QUIET_MS).toBe(true);
  // Once Lead 2's helper finishes too, the piece leaves Now again.
  writeFileSync(activityFile(env, lead2, "b1"), `${DONE} ${now - 5_000}\n`);
  expect(now - handsOn(rows, env, { now, booted: 0 })(BRANCHES[0]).last <= QUIET_MS).toBe(false);
});
