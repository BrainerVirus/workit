// A helper (a subagent) whose run failed (docs/specs/catch-up.md): one ledger
// row when it fails and one when somebody takes it up, both read by
// catch-up-helpers.ts. Beside them one small file per failure that is open, so
// that a start costs a look at a directory that is mostly not there, never a
// read of the ledger. The hosts tell the lead of the failure themselves.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HELPER_FAILED, HELPER_FAILED_MS, HELPER_TAKEN_UP } from "../catch-up-helpers";
import { firstSighting } from "../core/model-fallback";
import { redactText } from "../forge/redact";
import { appendHookObserved } from "../ledger";
import { resolveStore } from "../store/paths";
import type { HookInput } from "./protocol";

type Run = {
  host: HookInput["host"];
  /** The lead at the top, also of a helper's helper. */
  lead: string;
  /** What the lead called the work. */
  title: string | null;
  /** The branch of the worktree it works in; null for one without its own. */
  branch: string | null;
};
type Failed = Run & { helper: string; at: number };

const MAX_TITLE = 200;
const MAX_WORDS = 12;

/** How an error names itself before its first clause: a class, a code of the system, a status. */
const NAME =
  /^(?:[A-Za-z_]{0,40}(?:Error|Exception)|API Error|E(?:CONNREFUSED|CONNRESET|TIMEDOUT|NOTFOUND|PIPE|AI_AGAIN)|(?:HTTP |status (?:code )?)?[45]\d\d)\b[:,]?\s*/iu;
/** The words that errors of providers and networks are made of; none of them tells what somebody asked for. */
const ERROR_WORDS: ReadonlySet<string> = new Set(
  `a access account agent an and answer api at authentication authorization available bad balance be been billing
  broke broken by cannot capacity closed code completed connect connection content context could credentials credit
  denied did disconnected does due early empty ended error exceeded exceeds expired failed failure fetch filter
  forbidden found from gateway has hang host in insufficient internal invalid is it key large length limit limits
  long lost low max maximum missing model network no not of on out output over overloaded parameter payload permission
  prompt protocol provider quota rate reached refused rejected request requests reset resource response returned
  schema server service socket status stopped stream supported temporarily terminated the timed timeout to token
  tokens too tool unable unauthorized unavailable unexpected unknown unprocessable unreachable unsupported up was
  while with without econnrefused econnreset etimedout enotfound epipe`.split(/\s+/u),
);
/** With one of these at its end a clause was cut in the middle. */
const HANGING =
  /(?: (?:a|an|and|at|be|been|by|could|did|does|due|from|has|in|is|it|no|not|of|on|the|to|was|while|with|without))+$/iu;

/**
 * The error's code or name and its first clause. A provider may repeat the
 * request anywhere, with or without quotes, so the clause ends at the first
 * sign or word that errors are not made of: too short before too much.
 */
export const shortReason = (error: string): string => {
  let rest = error.slice(0, 1000).trim();
  let name = "";
  for (let part = NAME.exec(rest); part?.[0]; part = NAME.exec(rest)) {
    name += part[0];
    rest = rest.slice(part[0].length);
  }
  const words = /^[A-Za-z]+(?: [A-Za-z]+)*(?![\p{L}\p{N}_-])/u.exec(rest)?.[0].split(" ") ?? [];
  const end = words.findIndex((word) => !ERROR_WORDS.has(word.toLowerCase()));
  const clause = words.slice(0, Math.min(end < 0 ? words.length : end, MAX_WORDS)).join(" ");
  return `${name}${` ${clause}`.replace(HANGING, "").trim()}`
    .replaceAll(/\s+/gu, " ")
    .replace(/[\s:,]+$/u, "");
};

type Place = { store: string; dir: string };
/** Null where Workit keeps no store yet: a hook never creates one. */
export const placeOf = (cwd: string): Place | null => {
  const store = resolveStore(cwd);
  if (store instanceof Error || !store.shared || !fs.existsSync(store.dir)) return null;
  return { store: store.dir, dir: path.join(store.dir, "hooks", "helpers-failed") };
};

const fileOf = ({ dir }: Place, { host, helper }: Pick<Failed, "host" | "helper">): string =>
  path.join(
    dir,
    `${createHash("sha256").update(`${host}\0${helper}`).digest("hex").slice(0, 32)}.json`,
  );

/** The open failures; a file older than any of them may be goes. */
const openAt = ({ dir }: Place): { file: string; failed: Failed }[] => {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    // None ever failed here.
  }
  return names.flatMap((name) => {
    const file = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > HELPER_FAILED_MS) {
        fs.rmSync(file, { force: true });
        return [];
      }
      return [{ file, failed: JSON.parse(fs.readFileSync(file, "utf8")) as Failed }];
    } catch {
      // Taken up at this moment, or not written to its end yet.
      return [];
    }
  });
};

/** Whether a helper that failed in this repository waits for somebody to take it up. */
export const helperWaits = (cwd: string): boolean => {
  const place = placeOf(cwd);
  return place !== null && openAt(place).length > 0;
};

/** Records that a run failed; once, however many plugin instances see it. Never throws. */
export const recordHelperFailed = (cwd: string, run: Failed & { error: string }): void => {
  try {
    const place = placeOf(cwd);
    if (!place) return;
    openAt(place);
    const { error, ...rest } = run;
    const title = run.title && redactText(run.title).slice(0, MAX_TITLE);
    const failed: Failed = { ...rest, title };
    const file = fileOf(place, run);
    fs.mkdirSync(place.dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(failed), { flag: "wx" });
    const { host, lead, helper, branch } = run;
    const written = appendHookObserved(
      cwd,
      {
        type: HELPER_FAILED,
        helper,
        title,
        branch,
        reason: shortReason(error),
        actor: { host, session: lead, agentId: helper },
      },
      { store: { root: place.store, shared: true } },
    );
    if (!written.ok) fs.rmSync(file, { force: true });
  } catch {
    // Another instance has it already, or the disk is full: hooks fail open.
  }
};

/**
 * A run starts and takes up what failed: its own failure (`helper` goes on), or
 * as a new helper (`createdAt`) those of its branch. A failure without a branch
 * is known by its title alone, which its lead may give to several: a new helper
 * takes up one of them, the newest. One that was at work beside it takes up
 * nothing. Never throws.
 */
export const takeUpHelper = (
  cwd: string,
  run: Run & { helper: string | null; createdAt?: number },
): void => {
  try {
    const place = placeOf(cwd);
    if (!place) return;
    const { host, lead, helper, title, branch, createdAt } = run;
    const open = openAt(place);
    const own = open.filter(({ failed }) => failed.host === host && failed.helper === helper);
    const before = open.filter(({ failed }) => createdAt !== undefined && createdAt >= failed.at);
    const there = before.filter(({ failed }) => branch !== null && failed.branch === branch);
    let taken = own.length ? own : there;
    if (!taken.length && title !== null) {
      const [newest] = before
        .filter(
          ({ failed }) =>
            failed.branch === null &&
            failed.host === host &&
            failed.lead === lead &&
            failed.title === title,
        )
        .toSorted((a, b) => b.failed.at - a.failed.at);
      // Another plugin instance, or this one after a reload, sees the same start and would take the next one.
      if (newest && (helper === null || firstSighting(`helper-start:${host}:${helper}`)))
        taken = [newest];
    }
    for (const { file, failed } of taken) {
      try {
        // Of two instances that see the start, the one that removes it writes the row.
        fs.rmSync(file);
      } catch {
        continue;
      }
      // Under the lead whose helper failed: its view reads only its own rows.
      const written = appendHookObserved(
        cwd,
        {
          type: HELPER_TAKEN_UP,
          helpers: [failed.helper],
          branch: failed.branch,
          actor: { host: failed.host, session: failed.lead, agentId: failed.helper },
          by: { host, session: lead, agentId: helper },
        },
        { store: { root: place.store, shared: true } },
      );
      // Still red, so its next start has to find it.
      if (!written.ok) fs.writeFileSync(file, JSON.stringify(failed), { flag: "wx" });
    }
  } catch {
    // Fail open: the row goes when its branch lands, or in three days.
  }
};
