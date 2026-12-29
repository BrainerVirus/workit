// The per-session nudge marker in the workspace store
// (`<store>/hooks/skills-<session hash>.json`): which skills a session was
// nudged about or loaded, and which raw-git nudge kinds it was shown, so each
// nudge fires once per session. Each hook is a fresh process, so the marker
// lives on disk. Every failure reads as an empty marker: hooks fail open.
//
// Hooks of one session run at the same time, so an update appends one line
// with only its own change to `<marker>.log` and never writes back what it
// read: no change is lost and no lock is waited for. Only `judges` changes in
// the marker file itself, which Claude Code's launcher (bin/workit-hook.mjs)
// reads and rewrites without this runtime. Both files are one session's: small.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveStore } from "../store/paths";
import type { HookInput } from "./protocol";

export type SessionMarker = {
  nudged: string[];
  loaded: string[];
  raw: string[];
  /** Stop obligations already raised, `<kind>:<head>`: each blocks once per head. */
  stops: string[];
  /** Verifier and reviewer subagents of this lead that started and have not stopped. */
  judges: string[];
  /** The last model the session reported (Codex #435): a change re-sends the contract. */
  model: string | null;
  /**
   * OpenCode, whose stop events carry no loop guard: the order of the last run
   * end that held or was let go, and whether the next one (the run a hold
   * started) ends freely.
   */
  runEnd: { order: number; free: boolean };
};

/**
 * The marker in the workspace's store (null outside one: nothing is nudged or
 * recorded there). `store` names the store directly when the command acts in
 * another checkout than the hook's cwd.
 */
export const sessionMarkerFile = (
  input: HookInput,
  session: string,
  store?: string,
): string | null => {
  let dir = store;
  if (dir === undefined) {
    const location = resolveStore(input.cwd);
    if (location instanceof Error || !location.shared) return null;
    dir = location.dir;
  }
  const name = createHash("sha256").update(`${input.host}\0${session}`).digest("hex").slice(0, 32);
  return path.join(dir, "hooks", `skills-${name}.json`);
};

const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const EMPTY: SessionMarker = {
  nudged: [],
  loaded: [],
  raw: [],
  stops: [],
  judges: [],
  model: null,
  runEnd: { order: 0, free: false },
};

const readRaw = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/** The lists whose changes go to the log. */
const LISTS = ["nudged", "loaded", "raw", "stops"] as const;
type Lists = Partial<Record<(typeof LISTS)[number], string[]>>;
/** One update: what it adds to the lists and what it sets. */
type Change = {
  id: string;
  add?: Lists;
  model?: string | null;
  runEnd?: SessionMarker["runEnd"];
};

const runEndOf = (value: unknown): SessionMarker["runEnd"] => {
  const runEnd = value as { order?: unknown; free?: unknown } | null | undefined;
  return {
    order: typeof runEnd?.order === "number" ? runEnd.order : 0,
    free: runEnd?.free === true,
  };
};

const parseMarker = (text: string): SessionMarker => {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    return {
      nudged: list(value.nudged),
      loaded: list(value.loaded),
      raw: list(value.raw),
      stops: list(value.stops),
      judges: list(value.judges),
      model: typeof value.model === "string" ? value.model : null,
      runEnd: runEndOf(value.runEnd),
    };
  } catch {
    return { ...EMPTY };
  }
};

const logOf = (file: string): string => `${file}.log`;

/** The marker with its logged changes, and the ids of the changes whose run end stood. */
const readMarker = (file: string): { marker: SessionMarker; stood: Set<unknown> } => {
  const marker = parseMarker(readRaw(file));
  const sets = {
    nudged: new Set(marker.nudged),
    loaded: new Set(marker.loaded),
    raw: new Set(marker.raw),
    stops: new Set(marker.stops),
  };
  const stood = new Set<unknown>();
  for (const raw of readRaw(logOf(file)).split("\n")) {
    if (!raw) continue;
    try {
      const line = JSON.parse(raw) as Record<string, unknown>;
      const add = (line.add ?? {}) as Record<string, unknown>;
      for (const key of LISTS) for (const item of list(add[key])) sets[key].add(item);
      if (typeof line.model === "string") marker.model = line.model;
      // Two instances may append the same run end: the first one stands.
      const runEnd = runEndOf(line.runEnd);
      if (runEnd.order > marker.runEnd.order) {
        marker.runEnd = runEnd;
        stood.add(line.id);
      }
    } catch {
      // A line a killed hook cut short; the next one is whole again.
    }
  }
  for (const key of LISTS) marker[key] = [...sets[key]];
  return { marker, stood };
};

export const readSessionMarker = (file: string): SessionMarker => readMarker(file).marker;

/** Write through a temp file in the same directory and rename: a reader never sees half a marker. */
const writeAtomic = (file: string, marker: SessionMarker): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(marker));
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
};

export const writeSessionMarker = (file: string, marker: SessionMarker): void => {
  try {
    writeAtomic(file, marker);
  } catch {
    // Fail open: without a marker a later nudge repeats.
  }
};

const added = (from: readonly string[], to: readonly string[]): string[] =>
  to.filter((item) => !from.includes(item));

/** Append what `after` adds to `before` as one write; the line's id. */
const appendChange = (file: string, before: SessionMarker, after: SessionMarker): string => {
  const add: Lists = {};
  for (const key of LISTS) {
    const items = added(before[key], after[key]);
    if (items.length) add[key] = items;
  }
  const line: Change = { id: randomUUID() };
  if (Object.keys(add).length) line.add = add;
  if (after.model !== before.model) line.model = after.model;
  if (after.runEnd !== before.runEnd) line.runEnd = after.runEnd;
  if (Object.keys(line).length > 1) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // The leading newline ends a line a killed hook cut short.
    fs.appendFileSync(logOf(file), `\n${JSON.stringify(line)}\n`);
  }
  return line.id;
};

/**
 * Apply a change of `judges` to the marker file as it is now. Another hook's
 * rename between the read and ours is detected (the file's text changed) and
 * the change is applied once more to the fresh file.
 */
const changeJudges = (file: string, before: SessionMarker, after: SessionMarker): void => {
  const more = added(before.judges, after.judges);
  const gone = added(after.judges, before.judges);
  if (!more.length && !gone.length) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    const text = readRaw(file);
    const marker = parseMarker(text);
    const rest = marker.judges.filter((id) => !gone.includes(id) && !more.includes(id));
    if (attempt === 0 && readRaw(file) !== text) continue;
    writeAtomic(file, { ...marker, judges: [...rest, ...more] });
    return;
  }
};

/**
 * `change` maps the marker as read to the marker to keep; it may add to the
 * lists, and remove from `judges`. Only what it changed is written, so what a
 * concurrent hook writes meanwhile stays. Fails open like the rest; false when
 * the change could not be written.
 */
export const updateSessionMarker = (
  file: string,
  change: (marker: SessionMarker) => SessionMarker,
): boolean => {
  try {
    const before = readSessionMarker(file);
    const after = change(before);
    appendChange(file, before, after);
    changeJudges(file, before, after);
    return true;
  } catch {
    // Fail open: without a marker a later nudge repeats.
    return false;
  }
};

/** Record that a verifier or reviewer subagent of this lead started or stopped. */
export const trackJudge = (input: HookInput, agentId: string | null, running: boolean): void => {
  const session = input.session.id;
  const file = session && agentId ? sessionMarkerFile(input, session) : null;
  if (!file || !agentId) return;
  updateSessionMarker(file, (marker) => {
    const rest = marker.judges.filter((id) => id !== agentId);
    return { ...marker, judges: running ? [...rest, agentId] : rest };
  });
};

/**
 * Take one run end for this plugin instance; false when another one took it,
 * or when the marker cannot be written: a hold without a record would repeat.
 * `order` grows with each run end of the session, the same in every instance;
 * `free` lets the next one pass, for the run a hold starts.
 */
export const takeRunEnd = (file: string, order: number, free: boolean): boolean => {
  try {
    const before = readSessionMarker(file);
    if (order <= before.runEnd.order) return false;
    const id = appendChange(file, before, { ...before, runEnd: { order, free } });
    return readMarker(file).stood.has(id);
  } catch {
    return false;
  }
};

/**
 * Record the session's model and say whether it differs from the last one
 * recorded (the hook is a fresh process each time). The first model is a
 * start, not a switch. Fails open: no store or no model reads as no switch.
 */
export const modelSwitchedOnDisk = (input: HookInput): boolean => {
  const session = input.session.id;
  const model = input.model;
  const file = session && model ? sessionMarkerFile(input, session) : null;
  if (!file || !model) return false;
  const previous = readSessionMarker(file).model;
  if (previous === model) return false;
  updateSessionMarker(file, (marker) => ({ ...marker, model }));
  return previous !== null;
};
