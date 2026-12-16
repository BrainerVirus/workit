// Commit message flavors: matchers plus history detection for the git.commit
// gate. Detection is deterministic (majority vote, no LLM): sample recent
// subjects, classify each, take the majority above threshold, else null so the
// caller falls back to the configured preset.

export type CommitFlavor = "conventional" | "gitmoji" | "ticket-prefix" | "freeform";
export type CommitFlavorPreset = CommitFlavor | "custom" | "auto";

/** The Conventional Commit types the conventional preset accepts. */
export const CONVENTIONAL_COMMIT_TYPES = [
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "revert",
] as const;

const CONVENTIONAL_RE = new RegExp(
  `^(${CONVENTIONAL_COMMIT_TYPES.join("|")})(\\(.+\\))?(!)?: .+`,
  "u",
);
const TICKET_RE = /^[A-Z]{2,}-\d+\b/;
const GITMOJI_RE = /^\p{Extended_Pictographic}/u;

export const matchCommitFlavor = (
  message: string,
  flavor: CommitFlavorPreset,
  pattern?: string,
): boolean => {
  const subject = message.split("\n", 1)[0] ?? "";
  switch (flavor) {
    case "conventional":
      return CONVENTIONAL_RE.test(subject);
    case "gitmoji":
      return GITMOJI_RE.test(subject);
    case "ticket-prefix":
      return TICKET_RE.test(subject);
    case "freeform":
      return subject.trim().length > 0;
    case "custom":
      if (!pattern) return false;
      try {
        return new RegExp(pattern).test(subject);
      } catch {
        return false;
      }
    case "auto":
      return subject.trim().length > 0;
  }
};

const DETECTABLE: CommitFlavor[] = ["conventional", "gitmoji", "ticket-prefix"];

export const detectCommitFlavor = (
  subjects: string[],
  threshold = 0.7,
): { flavor: CommitFlavor | null; confidence: number } => {
  if (subjects.length === 0) return { flavor: null, confidence: 0 };
  const votes = new Map<CommitFlavor, number>();
  for (const subject of subjects) {
    const hit = DETECTABLE.find((flavor) => matchCommitFlavor(subject, flavor));
    if (hit) votes.set(hit, (votes.get(hit) ?? 0) + 1);
  }
  let best: CommitFlavor | null = null;
  let count = 0;
  for (const [flavor, votesFor] of votes) {
    if (votesFor > count) {
      best = flavor;
      count = votesFor;
    }
  }
  const confidence = count / subjects.length;
  return best !== null && confidence >= threshold
    ? { flavor: best, confidence }
    : { flavor: null, confidence };
};

/** Words agents open a subject or a type with, mapped to the Conventional type they mean. */
const TYPE_SYNONYMS: Readonly<Record<string, string>> = {
  add: "feat",
  adds: "feat",
  added: "feat",
  feature: "feat",
  features: "feat",
  implement: "feat",
  implements: "feat",
  implemented: "feat",
  bug: "fix",
  bugfix: "fix",
  fixes: "fix",
  fixed: "fix",
  hotfix: "fix",
  security: "fix",
  doc: "docs",
  tests: "test",
  deps: "build",
  dep: "build",
  update: "chore",
  updates: "chore",
  updated: "chore",
  bump: "chore",
  remove: "refactor",
  removes: "refactor",
  removed: "refactor",
  cleanup: "refactor",
  perf: "perf",
};

const typeFor = (word: string): string | null => {
  const lower = word.toLowerCase();
  if ((CONVENTIONAL_COMMIT_TYPES as readonly string[]).includes(lower)) return lower;
  return TYPE_SYNONYMS[lower] ?? null;
};

/** `Fixed it` -> `fixed it`; an acronym or a camel-cased name (`2FA`, `OpenCode`) keeps its case. */
const lowerFirst = (text: string): string =>
  /^\p{Lu}\p{Ll}*(?:\s|$)/u.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;

/**
 * A Conventional rewrite of a refused subject, or null when none is evident:
 * a ticket prefix moves to the end (`KEY-123: fix x` -> `fix(<scope>): fix x
 * (KEY-123)`), an unknown type maps to its nearest (`security(db): x` ->
 * `fix(db): x`), and a bare subject gets the type its first word implies.
 */
export const conventionalRewrite = (subject: string): string | null => {
  let rest = subject.trim();
  const ticket = /^\[?([A-Z][A-Z0-9]+-\d+)\]?[:\s]\s*/u.exec(rest);
  if (ticket) rest = rest.slice(ticket[0].length);
  let type: string | null = null;
  let scope = "<scope>";
  let bang = "";
  const typed = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/u.exec(rest);
  if (typed) {
    type = typeFor(typed[1] ?? "");
    scope = typed[2] || scope;
    bang = typed[3] ?? "";
    rest = typed[4] ?? "";
  }
  rest = rest.trim();
  if (!rest) return null;
  type ??= typeFor(/^\S+/u.exec(rest)?.[0] ?? "");
  if (!type) return null;
  const head = `${type}(${scope})${bang}:`;
  return `${head} ${lowerFirst(rest)}${ticket ? ` (${ticket[1]})` : ""}`;
};

/**
 * The commit_style refusal for a subject the conventional style rejects,
 * `why` saying which policy: the allowed types and, when one is evident, the
 * rewritten subject as the retry.
 */
export const conventionalRefusal = (
  subject: string,
  why: string,
): { error: string; correction: string } => {
  const rewrite = conventionalRewrite(subject);
  const types = CONVENTIONAL_COMMIT_TYPES.join(", ");
  return {
    error: `commit_style: commit subject ${JSON.stringify(subject)} ${why}; the allowed types are ${types}`,
    correction: rewrite
      ? `workit git commit -m ${JSON.stringify(rewrite)} -- <paths>${rewrite.includes("(<scope>)") ? "  # name the scope, or drop (<scope>)" : ""}`
      : `workit git commit -m "<type>(<scope>): <subject>" -- <paths>  # <type> one of ${types}`,
  };
};
