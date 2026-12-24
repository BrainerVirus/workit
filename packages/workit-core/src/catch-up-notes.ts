// What a session keeps beside its questions (docs/specs/catch-up.md): decisions,
// lessons, rules and wishes of the person, as `record.kept` rows that the hook
// of a compaction writes (hooks/compaction.ts), and `record.dropped` once one no
// longer counts. Worked out from the rows at each read.
import { appendObserved, str, type LedgerActor, type LedgerResult, type StoredRow } from "./ledger";
import { noteRows } from "./ledger-queries";

export const NOTE_KINDS = ["decision", "lesson", "rule", "wish"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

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
      });
  }
  return [...notes.values()].filter(({ item }) => !dropped.has(item));
};

/** What is kept, of `session`, or with null of every session of the repository. */
export const readNotes = (cwd: string, session: string | null): LedgerResult<KeptNote[]> => {
  const rows = noteRows(cwd, session);
  return rows.ok ? { ok: true, value: notesIn(rows.value) } : rows;
};

/** `--done`: the person revoked it, or it is done. Its words stay in the ledger, and no compaction brings them back. */
export const dropNote = (
  cwd: string,
  actor: LedgerActor,
  { item, session, text }: KeptNote,
): LedgerResult<Record<string, unknown>> =>
  appendObserved(cwd, { type: "record.dropped", item, session, what: text, actor });
