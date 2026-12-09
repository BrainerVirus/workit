// `workit ledger void <id> --reason "<why>"` asked through a host's own
// prompt (#1130). Voiding a verdict is the user's act (#759): on OpenCode,
// whose permission prompt shows the call to the user in the TUI and the
// desktop app alike, the plugin asks on the call itself and the yes there is
// the user's decision for that one void. Every other host keeps the
// terminal-only rule: only the OpenCode plugin mints this ask, and the verb
// uses a ticket only when the OpenCode host recorded it.
import { createHash } from "node:crypto";
import { canonicalJson } from "../core/task-contract";
import { segmentsOf } from "../hooks/shell-words";
import { verbIndex } from "./call";
import type { InlineAsk } from "./inline";
import { releaseNotesCheckout } from "./release-notes-ask";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The one host whose prompt may approve a void. */
export const VOID_ASK_HOST = "opencode";

/**
 * The ask for voiding verdict `id` with `reason` in the checkout of `cwd`, as
 * the plugin shows it and the verb binds its yes: the id and reason, and the
 * checkout's git common dir, so a yes covers this one void in this
 * repository. Null when the checkout cannot be read or a field is empty.
 */
export const verdictVoidAsk = (id: string, reason: string, cwd: string): InlineAsk | null => {
  const checkout = releaseNotesCheckout(cwd);
  if (!checkout || !id.trim() || !reason.trim()) return null;
  const action = `workit ledger void ${id}`;
  return {
    kind: "verdict-void",
    action,
    text: `Yes voids verdict ${id} in ${checkout}, so it no longer counts toward any gate (a set verdict stops covering other repositories too):\n\n  reason: ${reason}\n\nThe void and its reason are recorded in the ledger; No voids nothing.`,
    argvHash: sha256(canonicalJson({ id, reason })),
    contentHash: sha256(canonicalJson({ id, reason, checkout })),
  };
};

/**
 * A plain `workit [--cwd <dir>] ledger void <id> --reason <why> [--json]`
 * call in `command`: its id, reason and the `--cwd` it names. Null for
 * anything else, a call inside a chain, pipe, substitution, redirect or
 * variable included: that call stays user-only and the verb refuses it.
 */
export const ledgerVoidCallIn = (
  command: string,
): { id: string; reason: string; cwd: string | null } | null => {
  const segments = segmentsOf(command, "posix");
  if (segments.length !== 1) return null;
  const [segment] = segments;
  if (
    segment.unanalyzable ||
    segment.redirects.length ||
    segment.subs?.length ||
    segment.stdin?.length ||
    segment.expands?.length ||
    segment.group ||
    segment.words[0] !== "workit"
  )
    return null;
  const { words } = segment;
  const at = verbIndex(words, 1);
  if (words[at] !== "ledger" || words[at + 1] !== "void") return null;
  let cwd: string | null = null;
  for (let index = 1; index < at; index += 1) {
    if (words[index] === "--cwd") cwd = words[index + 1] ?? null;
    else if (words[index]?.startsWith("--cwd=")) cwd = words[index].slice("--cwd=".length);
  }
  const ids: string[] = [];
  let reason: string | null = null;
  const rest = words.slice(at + 2);
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index];
    if (word === "--json") continue;
    if (word === "--reason") {
      reason = rest[index + 1] ?? null;
      index += 1;
    } else if (word.startsWith("--reason=")) reason = word.slice("--reason=".length);
    else if (word.startsWith("-")) return null;
    else ids.push(word);
  }
  return ids.length === 1 && reason !== null ? { id: ids[0], reason, cwd } : null;
};
