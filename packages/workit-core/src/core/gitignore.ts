import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./safe-write";

export const GITIGNORE_ENTRIES = [
  "# workit: SDD working state (never commit)",
  "docs/*/sdd/",
  "",
  "# OS / editor cruft",
  ".DS_Store",
  "Thumbs.db",
  "*.swp",
  ".idea/",
  ".vscode/",
  ".env",
  "node_modules/",
  "dist/",
  "*.log",
  ".cache/",
];

export const ensureProjectGitignore = (
  workspaceRoot: string,
): { path: string; added: string[] } => {
  const file = path.join(workspaceRoot, ".gitignore");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const existingLines = new Set(
    existing
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
  const added: string[] = [];
  const append: string[] = [];
  for (const entry of GITIGNORE_ENTRIES) {
    if (entry.trim() === "" || existingLines.has(entry.trim())) continue;
    append.push(entry);
    added.push(entry);
  }
  if (append.length) {
    const separator = existing && !existing.endsWith("\n") ? "\n" : "";
    writeFileAtomic(file, existing + separator + (existing ? "\n" : "") + append.join("\n") + "\n");
  } else if (!existsSync(file)) {
    writeFileAtomic(file, "");
  }
  return { path: file, added };
};
