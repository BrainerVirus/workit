// "I am away" (docs/specs/catch-up.md): one small file in the state dir, so it
// holds for every session on the machine; beside it when an agent last ended
// one, and how often each session's stops went on. It has times and who set it, never a
// word of the person or of an agent: a text that said "go on without asking"
// would reach every session as if it were a permission. It allows nothing: only
// what talks to the agent or the person imports this module, and
// test/workit-core/hooks/away-allows-nothing.test.ts holds the list of those.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AWAY_MS } from "./catch-up";
import { stateDir } from "./core/workit-paths.mjs";

export type Away = {
  since: string;
  /** When they said they are back; only shown, it ends nothing. */
  until: string | null;
};

type Env = NodeJS.ProcessEnv;

const awayFile = (env: Env): string => path.join(stateDir(env), "away.json");
const endedFile = (env: Env): string => path.join(stateDir(env), "away-ended.json");
/** One file per session: how often its stops went on in this absence, in every folder. */
export const awayGoesDir = (env: Env = process.env): string =>
  path.join(stateDir(env), "away-goes");
const time = (value: unknown): string | null => {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? null : new Date(at).toISOString();
};

/** Null when the person is here, and for a file that nobody can read. */
export const readAway = (env: Env = process.env): Away | null => {
  try {
    const { since, until } = JSON.parse(fs.readFileSync(awayFile(env), "utf8")) as Away;
    const from = time(since);
    return from ? { since: from, until: time(until) } : null;
  } catch {
    return null;
  }
};

/** Calls `onChange` when somebody leaves or is back, in whatever folder they said it; null where nothing can be watched. */
export const watchAway = (env: Env, onChange: () => void): { close: () => void } | null => {
  try {
    const file = awayFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let last = JSON.stringify(readAway(env));
    const watcher = fs.watch(path.dirname(file), { persistent: false }, (_event, name) => {
      // Much else is written in that folder.
      if (name !== null && !String(name).startsWith(path.basename(file))) return;
      const now = JSON.stringify(readAway(env));
      if (now === last) return;
      last = now;
      onChange();
    });
    watcher.on("error", () => watcher.close());
    return { close: () => watcher.close() };
  } catch {
    return null;
  }
};

const write = (file: string, value: object): void => {
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temp, `${JSON.stringify(value)}\n`);
  fs.renameSync(temp, file);
};

/** A second one keeps the start and changes the expected return. */
export const setAway = (env: Env, until: string | null): Away => {
  const known = readAway(env);
  const now = new Date().toISOString();
  const away = { since: known?.since ?? now, until: until ?? known?.until ?? null };
  write(awayFile(env), away);
  return away;
};

/**
 * When an agent last ended an absence on this machine (epoch ms), whatever
 * folder it stood in: 0 when none did, Infinity when nobody can tell.
 */
export const lastAgentEnd = (env: Env): number => {
  try {
    const { at } = JSON.parse(fs.readFileSync(endedFile(env), "utf8")) as { at: string };
    const ended = Date.parse(at);
    return Number.isNaN(ended) ? Number.POSITIVE_INFINITY : ended;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : Number.POSITIVE_INFINITY;
  }
};

/**
 * The one that ends it gets it; null when it was over already. Throws when it
 * cannot be ended, or when the end that an agent calls cannot be kept.
 */
export const endAway = (env: Env, byAgent = false): Away | null => {
  const away = readAway(env);
  if (away && byAgent) write(endedFile(env), { at: new Date().toISOString() });
  const taken = `${awayFile(env)}.${randomUUID()}.tmp`;
  try {
    // Of two hooks at once only one can move it.
    fs.renameSync(awayFile(env), taken);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  fs.rmSync(taken, { force: true });
  try {
    fs.rmSync(awayGoesDir(env), { recursive: true, force: true });
  } catch {
    // Each count names its absence, so an old one counts for nothing.
  }
  return away;
};

/**
 * The person typed something: half an hour after the start that ends it. So one
 * who leaves a little later may still write, and one who is here is refused
 * nothing for longer.
 */
export const typedWhileAway = (env: Env): Away | null => {
  const away = readAway(env);
  return away && Math.abs(Date.now() - Date.parse(away.since)) >= AWAY_MS ? endAway(env) : null;
};
