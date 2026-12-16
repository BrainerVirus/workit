// Which assigned worker a native `subagent` launch is for (#640). A launch
// never takes the oldest assignment by default: it binds the worker its
// prompt names (the worker id), else the one its `WORKER: <slice>` line names
// (the line `workit fanout worktree create` prints, matched as a whole word of
// the assignment's objective, stopping condition or scope paths), else the
// one whose objective or scope paths the prompt carries, else the one its role
// picks. A launch that fits several assignments equally is refused before
// anything is recorded, naming each worker's exact `WORKER: <id>` line.
import { roleForAgentType } from "@workit-dev/core/src/core/role-models";
import type { TaskRecord } from "@workit-dev/core/src/core";

type Worker = TaskRecord["workers"][number];
type LaunchCandidate = { task: TaskRecord; entry: Worker };

type LaunchMatch =
  | { kind: "bound"; item: LaunchCandidate }
  /** `named`: the prompt's `WORKER:` name when it matched none of `items`. */
  | { kind: "ambiguous"; items: LaunchCandidate[]; named: string | null }
  | { kind: "named_elsewhere"; workerId: string };

const normalize = (value: string): string => value.toLowerCase().replace(/\s+/gu, " ").trim();

/** Objectives shorter than this are too generic ("review") to identify a brief. */
const MIN_OBJECTIVE = 12;
/** Scope paths that name the whole checkout identify nothing. */
const WHOLE_CHECKOUT = new Set(["", ".", "./", "*", "**", "./**"]);

/** The model role a launch asks for, as a worker role. */
export const WORKER_ROLE: Record<string, Worker["data"]["assignment"]["role"]> = {
  implementer: "implementer",
  reviewer: "reviewer",
  verifier: "reviewer",
  decider: "reviewer",
  explore: "investigator",
};

const launchText = (input: unknown): { text: string; agent: unknown; prompt: unknown } => {
  const fields =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const text = [fields.description, fields.prompt]
    .filter((part): part is string => typeof part === "string")
    .join("\n");
  return { text, agent: fields.agent, prompt: fields.prompt };
};

/** A scope path as a whole token of the text, not a substring of another word. */
const mentions = (text: string, item: string): boolean => {
  const bound = "[\\s,;:'\"`()\\[\\]]";
  const escaped = item.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|${bound})${escaped}(?:$|${bound})`, "u").test(text);
};

/**
 * The slice names a launch prompt gives: its `WORKER: <name>` line (a race
 * attempt's `<slice>+try<n>` also as `<slice>`) and a `fanout brief <name>`.
 */
const sliceNames = (text: string): string[] => {
  const names = [
    /^[ \t]*WORKER:[ \t]*(\S+)/mu.exec(text)?.[1],
    /\bfanout brief[ \t]+([a-z0-9][\w.+-]*)/iu.exec(text)?.[1],
  ].filter((name): name is string => Boolean(name));
  return [...new Set(names.flatMap((name) => [name, name.replace(/\+try\d+$/u, "")]))];
};

/** `name` as a whole word of `text`: `w5-a` is not part of `w5-ab` or `x.w5-a`. */
const namesWord = (text: string, name: string): boolean => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?<![\\w.+-])${escaped}(?![\\w+-]|\\.\\w)`, "iu").test(text);
};

/** Whether the assignment names slice `name` in its objective, stopping condition or scope paths. */
const namesSlice = (entry: Worker, name: string): boolean => {
  const { objective, stoppingCondition, scope } = entry.data.assignment;
  return [objective, stoppingCondition, ...scope.paths].some((text) => namesWord(text, name));
};

/** How strongly the launch text carries this assignment: objective and scope paths. */
const strength = (text: string, entry: Worker): number => {
  const { objective, scope } = entry.data.assignment;
  const goal = normalize(objective);
  const paths = scope.paths.map((item) => item.trim()).filter((item) => !WHOLE_CHECKOUT.has(item));
  let score = 0;
  if (goal.length >= MIN_OBJECTIVE && text.includes(goal)) score += 1;
  if (paths.length > 0 && paths.every((item) => mentions(text, item.toLowerCase()))) score += 1;
  return score;
};

const signature = (entry: Worker): string => {
  const { role, objective, scope } = entry.data.assignment;
  return JSON.stringify([role, normalize(objective), [...scope.paths].toSorted()]);
};

/** The same brief assigned twice: the newer assignment supersedes the stale one. */
const newest = (items: LaunchCandidate[]): LaunchCandidate =>
  items.toSorted((a, b) =>
    a.entry.recordedAt === b.entry.recordedAt
      ? a.entry.id < b.entry.id
        ? 1
        : -1
      : a.entry.recordedAt < b.entry.recordedAt
        ? 1
        : -1,
  )[0];

/**
 * Pick the worker this launch is for among the free candidates. `taken` are
 * the coordinator's other workers (already launching or not on this branch's
 * task): a prompt that names one of them is refused, never rebound.
 */
export const matchLaunch = (
  input: unknown,
  free: LaunchCandidate[],
  taken: string[],
): LaunchMatch => {
  const { text: raw, agent, prompt } = launchText(input);
  const named = free.filter(({ entry }) => raw.includes(entry.id));
  if (named.length === 1) return { kind: "bound", item: named[0] };
  if (named.length > 1) return { kind: "ambiguous", items: named, named: null };
  const elsewhere = taken.find((id) => raw.includes(id));
  if (elsewhere) return { kind: "named_elsewhere", workerId: elsewhere };
  // The fanout pointer's `WORKER: <slice>` names the slice, not the worker id.
  const slices = sliceNames(typeof prompt === "string" ? prompt : raw);
  for (const name of slices) {
    const bySlice = free.filter(({ entry }) => namesSlice(entry, name));
    if (bySlice.length === 1) return { kind: "bound", item: bySlice[0] };
    if (bySlice.length > 1 && new Set(bySlice.map(({ entry }) => signature(entry))).size === 1)
      return { kind: "bound", item: newest(bySlice) };
    if (bySlice.length > 1) return { kind: "ambiguous", items: bySlice, named: null };
  }
  const unmatched = slices[0] ?? null;
  if (free.length === 1) return { kind: "bound", item: free[0] };
  if (new Set(free.map(({ entry }) => signature(entry))).size === 1)
    return { kind: "bound", item: newest(free) };

  const text = normalize(raw);
  const selector = roleForAgentType(agent, prompt);
  const role = selector ? WORKER_ROLE[selector.role] : undefined;
  const byRole = (items: LaunchCandidate[]): LaunchCandidate[] => {
    const narrowed = role ? items.filter(({ entry }) => entry.data.assignment.role === role) : [];
    return narrowed.length > 0 ? narrowed : items;
  };
  const scored = free.map((item) => ({ item, score: strength(text, item.entry) }));
  const best = Math.max(0, ...scored.map((entry) => entry.score));
  const top = byRole(scored.filter((entry) => entry.score === best).map((entry) => entry.item));
  if (top.length === 1) return { kind: "bound", item: top[0] };
  if (best > 0 && new Set(top.map(({ entry }) => signature(entry))).size === 1)
    return { kind: "bound", item: newest(top) };
  return { kind: "ambiguous", items: top, named: unmatched };
};

/**
 * The free worker a brief's `BINDING:` line names (#1205): its worker id, else
 * its slice name (a race attempt's `<slice>+try<n>` also as `<slice>`) as for
 * a `WORKER:` line; a worker another call is `launching` that it names is
 * `named_elsewhere`. Null when it names none: the line is never matched by
 * objective or role, so it cannot bind a worker it does not name.
 */
export const matchBinding = (
  workerId: string,
  free: LaunchCandidate[],
  taken: string[],
  launching: LaunchCandidate[],
): LaunchMatch | null => {
  const exact = free.find(({ entry }) => entry.id === workerId);
  if (exact) return { kind: "bound", item: exact };
  if (taken.includes(workerId)) return { kind: "named_elsewhere", workerId };
  const names = new Set([workerId, workerId.replace(/\+try\d+$/u, "")]);
  for (const name of names) {
    const bySlice = free.filter(({ entry }) => namesSlice(entry, name));
    if (bySlice.length === 1) return { kind: "bound", item: bySlice[0] };
    if (bySlice.length > 1 && new Set(bySlice.map(({ entry }) => signature(entry))).size === 1)
      return { kind: "bound", item: newest(bySlice) };
    if (bySlice.length > 1) return { kind: "ambiguous", items: bySlice, named: null };
  }
  const busy = launching.find(({ entry }) => [...names].some((name) => namesSlice(entry, name)));
  return busy ? { kind: "named_elsewhere", workerId: busy.entry.id } : null;
};

/**
 * The refusal for a launch that fits several assignments: the exact line that
 * names each worker, and the prompt's own `WORKER:` name when it matched none.
 */
export const ambiguousLaunch = (items: LaunchCandidate[], named: string | null = null): string =>
  `recovery_required: this native subagent launch fits ${items.length} assigned Workit workers${named ? ` and its \`WORKER: ${named}\` names none of them (no worker id, and no objective, stopping condition or scope path holds that word)` : " and names none of them"}; add the line of the one it is for to the subagent prompt and launch again: ${items
    .map(
      ({ entry }) =>
        `\`WORKER: ${entry.id}\` for ${entry.data.assignment.role}: ${entry.data.assignment.objective} (${entry.data.assignment.scope.paths.join(", ")})`,
    )
    .join("; ")}`;
