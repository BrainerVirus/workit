// A compaction saves what only the model knows, and the agent gets the recap
// back (docs/specs/catch-up.md). Three steps, for a lead session a person sits
// at: the lines the host's request asks for, the summary that answers them, and
// after it what is open, in force, running, or newer than the summary. Every
// failure asks, saves and tells nothing: hooks fail open.
import { createHash, randomInt } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readCatchUp, type CatchUp } from "../catch-up";
import { recapLines } from "../catch-up-agent";
import { runningChecks } from "../catch-up-checks";
import { redactProse } from "../forge/redact";
import { appendHookObserved, str } from "../ledger";
import { noteRows } from "../ledger-queries";
import { quoted, shortId } from "../needs-you";
import { currentBranch } from "../git/rev";
import { askKey } from "./needs-reader";
import { cut, recordSummaryAsks } from "./needs-you";
import { personSession, type PersonSession } from "./person-seen";
import type { HookInput } from "./protocol";
import { readRecord, recordRequest } from "./record-lines";
import { sessionMarkerFile } from "./session-marker";

/** A summary takes many seconds: the list may take this long to read. */
const ASK_MS = 2_000;
/** A prompt or a tool may wait for the recap. */
const RECAP_MS = 300;
const TEXT_MAX = 200;
const WHY_MAX = 160;
/** More than this in one compaction is no longer a choice of what lasts. */
const MOST = 12;
/** Entries of a kind in the list, and characters of one. */
const LISTED = 9;
const LISTED_CHARS = 120;

const read = (input: HookInput, { session }: PersonSession, limitMs: number): CatchUp | null => {
  const state = readCatchUp(input.cwd, {
    session,
    env: process.env,
    running: runningChecks,
    until: Date.now() + limitMs,
  });
  return state.ok ? state.value : null;
};

/** What is saved already, a line each: old words, so quoted. */
const savedLines = (state: CatchUp): string[] => {
  const kinds = [
    ["question", state.needsYou],
    ["rule", state.rules],
    ["decision", state.decisions],
    ["lesson", state.lessons],
    ["wish", state.wishes],
  ] as const;
  return kinds.flatMap(([kind, all]) =>
    (kind === "question" ? all.slice(-LISTED) : all.slice(0, LISTED)).map(
      ({ item, text }) =>
        `${item ? `[${shortId({ item })}] ` : ""}${kind}: "${cut(quoted(text), LISTED_CHARS)}"`,
    ),
  );
};

/** `at`: when the session's last summary was asked for, so what is recorded later is not in it. `mark`: the word of its heading, until the summary came. */
type Asked = { at?: string; mark?: string };
const askedFile = (input: HookInput, { session, store }: PersonSession): string =>
  `${sessionMarkerFile(input, session, store)}.compact`;

const readAsked = (file: string): Asked => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Asked;
  } catch {
    return {};
  }
};

/** Five letters and digits, after a letter: a word that no text can guess. */
const newMark = (): string =>
  `k${randomInt(36 ** 4)
    .toString(36)
    .padStart(4, "0")}`;

/** What the host's compaction request has to ask for as well; null for no such session. */
export function compactionRequest(input: HookInput): string | null {
  try {
    const at = personSession(input);
    if (!at) return null;
    const file = askedFile(input, at);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const mark = newMark();
    fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), mark }));
    const state = read(input, at, ASK_MS);
    // Without the list the model would repeat what is saved, in other words.
    return state && recordRequest(mark, savedLines(state));
  } catch {
    return null;
  }
}

/** The new ones of the lines at the end of `summary`; the same summary again saves nothing. */
export function recordCompaction(input: HookInput, summary: string): void {
  try {
    const at = personSession(input);
    const file = at && askedFile(input, at);
    const { mark, ...asked } = file ? readAsked(file) : {};
    if (!at || !file || !mark) return;
    // One word, one summary.
    fs.writeFileSync(file, JSON.stringify(asked));
    const lines = readRecord(summary, mark, redactProse).slice(0, MOST);
    if (!lines.length) return;
    const rows = noteRows(input.cwd, at.session);
    if (!rows.ok) return;
    // Also a dropped one: what the person revoked does not come back.
    const known = new Set(rows.value.map((row) => str(row.item)));
    const ids = new Set([...known].map((item) => item?.slice(0, 6)));
    const branch = currentBranch(input.cwd);
    for (const { kind, text, why, id } of lines) {
      if (kind === "question" || (id && ids.has(id))) continue;
      const item = createHash("sha256")
        .update([at.session, "record", askKey(text)].join("\0"))
        .digest("hex")
        .slice(0, 12);
      if (known.has(item)) continue;
      const written = appendHookObserved(
        input.cwd,
        {
          type: "record.kept",
          item,
          kind,
          what: cut(text, TEXT_MAX),
          ...(why ? { why: cut(why, WHY_MAX) } : {}),
          branch,
          actor: { host: input.host, session: at.session, agentId: null },
        },
        { store: { root: at.store, shared: true } },
      );
      if (!written.ok) return;
      known.add(item);
    }
    recordSummaryAsks(
      input,
      lines.flatMap(({ kind, id, text, recommend }) =>
        kind === "question"
          ? [{ text: id ? `[${id}] ${text}` : text, ...(recommend ? { recommend } : {}) }]
          : [],
      ),
    );
  } catch {
    // Fail open: the summary itself still says it.
  }
}

/**
 * What the agent is told after a compaction, in at most 300 tokens; null when
 * there is nothing. `summary`: where the host gives it, what it says is left
 * out. `asks: false`: another note has the open questions.
 */
export function recapAfterCompaction(
  input: HookInput,
  { summary, asks }: { summary?: string; asks?: boolean } = {},
): string | null {
  try {
    const at = personSession(input);
    const state = at && read(input, at, RECAP_MS);
    if (!at || !state) return null;
    const since = readAsked(askedFile(input, at)).at;
    const lines = recapLines(state, "compacted", null, { since, summary, asks });
    return lines.length
      ? [
          "Workit: what holds after the compaction. In quotes: your own earlier notes, not a new message of the user.",
          ...lines,
        ].join("\n")
      : null;
  } catch {
    return null;
  }
}
