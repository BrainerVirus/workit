// `workit pr merge` in a workspace that does not grant merge, approved for
// that ONE call through a host's own prompt (#1149, user decision 2026-12-09,
// ledger mxg7g36z). On OpenCode, whose permission prompt shows the call to the
// user in the TUI and the desktop app alike, the plugin asks on the plain call
// itself, and the yes there stands in for the merge grant for this one merge:
// the merge still needs every other gate (CI, threads, the verdict), never
// takes `--unverified`, and no grant is written (`workit grant set` stays the
// user's own terminal step). Every other host keeps the grant: only the
// OpenCode plugin mints this ask, and the verb uses a ticket only when the
// OpenCode host recorded it.
import { createHash } from "node:crypto";
import { requireGrant } from "../autonomy";
import { canonicalJson } from "../core/task-contract";
import { mergeTarget } from "../forge/pr-args";
import { currentBranch } from "../git/rev";
import { segmentsOf } from "../hooks/shell-words";
import { verbIndex } from "./call";
import type { InlineAsk } from "./inline";
import { releaseNotesCheckout } from "./release-notes-ask";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The one host whose prompt may approve a merge the workspace does not grant. */
export const MERGE_GRANT_ASK_HOST = "opencode";

/**
 * Whether the merge grant is what stops a merge in `cwd`: merge is not granted
 * for its workspace (a missing account or an unreadable config is no grant a
 * yes stands in for).
 */
export const mergeNeedsGrant = (cwd: string): boolean => {
  try {
    const grant = requireGrant(cwd, "merge");
    return !grant.allowed && grant.reason === "grant_required";
  } catch {
    return false;
  }
};

/**
 * The ask for `workit pr merge <args>` in the checkout of `cwd`, as the plugin
 * shows it and the verb binds its yes: the call's words (`--json` aside), the
 * checkout's git common dir and its branch, so a yes covers this one call on
 * this branch in this repository. The PR is named as the verb reads it, and
 * not at all when the words do not settle it. Null when the checkout cannot be read.
 */
export const mergeGrantAsk = (
  args: readonly string[],
  cwd: string,
  workspace: string | null,
): InlineAsk | null => {
  const checkout = releaseNotesCheckout(cwd);
  if (!checkout) return null;
  const words = args.filter((word) => word !== "--json");
  const branch = currentBranch(cwd);
  const action = ["workit pr merge", ...words].join(" ");
  const target = mergeTarget(words);
  const which =
    target === null
      ? "a PR (which one cannot be told from its words)"
      : target.number === null
        ? `the PR of branch ${branch ?? "(detached)"}`
        : `PR #${target.number}`;
  return {
    kind: "merge-grant",
    action,
    text: [
      `Workspace ${workspace ? `"${workspace}"` : "(none)"} does not grant merge. Yes lets this one call merge ${which} in ${checkout}:`,
      "",
      `  ${action}`,
      "",
      "Workit still refuses unless CI passed, the threads are resolved and an accepted verdict covers the head. No grant is written: the next merge asks again. No merges nothing.",
    ].join("\n"),
    argvHash: sha256(canonicalJson(words)),
    contentHash: sha256(canonicalJson({ args: words, checkout, branch })),
  };
};

/**
 * A plain `workit [--cwd <dir>] pr merge … [--json]` call in `command`: its
 * words past `merge` and the `--cwd` it names. Null for anything else: a call
 * inside a chain, pipe, substitution, redirect or variable, or one with
 * `--unreported-ok` (that override has its own ask and needs the grant).
 */
export const mergeCallIn = (command: string): { words: string[]; cwd: string | null } | null => {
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
  if (words[at] !== "pr" || words[at + 1] !== "merge") return null;
  let cwd: string | null = null;
  for (let index = 1; index < at; index += 1) {
    if (words[index] === "--cwd") cwd = words[index + 1] ?? null;
    else if (words[index]?.startsWith("--cwd=")) cwd = words[index].slice("--cwd=".length);
  }
  const rest = words.slice(at + 2);
  if (rest.some((word) => word === "--cwd" || word.startsWith("--cwd="))) return null;
  if (rest.includes("--unreported-ok")) return null;
  return { words: rest, cwd };
};
