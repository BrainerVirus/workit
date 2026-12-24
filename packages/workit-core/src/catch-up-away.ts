// "I am away" (docs/specs/catch-up.md): one small file in the state dir, so it
// holds for every session on the machine. It has times and who set it, never a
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
/** When the person last typed something while away (epoch ms). */
const typedFile = (env: Env): string => path.join(stateDir(env), "away.typed");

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

const noteTyped = (env: Env): void => fs.writeFileSync(typedFile(env), String(Date.now()));
const lastTypedAt = (env: Env): number => {
  try {
    return Number(fs.readFileSync(typedFile(env), "utf8")) || 0;
  } catch {
    return 0;
  }
};

/** A second one keeps the start and changes the expected return. */
export const setAway = (env: Env, until: string | null): Away => {
  const known = readAway(env);
  const now = new Date().toISOString();
  const away = { since: known?.since ?? now, until: until ?? known?.until ?? null };
  const file = awayFile(env);
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temp, `${JSON.stringify(away)}\n`);
  fs.renameSync(temp, file);
  // The message that said so is the last one so far.
  noteTyped(env);
  return away;
};

/** The one that ends it gets it; null when it was over already. */
export const endAway = (env: Env): Away | null => {
  const away = readAway(env);
  const taken = `${awayFile(env)}.${randomUUID()}.tmp`;
  try {
    // Of two hooks at once only one can move it.
    fs.renameSync(awayFile(env), taken);
  } catch {
    return null;
  }
  fs.rmSync(taken, { force: true });
  fs.rmSync(typedFile(env), { force: true });
  return away;
};

/** The person typed something: the first message after half an hour of silence ends it, any other is noted. */
export const typedWhileAway = (env: Env): Away | null => {
  const away = readAway(env);
  if (!away) return null;
  if (Math.abs(Date.now() - Math.max(lastTypedAt(env), Date.parse(away.since))) >= AWAY_MS)
    return endAway(env);
  noteTyped(env);
  return null;
};
