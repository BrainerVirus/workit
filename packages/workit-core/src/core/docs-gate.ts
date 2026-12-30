// Docs drift gate for `workit pr create` and `workit release notes draft` (#1247).
//
// Compares detectable public surfaces between a base revision and HEAD (or
// between the last release tag and the release ref):
//   - Workit-style CLI registry verbs & flags (`**/verbs/registry.ts`)
//   - Config schema keys (`**/schemas/*.json`, else `config-schemas.ts` / `workspaces.ts`)
//   - JS/TS package `bin` and subpath `exports` (`package.json`, `packages/*/package.json`)
//
// User docs default to `README.md` and `docs/guides/**`, or workspace `docsPaths`.
// Skill files (`**/skills/**`, `SKILL.md`) and `docs/agents/**` NEVER count as user docs.
//
// Rules:
//   - Removed (or renamed) public surface still named in user docs BLOCKS `pr create`,
//     naming the exact file and line number.
//   - New public surface mentioned in NO user doc emits one concise advisory warning
//     line and PASSES.
//   - Repositories with no detectable public surface (or no surface changes) keep the
//     existing `docs: when-user-facing` ("Docs:" line) behavior untouched.
import { changedSince, nonUserFacingType, type ForkPoint } from "./changelog-gate";
import { readBlobs, worktreeTop } from "../git/rev";
import { askGit } from "../git/run";
import { appendObserved, type LedgerActor } from "../ledger";
import type { DocsMode } from "./workspaces";

type SurfaceKind = "verb" | "flag" | "config-key" | "bin" | "export";

type SurfaceItem = {
  kind: SurfaceKind;
  name: string;
  source: string;
  /** Owning package name for `package.json` subpath exports (to also match `pkg/sub`). */
  pkgName?: string;
};

type DocReference = {
  item: SurfaceItem;
  file: string;
  line: number;
};

type DocsSurfaceReport = {
  hasSurface: boolean;
  removedDocumented: DocReference[];
  addedUndocumented: SurfaceItem[];
  added: SurfaceItem[];
  removed: SurfaceItem[];
  userDocs: string[];
};

export type DocsGate =
  | { status: "off" }
  | { status: "not-user-facing"; type: string }
  | { status: "updated"; files: string[] }
  | { status: "reported" }
  | { status: "unconfirmed" }
  | { status: "base-unknown"; base: string; remote: string }
  | { status: "drift-blocked"; surface: DocsSurfaceReport }
  | { status: "undocumented"; surface: DocsSurfaceReport; files: string[] };

const DOC_EXT = /\.(?:md|mdx|rst|adoc)$/iu;
const CHANGELOG_FILE = /(?:^|\/)(?:changelog|changes|history)(?:\.[a-z]+)?$/iu;
const NON_USER_DOC =
  /(?:^|\/)(?:skills\/|SKILL\.md$|docs\/agents\/|docs\/qualification\/|test\/|tests\/|__tests__\/|fixtures\/|evals\/|node_modules\/)/iu;
const DEFAULT_USER_DOC =
  /^(?:readme\.(?:md|mdx|rst|adoc)|docs\/guides\/.+\.(?:md|mdx|rst|adoc))$/iu;
const DOCS_LINE = /^\s*(?:#{1,6}\s*)?docs\b/imu;

const REGISTRY_FILE = /(?:^|\/)verbs\/registry\.ts$/u;
const JSON_SCHEMA_FILE = /(?:^|\/)schemas\/[^/]+\.json$/u;
const TS_SCHEMA_FILE = /(?:^|\/)(?:config-schemas|workspaces)\.ts$/u;
const PACKAGE_JSON_FILE = /^(?:package\.json|packages\/[^/]+\/package\.json)$/u;
const EXCLUDED_SURFACE_DIR =
  /(?:^|\/)(?:node_modules|test|tests|__tests__|fixtures|evals|dist|build)\//u;

const MAX_BLOB_BYTES = 2 * 1024 * 1024;
const MAX_SHOWN_REFS = 12;
const MAX_SHOWN_ADDED = 8;

const GENERIC_CONFIG_LEAVES = new Set([
  "name",
  "type",
  "path",
  "host",
  "url",
  "default",
  "value",
  "model",
  "effort",
  "text",
  "label",
  "issue",
  "repo",
  "account",
  "provider",
  "preset",
  "pattern",
  "allowed",
  "protected",
  "enabled",
  "description",
  "scope",
  "slots",
  "wait",
  "heavy",
  "light",
  "base",
  "ref",
  "id",
  "state",
  "status",
  "mode",
  "reason",
  "source",
  "target",
  "version",
  "field",
  "kind",
  "key",
  "keys",
  "items",
  "files",
  "lines",
  "roles",
  "lead",
  "link",
  "relation",
  "writes",
  "deps",
]);

const toPosix = (file: string): string => file.replaceAll("\\", "/").replace(/^\.\//u, "");
const escapeRe = (text: string): string => text.replace(/[.+*?^${}()|[\]\\]/gu, "\\$&");

const globToRe = (pattern: string): RegExp => {
  const normalized = toPosix(pattern).replace(/\/+$/u, "");
  const source = normalized
    .split(/(\*\*\/|\*\*|\*|\?)/u)
    .map((part) =>
      part === "**/"
        ? "(?:[^/]+/)*"
        : part === "**"
          ? ".*"
          : part === "*"
            ? "[^/]*"
            : part === "?"
              ? "[^/]"
              : escapeRe(part),
    )
    .join("");
  return new RegExp(`^${source}$`, "iu");
};

const matchesDocsPattern = (pattern: string, file: string): boolean => {
  const normalized = toPosix(pattern).replace(/\/+$/u, "");
  if (/[*?]/u.test(normalized)) return globToRe(normalized).test(file);
  return file === normalized || file.startsWith(`${normalized}/`);
};

/**
 * Whether repo-relative `file` counts as user documentation.
 * Skill files and `docs/agents/**` NEVER count as user docs.
 */
function isUserDocFile(file: string, docsPaths?: readonly string[] | null): boolean {
  const rel = toPosix(file);
  if (CHANGELOG_FILE.test(rel) || NON_USER_DOC.test(rel)) return false;
  if (docsPaths && docsPaths.length > 0) {
    return docsPaths.some((pattern) => matchesDocsPattern(pattern, rel));
  }
  return DEFAULT_USER_DOC.test(rel);
}

/** Whether repo-relative `file` counts as an updated doc in fallback (no-surface) mode. */
function isFallbackDocFile(file: string, docsPaths?: readonly string[] | null): boolean {
  const rel = toPosix(file);
  if (CHANGELOG_FILE.test(rel) || NON_USER_DOC.test(rel)) return false;
  if (docsPaths && docsPaths.length > 0) {
    return docsPaths.some((pattern) => matchesDocsPattern(pattern, rel));
  }
  return DOC_EXT.test(rel);
}

/** Map repo-relative file path -> git blob sha for `rev`, via one `ls-tree` call. */
function treeBlobs(cwd: string, rev: string): Map<string, string> | null {
  const run = askGit(cwd, ["ls-tree", "-r", "-z", rev]);
  if (!run.ok) return null;
  const out = new Map<string, string>();
  for (const record of run.stdout.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(" ");
    const type = meta[1];
    const sha = meta[2];
    const file = toPosix(record.slice(tab + 1));
    if (type === "blob" && sha) out.set(file, sha);
  }
  return out;
}

/** Strip JS/TS comments outside string literals while keeping string contents intact. */
function stripJsComments(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (cur === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const unescapeJsString = (raw: string): string =>
  raw.replace(/\\(["'`\\nrt])/gu, (_, ch: string) =>
    ch === "n" ? "\n" : ch === "r" ? "\r" : ch === "t" ? "\t" : ch,
  );

/** Extract CLI verbs and long flags from a Workit-style `verbs/registry.ts` file. */
function extractRegistrySurface(file: string, source: string): SurfaceItem[] {
  const clean = stripJsComments(source);
  const constants = new Map<string, string>();
  const constRe =
    /\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/gu;
  for (const match of clean.matchAll(constRe)) {
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    constants.set(match[1], unescapeJsString(val));
  }

  const expand = (raw: string): string =>
    raw.replace(/\$\{([A-Z][A-Z0-9_]*)\}/gu, (whole, name: string) => constants.get(name) ?? whole);

  const verbs = new Set<string>();
  const flags = new Set<string>();

  const usageRe = /\busage\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/gu;
  for (const match of clean.matchAll(usageRe)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    const text = expand(unescapeJsString(raw));
    for (const cmd of text.matchAll(
      /(?:^|\|\s*)workit\s+([a-z][a-z0-9-]*)(?![a-z0-9-])(?:\s+([a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*)(?![a-z0-9-]))?/gu,
    )) {
      const verb = cmd[1];
      const rawSub = cmd[2];
      verbs.add(`workit ${verb}`);
      if (rawSub) {
        for (const sub of rawSub.split("|")) {
          if (sub && sub !== "options") verbs.add(`workit ${verb} ${sub}`);
        }
      }
    }
    for (const flag of text.matchAll(/(?<![A-Za-z0-9_-])(--[a-z][a-z0-9-]*)(?![A-Za-z0-9_-])/gu)) {
      flags.add(flag[1]);
    }
  }

  const out: SurfaceItem[] = [];
  for (const name of [...verbs].toSorted()) out.push({ kind: "verb", name, source: file });
  for (const name of [...flags].toSorted()) out.push({ kind: "flag", name, source: file });
  return out;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Collect config keys from a JSON Schema object. */
function collectJsonSchemaKeys(
  node: unknown,
  prefix: string,
  depth: number,
  out: Set<string>,
  isWorkspacesRoot: boolean,
): void {
  if (!isRecord(node) || depth > 3) return;
  if (isRecord(node.properties)) {
    for (const [key, child] of Object.entries(node.properties)) {
      if (key === "$schema") continue;
      if (isWorkspacesRoot && key === "workspaces") {
        out.add(key);
        if (isRecord(child) && isRecord(child.items)) {
          collectJsonSchemaKeys(child.items, "", 0, out, false);
        }
        continue;
      }
      const full = prefix ? `${prefix}.${key}` : key;
      out.add(full);
      collectJsonSchemaKeys(child, full, depth + 1, out, false);
    }
  }
  if (isRecord(node.items)) {
    collectJsonSchemaKeys(node.items, prefix, depth + 1, out, false);
  }
  if (isRecord(node.additionalProperties)) {
    collectJsonSchemaKeys(node.additionalProperties, prefix, depth + 1, out, false);
  }
  for (const branchKey of ["anyOf", "oneOf"] as const) {
    const branches = node[branchKey];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        collectJsonSchemaKeys(branch, prefix, depth + 1, out, false);
      }
    }
  }
}

function extractJsonSchemaSurface(file: string, source: string): SurfaceItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || (!isRecord(parsed.properties) && typeof parsed.$schema !== "string")) {
    return [];
  }
  const keys = new Set<string>();
  const isWorkspacesRoot = file.endsWith("/workspaces.json") || file === "workspaces.json";
  collectJsonSchemaKeys(parsed, "", 0, keys, isWorkspacesRoot);
  return [...keys].toSorted().map((name) => ({ kind: "config-key", name, source: file }));
}

/** Fallback config key extraction from TS zod schema files when no `schemas/*.json` exist. */
function extractTsSchemaSurface(file: string, source: string): SurfaceItem[] {
  const clean = stripJsComments(source);
  const keys = new Set<string>();
  const openerRe = /\b(?:z\.(?:object|strictObject|looseObject)|closed)\s*\(\s*\{/gu;
  for (const match of clean.matchAll(openerRe)) {
    let depth = 1;
    let i = match.index + match[0].length;
    const len = clean.length;
    let lineStart = true;
    while (i < len && depth > 0) {
      const ch = clean[i];
      if (ch === '"' || ch === "'" || ch === "`") {
        const q = ch;
        i += 1;
        while (i < len) {
          if (clean[i] === "\\") {
            i += 2;
            continue;
          }
          if (clean[i] === q) {
            i += 1;
            break;
          }
          i += 1;
        }
        lineStart = false;
        continue;
      }
      if (ch === "{") {
        depth += 1;
        lineStart = false;
        i += 1;
        continue;
      }
      if (ch === "}") {
        depth -= 1;
        lineStart = false;
        i += 1;
        continue;
      }
      if (ch === "\n") {
        lineStart = true;
        i += 1;
        continue;
      }
      if (depth === 1 && lineStart) {
        const rest = clean.slice(i);
        const keyMatch = /^[ \t]*(?:["']([A-Za-z_][\w-]*)["']|([A-Za-z_][\w]*))\s*:/u.exec(rest);
        if (keyMatch) {
          const key = keyMatch[1] ?? keyMatch[2];
          if (key && key !== "$schema" && key !== "workspaces" && key !== "type") {
            keys.add(key);
          }
          i += keyMatch[0].length;
          lineStart = false;
          continue;
        }
        if (ch !== " " && ch !== "\t") lineStart = false;
      }
      i += 1;
    }
  }
  return [...keys].toSorted().map((name) => ({ kind: "config-key", name, source: file }));
}

/** Extract `bin` and subpath `exports` from a `package.json` file. */
function extractPackageSurface(file: string, source: string): SurfaceItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const pkgName = typeof parsed.name === "string" ? parsed.name.trim() : undefined;
  const out: SurfaceItem[] = [];

  if (typeof parsed.bin === "string" && parsed.bin.trim() && pkgName) {
    const bare = pkgName.includes("/") ? pkgName.split("/").at(-1) : pkgName;
    if (bare) out.push({ kind: "bin", name: bare, source: file });
  } else if (isRecord(parsed.bin)) {
    for (const key of Object.keys(parsed.bin).toSorted()) {
      if (key.trim()) out.push({ kind: "bin", name: key.trim(), source: file });
    }
  }

  if (isRecord(parsed.exports)) {
    for (const key of Object.keys(parsed.exports).toSorted()) {
      if (!key.startsWith(".") || key === ".") continue;
      out.push({ kind: "export", name: key, source: file, ...(pkgName ? { pkgName } : {}) });
    }
  }
  return out;
}

type SurfaceFiles = {
  registries: string[];
  jsonSchemas: string[];
  tsSchemas: string[];
  packages: string[];
};

function locateSurfaceFiles(tree: Map<string, string>): SurfaceFiles {
  const registries: string[] = [];
  const jsonSchemas: string[] = [];
  const tsSchemas: string[] = [];
  const packages: string[] = [];
  for (const file of tree.keys()) {
    if (EXCLUDED_SURFACE_DIR.test(file)) continue;
    if (REGISTRY_FILE.test(file)) registries.push(file);
    else if (JSON_SCHEMA_FILE.test(file)) jsonSchemas.push(file);
    else if (TS_SCHEMA_FILE.test(file)) tsSchemas.push(file);
    else if (PACKAGE_JSON_FILE.test(file)) packages.push(file);
  }
  return {
    registries: registries.toSorted(),
    jsonSchemas: jsonSchemas.toSorted(),
    tsSchemas: tsSchemas.toSorted(),
    packages: packages.toSorted(),
  };
}

const activeSurfacePaths = (files: SurfaceFiles): string[] => [
  ...files.registries,
  ...(files.jsonSchemas.length > 0 ? files.jsonSchemas : files.tsSchemas),
  ...files.packages,
];

const decodeBlob = (blobs: Map<string, Buffer>, sha: string | undefined): string | null => {
  if (!sha) return null;
  const buf = blobs.get(sha);
  if (!buf || buf.length > MAX_BLOB_BYTES || buf.includes(0)) return null;
  return buf.toString("utf8").replaceAll("\r\n", "\n");
};

function extractTreeSurface(
  tree: Map<string, string>,
  files: SurfaceFiles,
  blobs: Map<string, Buffer>,
): Map<string, SurfaceItem> {
  const items = new Map<string, SurfaceItem>();
  const addAll = (list: SurfaceItem[]) => {
    for (const item of list) {
      const id =
        item.kind === "export"
          ? `${item.kind}:${item.pkgName ?? item.source}:${item.name}`
          : `${item.kind}:${item.name}`;
      if (!items.has(id)) items.set(id, item);
    }
  };
  for (const file of files.registries) {
    const text = decodeBlob(blobs, tree.get(file));
    if (text !== null) addAll(extractRegistrySurface(file, text));
  }
  if (files.jsonSchemas.length > 0) {
    for (const file of files.jsonSchemas) {
      const text = decodeBlob(blobs, tree.get(file));
      if (text !== null) addAll(extractJsonSchemaSurface(file, text));
    }
  } else {
    for (const file of files.tsSchemas) {
      const text = decodeBlob(blobs, tree.get(file));
      if (text !== null) addAll(extractTsSchemaSurface(file, text));
    }
  }
  for (const file of files.packages) {
    const text = decodeBlob(blobs, tree.get(file));
    if (text !== null) addAll(extractPackageSurface(file, text));
  }
  return items;
}

const configLeaf = (name: string): string =>
  name.includes(".") ? (name.split(".").at(-1) ?? name) : name;

/** Extract inline backtick code spans (`...`) from a Markdown line. */
function inlineCodeSpans(line: string): string[] {
  const spans: string[] = [];
  for (const match of line.matchAll(/`([^`]+)`/gu)) {
    if (match[1]) spans.push(match[1]);
  }
  return spans;
}

/** Per-line flag indicating whether a Markdown line sits inside a fenced code block. */
function fencedLineFlags(lines: readonly string[]): boolean[] {
  const flags: boolean[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fenceChar === null) {
      const open = /^(`{3,}|~{3,})/u.exec(trimmed);
      if (open) {
        fenceChar = open[1][0] as "`" | "~";
        fenceLen = open[1].length;
        flags.push(false);
        continue;
      }
      flags.push(false);
    } else {
      const close = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`, "u");
      if (close.test(trimmed)) {
        fenceChar = null;
        fenceLen = 0;
        flags.push(false);
        continue;
      }
      flags.push(true);
    }
  }
  return flags;
}

type LineMatcher = (line: string, inFence: boolean) => boolean;

/** Build a line matcher that recognizes a surface item inside user documentation. */
function matcherForItem(item: SurfaceItem, allowBareLeaf: boolean): LineMatcher {
  switch (item.kind) {
    case "verb": {
      const parts = item.name.split(/\s+/u);
      const patterns =
        parts.length === 2
          ? [new RegExp(`\\b${escapeRe(parts[0])}\\s+${escapeRe(parts[1])}(?![a-z0-9_-])`, "u")]
          : parts.length >= 3
            ? [
                new RegExp(
                  `\\b${escapeRe(parts[0])}\\s+${escapeRe(parts[1])}\\s+${escapeRe(parts[2])}(?![a-z0-9_-])`,
                  "u",
                ),
                // CLI reference table row: `workit pr status|create|close` (with optional `\|` escapes).
                new RegExp(
                  `\`${escapeRe(parts[0])}\\s+${escapeRe(parts[1])}\\s+[^\`]*\\b${escapeRe(parts[2])}\\b`,
                  "u",
                ),
              ]
            : [new RegExp(`\\b${escapeRe(item.name)}\\b`, "u")];
      return (line) => patterns.some((pattern) => pattern.test(line));
    }
    case "flag": {
      const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(item.name)}(?![A-Za-z0-9_-])`, "u");
      return (line) => pattern.test(line);
    }
    case "config-key": {
      const patterns: RegExp[] = [];
      if (item.name.includes(".")) {
        patterns.push(
          new RegExp(`(?<![A-Za-z0-9_.-])${escapeRe(item.name)}(?![A-Za-z0-9_-])`, "u"),
        );
        const leaf = configLeaf(item.name);
        if (allowBareLeaf && leaf && !GENERIC_CONFIG_LEAVES.has(leaf)) {
          const esc = escapeRe(leaf);
          patterns.push(
            new RegExp(`\`${esc}\`|["']${esc}["']\\s*:|(?<![A-Za-z0-9_.-])${esc}=`, "u"),
          );
        }
      } else {
        const esc = escapeRe(item.name);
        patterns.push(new RegExp(`\`${esc}\`|["']${esc}["']\\s*:|(?<![A-Za-z0-9_.-])${esc}=`, "u"));
      }
      return (line) => patterns.some((pattern) => pattern.test(line));
    }
    case "bin": {
      const esc = escapeRe(item.name);
      const token = new RegExp(`(?<![A-Za-z0-9_.-])${esc}(?![A-Za-z0-9_.-])`, "u");
      const shellInvoke = new RegExp(
        `(?:^|\\s)(?:\\$\\s+|npx\\s+(?:-y\\s+)?|bunx\\s+|pnpm\\s+exec\\s+|yarn\\s+)${esc}(?![A-Za-z0-9_.-])`,
        "u",
      );
      return (line, inFence) =>
        (inFence && token.test(line)) ||
        shellInvoke.test(line) ||
        inlineCodeSpans(line).some((span) => token.test(span));
    }
    case "export": {
      const esc = escapeRe(item.name);
      const bareToken = new RegExp(`(?<![A-Za-z0-9_./-])${esc}(?![A-Za-z0-9_./-])`, "u");
      const quotedBare = new RegExp(`["']${esc}["']`, "u");
      const pkgImport =
        item.pkgName && item.name.startsWith("./")
          ? new RegExp(
              `(?<![A-Za-z0-9_./-])${escapeRe(`${item.pkgName}/${item.name.slice(2)}`)}(?![A-Za-z0-9_./-])`,
              "u",
            )
          : null;
      return (line, inFence) =>
        (pkgImport !== null && pkgImport.test(line)) ||
        (inFence && bareToken.test(line)) ||
        quotedBare.test(line) ||
        inlineCodeSpans(line).some((span) => bareToken.test(span));
    }
  }
}

type DocLines = { file: string; lines: string[]; fenced: boolean[] };

function findDocRefs(
  item: SurfaceItem,
  docs: readonly DocLines[],
  allowBareLeaf = true,
): DocReference[] {
  const matches = matcherForItem(item, allowBareLeaf);
  const refs: DocReference[] = [];
  for (const doc of docs) {
    for (let index = 0; index < doc.lines.length; index += 1) {
      if (matches(doc.lines[index], doc.fenced[index] ?? false)) {
        refs.push({ item, file: doc.file, line: index + 1 });
      }
    }
  }
  return refs;
}

/**
 * Compare detectable public surfaces between `baseRev` and `headRev` against
 * user documentation at `headRev`.
 */
export function checkDocsSurface(
  cwd: string,
  input: {
    baseRev: string | null;
    headRev?: string;
    docsPaths?: readonly string[] | null;
  },
): DocsSurfaceReport {
  const empty: DocsSurfaceReport = {
    hasSurface: false,
    removedDocumented: [],
    addedUndocumented: [],
    added: [],
    removed: [],
    userDocs: [],
  };
  if (!input.baseRev) return empty;
  const repoRoot = worktreeTop(cwd);
  if (!repoRoot) return empty;
  const headRev = input.headRev ?? "HEAD";
  const baseTree = treeBlobs(repoRoot, input.baseRev);
  const headTree = treeBlobs(repoRoot, headRev);
  if (!baseTree || !headTree) return empty;

  const baseFiles = locateSurfaceFiles(baseTree);
  const headFiles = locateSurfaceFiles(headTree);
  const basePaths = activeSurfacePaths(baseFiles);
  const headPaths = activeSurfacePaths(headFiles);
  const allPaths = [...new Set([...basePaths, ...headPaths])];
  if (allPaths.length === 0) return empty;

  // Fast path: if every surface file has the exact same blob SHA at base and head,
  // no surface item could have been added or removed.
  const surfaceChanged = allPaths.some((file) => baseTree.get(file) !== headTree.get(file));
  const userDocPaths = [...headTree.keys()]
    .filter((file) => isUserDocFile(file, input.docsPaths))
    .toSorted();

  if (!surfaceChanged) {
    // Still report `hasSurface` accurately (package.json alone only counts when it defines bin/exports).
    const hasNonPkgSurface =
      baseFiles.registries.length > 0 ||
      baseFiles.jsonSchemas.length > 0 ||
      baseFiles.tsSchemas.length > 0;
    if (hasNonPkgSurface) {
      return { ...empty, hasSurface: true, userDocs: userDocPaths };
    }
    const pkgIds = headFiles.packages
      .map((file) => headTree.get(file))
      .filter((sha): sha is string => Boolean(sha));
    const pkgBlobs = readBlobs(repoRoot, pkgIds);
    if (!pkgBlobs) return empty;
    const pkgItems = extractTreeSurface(headTree, headFiles, pkgBlobs);
    return { ...empty, hasSurface: pkgItems.size > 0, userDocs: userDocPaths };
  }

  const wantedBlobIds: string[] = [];
  for (const file of basePaths) {
    const sha = baseTree.get(file);
    if (sha) wantedBlobIds.push(sha);
  }
  for (const file of headPaths) {
    const sha = headTree.get(file);
    if (sha) wantedBlobIds.push(sha);
  }
  for (const file of userDocPaths) {
    const sha = headTree.get(file);
    if (sha) wantedBlobIds.push(sha);
  }
  const blobs = readBlobs(repoRoot, wantedBlobIds);
  if (!blobs) return empty;

  const baseSurface = extractTreeSurface(baseTree, baseFiles, blobs);
  const headSurface = extractTreeSurface(headTree, headFiles, blobs);
  const hasSurface = baseSurface.size > 0 || headSurface.size > 0;
  if (!hasSurface) return { ...empty, userDocs: userDocPaths };

  const removed: SurfaceItem[] = [];
  for (const [id, item] of baseSurface) {
    if (!headSurface.has(id)) removed.push(item);
  }
  const added: SurfaceItem[] = [];
  for (const [id, item] of headSurface) {
    if (!baseSurface.has(id)) added.push(item);
  }

  if (removed.length === 0 && added.length === 0) {
    return {
      hasSurface: true,
      removedDocumented: [],
      addedUndocumented: [],
      added: [],
      removed: [],
      userDocs: userDocPaths,
    };
  }

  const docs: DocLines[] = [];
  for (const file of userDocPaths) {
    const text = decodeBlob(blobs, headTree.get(file));
    if (text !== null) {
      const lines = text.split("\n");
      docs.push({ file, lines, fenced: fencedLineFlags(lines) });
    }
  }

  // Disable bare-leaf config-key matching whenever another config key shares that leaf:
  // - for removed dotted keys: any leaf still present in `headSurface`
  // - for added dotted keys: any leaf already in `baseSurface` or shared by >1 key in `headSurface`
  const baseConfigLeaves = new Set<string>();
  for (const item of baseSurface.values()) {
    if (item.kind === "config-key") baseConfigLeaves.add(configLeaf(item.name));
  }
  const headConfigLeafCounts = new Map<string, number>();
  for (const item of headSurface.values()) {
    if (item.kind === "config-key") {
      const leaf = configLeaf(item.name);
      headConfigLeafCounts.set(leaf, (headConfigLeafCounts.get(leaf) ?? 0) + 1);
    }
  }

  const removedDocumented: DocReference[] = [];
  for (const item of removed) {
    const allowBareLeaf =
      item.kind !== "config-key" || !headConfigLeafCounts.has(configLeaf(item.name));
    removedDocumented.push(...findDocRefs(item, docs, allowBareLeaf));
  }
  removedDocumented.sort(
    (a, b) =>
      a.file.localeCompare(b.file) || a.line - b.line || a.item.name.localeCompare(b.item.name),
  );

  const addedUndocumented: SurfaceItem[] = [];
  for (const item of added) {
    const leaf = item.kind === "config-key" ? configLeaf(item.name) : "";
    const allowBareLeaf =
      item.kind !== "config-key" ||
      (!baseConfigLeaves.has(leaf) && (headConfigLeafCounts.get(leaf) ?? 0) <= 1);
    if (findDocRefs(item, docs, allowBareLeaf).length === 0) addedUndocumented.push(item);
  }

  return {
    hasSurface: true,
    removedDocumented,
    addedUndocumented,
    added,
    removed,
    userDocs: userDocPaths,
  };
}

/** Format a blocking surface-drift report for `pr create`. */
export function formatDocsDriftRefusal(surface: DocsSurfaceReport): {
  error: string;
  unblock: string;
} {
  const shown = surface.removedDocumented
    .slice(0, MAX_SHOWN_REFS)
    .map((ref) => `${ref.item.name} (${ref.file}:${ref.line})`)
    .join("; ");
  const extra =
    surface.removedDocumented.length > MAX_SHOWN_REFS
      ? `; +${surface.removedDocumented.length - MAX_SHOWN_REFS} more`
      : "";
  return {
    error: `docs_drift_blocked: opened nothing; removed public surface is still named in user docs: ${shown}${extra}`,
    unblock:
      "update or remove the stale reference(s) in the listed user doc(s), commit and push, then rerun workit pr create",
  };
}

/** Format one concise advisory warning line for newly added undocumented public surfaces. */
export function formatDocsUndocumentedWarning(surface: DocsSurfaceReport): string {
  const shown = surface.addedUndocumented
    .slice(0, MAX_SHOWN_ADDED)
    .map((item) => item.name)
    .join(", ");
  const extra =
    surface.addedUndocumented.length > MAX_SHOWN_ADDED
      ? ` (+${surface.addedUndocumented.length - MAX_SHOWN_ADDED} more)`
      : "";
  return `warning: docs: new public surface mentioned in no user doc: ${shown}${extra}`;
}

/** Whether the PR titled `title` shows its docs pass under `mode` and surface checks. */
export function docsGate(input: {
  cwd: string;
  mode: DocsMode;
  title: string;
  body: string | null;
  docsPaths?: readonly string[] | null;
  forkPoint: () => ForkPoint;
}): DocsGate {
  const point = input.forkPoint();
  if (point.fork) {
    const surface = checkDocsSurface(input.cwd, {
      baseRev: point.fork,
      headRev: "HEAD",
      docsPaths: input.docsPaths,
    });
    if (surface.removedDocumented.length > 0) {
      return { status: "drift-blocked", surface };
    }
    if (surface.addedUndocumented.length > 0) {
      const files = changedSince(input.cwd, point.fork).filter((file) =>
        isUserDocFile(file, input.docsPaths),
      );
      return { status: "undocumented", surface, files };
    }
  }
  if (input.mode === "off") return { status: "off" };
  const type = nonUserFacingType(input.title);
  if (type) return { status: "not-user-facing", type };
  if (!point.fork) return { status: "base-unknown", base: point.base, remote: point.remote };
  const files = changedSince(input.cwd, point.fork).filter((file) =>
    isFallbackDocFile(file, input.docsPaths),
  );
  if (files.length) return { status: "updated", files };
  return DOCS_LINE.test(input.body ?? "") ? { status: "reported" } : { status: "unconfirmed" };
}

/** One `pr create` check outcome as it is printed and recorded. */
export type PrCheckOutcome = { check: "changelog" | "docs"; status: string; line: string };

const LINE_LIMIT = 1000;

/**
 * Record each outcome as an observed `pr.check` row on `branch` at `head`,
 * so the ledger shows whether the step ran, passed, was skipped or blocked.
 */
export function recordPrChecks(
  cwd: string,
  context: { actor: LedgerActor; branch: string | null; head: string | null; base: string },
  outcomes: readonly PrCheckOutcome[],
): string | null {
  for (const outcome of outcomes) {
    const row = appendObserved(cwd, {
      type: "pr.check",
      actor: context.actor,
      branch: context.branch,
      head: context.head,
      base: context.base,
      check: outcome.check,
      status: outcome.status,
      line: outcome.line.slice(0, LINE_LIMIT),
    });
    if (!row.ok) return row.error;
  }
  return null;
}
