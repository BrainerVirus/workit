// Who is at work, against a plain model, over random histories: what runs must
// show, and what was stopped and has nobody else there must not
// (docs/specs/catch-up.md). WORKIT_FUZZ_SEEDS runs more of them.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { handsOn } from "@/packages/workit-core/src/catch-up-helpers";
import { activityFile } from "@/packages/workit-core/src/core/procs-stamp";
import { processStartOf } from "@/packages/workit-core/src/core/store-lock";
import type { StoredRow } from "@/packages/workit-core/src/ledger";

const SEEDS = Number(process.env.WORKIT_FUZZ_SEEDS ?? 300);
const STATE = mkdtempSync(path.join(os.tmpdir(), "wk-hands-"));
afterAll(() => rmSync(STATE, { recursive: true, force: true }));
const env = { WORKIT_STATE_DIR: STATE };
const LEAD = "ses_lead";
const BRANCHES = ["fix/a", "fix/b"];
/** No system has a process with this id. */
const GONE = 2 ** 31 - 2;
const ALIVE = `${process.pid} ${processStartOf(process.pid) ?? "-"}`;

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
  state: "new" | "works" | "stopped" | "killed" | "done";
  touched: Set<string>;
  last: string | null;
  /** Whether its host's word of it can be read. */
  hasSign: boolean;
  /** It committed right after its stop: only its host's word tells that from work. */
  hasTail: boolean;
  /** Its host told that it is at work: a row, or a readable sign. */
  isTold: boolean;
  /** Its newest step or end. */
  at: number;
};

const history = (seed: number) => {
  const random = seededRandom(seed);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)];
  const stateDir = path.dirname(activityFile(env, LEAD, "x"));
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  let now = 1_800_000_000_000;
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
  };
  const helpers = ["ses_1", "ses_2"].map((id): Model => ({
    id,
    home: random() < 0.5 ? pick(BRANCHES) : null,
    state: "new",
    touched: new Set(),
    last: null,
    hasSign: false,
    hasTail: false,
    isTold: false,
    at: 0,
  }));
  const leads = new Set<string>();
  const endedAt = new Map<string, number>();
  const end = (helper: Model) => {
    const place = helper.home ?? helper.last;
    if (place) endedAt.set(place, now);
  };
  for (const branch of BRANCHES) row("fanout.worktree.created", branch, LEAD);

  const starts = (helper: Model) => {
    // The host that stopped it tells of its next start; a new server only stamps it.
    const isTold = helper.home !== null || helper.state === "stopped";
    helper.state = "works";
    helper.hasTail = false;
    stamp(helper, `busy ${ALIVE}`);
    if (isTold) life("helper.started", helper);
    if (helper.home) {
      helper.touched.add(helper.home);
      helper.last ??= helper.home;
    }
    helper.isTold = true;
  };
  const step = (helper: Model) => {
    const branch = helper.home && random() < 0.8 ? helper.home : pick(BRANCHES);
    if (helper.hasSign && random() < 0.5) stamp(helper, `busy ${ALIVE}`);
    row("commit.recorded", branch, `${LEAD}:${helper.id}`);
    helper.touched.add(branch);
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
    stop: (helper) => {
      if (helper.state !== "works") return false;
      helper.state = "stopped";
      end(helper);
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
      stamp(helper, "idle - -");
      helper.at = now;
      return true;
    },
    lead: () => {
      const branch = pick(BRANCHES);
      row("commit.recorded", branch, LEAD);
      leads.add(branch);
      return true;
    },
    kill: () => {
      for (const helper of helpers)
        if (helper.state === "works") {
          helper.state = "killed";
          if (helper.hasSign) stamp(helper, `busy ${GONE} 1`);
          end(helper);
        }
      return true;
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
      "stop",
      "stop",
      "done",
      "lead",
      "kill",
      "mute",
    ]);
    const helper = pick(helpers);
    const at = now;
    if (!ops[name](helper)) continue;
    if (name === "start") startsAt.set(helper.id, at);
    log.push(
      `${name} ${name === "lead" || name === "kill" ? "" : `${helper.id} (${helper.home})`}`,
    );
    const atWork = handsOn(rows, env);
    for (const branch of BRANCHES) {
      const shows = atWork(branch).last > 0;
      const there = helpers.filter(({ touched }) => touched.has(branch));
      const where = `seed ${seed}, ${branch}: ${log.join(", ")}`;
      if (leads.has(branch) || there.some(({ state, isTold }) => state === "works" && isTold))
        expect(shows, `must show: ${where}`).toBe(true);
      const isOver = there.every(
        ({ state, hasSign, hasTail, at: last }) =>
          (state === "stopped" && (hasSign || !hasTail)) ||
          (state === "killed" && hasSign) ||
          (state === "done" && hasSign && last < (endedAt.get(branch) ?? 0)),
      );
      const wasThere = there.some(
        ({ state, home, last }) =>
          (state === "stopped" || state === "killed") && (home ?? last) === branch,
      );
      if (!leads.has(branch) && wasThere && isOver)
        expect(shows, `must not show: ${where}`).toBe(false);
    }
  }
};

test(`Given ${SEEDS} random histories of helpers and their lead, Then what runs shows, and what was stopped with nobody else there does not`, () => {
  for (let seed = 1; seed <= SEEDS; seed += 1) history(seed);
});
