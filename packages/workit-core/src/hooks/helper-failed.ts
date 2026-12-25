// A helper (a subagent) whose run failed (docs/specs/catch-up.md): one ledger
// row when it fails and one when somebody takes it up, both read by
// catch-up-helpers.ts. Beside them one small file per failure that is open, so
// that a start costs a look at a directory that is mostly not there, never a
// read of the ledger. The hosts tell the lead of the failure themselves.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HELPER_FAILED, HELPER_FAILED_MS, HELPER_TAKEN_UP } from "../catch-up-helpers";
import { redactProse, redactText } from "../forge/redact";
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

const MOST_READ = 4000;
const MAX_REASON = 160;
const MAX_TITLE = 200;

/**
 * The host's error in one short line. A provider may quote the request in it,
 * so what stands in quotes at length, and a JSON body, is left out.
 */
export const shortReason = (error: string): string => {
  const line = redactProse(redactText(error.slice(0, MOST_READ)))
    .replaceAll(/\s+/gu, " ")
    .replace(/\s*(?:\{|\[\{).*$/u, "")
    .replaceAll(/(["`“])[^"`”]{25,}(?:["`”]|$)/gu, "$1…$1")
    .trim();
  const letters = Array.from(line);
  return letters.length > MAX_REASON ? `${letters.slice(0, MAX_REASON - 1).join("")}…` : line;
};

type Place = { store: string; dir: string };
/** Null where Workit keeps no store yet: a hook never creates one. */
const placeOf = (cwd: string): Place | null => {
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
 * A run starts: it takes up its own failure (`helper` goes on), or as a new
 * helper (`createdAt`) the earlier ones of its branch, or those that its lead
 * gave the same title. One that was at work beside it takes up nothing. Never throws.
 */
export const takeUpHelper = (
  cwd: string,
  run: Run & { helper: string | null; createdAt?: number },
): void => {
  try {
    const place = placeOf(cwd);
    if (!place) return;
    const { host, lead, helper, title, branch, createdAt } = run;
    const isTaken = (failed: Failed): boolean =>
      failed.host === host && failed.helper === helper
        ? true
        : createdAt !== undefined &&
          createdAt >= failed.at &&
          ((branch !== null && failed.branch === branch) ||
            (title !== null && failed.title === title && failed.lead === lead));
    const helpers = openAt(place).flatMap(({ file, failed }) => {
      if (!isTaken(failed)) return [];
      try {
        // Of two instances that see the start, the one that removes it writes the row.
        fs.rmSync(file);
        return [failed.helper];
      } catch {
        return [];
      }
    });
    if (helpers.length)
      appendHookObserved(
        cwd,
        { type: HELPER_TAKEN_UP, helpers, branch, actor: { host, session: lead, agentId: helper } },
        { store: { root: place.store, shared: true } },
      );
  } catch {
    // Fail open: the row goes when its branch lands, or in three days.
  }
};
