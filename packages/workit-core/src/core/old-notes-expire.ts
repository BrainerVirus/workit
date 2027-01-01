// When old notes go for good (#1545). Notes and pictures: 400 days after their
// last use, or after they were packed when that is later, and no size limit takes them earlier. Scripts and logs: the same,
// but above 5 GB together the oldest go first. Both only when the work is on
// the trunk (or a person said that it is over), when nothing in it waits for
// the person, and a week after the person saw a notice (hooks/old-notes-told.ts).
// A list, a search that finds them or a restore is use, and ends the notice.
import fs from "node:fs";
import path from "node:path";
import { appendObserved, type LedgerActor } from "../ledger";
import { readAsks } from "../needs-you";
import { readKeeps } from "./cleanup";
import { sliceFacts } from "./cleanup-new-work";
import { dropScripts } from "./old-notes-pack";
import {
  claimStore,
  DAY_MS,
  deleteNote,
  oldNotesRoot,
  packedFile,
  packedName,
  readOldNotes,
  updateNote,
  type OldNote,
} from "./old-notes-store";
import { worktreesDir } from "./workit-paths.mjs";
import { workspaceCleanup } from "./workspaces";

/** Without use, in days. */
const KEEP_DAYS = 400;
/** From the notice to the end, in days. */
const NOTICE_DAYS = 7;
/** All scripts and logs together, packed. */
const SCRIPTS_BYTES = 5 * 1024 ** 3;

/** From when its days count: a folder may have been old when it was packed. */
const lastUse = (note: OldNote): number =>
  Math.max(Date.parse(note.used), Date.parse(note.packedAt));

/** The day from which a packed folder may go for its age. */
export const keptUntil = (note: OldNote): string =>
  new Date(lastUse(note) + KEEP_DAYS * DAY_MS).toISOString().slice(0, 10);

/** The work is on the trunk, or a person said that it is over. */
export const mayExpire = (note: OldNote): boolean => note.landed || note.ended !== undefined;

const sliceOf = (note: OldNote): string => path.basename(note.from).replace(/\+try\d+$/u, "");

/** Why a packed folder stays whatever its age, or null. What cannot be asked is a reason. */
const holdOf = (note: OldNote, env: NodeJS.ProcessEnv): string | null => {
  const { repo } = note;
  if (note.clearing) return "its folder is still there in part";
  if (repo === null || !fs.existsSync(repo))
    return note.ended === undefined ? "its repository is not known or not there" : null;
  try {
    if (workspaceCleanup(repo).mode === "keep") return "workspace cleanup keep";
    const slice = sliceOf(note);
    const repoDir = path.dirname(note.name);
    const worktree = path.join(worktreesDir(env), repoDir, slice);
    // Without its branch a later slice of that name could be taken for it.
    const isLanded = () =>
      note.branch !== null && sliceFacts(repo).workOf(worktree, note.branch).landed;
    if (!mayExpire(note) && !isLanded()) return "its work is not on the trunk";
    const isIts = (target: string) =>
      target === note.branch || path.basename(target) === slice || target === worktree;
    const { keeps, error } = readKeeps(repo);
    if (error) return error;
    const kept = keeps.find((keep) => isIts(keep.target));
    if (kept) return `decision ${kept.decision} keeps it`;
    const asks = readAsks(repo, null);
    if (!asks.ok) return `what waits for the person cannot be read: ${asks.error}`;
    const names = [slice, note.branch, note.from].filter((name) => name !== null);
    // Any sign that it is about this work: keeping it costs little.
    const { open, left, theirs } = asks.value;
    const waits = [...open, ...left, ...theirs].some(
      ({ piece, session, text, recommend }) =>
        (piece !== undefined && isIts(piece)) ||
        (session !== null && session === note.session) ||
        names.some((name) => `${piece ?? ""} ${text} ${recommend ?? ""}`.includes(name)),
    );
    return waits ? "something in it waits for the person" : null;
  } catch (error) {
    return (error as Error).message;
  }
};

export type Expired = {
  /** Packed folders deleted for good. */
  deleted: string[];
  /** Those that lost their scripts and logs. */
  dropped: string[];
};

const NAMES_SHOWN = 5;
const named = (names: readonly string[]): string =>
  `${names.slice(0, NAMES_SHOWN).join(", ")}${names.length > NAMES_SHOWN ? ` and ${names.length - NAMES_SHOWN} more (workit gc --packed lists all)` : ""}`;

const noticeLine = (age: readonly string[], size: readonly string[]): string | null => {
  const what = [
    age.length &&
      `the old notes of ${named(age)}, which nobody used for over a year, are deleted for good in a week`,
    size.length &&
      `the scripts and logs among the old notes of ${named(size)} are deleted in a week, since all of them are over 5 GB`,
  ].filter(Boolean);
  return what.length
    ? `Workit: ${what.join("; ")}. To keep them, run workit gc --packed: looking at the list counts as use.`
    : null;
};

/**
 * One look of the automatic cleanup. `tell` leaves a line for the person, for
 * any that still waits, and says whether it did; `toldAt` is when the person last saw one. A notice that
 * they did not see yet is left again, and its week has not begun.
 */
export async function expireOldNotes(options: {
  env: NodeJS.ProcessEnv;
  actor: LedgerActor;
  toldAt: number | null;
  tell: (line: string) => boolean;
  now?: number;
  scriptsBytes?: number;
}): Promise<Expired> {
  const { env, actor, toldAt } = options;
  const now = options.now ?? Date.now();
  const root = oldNotesRoot(env);
  const out: Expired = { deleted: [], dropped: [] };
  const { notes } = readOldNotes(env);
  const scriptsOf = (note: OldNote) => note.parts[1];
  let over =
    notes.reduce((total, note) => total + scriptsOf(note), 0) -
    (options.scriptsBytes ?? SCRIPTS_BYTES);
  const unusedDays = (note: OldNote) => (now - lastUse(note)) / DAY_MS;
  const isOld = (note: OldNote) => unusedDays(note) >= KEEP_DAYS - NOTICE_DAYS;
  if (over <= 0 && !notes.some((note) => isOld(note) || note.dropped || note.notice)) return out;
  const claim = claimStore(root);
  if (typeof claim === "string") return out;
  const say = { age: [] as OldNote[], size: [] as OldNote[] };
  /** Its notice was shown a week ago. */
  const isDue = (note: OldNote, what: "age" | "size"): boolean => {
    const last = note.notice;
    // A clock that was ahead wrote it: it is said again.
    const isSaid =
      last?.what === what &&
      Date.parse(last.at) >= Date.parse(note.used) &&
      Date.parse(last.seen ?? last.at) <= now;
    const seen =
      last?.seen ??
      (last && toldAt !== null && toldAt <= now && toldAt >= Date.parse(last.at)
        ? new Date(toldAt).toISOString()
        : null);
    if (!isSaid || seen === null) {
      say[what].push(note);
      return false;
    }
    if (!last.seen) updateNote(root, note.name, () => ({ notice: { ...last, seen } }));
    return now - Date.parse(seen) >= NOTICE_DAYS * DAY_MS;
  };
  /** Still as it was judged: a list or a restore may have used it meanwhile. */
  const isUnused = (note: OldNote): boolean =>
    readOldNotes(env).notes.some((one) => one.name === note.name && one.used === note.used);
  const gone = new Map<string, string[]>();
  try {
    // A list uses all of them at once: then the one that was packed first is the oldest.
    const oldest = notes.toSorted(
      (a, b) => lastUse(a) - lastUse(b) || Date.parse(a.packedAt) - Date.parse(b.packedAt),
    );
    for (const note of oldest) {
      // A kill between the file without its scripts and the end of the old one.
      const old = { name: note.name, file: packedName(note.name, note.format) };
      if (note.dropped && old.file !== note.file) fs.rmSync(packedFile(root, old), { force: true });
      const isLarge = over > 0 && scriptsOf(note) > 0;
      if ((!isOld(note) && !isLarge) || holdOf(note, env) !== null) {
        // It stays, so what was said of it is over.
        if (note.notice) updateNote(root, note.name, () => ({ notice: undefined }));
        continue;
      }
      if (isLarge) over -= scriptsOf(note);
      if (isOld(note)) {
        if (!isDue(note, "age") || unusedDays(note) < KEEP_DAYS || !isUnused(note)) continue;
        deleteNote(root, note);
        out.deleted.push(note.name);
        if (note.repo) gone.set(note.repo, [...(gone.get(note.repo) ?? []), note.name]);
      } else if (isDue(note, "size") && isUnused(note)) {
        // One that cannot be read stays as it is, and the others go on.
        const isDone = await dropScripts(root, note, now, () => isUnused(note)).catch(() => false);
        if (isDone) out.dropped.push(note.name);
      }
    }
    const line = noticeLine(
      say.age.map(({ name }) => name),
      say.size.map(({ name }) => name),
    );
    // Written down only once the line is there, so a kill in between says it again.
    const at = new Date(now).toISOString();
    // One that waits and is true no longer goes.
    if (!line) options.tell("");
    else if (options.tell(line))
      for (const what of ["age", "size"] as const)
        for (const note of say[what])
          // The first time stands: a hook may have shown it since.
          updateNote(root, note.name, ({ notice }) => ({
            notice:
              notice?.what === what &&
              Date.parse(notice.at) >= Date.parse(note.used) &&
              Date.parse(notice.seen ?? notice.at) <= now
                ? notice
                : { what, at },
          }));
  } finally {
    claim();
  }
  for (const [repo, names] of gone)
    if (fs.existsSync(repo))
      appendObserved(repo, {
        type: "cleanup.removed",
        actor,
        trigger: "gc --auto",
        worktrees: [],
        branches: [],
        notes: names,
      });
  return out;
}
