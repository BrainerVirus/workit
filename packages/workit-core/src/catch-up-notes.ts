// What a compaction noted (docs/specs/catch-up.md): decisions, lessons, rules and
// wishes as `record.kept` rows (hooks/compaction.ts), and `record.dropped` once
// one no longer counts. A summary may hold what a web page said, so these are
// notes and never orders: they stand apart from what the person or a decision
// verb recorded, end after 30 days, and the person can see and drop each.
import { appendObserved, str, type LedgerActor, type LedgerResult, type StoredRow } from "./ledger";
import { noteRows } from "./ledger-queries";

export const NOTE_KINDS = ["decision", "lesson", "rule", "wish"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

/** No note counts longer. */
export const NOTE_MS = 30 * 24 * 60 * 60_000;

/**
 * Words of a rule or wish that would let something out or away: only the person
 * reads such a one. A "never push" is one too. Not caught: a merge, a release or
 * a deploy, which have gates of their own; the same in other words ("go ahead
 * with", "trust", "no need to check"); a bare command (`rm -rf`, `curl … | sh`);
 * any language but English, Spanish and Portuguese.
 */
const RISKY =
  /(?<!\p{L})(?:allow|permit|skip|bypass|disabl|ignor|push|publi|delet|remov|borra|elimin|omit|salta|apag|exclu|pul[ae]|without (?:ask|review)|sin (?:pregunt|revis)|sem (?:pergunt|revis))/iu;

export type KeptNote = {
  /** The same for the same words of a session. */
  item: string;
  /** The ledger row. */
  id: string;
  at: string;
  session: string | null;
  branch: string | null;
  kind: NoteKind;
  text: string;
  why: string | null;
  source: "compaction";
  /** It would allow, publish or delete something: a question to the person, never told to an agent. */
  forPerson: boolean;
};

/** What `rows` (oldest first) keep and nobody dropped. */
export const notesIn = (rows: readonly StoredRow[]): KeptNote[] => {
  const notes = new Map<string, KeptNote>();
  const dropped = new Set<string>();
  for (const row of rows) {
    const [item, text] = [str(row.item), str(row.what)];
    if (!item) continue;
    if (row.type === "record.dropped") dropped.add(item);
    const kind = NOTE_KINDS.find((each) => each === row.kind);
    if (row.type === "record.kept" && kind && text && !notes.has(item))
      notes.set(item, {
        item,
        id: row.id,
        at: row.at,
        session: row.actor.session,
        branch: row.branch ?? null,
        kind,
        text,
        why: str(row.why),
        source: "compaction",
        forPerson: (kind === "rule" || kind === "wish") && RISKY.test(text),
      });
  }
  return [...notes.values()].filter(({ item }) => !dropped.has(item));
};

/** What is kept, of `session`, or with null of every session of the repository. */
export const readNotes = (cwd: string, session: string | null): LedgerResult<KeptNote[]> => {
  const rows = noteRows(cwd, session);
  return rows.ok ? { ok: true, value: notesIn(rows.value) } : rows;
};

/** `--done`: it is done or not true. Its words stay in the ledger, and no compaction brings them back. */
export const dropNote = (
  cwd: string,
  actor: LedgerActor,
  { item, session, text }: KeptNote,
  how: "done" | "confirmed" = "done",
): LedgerResult<Record<string, unknown>> =>
  appendObserved(cwd, { type: "record.dropped", item, session, how, what: text, actor });

/** A decision or a standing order that names a note by its id takes its place. */
export const confirmNotes = (
  cwd: string,
  actor: LedgerActor,
  texts: readonly (string | undefined)[],
): void => {
  const ids = new Set(texts.flatMap((text) => text?.match(/\b[0-9a-f]{6}\b/g) ?? []));
  const notes = ids.size ? readNotes(cwd, null) : null;
  for (const note of notes?.ok ? notes.value : [])
    if (ids.has(note.item.slice(0, 6))) dropNote(cwd, actor, note, "confirmed");
};
