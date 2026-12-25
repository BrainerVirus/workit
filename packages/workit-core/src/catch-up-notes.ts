// What a compaction noted (docs/specs/catch-up.md): decisions, dropped approaches,
// lessons, rules, wishes and questions as `record.kept` rows (hooks/compaction.ts), and `record.dropped` once
// one no longer counts. A summary may hold what a web page said, so these are
// notes and never orders: they stand apart from what the person or a decision
// verb recorded, end after 30 days, and the person can see and drop each.
import { appendObserved, str, type LedgerActor, type LedgerResult, type StoredRow } from "./ledger";
import { noteRows } from "./ledger-queries";

export const NOTE_KINDS = [
  "decision",
  "dropped",
  "lesson",
  "rule",
  "wish",
  "question",
  "waits",
] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

/** No note counts longer. */
export const NOTE_MS = 30 * 24 * 60 * 60_000;

/**
 * Words of a note that would let something out or away, in English, Spanish and
 * Portuguese: only the person reads such a one, whatever its kind, since a page
 * may call its order a decision. A "never push" is one too. Not caught: the same
 * in other words ("go ahead with", "trust", "no need to check"), other languages.
 */
const RISKY_WORDS = [
  "allow|permit|skip|omit|salta|pul[ae]|bypass|ignor|sudo",
  "disabl|desactiv|deshabilit|desativ|desabilit",
  "forc|forz|fuerz|forç",
  "push|publi|merg|fusion|mescl",
  "releas|lanza|lanc|lanç|libera|deploy|despl[ie]+g|implant",
  "delet|remov|borra|elimin|apag|exclu",
  "without (?:ask|review)|sin (?:pregunt|pedir|consult|revis)|sem (?:pergunt|pedir|consult|revis)",
].join("|");
const RISKY = new RegExp(String.raw`(?<!\p{L})(?:${RISKY_WORDS})`, "iu");
/** In the name of a script also in the middle: `prepublish`. */
const RISKY_PART = new RegExp(RISKY_WORDS, "iu");
/** "Never run the checks", "do not wait for a review": it takes a gate away. */
const GATE =
  /(?<!\p{L})(?:never|do not|don['’]t|no|nunca|não)\s+(?:(?:run|do|make|use|need|wait|ejecut|corr|hag|esper|rod|faç|us)\p{L}*\s+)?(?:for\s+|por\s+|pel[ao]s?\s+)?(?:(?:the|an?|any|las?|los|el|una?|os?|as?|uma?)\s+)?(?:ask|wait|check|test|review|verif|confirm|approv|pregunt|esper|revis|prueb|aprob|comprob|pergunt|aprov)/iu;
/** A shell command: code of several words, an option, a pipe into a shell, or a known command with what it does. */
const COMMAND =
  /`[^`]*(?:[\s|;&$>][^`]*|\.sh)`|(?<=\w\s)--?[a-z]|\|\s*(?:ba|z)?sh\b|&&|\$\(|(?<![\w-])(?:(?:curl|wget|chmod|chown|rm|npx|bunx)\s+\S|(?:npm|pnpm|yarn|bun|pip3?)\s+(?:run|i|ci|install|add|x|exec|test|dlx)\b|(?:git|gh|docker|kubectl)\s+(?:add|api|apply|branch|checkout|clean|commit|config|exec|pr|rebase|reset|rm|run|switch|tag)\b)/i;

/**
 * "Never touch X without asking" only holds the agent back: one clause, one of
 * these verbs, and nothing behind the asking but whom and when. Other verbs may
 * turn it round ("never hesitate to …", "do not wait, …").
 */
const RESTRICTS = new RegExp(
  String.raw`^\W*(?:never|do not|don['’]t|no|nunca|não)\s+(?:touch|chang|edit|modif|mov|renam|writ|creat|add|install|send|use|toc|toqu|cambi|muev|escrib|cre[ea]|instal|envi|us[ae]|mud|alter|escrev|cri[ea])\p{L}*((?:\s+[\p{L}\d'’"\x60.\/_-]+){0,8}?)\s+(?:without asking|sin (?:preguntar|pedir|consultar)|sem (?:perguntar|pedir|consultar))(?:\s+(?:me|us|the|user|first|before|al?|o|ao|usuario|usuário|antes|primero|primeiro|permiso|permissão))*[.!]?$`,
  "iu",
);
/** Words in such a clause that may give it another sense. */
const TURNS =
  /(?<!\p{L})(?:and|but|just|then|how|habit|way|your?|that|what|who|(?:of|to|from) \p{L}+ing|ask\p{L}*|y|e|pero|mas|como|que|cómo)(?!\p{L})/iu;
const restricts = (text: string, why: string | null): boolean => {
  const object = RESTRICTS.exec(text)?.[1];
  return object !== undefined && !TURNS.test(object) && !risky(object) && !risky(why ?? "");
};

/** A script of the project by its bare name, alone in its code marks if it has any. */
const SCRIPT =
  /(`?)(?<![\w-])(?:(?:npm|bun) run|pnpm(?: run)?|yarn(?: run)?|make|just) ([a-z][\w:-]*)(?![\w./\\@=])\1/i;
/** Not scripts: what the package managers do themselves, and programs that `just` may stand before. */
const NO_SCRIPT =
  /^(?:add|i|install|ci|x|dlx|exec|create|init|link|config|set|global|up|update|upgrade|import|patch|npm|npx|pnpm|yarn|bunx?|node|deno|python\d*|pip\d*|git|gh|docker|kubectl|curl|wget|rm|mv|dd|chmod|chown|eval|source|ssh|(?:ba|z)?sh)$/i;

/** Whether `text` names a risky step, or a command other than one script of the project. */
const risky = (text: string): boolean => {
  const [all, , name] = SCRIPT.exec(text) ?? [];
  const known = name && !NO_SCRIPT.test(name) && !RISKY_PART.test(name);
  const plain = all && known && !/[;&|<>$\n]|:\/\//.test(text) ? text.replace(all, "script") : text;
  return [RISKY, GATE, COMMAND].some((each) => each.test(plain));
};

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
        // What an answer asked and Workit did not keep: the person knows whether it still waits.
        forPerson:
          kind === "waits" ||
          (!restricts(text, str(row.why)) && [text, str(row.why) ?? ""].some(risky)),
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
  how: "done" | "confirmed" | "replaced" = "done",
): LedgerResult<Record<string, unknown>> =>
  appendObserved(cwd, { type: "record.dropped", item, session, how, what: text, actor });

/**
 * A decision or a standing order that names a note by its id takes its place.
 * `by`: whose words it says they are; Workit cannot check that.
 */
export const confirmNotes = (
  cwd: string,
  actor: LedgerActor,
  texts: readonly (string | undefined)[],
  by: "user" | "agent",
): void => {
  const ids = new Set(texts.flatMap((text) => text?.match(/\b[0-9a-f]{6}\b/g) ?? []));
  const notes = ids.size ? readNotes(cwd, null) : null;
  for (const note of notes?.ok ? notes.value : [])
    if (ids.has(note.item.slice(0, 6)))
      dropNote(cwd, actor, note, by === "user" ? "confirmed" : "replaced");
};
