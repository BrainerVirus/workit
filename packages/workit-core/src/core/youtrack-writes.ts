// Idempotent YouTrack writes for `workit youtrack note|time|meeting` (S16
// review M4). Each comment or work item carries a deterministic marker,
// `<!-- workit-action:<sha256> -->`, derived from the request. Before writing,
// the issue is read back and a write whose marker is already present is
// skipped (`already_done`); after a write with an unknown outcome (a timeout
// after the server applied it), the read-back settles it; one it does not
// find may still land, so the record stays and a retry posts nothing for a while.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { ApprovalFields } from "../approvals/store";
import { youTrackWritesMode as writesModeFor, type YouTrackWritesMode } from "../autonomy";
import { resolveStateDir } from "./logger";
import { ownerRecord, withOwnedLock } from "./owned-lock";
import { writeFileAtomic } from "./safe-write";
import {
  classifyLockOwner,
  hostAwareLockTimeout,
  localLockHost,
  TASK_STORE_LOCK,
  type MetadataLock,
} from "./store-lock";
import { sha256 } from "./task-contract";
import { youTrackBaseUrl, youTrackWorkTimezone } from "./youtrack";
import { youTrackBackend, type OwnEntry, type YouTrackBackend } from "./youtrack-backend";

export type MarkerWhere = "comments" | "workItems";

/**
 * The marker for one request. It names youtrack.json's baseUrl (read without
 * the token file) so two instances never share a marker; with ytrack and no
 * baseUrl it names ytrack's default host.
 */
export const youTrackMarker = (request: Record<string, unknown>): string =>
  `<!-- workit-action:${sha256({ ...request, baseUrl: youTrackBaseUrl() ?? "ytrack:default" })} -->`;

export const withMarker = (text: string, marker: string): string =>
  `${text}${text ? "\n\n" : ""}${marker}`;

/** true/false when the read-back is conclusive, null when it is not. */
export async function markerPresent(
  issueId: string,
  marker: string,
  where: MarkerWhere,
  backend: YouTrackBackend = youTrackBackend(),
): Promise<boolean | null> {
  const read = await backend.texts(issueId, where);
  if (!read) return null;
  if (read.texts.some((text) => text.includes(marker))) return true;
  // A partial read may hide an older match: only a hit is conclusive then.
  return read.complete ? false : null;
}

type WriteResult = { ok: boolean; error?: string | null; data?: unknown };

export type OnceOutcome =
  | {
      status: "done" | "already_done" | "settled";
      data?: unknown;
      /** The pre-write read-back could not rule out an earlier copy (>1 page). */
      precheck?: "inconclusive";
    }
  | { status: "failed" | "unknown"; error: string; data?: unknown };

/**
 * Write at most once: skip when the marker is there, read back an unknown
 * outcome. A write another call may still be sending is `unknown` and names
 * the wait: its marker is not on the issue yet, so a second post would double it.
 */
export async function writeOnce(
  issueId: string,
  marker: string,
  where: MarkerWhere,
  write: () => Promise<WriteResult>,
  backend: YouTrackBackend = youTrackBackend(),
): Promise<OnceOutcome> {
  const claim = claimed.get(marker) ?? null;
  claimed.delete(marker);
  let known = false;
  try {
    const outcome = await writeUnlessSent(issueId, marker, where, write, backend, claim);
    known = outcome.status !== "unknown";
    return outcome;
  } finally {
    if (claim) closePending(marker, claim, known);
  }
}

async function writeUnlessSent(
  issueId: string,
  marker: string,
  where: MarkerWhere,
  write: () => Promise<WriteResult>,
  backend: YouTrackBackend,
  claim: Claim | null,
): Promise<OnceOutcome> {
  // Asked before the read: a write that lands during it is one the read can miss.
  const other = claim ? null : readPending(pendingFile(marker));
  const sibling = claim?.contentHash
    ? inFlightPending(issueId, where, claim.contentHash, marker)
    : null;
  const waiting = (other && stillSending(other.entry)) || sibling;
  const before = await markerPresent(issueId, marker, where, backend);
  if (before === true) return { status: "already_done" };
  if (waiting) return notPosted(waiting);
  if (before === null && claim?.earlier)
    return notPosted(
      `an earlier call may have posted this write (${claim.earlier.at}) and ${issueId} cannot be read to check; check it in YouTrack`,
    );
  const precheck = before === null ? { precheck: "inconclusive" as const } : {};
  if (claim) claim.sent = true;
  const result = await write();
  if (result.ok) return { status: "done", data: result.data, ...precheck };
  const outcome = (result.data as { outcome?: unknown } | undefined)?.outcome;
  if (outcome === "not_applied")
    return {
      status: "failed",
      error: result.error ?? "not applied",
      data: result.data,
    };
  if ((await markerPresent(issueId, marker, where, backend)) === true)
    return { status: "settled", ...precheck };
  // Not on the issue proves nothing yet: YouTrack may still be applying it.
  return {
    status: "unknown",
    error: result.error ?? "YouTrack gave no clear answer",
    data: result.data,
  };
}

const notPosted = (why: string): OnceOutcome => ({
  status: "unknown",
  error: `this call posted nothing: ${why}`,
  data: { outcome: "unknown", unblock: `${why}; then run this again` },
});

// ------------------------------------------------- asking first (#780)

export type { YouTrackWritesMode } from "../autonomy";

/**
 * autonomy.ts youTrackWritesMode (the one reader for the hooks and the
 * verbs) for a write that reaches `host`; by default youtrack.json's
 * baseUrl, the instance youTrackBackend() reaches, so under
 * youtrack.autoHosts a caller that posts there is `auto` only for an allowed host.
 */
export const youTrackWritesMode = (
  cwd: string,
  host: string | null = youTrackBaseUrl(),
): YouTrackWritesMode => writesModeFor(cwd, host);

/** What the user approves for one `workit youtrack` write: the issue, the text, the minutes, the day. */
export const youTrackApprovalFields = (input: {
  action: string;
  /** `{ issue }` for a comment or work item, `{ project }` for a new issue. */
  on: Record<string, string>;
  effect: string;
  subject: Record<string, unknown>;
}): ApprovalFields => ({
  kind: "youtrack-write",
  action: input.action,
  target: { tracker: youTrackBaseUrl() ?? "ytrack:default", ...input.on },
  effect: input.effect,
  subject: input.subject,
});

/** The yes for one comment: the fields `workit youtrack note <ISSUE> --markdown <text>` asks for. */
export const youTrackCommentApproval = (issueId: string, markdown: string): ApprovalFields =>
  youTrackApprovalFields({
    action: `workit youtrack note ${issueId}`,
    on: { issue: issueId },
    effect: `posts this comment on ${issueId}`,
    subject: { comment: markdown },
  });

/** The yes for one work item: the fields `workit youtrack time <ISSUE> --minutes <n>` asks for. */
export const youTrackTimeApproval = (
  issueId: string,
  item: { minutes: number; text: string; localDate: string },
): ApprovalFields =>
  youTrackApprovalFields({
    action: `workit youtrack time ${issueId} --minutes ${item.minutes}`,
    on: { issue: issueId },
    effect: `logs ${item.minutes} minutes on ${issueId} on ${item.localDate}`,
    subject: { minutes: item.minutes, text: item.text, date: item.localDate },
  });

// ------------------------------------------------- duplicate entries (#780)

const MARKER_TAIL = /\s*<!-- workit-action:[0-9a-f]{64} -->\s*$/u;

/** An entry's text without Workit's marker. */
export const withoutMarker = (text: string): string => text.replace(MARKER_TAIL, "").trim();

export type Wanted =
  | { where: "comments"; text: string }
  | { where: "workItems"; text: string; minutes: number; date: string };

/** Content fingerprint shared across verbs (e.g. `note` and `update`) for the same YouTrack write. */
export const wantedContentHash = (wanted: Wanted): string =>
  sha256(
    wanted.where === "comments"
      ? {
          where: "comments",
          text: wanted.text.trim(),
          baseUrl: youTrackBaseUrl() ?? "ytrack:default",
        }
      : {
          where: "workItems",
          text: wanted.text.trim(),
          minutes: wanted.minutes,
          date: wanted.date,
          baseUrl: youTrackBaseUrl() ?? "ytrack:default",
        },
  );

const DAY = /^\d{4}-\d{2}-\d{2}$/u;

/**
 * A work item's day as YYYY-MM-DD, or null. A day stays as it is; an epoch
 * (number or digits) or an ISO timestamp at UTC midnight is YouTrack's work
 * date, so its UTC day; any other timestamp is read in `timezone`.
 */
export const workItemDay = (value: unknown, timezone: string): string | null => {
  if (typeof value === "string" && DAY.test(value)) return value;
  const ms =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/u.test(value)
        ? Number(value)
        : typeof value === "string"
          ? Date.parse(value)
          : Number.NaN;
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (ms % 86_400_000 === 0) return date.toISOString().slice(0, 10);
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
  return DAY.test(day) ? day : null;
};

/**
 * The current user's entry that already says what `wanted` would post (same
 * text, and for a work item the same minutes and day), or null. `undefined`
 * when the entries could not be read: the caller says duplicates were not
 * checked, never that there are none.
 */
export async function findDuplicate(
  issueId: string,
  wanted: Wanted,
  backend: YouTrackBackend,
  timezone: string = youTrackWorkTimezone(),
): Promise<OwnEntry | null | undefined> {
  const entries = await backend.ownEntries(issueId, wanted.where);
  if (!entries) return undefined;
  const text = wanted.text.trim();
  return (
    entries.find(
      (entry) =>
        withoutMarker(entry.text) === text &&
        (wanted.where === "comments" ||
          (entry.minutes === wanted.minutes && workItemDay(entry.date, timezone) === wanted.date)),
    ) ?? null
  );
}

// ------------------------------------------------- interrupted writes (#780)

/** A write that started and has no known outcome yet. */
export type PendingWrite = {
  issueId: string;
  step: string;
  action: string;
  where: MarkerWhere;
  marker: string;
  at: string;
  /** Content fingerprint so another verb (`update` after `note`) sees the same write in flight. */
  contentHash?: string;
  /** The process sending it; null once it ended without an answer (at `at`). Absent on older records. */
  owner?: MetadataLock | null;
};

const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const pendingDir = (): string => path.join(resolveStateDir(), "youtrack", "pending");
const pendingFile = (marker: string): string =>
  path.join(pendingDir(), `${sha256(marker).slice(0, 32)}.json`);

const LOCK_WAIT_MS = 5_000;
const withPendingLock = <T>(file: string, fn: () => T): T | null =>
  withOwnedLock(`${file}.lock`, hostAwareLockTimeout(LOCK_WAIT_MS), fn);

/**
 * How long a write without a known outcome may still land. A killed call
 * leaves its ytrack running: ytrack's own limit is 60 s, after a read-back of
 * at most as long. A call that lost the answer leaves YouTrack applying it.
 * Until then an absent marker proves nothing.
 */
const MAY_LAND_MS = 2 * 60_000;

/** A write this process noted in `rememberPending`, until `writeOnce` closes it. */
type Claim = {
  nonce: string;
  /** The unsettled record of the same write that this one replaced. */
  earlier: PendingWrite | null;
  contentHash?: string;
  sent: boolean;
};
const claimed = new Map<string, Claim>();

/**
 * Whether another in-flight or recently unknown pending write targets the same
 * issue, target (`comments`/`workItems`) and content (e.g. `note` followed by
 * `update` with the same markdown). Returns the wait reason, or null.
 */
export function inFlightPending(
  issueId: string,
  where: MarkerWhere,
  contentHash: string,
  excludeMarker?: string,
): string | null {
  let names: string[];
  try {
    names = readdirSync(pendingDir()).filter((name) => name.endsWith(".json"));
  } catch {
    return null;
  }
  for (const name of names) {
    const entry = readPending(path.join(pendingDir(), name))?.entry;
    if (!entry) continue;
    if (excludeMarker !== undefined && entry.marker === excludeMarker) continue;
    if (entry.issueId !== issueId || entry.where !== where) continue;
    if (entry.contentHash !== contentHash) continue;
    const waiting = stillSending(entry);
    if (waiting) return waiting;
  }
  return null;
}

/** Why the write may still land, and how long to wait; null once its absence proves it did not. */
const stillSending = ({ owner, at }: PendingWrite): string | null => {
  const age = Date.now() - Date.parse(at);
  if (owner && classifyLockOwner(owner, age, localLockHost(), TASK_STORE_LOCK).state !== "stale")
    return `another workit call (pid ${owner.pid}, started ${at}) is still sending this write; wait for it to end and do not post it again`;
  return age < MAY_LAND_MS
    ? `a call sent this write (${at}) and got no answer, so it may still land; wait until ${new Date(Date.parse(at) + MAY_LAND_MS).toISOString()} and do not post it again before`
    : null;
};

const isPending = (value: unknown): value is PendingWrite => {
  const entry = value as Partial<PendingWrite> | null;
  return (
    !!entry &&
    [entry.issueId, entry.step, entry.action, entry.marker, entry.at].every(
      (field) => typeof field === "string",
    ) &&
    (entry.where === "comments" || entry.where === "workItems")
  );
};

/** The record and its exact bytes; `entry` is null when they are no record, the whole when it is gone. */
const readRecord = (file: string): { raw: string; entry: PendingWrite | null } | null => {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    return { raw, entry: isPending(value) ? value : null };
  } catch {
    return { raw, entry: null };
  }
};

const readPending = (file: string): { entry: PendingWrite } | null => {
  const entry = readRecord(file)?.entry;
  return entry ? { entry } : null;
};

const writePending = (entry: PendingWrite): void =>
  writeFileAtomic(pendingFile(entry.marker), `${JSON.stringify(entry, null, 2)}\n`);

/**
 * Note a write before it is sent, so a killed or timed-out call is settled
 * next time. A write that may still land keeps its record, and `writeOnce`
 * then posts nothing. `writeOnce` closes the record it was given here.
 */
export const rememberPending = (write: Omit<PendingWrite, "at" | "owner">): void => {
  mkdirSync(pendingDir(), { recursive: true });
  const file = pendingFile(write.marker);
  const noted = withPendingLock(file, () => {
    const earlier = readPending(file)?.entry ?? null;
    if (earlier && stillSending(earlier)) return true;
    const owner = ownerRecord();
    writePending({ ...write, at: new Date().toISOString(), owner });
    claimed.set(write.marker, {
      nonce: owner.nonce,
      earlier,
      ...(write.contentHash ? { contentHash: write.contentHash } : {}),
      sent: false,
    });
    return true;
  });
  if (!noted) throw new Error(`${file}.lock is held by another workit call; nothing was posted`);
};

/**
 * Close this call's own record: gone once the outcome is known, else kept with
 * no owner and dated now, when YouTrack may last have been handed the write.
 */
const closePending = (marker: string, claim: Claim, known: boolean): void => {
  const file = pendingFile(marker);
  try {
    withPendingLock(file, () => {
      const entry = readPending(file)?.entry;
      if (entry?.owner?.nonce !== claim.nonce) return;
      if (!known && claim.sent)
        writePending({ ...entry, owner: null, at: new Date().toISOString() });
      else if (!known && claim.earlier) writePending(claim.earlier);
      else rmSync(file, { force: true });
    });
  } catch {
    // The write's outcome matters more; the next call settles the record.
  }
};

/** Move a record that cannot be read out of the way, and say where it went. */
const setAside = (file: string): EarlierWrite => {
  const at = statSync(file, { throwIfNoEntry: false })?.mtime ?? new Date();
  let where = `${file}.corrupt`;
  try {
    renameSync(file, where);
  } catch {
    where = file;
  }
  return {
    issueId: "unknown",
    step: "unreadable record",
    action: "YouTrack write",
    at: at.toISOString(),
    landed: null,
    waiting: `its record is corrupt, so its outcome is not known; it is set aside as ${where}`,
  };
};

export type EarlierWrite = Omit<PendingWrite, "marker" | "where" | "owner"> & {
  /** true: it landed; false: it did not; null: still unknown (kept for the next call). */
  landed: boolean | null;
  /** Set while it may still be on its way: who sends it and how long to wait. */
  waiting?: string;
};

/**
 * Read back every write an earlier call started but never settled (an
 * interrupt, a crash, a lost reply) and say whether it landed. Settled ones
 * are forgotten; unknown ones stay for the next call. One that may still be
 * on its way is `waiting`, never "did not land".
 */
export async function settlePending(backend: YouTrackBackend): Promise<EarlierWrite[]> {
  let names: string[];
  try {
    names = readdirSync(pendingDir()).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const out: EarlierWrite[] = [];
  for (const name of names) {
    const file = path.join(pendingDir(), name);
    const record = readRecord(file);
    if (!record) continue;
    const { raw, entry } = record;
    if (!entry) {
      out.push(setAside(file));
      continue;
    }
    // Asked before the read: a write that lands during it is one the read can miss.
    const sending = stillSending(entry);
    const read = await markerPresent(entry.issueId, entry.marker, entry.where, backend);
    const waiting = read === true ? null : sending;
    const landed = waiting ? null : read;
    const settled = landed !== null || Date.now() - Date.parse(entry.at) > PENDING_MAX_AGE_MS;
    // Its own call may have settled it, or sent it again, during the read.
    const same = withPendingLock(file, () => {
      if (readRecord(file)?.raw !== raw) return false;
      if (settled && !waiting) rmSync(file, { force: true });
      return true;
    });
    if (same === false) continue;
    out.push({
      issueId: entry.issueId,
      step: entry.step,
      action: entry.action,
      at: entry.at,
      landed,
      ...(waiting ? { waiting } : {}),
    });
  }
  return out;
}
