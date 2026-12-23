// The Node a check runs on: the one the repository pins (`.node-version`,
// `.nvmrc`, `engines.node`), when the active `node` does not match it and a
// version manager (fnm, nvm, volta, mise, asdf) has a matching one installed.
// Only the child's PATH changes. Windows and an unreadable pin (`lts/*`) keep
// the active Node.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { compareVersions, parseNodeVersion, scanInstalledNodes } from "./core/node-resolve.mjs";

const COMPARATOR = /^(>=|<=|>|<|=|\^|~)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/u;

/** `[low, high)` for one comparator of a Node range (`^24.1`, `>=22`, `24.x`); null when unreadable. */
function bounds(comparator: string): { low: number[]; high: number[] | null } | null {
  const match = COMPARATOR.exec(comparator);
  if (!match) return null;
  const given: number[] = [];
  for (const part of match.slice(2, 5)) {
    if (part === undefined || !/^\d+$/u.test(part)) break;
    given.push(Number(part));
  }
  const base = [given[0] ?? 0, given[1] ?? 0, given[2] ?? 0];
  if (!given.length) return { low: base, high: null };
  /** The first version past `base` when only its first `count` parts are fixed. */
  const after = (count: number) =>
    base.map((part, index) => (index < count - 1 ? part : index === count - 1 ? part + 1 : 0));
  const next = after(given.length);
  switch (match[1]) {
    case ">=":
      return { low: base, high: null };
    case ">":
      return { low: next, high: null };
    case "<":
      return { low: [0, 0, 0], high: base };
    case "<=":
      return { low: [0, 0, 0], high: next };
    case "^":
      return { low: base, high: after(1) };
    case "~":
      return { low: base, high: after(Math.min(2, given.length)) };
    default:
      return { low: base, high: next };
  }
}

/** Is `version` in the npm-style `range`? Null when the range cannot be read. */
export function inNodeRange(version: readonly number[], range: string): boolean | null {
  let matched = false;
  for (const alternative of range.split("||")) {
    const comparators = alternative
      .trim()
      .replace(/(\S+)\s+-\s+(\S+)/gu, ">=$1 <=$2")
      .replace(/([<>=^~])\s+/gu, "$1")
      .split(/\s+/u);
    let all = true;
    for (const comparator of comparators) {
      const bound = bounds(comparator);
      if (!bound) return null;
      const have = [...version];
      if (compareVersions(have, bound.low) < 0) all = false;
      if (bound.high && compareVersions(have, bound.high) >= 0) all = false;
    }
    matched ||= all;
  }
  return matched;
}

const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** The first pin of `dir`: `.node-version`, `.nvmrc`, then `engines.node`. */
function pinIn(dir: string): { range: string; source: string } | null {
  for (const source of [".node-version", ".nvmrc"]) {
    const line = readText(path.join(dir, source))
      ?.split("\n")
      .map((text) => text.replace(/#.*$/u, "").trim())
      .find(Boolean);
    if (line) return { range: line, source };
  }
  try {
    const manifest = JSON.parse(readText(path.join(dir, "package.json")) ?? "null") as {
      engines?: { node?: unknown };
    } | null;
    const range = manifest?.engines?.node;
    if (typeof range === "string" && range.trim())
      return { range: range.trim(), source: "package.json engines.node" };
  } catch {
    // An unparsable package.json pins nothing.
  }
  return null;
}

const nodeVersion = (cwd: string, env: NodeJS.ProcessEnv): number[] | null => {
  const run = spawnSync("node", ["--version"], { cwd, env, encoding: "utf8", timeout: 5_000 });
  return run.status === 0 ? parseNodeVersion(run.stdout) : null;
};

/** A pin the active Node misses, and the environment that runs the pinned one (null: none installed). */
export type NodeMismatch = {
  pinned: string;
  source: string;
  active: string;
  version: string | null;
  env: NodeJS.ProcessEnv | null;
};

/**
 * Null when nothing is pinned, the active `node` matches, or neither can be
 * read. Of several matching installs, the newest of the lowest matching major:
 * `>=22` with 22 and 25 installed means 22.
 */
export function nodeMismatch(
  dirs: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeMismatch | null {
  if (platform === "win32") return null;
  const cwd = dirs[0];
  const pin = dirs.map(pinIn).find((found) => found !== null);
  if (!pin || inNodeRange([0, 0, 0], pin.range) === null) return null;
  const active = nodeVersion(cwd, env);
  if (!active || inNodeRange(active, pin.range)) return null;
  const mismatch = { pinned: pin.range, source: pin.source, active: active.join(".") };
  const matching = scanInstalledNodes(env, platform)
    .filter((node) => inNodeRange(node.version, pin.range))
    .toSorted((a, b) => a.version[0] - b.version[0] || compareVersions(b.version, a.version));
  for (const node of matching) {
    const switched = {
      ...env,
      PATH: [path.dirname(node.path), env.PATH].filter(Boolean).join(path.delimiter),
    };
    // The install's directory name is a claim; the binary's own answer decides.
    const version = nodeVersion(cwd, switched);
    if (version && inNodeRange(version, pin.range))
      return { ...mismatch, version: version.join("."), env: switched };
  }
  return { ...mismatch, version: null, env: null };
}
