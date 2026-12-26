// Who is at work, against a plain model, over random histories: what runs must
// show, and what was stopped or is done and has nobody else there must not
// (docs/specs/catch-up.md). WORKIT_FUZZ_SEEDS runs more of them.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { handsOn } from "@/packages/workit-core/src/catch-up-helpers";
import { activityFile, besideOf, MAYBE } from "@/packages/workit-core/src/core/procs-stamp";
import { processStartOf } from "@/packages/workit-core/src/core/store-lock";
import type { StoredRow } from "@/packages/workit-core/src/ledger";

const SEEDS = Number(process.env.WORKIT_FUZZ_SEEDS ?? 2000);
const STATE = mkdtempSync(path.join(os.tmpdir(), "wk-hands-"));
afterAll(() => rmSync(STATE, { recursive: true, force: true }));
const env = { WORKIT_STATE_DIR: STATE };
const LEAD = "ses_lead";
const BRANCHES = ["fix/a", "fix/b"];
const BEGAN = 1_800_000_000_000;
/** No system has a process with this id. */
const GONE = 2 ** 31 - 2;
const ALIVE = `${process.pid} ${processStartOf(process.pid) ?? "-"}`;

const HOUR = 60 * 60_000;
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
  /** Its host cannot tell whether something of it goes on. */
  isMaybe: boolean;
};

const history = (seed: number) => {
  const random = seededRandom(seed);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)];
  const stateDir = path.dirname(activityFile(env, LEAD, "x"));
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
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
  const life = (type: string, { id, home }: Model) =>
    row(type, home, LEAD, { helper: id, actor: { host: "opencode", session: LEAD, agentId: id } });
  const stamp = (helper: Model, line: string) => {
    writeFileSync(activityFile(env, LEAD, helper.id), `${line} ${now}\n`);
    helper.hasSign = true;
    helper.signAt = now;
  };
  const helpers = ["ses_1", "ses_2"].map((id): Model => ({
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
    isElsewhere: random() < 0.2,
  }));
  const besideFile = ({ id }: Model, work: string) => activityFile(env, LEAD, besideOf(id, work));
  const runsBeside = ({ besides }: Model): boolean =>
    [...besides.values()].some(({ isAlive }) => isAlive);
  const beside = (helper: Model, work: string) => {
    writeFileSync(besideFile(helper, work), `busy ${ALIVE} ${now}\n`);
    helper.besides.set(work, { at: now, isAlive: true });
  };
  const leads = new Map<string, number>();
  for (const branch of BRANCHES) row("fanout.worktree.created", branch, LEAD);

  const starts = (helper: Model) => {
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
    row("commit.recorded", branch, `${LEAD}:${helper.id}`);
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
          stamp(helper, "idle - -");
        } else if (helper.state === "works" && helper.hasSign) stamp(helper, `busy ${ALIVE}`);
      return true;
    },
    stop: (helper) => {
      if (helper.state !== "works") return false;
      helper.state = "stopped";
      life("helper.stopped", helper);
      const isMute = !helper.hasSign;
      if (!isMute) stamp(helper, "idle - -");
      if (random() < 0.4 && helper.last) {
        now += 1000;
        const cut = { type: "check", result: "interrupted" };
        // A commit so late is told from work only by the host's word.
        row("commit.recorded", helper.last, `${LEAD}:${helper.id}`, isMute ? cut : {});
        helper.hasTail = !isMute;
      }
      return true;
    },
    done: (helper) => {
      if (helper.state !== "works") return false;
      helper.state = "done";
      if (random() < 0.3) row("commit.recorded", helper.last, `${LEAD}:${helper.id}`);
      if (random() < 0.2) {
        writeFileSync(besideFile(helper, MAYBE), `idle - - ${now}\n`);
        helper.isMaybe = true;
      }
      stamp(helper, "idle - -");
      helper.at = now;
      return true;
    },
    // Over before the row of its start was written.
    short: (helper) => {
      if (helper.state === "works" || !helper.home || helper.besides.size) return false;
      const began = now;
      now += 300;
      stamp(helper, "idle - -");
      now += 300;
      const actor = { host: "opencode", session: LEAD, agentId: helper.id };
      row("helper.started", helper.home, LEAD, { helper: helper.id, actor, began });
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
        row("check", helper.last, `${LEAD}:${helper.id}`, { result: "passed" });
        helper.touched.set(helper.last, now);
        helper.hasTail ||= helper.state === "stopped";
      }
      rmSync(besideFile(helper, work));
      helper.besides.delete(work);
      if (["done", "stopped"].includes(helper.state) && helper.hasSign) stamp(helper, "idle - -");
      return true;
    },
    lead: () => {
      const branch = pick(BRANCHES);
      row("commit.recorded", branch, LEAD);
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
      if (random() < 0.5) rmSync(activityFile(env, LEAD, helper.id));
      else writeFileSync(activityFile(env, LEAD, helper.id), "bu");
      helper.hasSign = false;
      // Only a row can tell of it now: one after its last start, or a step.
      if (helper.state === "works") {
        const own = rows.findLast(
          ({ type, helper: of }) => of === helper.id && type.startsWith("helper."),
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
      const isOver = there.every(
        (each) =>
          !runsBeside(each) &&
          !(each.isMaybe && each.state !== "stopped") &&
          ((each.state === "stopped" && (each.hasSign || !each.hasTail)) ||
            (each.state === "killed" && each.hasSign) ||
            (each.state === "done" && each.hasSign)),
      );
      const wasThere = there.some(
        ({ state, home, last }) =>
          ["stopped", "killed", "done"].includes(state) && (home ?? last) === branch,
      );
      if (!leads.has(branch) && wasThere && isOver)
        expect(shows, `must not show: ${where}`).toBe(false);
    }
  }
};

test(`Given ${SEEDS} random histories of helpers and their lead, Then what runs shows, and what was stopped or is done with nobody else there does not`, () => {
  for (let seed = 1; seed <= SEEDS; seed += 1) history(seed);
});

test("Given a helper hours in one command, Then it is at work while its host lives, until half a day after its last step or stamp, not through a restart, and not without a process", () => {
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
