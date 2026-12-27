// Agent instruction files & custom skills auditor (`workit deslop --rules`).
// Deterministic, read-only checks over root steering files (AGENTS.md,
// CLAUDE.md, GEMINI.md, .codex/AGENTS.md), `.agents/rules/**/*.md`, and custom
// skills (`.agents/skills/**/SKILL.md`, `.claude/skills/**/SKILL.md`).
import fs from "node:fs";
import path from "node:path";
import { WORKIT_METHOD_SKILLS, WORKIT_SKILL_ALIASES } from "../core/skill-manifests";
import { askGit } from "../git/run";

export const MAX_RULE_LINES = 200;
export const MAX_RULE_BYTES = 8 * 1024;

const MAX_READ_BYTES = 2 * 1024 * 1024;
const STUB_MAX_LINES = 15;
const STUB_MAX_BYTES = 800;
const DUPLICATE_MIN_LINES = 3;
const DUPLICATE_MIN_CHARS = 80;
const DUPLICATE_SIMILARITY = 0.8;
const PROSE_WALL_CLI_LINES = 15;
const PROSE_WALL_SKILL_ENTRIES = 10;

export type RulesAuditCategory = "wrong" | "duplicate" | "size";

export type RulesAuditRule =
  | "dead-path"
  | "dead-script"
  | "dead-skill-ref"
  | "broken-skill-stub"
  | "dead-host-ref"
  | "phantom-mcp-directive"
  | "duplicate-rules"
  | "rules-bloat"
  | "prose-wall";

export type RulesAuditFinding = {
  rule: RulesAuditRule;
  category: RulesAuditCategory;
  /** Repository-relative path using forward slashes. */
  file: string;
  line: number | null;
  message: string;
};

export type RulesAuditFile = {
  file: string;
  kind: "instruction" | "rule" | "skill";
  lines: number;
  bytes: number;
};

export type NotLookedAt = {
  total: number;
  byReason: Record<string, number>;
};

export type RulesAuditOptions = {
  /** Max findings to list in `findings` (0 lists all). Defaults to 0. */
  limit?: number;
};

export type RulesAuditReport = {
  root: string;
  limits: { lines: number; bytes: number };
  files: RulesAuditFile[];
  findings: RulesAuditFinding[];
  totalFindings: number;
  unlisted: number;
  counts: Record<RulesAuditCategory, number>;
  notLookedAt: NotLookedAt;
  durationMs: number;
};

type LoadedDoc = RulesAuditFile & {
  text: string;
  rawLines: string[];
  real: string;
};

const ROOT_INSTRUCTIONS = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".codex/AGENTS.md"] as const;

const MCP_CONFIG_PATHS = [
  ".mcp.json",
  "mcp.json",
  ".cursor/mcp.json",
  ".vscode/mcp.json",
  ".claude/mcp.json",
  ".agents/mcp.json",
  ".opencode/mcp.json",
  "opencode.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
] as const;

const HOST_SLASH_BUILTINS = new Set([
  "add-dir",
  "agents",
  "bashes",
  "bug",
  "clear",
  "compact",
  "config",
  "connect",
  "context",
  "cost",
  "diff",
  "doctor",
  "editor",
  "exit",
  "export",
  "fork",
  "help",
  "hooks",
  "ide",
  "init",
  "install-github-app",
  "login",
  "logout",
  "mcp",
  "memory",
  "model",
  "models",
  "new",
  "output-style",
  "permissions",
  "plugin",
  "pr-comments",
  "quit",
  "redo",
  "release-notes",
  "rename",
  "resume",
  "review",
  "rewind",
  "sandbox",
  "security-review",
  "sessions",
  "share",
  "stats",
  "status",
  "swarm",
  "tasks",
  "terminal-setup",
  "theme",
  "todos",
  "undo",
  "upgrade",
  "usage",
  "vim",
]);

const GENERIC_MCP_WORDS = new Set([
  "a",
  "always",
  "an",
  "any",
  "as",
  "available",
  "before",
  "bundled",
  "by",
  "call",
  "calling",
  "configured",
  "directly",
  "first",
  "for",
  "from",
  "in",
  "instead",
  "into",
  "invoke",
  "invoking",
  "local",
  "mcp",
  "must",
  "of",
  "on",
  "only",
  "our",
  "over",
  "prefer",
  "preferring",
  "query",
  "querying",
  "registered",
  "repo",
  "run",
  "running",
  "server",
  "servers",
  "that",
  "the",
  "this",
  "to",
  "tool",
  "tools",
  "use",
  "using",
  "via",
  "when",
  "with",
  "your",
]);

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const SHELL_FENCE_LANG = /^(?:$|sh|bash|zsh|shell|console|terminal|plain|text)$/i;
const HEADING = /^\s{0,3}#{1,6}(?:\s|$)/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const LINK = /!?\[[^\]]*\]\(\s*(?:<([^>\n]+)>|((?:[^()\s<>]|\([^()\s]*\))+))(?:\s+["'(][^)]*)?\)/g;
const REFERENCE_DEF = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/;
const CODE_SPAN = /`([^`\n]+)`/g;
const PATH_LIKE = /^(?:\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)+\/?$/;

const RETIRED_HOST_PATH = /(?<![~$\w/])\.cursor\/plugins\/local\/workit(?:\/[^\s`'"()[\],;:]*)?/g;
const HOST_PATH =
  /(?<![~$\w/])(?:\.(?:cursor|claude|agents|opencode|codex|workit)\/(?:plugins|hooks|rules|agents|commands|settings\.json)(?:\/[^\s`'"()[\],;:]*)?|\.(?:cursorrules|windsurfrules|clinerules)\b)/g;

const CATEGORY_ORDER: Record<RulesAuditCategory, number> = {
  wrong: 0,
  duplicate: 1,
  size: 2,
};

const toPosix = (file: string): string => file.replaceAll("\\", "/");

const isWithinRoot = (realRoot: string, targetReal: string): boolean => {
  const rel = path.relative(realRoot, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

const realPathOrNull = (target: string): string | null => {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
};

const exists = (target: string): boolean => {
  try {
    fs.statSync(target);
    return true;
  } catch {
    return false;
  }
};

const existsWithinRoot = (realRoot: string, target: string): boolean => {
  const real = realPathOrNull(target);
  return real !== null && isWithinRoot(realRoot, real);
};

const lineCountOf = (text: string): number =>
  text.length === 0 ? 0 : text.replace(/\r?\n$/, "").split(/\r?\n/).length;

const recordSkipped = (notLookedAt: NotLookedAt, reason: string): void => {
  notLookedAt.total += 1;
  notLookedAt.byReason[reason] = (notLookedAt.byReason[reason] ?? 0) + 1;
};

function walkMarkdown(
  root: string,
  realRoot: string,
  relDir: string,
  filter: (rel: string) => boolean,
): string[] {
  const start = path.join(root, relDir);
  if (!existsWithinRoot(realRoot, start)) return [];
  const out: string[] = [];
  const visitedDirs = new Set<string>();
  const visit = (dir: string): void => {
    const realDir = realPathOrNull(dir);
    if (!realDir || !isWithinRoot(realRoot, realDir) || visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      const rel = toPosix(path.relative(root, full));
      if (entry.isDirectory()) visit(full);
      else if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(full).isDirectory()) visit(full);
          else if (filter(rel)) out.push(rel);
        } catch {
          if (filter(rel)) out.push(rel);
        }
      } else if (filter(rel)) out.push(rel);
    }
  };
  visit(start);
  return out.toSorted();
}

function discoverDocs(
  root: string,
  realRoot: string,
  notLookedAt: NotLookedAt,
): { docs: LoadedDoc[]; bloatOnly: RulesAuditFinding[] } {
  const candidates: Array<{ file: string; kind: RulesAuditFile["kind"] }> = [
    ...ROOT_INSTRUCTIONS.map((file) => ({ file, kind: "instruction" as const })),
    ...walkMarkdown(root, realRoot, ".agents/rules", (rel) => rel.endsWith(".md")).map((file) => ({
      file,
      kind: "rule" as const,
    })),
    ...walkMarkdown(
      root,
      realRoot,
      ".agents/skills",
      (rel) => path.posix.basename(rel) === "SKILL.md",
    ).map((file) => ({ file, kind: "skill" as const })),
    ...walkMarkdown(
      root,
      realRoot,
      ".claude/skills",
      (rel) => path.posix.basename(rel) === "SKILL.md",
    ).map((file) => ({ file, kind: "skill" as const })),
  ];

  const seenReal = new Set<string>();
  const docs: LoadedDoc[] = [];
  const bloatOnly: RulesAuditFinding[] = [];

  for (const candidate of candidates) {
    const full = path.join(root, candidate.file);
    try {
      fs.lstatSync(full);
    } catch {
      continue;
    }
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      const real = fs.realpathSync(full);
      if (!isWithinRoot(realRoot, real)) {
        recordSkipped(notLookedAt, "outsideRoot");
        continue;
      }
      if (seenReal.has(real)) {
        recordSkipped(notLookedAt, "duplicateSymlink");
        continue;
      }
      seenReal.add(real);
      if (stat.size > MAX_READ_BYTES) {
        recordSkipped(notLookedAt, "oversized");
        const budgetNote =
          candidate.kind === "skill" ? "on-demand skill size budget" : "always-on context budget";
        bloatOnly.push({
          rule: "rules-bloat",
          category: "size",
          file: candidate.file,
          line: null,
          message: `${stat.size} bytes, over the ${MAX_RULE_LINES}-line / ${MAX_RULE_BYTES}-byte ${budgetNote}`,
        });
        continue;
      }
      const text = fs.readFileSync(full, "utf8");
      const rawLines = text.split(/\r?\n/);
      docs.push({
        file: candidate.file,
        kind: candidate.kind,
        lines: lineCountOf(text),
        bytes: Buffer.byteLength(text, "utf8"),
        text,
        rawLines,
        real,
      });
    } catch {
      recordSkipped(notLookedAt, "unreadable");
    }
  }
  return { docs, bloatOnly };
}

/** Line stream classifying prose vs fenced code blocks (with language tag). */
function splitLines(
  rawLines: string[],
): Array<{ index: number; text: string; fenced: boolean; fenceLang: string }> {
  const out: Array<{ index: number; text: string; fenced: boolean; fenceLang: string }> = [];
  let fence: { char: string; length: number; lang: string } | null = null;
  let comment = false;

  rawLines.forEach((raw, index) => {
    if (fence) {
      const close = FENCE.exec(raw);
      if (
        close &&
        close[1][0] === fence.char &&
        close[1].length >= fence.length &&
        !close[2].trim()
      ) {
        fence = null;
        return;
      }
      out.push({ index, text: raw, fenced: true, fenceLang: fence.lang });
      return;
    }
    if (!comment) {
      const open = FENCE.exec(raw);
      if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
        fence = {
          char: open[1][0],
          length: open[1].length,
          lang: open[2].trim().split(/\s+/)[0] ?? "",
        };
        return;
      }
    }
    let text = raw;
    if (comment) {
      const end = text.indexOf("-->");
      if (end === -1) return;
      comment = false;
      text = text.slice(end + 3);
    }
    text = text.replace(/<!--[\s\S]*?-->/g, "");
    const openComment = text.indexOf("<!--");
    if (openComment !== -1) {
      comment = true;
      text = text.slice(0, openComment);
    }
    out.push({ index, text, fenced: false, fenceLang: "" });
  });
  return out;
}

const frontmatterEnd = (rawLines: string[]): number => {
  if (rawLines[0]?.trim() !== "---") return 0;
  const end = rawLines.indexOf("---", 1);
  return end === -1 ? 0 : end + 1;
};

const skillFrontmatterName = (text: string): string | null => {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (!fm) return null;
  const match = /^name:\s*(.+)$/m.exec(fm);
  if (!match) return null;
  return match[1].trim().replace(/^(["'])(.*)\1$/, "$2") || null;
};

function trackedTopLevel(root: string): Set<string> | null {
  const listed = askGit(root, ["ls-files", "-z", "--cached"]);
  if (!listed.ok) return null;
  return new Set(
    listed.stdout
      .split("\0")
      .filter(Boolean)
      .map((file) => file.split("/")[0]),
  );
}

function workspaceDirs(root: string): string[] {
  const pkgPath = path.join(root, "package.json");
  if (!exists(pkgPath)) return [];
  let pkg: { workspaces?: string[] | { packages?: string[] } };
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      workspaces?: string[] | { packages?: string[] };
    };
  } catch {
    return [];
  }
  const patterns = Array.isArray(pkg.workspaces)
    ? pkg.workspaces
    : Array.isArray(pkg.workspaces?.packages)
      ? pkg.workspaces.packages
      : [];
  const dirs: string[] = [];
  for (const pattern of patterns) {
    const clean = pattern.replace(/\/+$/, "");
    if (clean.endsWith("/*")) {
      const parent = path.join(root, clean.slice(0, -2));
      try {
        for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
          if (entry.isDirectory()) dirs.push(path.join(parent, entry.name));
        }
      } catch {
        continue;
      }
    } else if (!clean.includes("*")) {
      const candidate = path.join(root, clean);
      if (exists(candidate)) dirs.push(candidate);
    }
  }
  return dirs;
}

function collectPackageScripts(root: string, workspaces: string[]): Set<string> | null {
  const readScripts = (dir: string): Record<string, unknown> | null => {
    const file = path.join(dir, "package.json");
    if (!exists(file)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
        scripts?: Record<string, unknown>;
      };
      return parsed.scripts && typeof parsed.scripts === "object" ? parsed.scripts : null;
    } catch {
      return null;
    }
  };
  const rootScripts = readScripts(root);
  const all = new Set<string>();
  let foundAny = false;
  if (rootScripts) {
    foundAny = true;
    for (const key of Object.keys(rootScripts)) all.add(key);
  }
  for (const dir of workspaces) {
    const scripts = readScripts(dir);
    if (!scripts) continue;
    foundAny = true;
    for (const key of Object.keys(scripts)) all.add(key);
  }
  return foundAny ? all : null;
}

function collectKnownSkills(root: string, realRoot: string, workspaces: string[]): Set<string> {
  const known = new Set<string>([...WORKIT_METHOD_SKILLS, ...Object.keys(WORKIT_SKILL_ALIASES)]);
  const addSkillDir = (relDir: string): void => {
    for (const rel of walkMarkdown(
      root,
      realRoot,
      relDir,
      (file) => path.posix.basename(file) === "SKILL.md",
    )) {
      const parent = path.posix.basename(path.posix.dirname(rel));
      if (parent && parent !== "skills") known.add(parent.toLowerCase());
      try {
        const full = path.join(root, rel);
        if (!existsWithinRoot(realRoot, full)) continue;
        const name = skillFrontmatterName(fs.readFileSync(full, "utf8"));
        if (name) known.add(name.toLowerCase());
      } catch {
        continue;
      }
    }
  };
  addSkillDir(".agents/skills");
  addSkillDir(".claude/skills");
  for (const dir of workspaces) {
    const relSkills = toPosix(path.relative(root, path.join(dir, "skills")));
    addSkillDir(relSkills);
  }
  for (const cmdDir of [".claude/commands", ".agents/commands"]) {
    for (const rel of walkMarkdown(root, realRoot, cmdDir, (file) => file.endsWith(".md"))) {
      known.add(path.posix.basename(rel, ".md").toLowerCase());
    }
  }
  return known;
}

function collectRepoMcpServers(root: string): { configs: string[]; servers: Set<string> } {
  const configs: string[] = [];
  const servers = new Set<string>();
  for (const rel of MCP_CONFIG_PATHS) {
    const full = path.join(root, rel);
    if (!exists(full)) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(fs.readFileSync(full, "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const isSettings =
      rel === "opencode.json" ||
      rel === ".claude/settings.json" ||
      rel === ".claude/settings.local.json";
    const bucket =
      (parsed.mcpServers as Record<string, unknown> | undefined) ??
      (parsed.servers as Record<string, unknown> | undefined) ??
      (parsed.mcp as Record<string, unknown> | undefined);
    if (isSettings && (!bucket || typeof bucket !== "object")) continue;
    configs.push(rel);
    if (bucket && typeof bucket === "object") {
      for (const name of Object.keys(bucket)) servers.add(name.toLowerCase());
    }
  }
  return { configs, servers };
}

const isExternal = (target: string): boolean =>
  /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#") || target.startsWith("//");

const cleanTarget = (target: string): string => {
  const bare = target.replace(/[#?].*$/, "").replace(/:\d+(?::\d+)?$/, "");
  try {
    return decodeURIComponent(bare);
  } catch {
    return bare;
  }
};

const isTemplateOrGlob = (target: string): boolean =>
  /[*?<>${}~]/.test(target) || target.includes("...") || target.includes("…");

const resolveRepoPath = (
  root: string,
  realRoot: string,
  docDir: string,
  candidate: string,
  workspaces: string[],
): boolean => {
  if (candidate.startsWith("/")) {
    return existsWithinRoot(realRoot, path.resolve(root, candidate.replace(/^\/+/, "")));
  }
  if (/^\.\.?\//.test(candidate)) {
    return (
      existsWithinRoot(realRoot, path.resolve(docDir, candidate)) ||
      existsWithinRoot(realRoot, path.resolve(root, candidate))
    );
  }
  if (existsWithinRoot(realRoot, path.resolve(root, candidate))) return true;
  if (docDir !== root && existsWithinRoot(realRoot, path.resolve(docDir, candidate))) return true;
  return workspaces.some((dir) => existsWithinRoot(realRoot, path.resolve(dir, candidate)));
};

const isSkillPath = (target: string): boolean =>
  /(?:^|\/)SKILL\.md$/i.test(target) ||
  /(?:^|\/)\.(?:agents|claude)\/skills\/[^/\s]+/i.test(target);

// --- Check 1: Bloat --------------------------------------------------------

function checkBloat(doc: LoadedDoc): RulesAuditFinding[] {
  const overLines = doc.lines > MAX_RULE_LINES;
  const overBytes = doc.bytes > MAX_RULE_BYTES;
  if (!overLines && !overBytes) return [];
  const parts: string[] = [];
  if (overLines) parts.push(`${doc.lines} lines (limit ${MAX_RULE_LINES})`);
  if (overBytes) parts.push(`${doc.bytes} bytes (limit ${MAX_RULE_BYTES})`);
  const note =
    doc.kind === "skill"
      ? "on-demand skill size — move heavy reference detail into a sibling reference file"
      : "always-on context tax — move detail behind a pointer or into a check";
  return [
    {
      rule: "rules-bloat",
      category: "size",
      file: doc.file,
      line: null,
      message: `${parts.join(", ")}; ${note}`,
    },
  ];
}

// --- Check 2: Broken skill stubs -------------------------------------------

// Explicit stub-redirect phrasing or the word "skill" allows a bare backticked name;
// generic verbs ("see", "use", "invoke", "follow", "run") require a leading `/`.
const STUB_REDIRECT_EXPLICIT =
  /\b(?:(?:moved to|alias (?:for|of)|replaced by|delegates? to|points? to)\s+(?:the\s+)?(?:skill\s+)?|(?:see|use|refer to|invoke|follow|run|call)\s+(?:the\s+)?skill\s+)(?:`\/?([a-z][a-z0-9_-]{2,})`|\/([a-z][a-z0-9_-]{2,}))/gi;
const STUB_REDIRECT_SLASH =
  /\b(?:see|use|refer to|invoke|follow|run|call)\s+(?:the\s+)?(?:`\/([a-z][a-z0-9_-]{2,})`|\/([a-z][a-z0-9_-]{2,}))/gi;

function checkBrokenSkillStub(
  root: string,
  realRoot: string,
  doc: LoadedDoc,
  knownSkills: Set<string>,
  workspaces: string[],
  reported: Set<string>,
): RulesAuditFinding[] {
  if (doc.kind !== "skill") return [];
  const start = frontmatterEnd(doc.rawLines);
  const bodyLines = doc.rawLines.slice(start);
  const bodyText = bodyLines.join("\n");
  const nonEmpty = bodyLines.filter((line) => line.trim() !== "").length;
  const bodyBytes = Buffer.byteLength(bodyText, "utf8");
  if (nonEmpty > STUB_MAX_LINES || bodyBytes > STUB_MAX_BYTES) return [];

  const ownNames = new Set<string>([
    path.posix.basename(path.posix.dirname(doc.file)).toLowerCase(),
  ]);
  const fmName = skillFrontmatterName(doc.text);
  if (fmName) ownNames.add(fmName.toLowerCase());

  const docDir = path.dirname(path.join(root, doc.file));
  const findings: RulesAuditFinding[] = [];
  const seen = new Set<string>();

  const record = (line: number, target: string, reason: string) => {
    const norm = target.replace(/^\//, "").toLowerCase();
    const key = `${line}:${norm}`;
    if (seen.has(key)) return;
    seen.add(key);
    reported.add(`${doc.file}:${line}:${target}`);
    reported.add(`${doc.file}:${line}:${norm}`);
    reported.add(`${doc.file}:${line}:/${norm}`);
    findings.push({
      rule: "broken-skill-stub",
      category: "wrong",
      file: doc.file,
      line,
      message: reason,
    });
  };

  for (const item of splitLines(doc.rawLines)) {
    if (item.fenced || item.index < start) continue;
    const lineNo = item.index + 1;
    const prose = item.text.replace(CODE_SPAN, (span) => " ".repeat(span.length));
    for (const match of prose.matchAll(LINK)) {
      const target = match[1] ?? match[2];
      if (!target || isExternal(target) || isTemplateOrGlob(target)) continue;
      const local = cleanTarget(target);
      if (!local) continue;
      if (isSkillPath(local) || local.startsWith("../")) {
        if (!resolveRepoPath(root, realRoot, docDir, local, workspaces))
          record(lineNo, target, `skill stub points to missing target \`${target}\``);
      }
    }
    for (const [, span] of item.text.matchAll(CODE_SPAN)) {
      const candidate = cleanTarget(span.trim());
      if (isSkillPath(candidate) && !isTemplateOrGlob(candidate)) {
        if (!resolveRepoPath(root, realRoot, docDir, candidate, workspaces))
          record(lineNo, span.trim(), `skill stub points to missing target \`${span.trim()}\``);
      }
    }
    for (const pattern of [STUB_REDIRECT_EXPLICIT, STUB_REDIRECT_SLASH]) {
      for (const match of item.text.matchAll(pattern)) {
        const rawName = match[1] ?? match[2];
        if (!rawName) continue;
        const name = rawName.toLowerCase();
        if (
          !HOST_SLASH_BUILTINS.has(name) &&
          !ownNames.has(name) &&
          !knownSkills.has(name) &&
          !existsWithinRoot(realRoot, path.resolve(docDir, rawName)) &&
          !existsWithinRoot(realRoot, path.resolve(root, rawName))
        ) {
          record(lineNo, rawName, `skill stub points to nonexistent skill \`${rawName}\``);
        }
      }
    }
  }
  return findings;
}

// --- Check 3: Dead host refs, dead skill refs, dead paths ------------------

const PROSE_SLASH_REF =
  /(?:^|[\s(])(?:run|invoke|use|call|via|see)\s+\/([a-z][a-z0-9_-]{2,})(?=$|[\s.,;:!?)])/gi;
const SLASH_SKILL_CUE =
  /\b(?:run|invoke|use|call|type|via|command|commands|skill|skills|slash|alias(?:\s+(?:for|of))?|try|see|started\s+by|trigger(?:ed)?\s+by)\b[^`\n]{0,40}$/i;
const WORKIT_SLASH_PREFIX = /^(?:wk|workit)-/i;

function checkReferences(
  root: string,
  realRoot: string,
  doc: LoadedDoc,
  tracked: Set<string> | null,
  workspaces: string[],
  knownSkills: Set<string>,
  reported: Set<string>,
): RulesAuditFinding[] {
  const findings: RulesAuditFinding[] = [];
  const docDir = path.dirname(path.join(root, doc.file));
  let inSkillHeading = false;
  const mark = (line: number, target: string): boolean => {
    const key = `${doc.file}:${line}:${target}`;
    if (reported.has(key)) return false;
    reported.add(key);
    return true;
  };

  for (const item of splitLines(doc.rawLines)) {
    if (item.fenced) continue;
    const lineNo = item.index + 1;
    if (HEADING.test(item.text)) {
      inSkillHeading = /\b(?:skills?|commands?)\b/i.test(item.text);
      continue;
    }

    // 3a. Retired / dead host paths
    for (const match of item.text.matchAll(RETIRED_HOST_PATH)) {
      const hit = match[0].replace(/[.,;:]+$/, "");
      if (isTemplateOrGlob(hit)) continue;
      if (mark(lineNo, hit)) {
        findings.push({
          rule: "dead-host-ref",
          category: "wrong",
          file: doc.file,
          line: lineNo,
          message: `retired host path \`${hit}\` no longer exists`,
        });
      }
    }
    for (const match of item.text.matchAll(HOST_PATH)) {
      const hit = match[0].replace(/[.,;:]+$/, "");
      if (isTemplateOrGlob(hit) || isSkillPath(hit)) continue;
      if (!existsWithinRoot(realRoot, path.resolve(root, hit)) && mark(lineNo, hit)) {
        findings.push({
          rule: "dead-host-ref",
          category: "wrong",
          file: doc.file,
          line: lineNo,
          message: `host/hook path \`${hit}\` does not exist`,
        });
      }
    }

    // 3b. Markdown links and reference definitions
    const prose = item.text.replace(CODE_SPAN, (span) => " ".repeat(span.length));
    const linkTargets = [...prose.matchAll(LINK)].map((match) => match[1] ?? match[2]);
    const refDef = REFERENCE_DEF.exec(prose)?.[1];
    if (refDef) linkTargets.push(refDef);

    for (const target of linkTargets) {
      if (!target || isExternal(target) || isTemplateOrGlob(target)) continue;
      const local = cleanTarget(target);
      if (!local) continue;
      if (resolveRepoPath(root, realRoot, docDir, local, workspaces)) continue;
      if (isSkillPath(local)) {
        if (mark(lineNo, target)) {
          findings.push({
            rule: "dead-skill-ref",
            category: "wrong",
            file: doc.file,
            line: lineNo,
            message: `skill link \`${target}\` points at a missing file`,
          });
        }
      } else if (mark(lineNo, target)) {
        findings.push({
          rule: "dead-path",
          category: "wrong",
          file: doc.file,
          line: lineNo,
          message: `link \`${target}\` points at a missing file`,
        });
      }
    }

    // 3c. Backticked paths & slash skill refs (in skill/command context)
    for (const match of item.text.matchAll(CODE_SPAN)) {
      const rawSpan = match[1];
      const span = rawSpan.trim();
      const slashCmd = /^\/([a-z][a-z0-9_-]{1,})(?:\s|$)/.exec(span);
      if (slashCmd && !span.split(/\s+/)[0].slice(1).includes("/")) {
        const name = slashCmd[1].toLowerCase();
        const before = item.text.slice(0, match.index ?? 0);
        const inSkillContext =
          inSkillHeading || WORKIT_SLASH_PREFIX.test(name) || SLASH_SKILL_CUE.test(before);
        if (
          inSkillContext &&
          !HOST_SLASH_BUILTINS.has(name) &&
          !knownSkills.has(name) &&
          mark(lineNo, `/${slashCmd[1]}`)
        ) {
          findings.push({
            rule: "dead-skill-ref",
            category: "wrong",
            file: doc.file,
            line: lineNo,
            message: `slash/skill reference \`/${slashCmd[1]}\` does not match any skill in this repo`,
          });
        }
        continue;
      }

      const candidate = cleanTarget(span);
      if (!PATH_LIKE.test(candidate) || isTemplateOrGlob(candidate)) continue;
      if (
        reported.has(`${doc.file}:${lineNo}:${span}`) ||
        reported.has(`${doc.file}:${lineNo}:${candidate}`)
      )
        continue;

      const relative = /^\.\.?\//.test(candidate);
      const first = candidate.split("/")[0];
      const topKnown = tracked ? tracked.has(first) : exists(path.join(root, first));
      if (!relative && !topKnown && !isSkillPath(candidate)) continue;

      if (!resolveRepoPath(root, realRoot, docDir, candidate, workspaces)) {
        if (isSkillPath(candidate)) {
          if (mark(lineNo, span)) {
            findings.push({
              rule: "dead-skill-ref",
              category: "wrong",
              file: doc.file,
              line: lineNo,
              message: `skill pointer \`${span}\` points at a missing file`,
            });
          }
        } else if (mark(lineNo, span)) {
          findings.push({
            rule: "dead-path",
            category: "wrong",
            file: doc.file,
            line: lineNo,
            message: `pointer \`${span}\` points at a missing file`,
          });
        }
      }
    }

    // 3d. Prose slash-skill invocations ("run /old-skill", "use /foo-bar")
    for (const match of prose.matchAll(PROSE_SLASH_REF)) {
      const rawName = match[1];
      const name = rawName.toLowerCase();
      if (!HOST_SLASH_BUILTINS.has(name) && !knownSkills.has(name) && mark(lineNo, `/${rawName}`)) {
        findings.push({
          rule: "dead-skill-ref",
          category: "wrong",
          file: doc.file,
          line: lineNo,
          message: `slash/skill reference \`/${rawName}\` does not match any skill in this repo`,
        });
      }
    }
  }
  return findings;
}

// --- Check 4: Dead package scripts -----------------------------------------

const PM_NAMES = new Set(["npm", "bun", "pnpm", "yarn"]);
const SCRIPT_TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9:._-]*$/;
const FILE_EXT = /\.(?:[cm]?[jt]sx?|sh|py|rb|pl|mjs|cjs)$/i;

const stripShellComment = (line: string): string => {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
};

/** Linear-time scanner for `npm|bun|pnpm|yarn [flags] run <script>` and `npm|pnpm test`. */
function extractScriptInvocations(
  snippet: string,
): Array<{ pm: string; script: string; raw: string }> {
  const clean = stripShellComment(snippet);
  const out: Array<{ pm: string; script: string; raw: string }> = [];
  for (const segment of clean.split(/(?:&&|\|\||[;|()])/)) {
    const tokens = segment
      .trim()
      .split(/\s+/)
      .map((token) => token.replace(/^['"`]+|['"`,.`]+$/g, ""))
      .filter(Boolean);
    for (let i = 0; i < tokens.length; i += 1) {
      const pm = tokens[i];
      if (!PM_NAMES.has(pm)) continue;
      let j = i + 1;
      while (j < tokens.length && tokens[j].startsWith("-")) {
        const flag = tokens[j];
        j += 1;
        if (
          !flag.includes("=") &&
          j < tokens.length &&
          !tokens[j].startsWith("-") &&
          tokens[j] !== "run" &&
          tokens[j] !== "test"
        ) {
          j += 1;
        }
      }
      if (j >= tokens.length) continue;
      if (tokens[j] === "run") {
        let k = j + 1;
        while (k < tokens.length && tokens[k].startsWith("-")) k += 1;
        const script = tokens[k];
        if (script && SCRIPT_TOKEN.test(script)) {
          out.push({ pm, script, raw: `${pm} run ${script}` });
        }
        i = k;
      } else if (tokens[j] === "test" && (pm === "npm" || pm === "pnpm")) {
        out.push({ pm, script: "test", raw: `${pm} test` });
        i = j;
      }
    }
  }
  return out;
}

function checkPackageScripts(doc: LoadedDoc, scripts: Set<string> | null): RulesAuditFinding[] {
  if (!scripts) return [];
  const findings: RulesAuditFinding[] = [];
  const seen = new Set<string>();

  const inspectSnippet = (snippet: string, lineNo: number): void => {
    for (const { script, raw } of extractScriptInvocations(snippet)) {
      if (script.includes("/") || FILE_EXT.test(script) || isTemplateOrGlob(script)) continue;
      if (scripts.has(script)) continue;
      const key = `${lineNo}:${script}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        rule: "dead-script",
        category: "wrong",
        file: doc.file,
        line: lineNo,
        message: `script \`${script}\` (from \`${raw}\`) is not defined in package.json`,
      });
    }
  };

  for (const item of splitLines(doc.rawLines)) {
    const lineNo = item.index + 1;
    if (item.fenced) {
      if (SHELL_FENCE_LANG.test(item.fenceLang)) inspectSnippet(item.text, lineNo);
    } else {
      for (const [, span] of item.text.matchAll(CODE_SPAN)) inspectSnippet(span, lineNo);
    }
  }
  return findings;
}

// --- Check 5: Phantom MCP tool directives ----------------------------------

const MCP_DIRECTIVE_BEFORE =
  /\b(?:(?:always|must|only)\s+(?:prefer|use|call|run|query|invoke)|prefer)\s+(?:the\s+)?`?([a-zA-Z][a-zA-Z0-9_-]{1,40})`?\s+mcp(?:\s+(?:server|tools?))?\b/gi;
const MCP_DIRECTIVE_AFTER =
  /\b(?:(?:always|must)\s+(?:prefer|use|call|run|query|invoke)|prefer)\s+(?:the\s+)?mcp\s+server\s+`?([a-zA-Z][a-zA-Z0-9_-]{1,40})`?\b/gi;
const MCP_DIRECTIVE_TOOL =
  /\b(?:always|must|prefer)\b[^.\n]{0,80}\bmcp__([a-zA-Z][a-zA-Z0-9_-]{1,40})__/gi;

function checkPhantomMcp(
  doc: LoadedDoc,
  mcp: { configs: string[]; servers: Set<string> },
): RulesAuditFinding[] {
  if (mcp.configs.length === 0) return [];
  const findings: RulesAuditFinding[] = [];
  const seen = new Set<string>();

  const maybeFlag = (lineNo: number, rawServer: string) => {
    const server = rawServer.toLowerCase();
    if (GENERIC_MCP_WORDS.has(server) || mcp.servers.has(server)) return;
    const key = `${lineNo}:${server}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({
      rule: "phantom-mcp-directive",
      category: "wrong",
      file: doc.file,
      line: lineNo,
      message: `directive requires MCP server \`${rawServer}\`, which is not registered in ${mcp.configs.join(", ")}`,
    });
  };

  for (const item of splitLines(doc.rawLines)) {
    if (item.fenced) continue;
    const lineNo = item.index + 1;
    for (const pattern of [MCP_DIRECTIVE_BEFORE, MCP_DIRECTIVE_AFTER, MCP_DIRECTIVE_TOOL]) {
      for (const match of item.text.matchAll(pattern)) {
        if (match[1]) maybeFlag(lineNo, match[1]);
      }
    }
  }
  return findings;
}

// --- Check 6: Cross-file duplication ---------------------------------------

type NormLine = { line: number; norm: string };
type Block = { startLine: number; endLine: number; lines: NormLine[]; text: string };

const normalizeLine = (raw: string): string =>
  raw
    .replace(LIST_ITEM, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

function extractBlocks(doc: LoadedDoc): { lines: NormLine[]; blocks: Block[] } {
  const start = frontmatterEnd(doc.rawLines);
  const allLines: NormLine[] = [];
  const blocks: Block[] = [];
  let current: NormLine[] = [];

  const flush = () => {
    if (current.length >= DUPLICATE_MIN_LINES) {
      const text = current.map((item) => item.norm).join(" ");
      if (text.length >= DUPLICATE_MIN_CHARS) {
        blocks.push({
          startLine: current[0].line,
          endLine: current[current.length - 1].line,
          lines: current,
          text,
        });
      }
    }
    current = [];
  };

  for (const item of splitLines(doc.rawLines)) {
    if (item.index < start || item.fenced) {
      flush();
      continue;
    }
    const trimmed = item.text.trim();
    if (trimmed === "" || HEADING.test(item.text)) {
      flush();
      continue;
    }
    const norm = normalizeLine(trimmed);
    if (!norm) continue;
    const entry = { line: item.index + 1, norm };
    allLines.push(entry);
    current.push(entry);
  }
  flush();
  return { lines: allLines, blocks };
}

const wordCounts = (text: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const word of text.split(/\s+/)) {
    const clean = word.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
    if (clean.length < 3) continue;
    counts.set(clean, (counts.get(clean) ?? 0) + 1);
  }
  return counts;
};

const multisetJaccard = (a: Map<string, number>, b: Map<string, number>): number => {
  let intersection = 0;
  let totalA = 0;
  let totalB = 0;
  for (const [word, count] of a) {
    totalA += count;
    const other = b.get(word);
    if (other !== undefined) intersection += Math.min(count, other);
  }
  for (const count of b.values()) totalB += count;
  const union = totalA + totalB - intersection;
  return union === 0 ? 0 : intersection / union;
};

function checkCrossFileDuplication(docs: LoadedDoc[]): RulesAuditFinding[] {
  const targets = docs.filter((doc) => doc.kind === "instruction" || doc.kind === "rule");
  if (targets.length < 2) return [];

  const extracted = targets.map((doc) => ({ doc, ...extractBlocks(doc) }));
  const findings: RulesAuditFinding[] = [];

  for (let bIdx = 1; bIdx < extracted.length; bIdx += 1) {
    const right = extracted[bIdx];
    const coveredLines = new Set<number>();

    for (let aIdx = 0; aIdx < bIdx; aIdx += 1) {
      const left = extracted[aIdx];

      // Pass 1: exact multi-line normalized runs (handles both whole blocks and shared slices)
      const leftIndex = new Map<string, number[]>();
      for (let i = 0; i <= left.lines.length - DUPLICATE_MIN_LINES; i += 1) {
        const key = left.lines
          .slice(i, i + DUPLICATE_MIN_LINES)
          .map((item) => item.norm)
          .join("\n");
        const list = leftIndex.get(key);
        if (list) list.push(i);
        else leftIndex.set(key, [i]);
      }

      let r = 0;
      while (r <= right.lines.length - DUPLICATE_MIN_LINES) {
        if (coveredLines.has(right.lines[r].line)) {
          r += 1;
          continue;
        }
        const key = right.lines
          .slice(r, r + DUPLICATE_MIN_LINES)
          .map((item) => item.norm)
          .join("\n");
        const hits = leftIndex.get(key);
        if (!hits) {
          r += 1;
          continue;
        }
        let bestLen = DUPLICATE_MIN_LINES;
        let bestLeft = hits[0];
        for (const startLeft of hits) {
          let len = DUPLICATE_MIN_LINES;
          while (
            startLeft + len < left.lines.length &&
            r + len < right.lines.length &&
            left.lines[startLeft + len].norm === right.lines[r + len].norm
          ) {
            len += 1;
          }
          if (len > bestLen) {
            bestLen = len;
            bestLeft = startLeft;
          }
        }
        const span = right.lines.slice(r, r + bestLen);
        const chars = span.reduce((sum, item) => sum + item.norm.length, 0);
        if (chars >= DUPLICATE_MIN_CHARS) {
          for (const item of span) coveredLines.add(item.line);
          findings.push({
            rule: "duplicate-rules",
            category: "duplicate",
            file: right.doc.file,
            line: span[0].line,
            message: `${bestLen}-line rule block duplicates ${left.doc.file}:${left.lines[bestLeft].line}; keep rules in one file`,
          });
          r += bestLen;
        } else {
          r += 1;
        }
      }

      // Pass 2: near-identical multi-line blocks not already covered by an exact match
      const leftWords = left.blocks.map((block) => ({
        block,
        words: wordCounts(block.text),
      }));
      for (const rBlock of right.blocks) {
        if (rBlock.lines.some((item) => coveredLines.has(item.line))) continue;
        const rWords = wordCounts(rBlock.text);
        let bestSim = 0;
        let bestBlock: Block | null = null;
        for (const lEntry of leftWords) {
          const sim = multisetJaccard(rWords, lEntry.words);
          if (sim > bestSim) {
            bestSim = sim;
            bestBlock = lEntry.block;
          }
        }
        if (bestBlock && bestSim >= DUPLICATE_SIMILARITY) {
          for (const item of rBlock.lines) coveredLines.add(item.line);
          findings.push({
            rule: "duplicate-rules",
            category: "duplicate",
            file: right.doc.file,
            line: rBlock.startLine,
            message: `near-duplicate (${Math.round(bestSim * 100)}%) of ${left.doc.file}:${bestBlock.startLine}; consolidate into one file`,
          });
        }
      }
    }
  }
  return findings;
}

// --- Check 7: Bloated prose walls duplicating --help or skill catalogs -----

const CLI_HELP_TABLE_ROW =
  /^\|\s*`(?:--?[a-z][\w-]*|[a-z][\w-]*(?:\s+[a-z|<>[\]-]+){1,})[^`]*`\s*\|/i;
const CLI_HELP_BULLET =
  /^\s*[-*+]\s+`(?:--[a-z][\w-]*|[a-z][\w-]*\s+(?:[a-z][\w-]*|--[a-z][\w-]*))/i;
const CLI_HELP_INDENTED = /^\s{2,}--[a-z][\w-]*(?:[ =]<\S+>)?\s{2,}\S/i;
const SKILL_CATALOG_LINE =
  /(?:^\|\s*`?(?:\/[a-z][\w-]*|workit-[a-z-]+|[^|]*SKILL\.md)`?\s*\||^\s*[-*+]\s+`?(?:\/[a-z][\w-]*|[a-z][\w-]*-skill|workit-[a-z-]+)`?\s*(?:[:-]|—|–|\(|\[))/i;

function checkProseWall(doc: LoadedDoc): RulesAuditFinding[] {
  if (doc.kind !== "instruction" && doc.kind !== "rule") return [];
  const findings: RulesAuditFinding[] = [];
  let cliLines = 0;
  let firstCliLine: number | null = null;
  let skillEntries = 0;
  let firstSkillLine: number | null = null;
  let inSkillsSection = false;

  for (const item of splitLines(doc.rawLines)) {
    const lineNo = item.index + 1;
    const trimmed = item.text.trim();
    if (!item.fenced && HEADING.test(item.text)) {
      inSkillsSection = /\bskills?\b/i.test(trimmed);
      continue;
    }
    if (
      CLI_HELP_TABLE_ROW.test(trimmed) ||
      CLI_HELP_BULLET.test(item.text) ||
      CLI_HELP_INDENTED.test(item.text)
    ) {
      cliLines += 1;
      firstCliLine ??= lineNo;
    }
    if (
      !item.fenced &&
      ((inSkillsSection && (LIST_ITEM.test(item.text) || trimmed.startsWith("|"))) ||
        /SKILL\.md/.test(trimmed) ||
        SKILL_CATALOG_LINE.test(item.text)) &&
      !/^\|\s*:?-{3,}/.test(trimmed) &&
      !/^\|\s*skill\s*\|/i.test(trimmed)
    ) {
      skillEntries += 1;
      firstSkillLine ??= lineNo;
    }
  }

  if (cliLines >= PROSE_WALL_CLI_LINES) {
    findings.push({
      rule: "prose-wall",
      category: "size",
      file: doc.file,
      line: firstCliLine,
      message: `${cliLines} CLI command/flag lines in always-on instructions duplicate \`--help\`; link to \`--help\` or a doc instead`,
    });
  }
  if (skillEntries >= PROSE_WALL_SKILL_ENTRIES) {
    findings.push({
      rule: "prose-wall",
      category: "size",
      file: doc.file,
      line: firstSkillLine,
      message: `${skillEntries} skill catalog entries in always-on instructions duplicate discovered SKILL.md manifests`,
    });
  }
  return findings;
}

// --- Entry point -----------------------------------------------------------

/** Audit agent instruction files and custom skills at `root`. */
export function auditRules(root: string, options: RulesAuditOptions = {}): RulesAuditReport {
  const started = performance.now();
  const limit = options.limit ?? 0;
  const realRoot = realPathOrNull(root) ?? path.resolve(root);
  const notLookedAt: NotLookedAt = { total: 0, byReason: {} };
  const { docs, bloatOnly } = discoverDocs(root, realRoot, notLookedAt);

  const workspaces = workspaceDirs(root);
  const tracked = trackedTopLevel(root);
  const scripts = collectPackageScripts(root, workspaces);
  const knownSkills = collectKnownSkills(root, realRoot, workspaces);
  const mcp = collectRepoMcpServers(root);

  const findings: RulesAuditFinding[] = [...bloatOnly];
  const reported = new Set<string>();

  for (const doc of docs) {
    findings.push(...checkBrokenSkillStub(root, realRoot, doc, knownSkills, workspaces, reported));
    findings.push(
      ...checkReferences(root, realRoot, doc, tracked, workspaces, knownSkills, reported),
    );
    findings.push(...checkPackageScripts(doc, scripts));
    findings.push(...checkPhantomMcp(doc, mcp));
    findings.push(...checkBloat(doc));
    findings.push(...checkProseWall(doc));
  }
  findings.push(...checkCrossFileDuplication(docs));

  findings.sort(
    (a, b) =>
      CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category] ||
      a.file.localeCompare(b.file) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.rule.localeCompare(b.rule),
  );

  const counts: Record<RulesAuditCategory, number> = { wrong: 0, duplicate: 0, size: 0 };
  for (const finding of findings) counts[finding.category] += 1;
  const listed = limit === 0 ? findings : findings.slice(0, limit);

  return {
    root,
    limits: { lines: MAX_RULE_LINES, bytes: MAX_RULE_BYTES },
    files: docs.map(({ file, kind, lines, bytes }) => ({ file, kind, lines, bytes })),
    findings: listed,
    totalFindings: findings.length,
    unlisted: findings.length - listed.length,
    counts,
    notLookedAt,
    durationMs: Math.round(performance.now() - started),
  };
}
