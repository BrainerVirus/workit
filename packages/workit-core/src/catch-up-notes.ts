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
 * Words of a note that would let something out or away, in English, Spanish and
 * Portuguese: only the person reads such a one, whatever its kind, since a page
 * may call its order a decision. A "never push" is one too. Not caught: the same
 * in other words ("go ahead with", "trust", "no need to check"), other languages.
 */
const RISKY = new RegExp(
  String.raw`(?<!\p{L})(?:${[
    "allow|permit|skip|omit|salta|pul[ae]|bypass|ignor|sudo",
    "disabl|desactiv|deshabilit|desativ|desabilit",
    "forc|forz|fuerz|forç",
    "push|publi|merg|fusion|mescl",
    "releas|lanza|lanc|lanç|libera|deploy|despl[ie]+g|implant",
    "delet|remov|borra|elimin|apag|exclu",
    "without (?:ask|review)|sin (?:pregunt|pedir|consult|revis)|sem (?:pergunt|pedir|consult|revis)",
  ].join("|")})`,
  "iu",
);
/** A shell command: code of several words, an option, a pipe into a shell, or a known command with what it does. */
const COMMAND =
  /`[^`]*(?:[\s|;&$>][^`]*|\.sh)`|(?<=\w\s)--?[a-z]|\|\s*(?:ba|z)?sh\b|&&|\$\(|(?<![\w-])(?:(?:curl|wget|chmod|chown|rm|npx|bunx)\s+\S|(?:npm|pnpm|yarn|bun|pip3?)\s+(?:run|i|ci|install|add|x|exec|test|dlx)\b|(?:git|gh|docker|kubectl)\s+(?:add|api|apply|branch|checkout|clean|commit|config|exec|pr|rebase|reset|rm|run|switch|tag)\b)/i;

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
  /** It names a risky step or a command: a question to the person, never told to an agent. */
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
        forPerson: [text, str(row.why) ?? ""].some(
          (each) => RISKY.test(each) || COMMAND.test(each),
        ),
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
