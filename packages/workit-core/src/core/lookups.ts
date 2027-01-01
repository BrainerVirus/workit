// What the file system, git and the account's files say while one tool call is
// judged. A command may name thousands of files below the same few folders, or
// hold hundreds of pushes: each thing is looked up once. Nothing outlives the
// call, since OpenCode's process does. A hook's judgement changes none of it; a
// CLI verb does, so its own memory (git/facts.ts withinCall) keeps less.
import { existsSync } from "node:fs";
import path from "node:path";

let known: Map<string, unknown> | null = null;

/** Keeps what `lookup` finds for as long as `run` takes; only for synchronous work. */
export const withLookups = <T>(run: () => T): T => {
  const outer = known;
  known ??= new Map();
  try {
    return run();
  } finally {
    known = outer;
  }
};

/** What `look` finds for `key`: once in a call, and each time outside one. */
export const lookup = <T>(key: string, look: () => T): T => {
  if (known?.has(key)) return known.get(key) as T;
  const found = look();
  known?.set(key, found);
  return found;
};

/** The part of resolved `file` that exists: itself, or the nearest folder above it. */
export const existingOf = (file: string): string => {
  const { root } = path.parse(file);
  let at = root;
  for (const part of file.slice(root.length).split(path.sep)) {
    const next = path.join(at, part);
    if (!lookup(`exists ${next}`, () => existsSync(next))) break;
    at = next;
  }
  return at;
};
