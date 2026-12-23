// Which assigned worker a native `subagent` launch is for (#640). A launch
// never takes the oldest assignment by default: it binds the worker its
// prompt names (the worker id), else the one its `WORKER: <slice>` line names
// (the line `workit fanout worktree create` prints, matched as a whole word of
// the assignment's objective, stopping condition or scope paths), else the
// one whose objective or scope paths the prompt carries, else the one its role
// picks. A launch that fits several assignments equally is refused before
// anything is recorded, naming each worker's exact `WORKER: <id>` line.
// A launch that names a Workit worktree (its `WORKTREE:` line, or a planned
// slice) has a target: only an assignment that is evidently for it binds, and
// with none the lifecycle assigns the worker itself.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseWorktreeLine, unquoted } from "@workit-dev/core/src/core/worker-binding";
import { listFanouts, type Slice } from "@workit-dev/core/src/fanout";
import { gitCommonDir } from "@workit-dev/core/src/git/rev";
import { FANOUT_TOKEN_FILE } from "@workit-dev/core/src/hooks/worktree-confine";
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
 * The slice names a launch prompt gives, outside its quotes: its `WORKER: <name>` line (a race
 * attempt's `<slice>+try<n>` also as `<slice>`) and a `fanout brief <name>`.
 */
const sliceNames = (prompt: string): string[] => {
  const text = unquoted(prompt);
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

const SHIPPED_AGENT = /^workit-(?:implementer|verifier|reviewer|decider|babysitter)$/u;

/** An agent Workit does not ship (`general`, `explore`, a user's own, or none named): it needs no assignment. */
export const isNativeAgent = (agent: unknown): boolean =>
  typeof agent !== "string" || !SHIPPED_AGENT.test(agent);

/**
 * The waiting workers a native agent's launch names itself, outside quotes,
 * so that nothing is guessed: by id on a `WORKER:` or `WORKIT WORKER ID:`
 * line, else the one worker of `free` whose slice that line names or whose
 * whole objective is a line of the prompt. Empty: it runs without a worker.
 */
export const namedWorkers = (
  input: unknown,
  waiting: LaunchCandidate[],
  free: LaunchCandidate[],
): LaunchCandidate[] => {
  const text = unquoted(launchText(input).text);
  const names = [...text.matchAll(/^[ \t]*(?:WORKER|WORKIT WORKER ID):[ \t]*(\S+)/gmu)].map(
    (match) => match[1],
  );
  const byId = waiting.filter(({ entry }) => names.includes(entry.id));
  if (byId.length > 0) return byId;
  const lines = new Set(
    text.split("\n").map((line) => normalize(line.replace(/^[ \t]*[A-Z]+:/u, ""))),
  );
  const evident = free.filter(({ entry }) => {
    const goal = normalize(entry.data.assignment.objective);
    return (
      names.some((name) => namesSlice(entry, name.replace(/\+try\d+$/u, ""))) ||
      (goal.length >= MIN_OBJECTIVE && lines.has(goal))
    );
  });
  return new Set(evident.map(({ entry }) => signature(entry))).size === 1 ? evident : [];
};

/** The worktree a launch works in, and the planned slice that owns it, if any. */
export type LaunchTarget = { worktree: string; slice: Slice | null };

const realPath = (value: string): string => {
  try {
    return realpathSync.native(value);
  } catch {
    return path.resolve(value);
  }
};

/**
 * `named` as a real path when `workit fanout worktree create` made it for
 * `root`'s repository (its git admin dir holds the fanout token), else null.
 */
export const workitWorktree = (root: string, named: string): string | null => {
  try {
    if (!path.isAbsolute(named)) return null;
    const real = realpathSync.native(named);
    const admin = /^gitdir:\s*(.+?)\s*$/mu.exec(readFileSync(path.join(real, ".git"), "utf8"))?.[1];
    if (!admin || !existsSync(path.resolve(real, admin, FANOUT_TOKEN_FILE))) return null;
    const [own, other] = [gitCommonDir(root), gitCommonDir(real)];
    return own !== null && other !== null && realPath(own) === realPath(other) ? real : null;
  } catch {
    return null;
  }
};

/**
 * What a launch prompt works on: the Workit worktree its `WORKTREE:` line
 * names, else the made worktree of the one planned slice it names (`WORKER:`,
 * `fanout brief <slice> --name <plan>`, or `binding`, a BINDING: line's name).
 * `create` is the command that makes a planned slice's missing worktree.
 */
export const launchTarget = (
  root: string,
  input: unknown,
  binding: string | null = null,
): { target: LaunchTarget | null; create: string | null } => {
  const none = { target: null, create: null };
  const { prompt } = launchText(input);
  if (typeof prompt !== "string") return none;
  const line = parseWorktreeLine(prompt);
  const names = [...sliceNames(prompt), ...(binding === null ? [] : [binding])];
  if (line === null && names.length === 0) return none;
  const worktree = line === null ? null : workitWorktree(root, line);
  const listed = listFanouts(root);
  const plan = /\bfanout brief[^\n`]*?--name[ \t]+['"]?([\w.@%+=:,/-]+)/u.exec(
    unquoted(prompt),
  )?.[1];
  const planned = (listed.ok ? listed.data : []).flatMap((entry) =>
    entry.slices.map((slice) => ({ plan: entry.name, slice })),
  );
  if (worktree !== null) {
    const owners = planned.filter(({ slice }) => realPath(slice.worktree) === worktree);
    const owner = owners.find((entry) => entry.plan === plan) ?? owners[0];
    return { target: { worktree, slice: owner?.slice ?? null }, create: null };
  }
  const hits = planned.filter(
    (entry) => names.includes(entry.slice.id) && (plan === undefined || entry.plan === plan),
  );
  if (hits.length !== 1) return none;
  const { slice, plan: name } = hits[0];
  // A line naming some other directory is not the slice's worktree.
  if (line !== null && realPath(line) !== realPath(slice.worktree)) return none;
  const made = workitWorktree(root, slice.worktree);
  return made === null
    ? { target: null, create: `workit fanout worktree create ${slice.id} --name ${name}` }
    : { target: { worktree: made, slice }, create: null };
};

/** The worktree a worker's assignment records, or null. */
export const worktreeOf = (entry: Worker): string | null =>
  parseWorktreeLine(entry.data.assignment.scope.description);

const targetNames = ({ worktree, slice }: LaunchTarget): string[] => [
  ...(slice ? [slice.id] : []),
  path.basename(worktree),
];

/** The prompt's `WORKER:` name when it names neither the target's slice nor one of `workers`. */
export const unknownWorker = (
  input: unknown,
  target: LaunchTarget,
  workers: string[],
): string | null => {
  const name = /^[ \t]*WORKER:[ \t]*(\S+)/mu.exec(unquoted(launchText(input).text))?.[1];
  if (!name || workers.includes(name)) return null;
  return targetNames(target).includes(name.replace(/\+try\d+$/u, "")) ? null : name;
};

/** The worker a launch names by id although its assignment records another worktree than the target's. */
export const misplacedWorker = (
  input: unknown,
  target: LaunchTarget,
  items: LaunchCandidate[],
): { workerId: string; recorded: string } | null => {
  const { text } = launchText(input);
  for (const { entry } of items) {
    const recorded = worktreeOf(entry);
    if (recorded !== null && recorded !== target.worktree && text.includes(entry.id))
      return { workerId: entry.id, recorded };
  }
  return null;
};

/**
 * The assignments that are evidently for a launch on `target`: named by id,
 * else of the launch's role, recorded on no other worktree, and recorded on
 * this one, naming its slice, or carried by the prompt or its description.
 */
export const forTarget = (
  input: unknown,
  target: LaunchTarget,
  role: string,
  items: LaunchCandidate[],
): LaunchCandidate[] => {
  const { text: raw } = launchText(input);
  const text = normalize(raw);
  const first = normalize(raw.split("\n")[0] ?? "");
  return items.filter(({ entry }) => {
    if (raw.includes(entry.id)) return true;
    if (entry.data.assignment.role !== role) return false;
    const recorded = worktreeOf(entry);
    if (recorded !== null) return recorded === target.worktree;
    return (
      targetNames(target).some((name) => namesSlice(entry, name)) ||
      strength(text, entry) > 0 ||
      normalize(entry.data.assignment.objective) === first
    );
  });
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

/** Most characters of a refusal, and most workers it names: a lead reads each one in its context. */
const MAX_REFUSAL = 900;
const MAX_NAMED = 3;

/** `text` cut to `max` characters: what a caller or a user wrote never makes a refusal long. */
export const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** `head`, then the first of `items` (three at most) that keep it a short refusal, and a count of the rest. */
export const listing = (head: string, intro: string, items: string[]): string => {
  const shown: string[] = [];
  const text = (rest: number): string =>
    `${head}${intro}${shown.join("; ")}${rest > 0 ? `; and ${rest} more` : ""}`;
  for (const item of items.slice(0, MAX_NAMED)) {
    shown.push(item);
    if (text(items.length).length <= MAX_REFUSAL) continue;
    shown.pop();
    break;
  }
  return shown.length === 0 ? head : text(items.length - shown.length);
};

/** The slice a worker's row is for, in brackets: its worktree's name, or the `<slice>:` that opens its objective. */
export const sliceLabel = (entry: Worker): string => {
  const worktree = worktreeOf(entry);
  const name =
    worktree === null
      ? /^([\w.+-]+):\s/u.exec(entry.data.assignment.objective)?.[1]
      : path.basename(worktree);
  return name ? ` (${clip(name, 40)})` : "";
};

/** The prompt line that names `entry`, and what it is. */
export const workerLine = ({ entry }: LaunchCandidate): string =>
  `\`WORKER: ${entry.id}\` for ${entry.data.assignment.role}${sliceLabel(entry)}`;

/**
 * The refusal for a launch that fits several assignments: the exact line that
 * names each worker, the ones it fits first and then the `free` others, and
 * the prompt's own `WORKER:` name when it matched none.
 */
export const ambiguousLaunch = (
  items: LaunchCandidate[],
  named: string | null,
  free: LaunchCandidate[],
): string =>
  listing(
    `recovery_required: this native subagent launch fits ${items.length} assigned Workit workers${named ? ` and its \`WORKER: ${clip(named, 60)}\` names none of them` : " and names none of them"}; add the line of the one it is for to the prompt and launch again; launching several, give each prompt its own worker's line and relaunch them together`,
    ": ",
    [...items, ...free.filter((item) => !items.includes(item))].map(workerLine),
  );
