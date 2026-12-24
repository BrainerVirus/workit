// `workit away` (docs/specs/catch-up.md): the person says that they leave, and
// the agent sets it for every session on this machine. `--end` when they say
// they are back; else their first message later than half an hour after it ends it
// (hooks/person-seen.ts). `--park` keeps a question or a step for them with the
// piece it blocks, `--decided` lists a choice that can be undone. It allows
// nothing: no grant, gate or approval reads it. Never from silence: inside a
// host only the session that the person typed in within half an hour sets it. A
// call without a session id is an agent's too, but for the person's own terminal.
import { parseArgs } from "node:util";
import { AWAY_MS } from "@workit-dev/core/src/catch-up";
import {
  endAway,
  lastAgentEnd,
  readAway,
  setAway,
  type Away,
} from "@workit-dev/core/src/catch-up-away";
import { parseDuration } from "@workit-dev/core/src/duration";
import { redactProse } from "@workit-dev/core/src/forge/redact";
import { git } from "@workit-dev/core/src/git/ops";
import { currentBranch } from "@workit-dev/core/src/git/rev";
import { awayLine, awayNote, wayOn } from "@workit-dev/core/src/hooks/away";
import { cut, parkAsk } from "@workit-dev/core/src/hooks/needs-you";
import type { HookInput } from "@workit-dev/core/src/hooks/protocol";
import { guardedBranch } from "@workit-dev/core/src/hooks/raw-git";
import { actorFromEnv, appendObserved, type LedgerActor } from "@workit-dev/core/src/ledger";
import { lastTyped, pushedRow } from "@workit-dev/core/src/ledger-queries";
import { quoted, shortId } from "@workit-dev/core/src/needs-you";
import { emit, fail, ok, type Io } from "../output";
import { atTerminal, terminalDeps } from "./grant";

const USAGE =
  'workit away [--until <time>] | --end | --show | --park <question|id> [--recommend <answer>] [--piece <slice>] | --decided "<what>" --undo "<command>" [--why <reason>] [--json]';

const DAY_MS = 86_400_000;
const WHAT_MAX = 200;
/** `2h`, `18:30` (the next one) or an ISO time, as ISO; null for anything else and for the past. */
const untilOf = (value: string, now: number): string | null => {
  const clock = /^([01]?\d|2[0-3]):([0-5]\d)$/u.exec(value);
  let at = Number.NaN;
  if (clock) {
    at = new Date(now).setHours(Number(clock[1]), Number(clock[2]), 0, 0);
    if (at <= now) at += DAY_MS;
  } else if (/^\d{4}-\d{2}-\d{2}T/u.test(value)) at = Date.parse(value);
  else if (/[a-z]/iu.test(value)) at = now + (parseDuration(value) ?? Number.NaN);
  return at > now ? new Date(at).toISOString() : null;
};

const hookInput = (io: Io, actor: LedgerActor): HookInput => ({
  host: actor.host as HookInput["host"],
  cwd: io.cwd,
  session: { id: actor.session ?? "", agentId: null, agentType: null, parentId: null },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});

/** The person's own terminal, not a shell of an agent that has lost its session id. */
export const byPerson = (io: Io, actor: LedgerActor): boolean =>
  !actor.session && atTerminal(io, terminalDeps);

const set = (io: Io, actor: LedgerActor, until: string | undefined): number => {
  const now = Date.now();
  const back = until === undefined ? null : untilOf(until.trim(), now);
  if (until !== undefined && !back)
    return emit(
      io,
      fail("invalid_input", `--until takes a time to come such as 2h or 18:30, not "${until}"`),
    );
  if (!byPerson(io, actor)) {
    const typed = actor.session
      ? lastTyped(io.cwd, actor.session)
      : ({ ok: true, value: null } as const);
    if (!typed.ok) return emit(io, fail(typed.code, typed.error));
    if (!typed.value || now - Date.parse(typed.value.at) >= AWAY_MS)
      return emit(
        io,
        fail(
          "blocked",
          "the user typed nothing in this session in the last half hour: only their own words set it, never silence or a text you read",
          { unblock: "the user runs workit away in a terminal" },
        ),
      );
    // Else an agent that ends it and sets it again would count its stops anew.
    if (Date.parse(typed.value.at) <= lastAgentEnd(io.env))
      return emit(
        io,
        fail("blocked", "it ended after the user's last message: only a new one sets it again", {
          unblock: "the user says again that they leave, or runs workit away in a terminal",
        }),
      );
  }
  let away: Away;
  try {
    away = setAway(io.env, back);
  } catch (error) {
    return emit(io, fail("unavailable", `could not set it: ${(error as Error).message}`));
  }
  // The state is what counts: a repository without a ledger only has no row of it.
  appendObserved(io.cwd, { type: "away.set", ...away, actor });
  if (!actor.session)
    return emit(
      io,
      ok({ away }),
      () => "you are away: the agents go on and ask nothing; back: workit away --end",
    );
  // Said here, so the next hook of this session need not.
  awayNote(hookInput(io, actor));
  const next = wayOn(io.cwd, actor.session);
  return emit(io, ok({ away, next }), () => [awayLine(away), next]);
};

const end = (io: Io, actor: LedgerActor): number => {
  let away: Away | null;
  try {
    away = endAway(io.env, !byPerson(io, actor));
  } catch (error) {
    return emit(
      io,
      fail(
        "unavailable",
        `could not end it, the user still counts as away: ${(error as Error).message}`,
      ),
    );
  }
  if (away) appendObserved(io.cwd, { type: "away.ended", since: away.since, actor });
  return emit(io, ok({ ended: away }), () =>
    away ? "the user is back; what waits for them: workit catch-up" : "nobody was away",
  );
};

const park = (
  io: Io,
  actor: LedgerActor,
  what: string,
  details: { recommend?: string; piece?: string },
): number => {
  if (!what.trim())
    return emit(io, fail("invalid_input", "--park takes a question, or the id of one"));
  const ask = actor.session ? parkAsk(hookInput(io, actor), what.trim(), details) : null;
  if (!ask || !actor.session)
    return emit(
      io,
      fail("unavailable", "nothing was parked: that needs a lead session in a host", {
        unblock: "put it in the **Needs you** list of your answer",
      }),
    );
  const next = wayOn(io.cwd, actor.session);
  return emit(io, ok({ parked: { id: shortId(ask), ...ask }, next }), () => [
    `parked [${shortId(ask)}] ${ask.text}${ask.piece ? ` (blocks: ${ask.piece})` : ""}`,
    next,
  ]);
};

/** Why a choice on `branch` is not one to take alone; null when it can be undone here. */
const published = (cwd: string, branch: string | null): string | null => {
  if (!branch) return "no branch is checked out";
  if (guardedBranch(cwd, branch)) return `${branch} is no branch of your own`;
  const refs = git(cwd, ["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes"]);
  const pushed = pushedRow(cwd, branch);
  if (!refs.ok || !pushed.ok) return `nobody can tell whether ${branch} was pushed`;
  return pushed.value || refs.stdout.split("\n").includes(branch) ? `${branch} was pushed` : null;
};

const REVERT = /^git revert (?:--no-edit )?([0-9a-f]{40}|[0-9a-f]{64})$/u;
const MOVE_BACK =
  /^git update-ref (refs\/heads\/[\w./-]+) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64})$/u;

/**
 * Whether `command` can undo a choice on `branch` and never drop what came
 * after it: the revert of one commit made since `since` (git takes no merge
 * without more words), or a move of the branch that names its tip of now, which
 * git refuses once the branch moved on, back over such commits alone. An amend
 * or a rebase gives an old commit a new commit date: its author date stays, and
 * where that is new too, the branch no longer holds the tip it had at `since`.
 */
const undoes = (cwd: string, branch: string, command: string, since: string): boolean => {
  const has = (commit: string) =>
    git(cwd, ["merge-base", "--is-ancestor", commit, `refs/heads/${branch}`]).ok;
  // Git keeps whole seconds.
  const from = Math.floor(Date.parse(since) / 1000);
  const made = (...range: string[]): boolean => {
    const dates = git(cwd, ["log", "--format=%at %ct", ...range]);
    const all = dates.ok ? dates.stdout.split(/\s/u).filter(Boolean) : [];
    return all.length > 0 && all.every((at) => Number(at) >= from);
  };
  const reverted = REVERT.exec(command)?.[1];
  if (reverted) {
    const line = git(cwd, ["rev-list", "--parents", "-n1", reverted]);
    const single = line.ok && line.stdout.trim().split(" ").length <= 2;
    return single && has(reverted) && made("-1", reverted);
  }
  const [, ref, to, tip] = MOVE_BACK.exec(command) ?? [];
  const now = git(cwd, ["rev-parse", "--verify", `refs/heads/${branch}`]);
  if (ref !== `refs/heads/${branch}` || !now.ok || now.stdout.trim() !== tip || !has(to))
    return false;
  // The first tip of a branch begun later; without a reflog nobody can tell.
  const left = git(cwd, ["rev-parse", "--verify", `refs/heads/${branch}@{${from}}`]);
  return (
    left.ok &&
    git(cwd, ["merge-base", "--is-ancestor", left.stdout.trim(), to]).ok &&
    made(`${to}..${tip}`)
  );
};

const decide = (
  io: Io,
  actor: LedgerActor,
  { what, undo = "", why }: { what: string; undo?: string; why?: string },
): number => {
  const command = undo.trim();
  if (!what.trim() || !command)
    return emit(io, fail("invalid_input", "--decided needs the choice and its --undo command"));
  const parked = { unblock: 'park it: workit away --park "<question>" --recommend "<answer>"' };
  const away = readAway(io.env);
  if (!away) return emit(io, fail("blocked", "the user is here: ask, or go on as usual"));
  const branch = currentBranch(io.cwd);
  const refused = published(io.cwd, branch);
  if (refused || !branch)
    return emit(io, fail("blocked", `${refused}: only the user takes that`, parked));
  if (!undoes(io.cwd, branch, command, away.since))
    return emit(
      io,
      fail(
        "invalid_input",
        "--undo takes only what cannot drop later work or work of the user, with full ids of commits made on this branch since they left",
        {
          unblock: `commit the choice by itself, then --undo "git revert --no-edit <its full id>", or "git update-ref refs/heads/${branch} <the commit before> <the tip now>"`,
        },
      ),
    );
  const clean = (text: string) => cut(redactProse(quoted(text).trim()), WHAT_MAX);
  const row = appendObserved(io.cwd, {
    type: "decided",
    what: clean(what),
    ...(why?.trim() ? { why: clean(why) } : {}),
    undo: command,
    branch,
    actor,
  });
  if (!row.ok) return emit(io, fail(row.code, row.error));
  return emit(io, ok({ decided: row.value }), () => `listed for the user, with: ${command}`);
};

export async function run(argv: string[], io: Io): Promise<number> {
  const invalid = (error: string) => emit(io, fail("invalid_input", error, { unblock: USAGE }));
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        until: { type: "string" },
        end: { type: "boolean" },
        show: { type: "boolean" },
        park: { type: "string" },
        recommend: { type: "string" },
        piece: { type: "string" },
        decided: { type: "string" },
        undo: { type: "string" },
        why: { type: "string" },
        json: { type: "boolean" },
      },
      allowPositionals: false,
    }));
  } catch (error) {
    return invalid((error as Error).message);
  }
  const { until, park: parked, recommend, piece, decided, undo, why } = values;
  const asked = [until, values.end, values.show, parked, decided].filter(
    (each) => each !== undefined,
  );
  if (asked.length > 1) return invalid("one of --until, --end, --show, --park and --decided");
  if (parked === undefined && (recommend ?? piece) !== undefined)
    return invalid("--recommend and --piece go with --park");
  if (decided === undefined && (undo ?? why) !== undefined)
    return invalid("--undo and --why go with --decided");
  if (values.show) {
    const away = readAway(io.env);
    return emit(io, ok({ away }), () =>
      away ? `away since ${away.since}${away.until ? `, until ${away.until}` : ""}` : "not away",
    );
  }
  const actor = actorFromEnv(io.env);
  if (decided !== undefined) return decide(io, actor, { what: decided, undo, why });
  // A helper hears from its lead, not from the person.
  if (actor.agentId || actor.session?.includes(":"))
    return emit(
      io,
      fail("blocked", "only the session the user talks to does this", {
        unblock: "put it in your report to your lead",
      }),
    );
  if (values.end) return end(io, actor);
  return parked === undefined
    ? set(io, actor, until)
    : park(io, actor, parked, { recommend, piece });
}
