// File discovery for `workit deslop scan <paths…> | --all`: the files a
// standing-code scan reads, before any language filter.
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { git } from "../test-audit/audit";

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage"]);

function gitFiles(cwd: string, args: string[]): string[] | null {
  const listed = git(cwd, ["ls-files", "-z", ...args]);
  if (!listed.ok) return null;
  return listed.stdout
    .split("\0")
    .filter(Boolean)
    .map((file) => path.resolve(cwd, file));
}

function walk(dir: string, out: string[]) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!entry.name.startsWith(".") && !SKIP_DIRS.has(entry.name)) walk(full, out);
    } else out.push(full);
  }
}

/** A directory lists its tracked and unignored files in a git work tree, else every file under it. */
export function standingFiles(cwd: string, inputs: string[] | "all"): string[] | null {
  if (inputs === "all") {
    const top = git(cwd, ["rev-parse", "--show-toplevel"]);
    return top.ok ? gitFiles(top.stdout.trim(), []) : null;
  }
  const files: string[] = [];
  for (const input of inputs) {
    const full = path.resolve(cwd, input);
    let directory = false;
    try {
      directory = statSync(full).isDirectory();
    } catch {
      directory = false;
    }
    if (!directory) {
      files.push(full);
      continue;
    }
    const tracked = gitFiles(full, ["--cached", "--others", "--exclude-standard"]);
    if (tracked) files.push(...tracked);
    else walk(full, files);
  }
  return [...new Set(files)];
}
