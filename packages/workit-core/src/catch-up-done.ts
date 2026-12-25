// The Done part of the catch-up (docs/specs/catch-up.md): what merged, grouped
// by the kind in each PR's title, and what was released.

import { redactText } from "./forge/redact";

export type Merged = {
  pr: number;
  at: string;
  /** As written on the forge; null when no row has it. */
  title: string | null;
  branch: string | null;
  sha: string | null;
  /** After the person was last here. */
  isNew: boolean;
};

export type Kind = "fixes" | "new" | "inside" | "undone" | "other";
const KINDS: readonly Kind[] = ["fixes", "new", "inside", "undone", "other"];

/** Where a kind of change that nobody sees from outside is counted, when it is no scope of its own. */
const INSIDE: Readonly<Record<string, string>> = {
  test: "tests",
  refactor: "less code",
  docs: "docs",
  chore: "upkeep",
  ci: "upkeep",
  build: "upkeep",
  style: "upkeep",
};

const CONVENTIONAL = /^([a-z]+)(?:\(([^)]*)\))?!?:\s+(\S.*)$/iu;

/** A branch as words: "fix/setup-installer" is "setup installer". */
export const pieceName = (branch: string | null): string | null =>
  // Before a secret is cut into words that nobody knows as one.
  redactText(branch ?? "")
    .replace(/^[^/]+\//u, "")
    .replaceAll(/[-_/]+/gu, " ")
    .trim() || null;

type Read = { kind: Kind; area: string | null; text: string };

/** The kind, the area and the plain words of a merged title. */
export const readTitle = ({ title, branch, pr }: Pick<Merged, "title" | "branch" | "pr">): Read => {
  const text = title?.trim() || pieceName(branch) || `#${pr}`;
  const undone = /^revert[\s:(]+(?:[^)]*\):\s*)?"?(.+?)"?$/iu.exec(text);
  if (undone)
    return { kind: "undone", area: null, text: readTitle({ title: undone[1], branch, pr }).text };
  const [, type, scope, words] = CONVENTIONAL.exec(text) ?? [];
  const area = scope?.trim().replaceAll(/[-_/]+/gu, " ") || null;
  const name = type?.toLowerCase();
  if (name === "fix" || name === "perf") return { kind: "fixes", area, text: words };
  if (name === "feat") return { kind: "new", area, text: words };
  if (name && Object.hasOwn(INSIDE, name))
    return {
      kind: "inside",
      area: (INSIDE[name] === "upkeep" && area) || INSIDE[name],
      text: words,
    };
  return { kind: "other", area: null, text };
};

export type Group = {
  kind: Kind;
  count: number;
  /** Largest first; what has no area is in `count` only. */
  areas: { name: string; count: number }[];
  /** The plain words of each, newest first. */
  texts: string[];
};

/** Every merge is in exactly one group, so the counts add up. */
export const groupMerges = (merges: readonly Merged[]): Group[] => {
  const read = merges.map(readTitle);
  return KINDS.flatMap((kind): Group[] => {
    const own = read.filter((each) => each.kind === kind);
    if (!own.length) return [];
    const areas = new Map<string, number>();
    for (const { area } of own) if (area) areas.set(area, (areas.get(area) ?? 0) + 1);
    return [
      {
        kind,
        count: own.length,
        areas: [...areas]
          .map(([name, count]) => ({ name, count }))
          .toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
        texts: own.map((each) => each.text).toReversed(),
      },
    ];
  });
};
