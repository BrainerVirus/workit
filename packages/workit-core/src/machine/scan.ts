// Deterministic 4-family concurrency and state-machine scanner (#1139).
//
// Reads non-comment code via deslop/lex.ts (zero AST/compiler startup cost)
// and ranks files by four orthogonal families:
//   F1 locks         (weight 2): O_EXCL/"wx", flock/try_lock, Atomics.*,
//                                BEGIN IMMEDIATE|EXCLUSIVE, .lock/.reclaim fs ops
//   F2 toctou        (weight 2): state read -> await/subprocess -> state write in one function
//   F3 state_machine (weight 1): *(State|Status|Phase|Step|Mode|Stage) enum/union (>=3)
//                                or >=3 coupled lifecycle booleans
//   F4 queues        (weight 1): spool|heartbeat|reap|ttl|processStart|setInterval + file/DB mutation
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { lexComments } from "../deslop/lex";
import { checkModelDrift, loadMachinesManifest, type MachineEntry } from "./manifest";

export type MachineFamily = "locks" | "toctou" | "state_machine" | "queues";

export const FAMILY_WEIGHTS: Readonly<Record<MachineFamily, number>> = {
  locks: 2,
  toctou: 2,
  state_machine: 1,
  queues: 1,
};

export const FAMILY_LABELS: Readonly<Record<MachineFamily, string>> = {
  locks: "locks/leases",
  toctou: "read->yield->write TOCTOU",
  state_machine: "state machine",
  queues: "queues/spools/heartbeats",
};

export type MachineHit = {
  family: MachineFamily;
  weight: number;
  line: number;
  match: string;
};

export type FileMachineScan = {
  file: string;
  score: number;
  families: MachineFamily[];
  hits: MachineHit[];
};

export type CandidateStatus = "unmodeled" | "covered" | "drifted";

export type MachineCandidate = FileMachineScan & {
  status: CandidateStatus;
  models: string[];
  driftDetails?: string[];
};

export type NotLookedAtEntry = {
  category:
    | "tests"
    | "dist_or_vendor"
    | "models"
    | "unsupported_or_binary"
    | "oversized_or_unreadable";
  count: number;
  reason: string;
};

export type MachineScanReport = {
  candidates: MachineCandidate[];
  totalCandidates: number;
  scanned: number;
  manifestLoaded: boolean;
  manifestError?: string;
  notLookedAt: NotLookedAtEntry[];
  durationMs: number;
};

const CODE_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|kts)$/iu;
const TEST_FILE =
  /(?:^|\/)(?:test|tests|__tests__|fixtures)\/|\.(?:test|spec)\.[^/]+$|_test\.[^/]+$/iu;
const MODEL_FILE = /\.tla\.ts$/iu;
const SKIP_DIR_RE = /(?:^|\/)(?:node_modules|dist|build|coverage|vendor|\.git|\.next|out)\//u;
const SKIP_DIR_NAMES = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "vendor",
  ".git",
  ".next",
  "out",
]);
const MAX_BYTES = 512 * 1024;
const MAX_LINE_LEN = 4000;

const toPosix = (file: string): string => file.replaceAll("\\", "/").replace(/^\.\//u, "");

/** Comment-stripped views: `code` blanks string bodies; `text` keeps string bodies. */
function lexViews(file: string, rawSource: string): { code: string[]; text: string[] } {
  const source = rawSource.replace(/\r\n?/gu, "\n");
  const raw = source.split("\n");
  const lexed = lexComments(file, source);
  if (!lexed) return { code: raw, text: raw };
  const text = [...raw];
  const opener = /\.(?:py|ya?ml)$|^Dockerfile$/iu.test(file) ? 1 : 2;
  for (const comment of lexed.comments.toReversed()) {
    const first = comment.line - 1;
    const last = comment.endLine - 1;
    if (!comment.block) {
      const length = opener + comment.text.length + (comment.doc ? 1 : 0);
      text[first] = (text[first] ?? "").slice(0, -length);
      continue;
    }
    const start = (text[first] ?? "").lastIndexOf("/*");
    const close = (text[last] ?? "").indexOf("*/", first === last ? start + 2 : 0);
    const tail = close < 0 ? "" : (text[last] ?? "").slice(close + 2);
    for (let line = first; line <= last; line += 1) text[line] = "";
    text[first] = (raw[first] ?? "").slice(0, Math.max(0, start));
    text[last] = (text[last] ?? "") + tail;
  }
  return { code: raw.map((_, index) => lexed.code[index + 1] ?? ""), text };
}

// ---------------------------------------------------------------------------
// F1: Locks / Leases (weight 2)

const F1_DIRECT_CODE =
  /\b(?:O_EXCL|flock|try_lock|tryLock|lockSync)\b|\bAtomics\.(?:wait|notify|compareExchange|store|load|add|sub|and|or|xor|exchange)\b/u;
const F1_DIRECT_TEXT = /(?:["'`]wx["'`]|\bBEGIN\s+(?:IMMEDIATE|EXCLUSIVE)\b)/iu;
const F1_LOCK_PATH = /(?:\.lock\b|\.reclaim\b)/u;
const F1_FS_OP =
  /\b(?:rename|renameSync|unlink|unlinkSync|mkdir|mkdirSync|rmdir|rmdirSync|rm|rmSync)\s*\(/u;

// ---------------------------------------------------------------------------
// F2: Read -> Yield -> Write TOCTOU shape (weight 2)

const F2_READ =
  /\b(?:readFile|readFileSync|stat|statSync|lstat|lstatSync|existsSync|readdir|readdirSync|readOwner|readTaskRow|readWorkspace|listTasks|verdictRows|readLog)\s*\(|\b(?:db|store)\.(?:get|all|query)\s*\(/u;
const F2_YIELD =
  /\bawait\b|\b(?:spawnSync|execFileSync|execSync|spawn|execFile)\s*\(|\bBun\.spawn(?:Sync)?\s*\(/u;
const F2_WRITE =
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|rename|renameSync|unlink|unlinkSync|rm|rmSync|mkdir|mkdirSync|rmdir|rmdirSync|utimes|utimesSync|appendObserved|saveTask|dropTask|mutateTask)\s*\(|\b(?:db|store)\.(?:run|exec|write)\s*\(|\bforge\.merge\s*\(/u;

const FUNC_DECL =
  /(?:^|[\s;,(])(?:export\s+)?(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^{=]+)?=>|[\w$]+\s*=\s*(?:async\s+)?\([^)]*\)\s*(?::[^{=]+)?=>|(?:public|private|protected|static|async)\s+[\w$]+\s*\([^)]*\))/u;

/** Scans brace-delimited functions for read -> yield -> write in sequence. */
function detectToctou(code: readonly string[], onlyLines?: ReadonlySet<number>): MachineHit | null {
  type Frame = {
    startLine: number;
    depth: number;
    readLine: number | null;
    yieldLine: number | null;
    hasChangedLine: boolean;
  };
  let depth = 0;
  let pendingFn = false;
  const frames: Frame[] = [];

  for (let index = 0; index < code.length; index += 1) {
    const lineNo = index + 1;
    const line = code[index] ?? "";
    const active = frames.at(-1);
    if (active && onlyLines?.has(lineNo)) active.hasChangedLine = true;
    if (FUNC_DECL.test(line)) pendingFn = true;

    const prevDepth = depth;
    for (const ch of line) {
      if (ch === "{") {
        depth += 1;
        if (pendingFn) {
          frames.push({
            startLine: lineNo,
            depth,
            readLine: null,
            yieldLine: null,
            hasChangedLine: onlyLines ? onlyLines.has(lineNo) : true,
          });
          pendingFn = false;
        }
      } else if (ch === "}") {
        if (frames.at(-1)?.depth === depth) frames.pop();
        depth = Math.max(0, depth - 1);
      }
    }
    if (pendingFn && prevDepth === depth && /;\s*$/u.test(line)) pendingFn = false;

    const current = frames.at(-1);
    if (!current) continue;
    if (onlyLines?.has(lineNo)) current.hasChangedLine = true;
    const hasRead = F2_READ.test(line);
    const hasYield = F2_YIELD.test(line);
    const hasWrite = F2_WRITE.test(line);
    if (current.readLine === null && hasRead) {
      current.readLine = lineNo;
    } else if (current.readLine !== null && current.yieldLine === null && hasYield) {
      current.yieldLine = lineNo;
    } else if (current.readLine !== null && current.yieldLine !== null && hasWrite) {
      if (!onlyLines || current.hasChangedLine) {
        return {
          family: "toctou",
          weight: FAMILY_WEIGHTS.toctou,
          line: lineNo,
          match: `read(L${current.readLine})->yield(L${current.yieldLine})->write(L${lineNo})`,
        };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// F3: State Machines (weight 1)

const F3_TYPE_HEADER = /\b(?:type|enum)\s+(\w*(?:State|Status|Phase|Step|Mode|Stage))\b/u;
const F3_LIFECYCLE_BOOL =
  /\b((?:is|has)?(?:Running|Stopped|Paused|Closed|Cancelled|Canceled|Pending|Ready|Locked|Claimed|Disposed|Aborted|Settled|Finished|Started|Reloading|Stopping|Draining|Loading|Completed|Failed|Merged|Active|Busy|Idle|Flushing|Closing|Starting|Unloaded)|running|stopped|paused|closed|cancelled|canceled|pending|ready|locked|claimed|disposed|aborted|settled|finished|started|reloading|stopping|draining|loading|completed|failed|merged|active|busy|idle|flushing|closing|starting|unloaded)\s*(?:\?:\s*boolean\b|:\s*boolean\b|=\s*(?:true|false)\b)/gu;

function detectStateMachine(
  code: readonly string[],
  text: readonly string[],
  onlyLines?: ReadonlySet<number>,
): MachineHit | null {
  // Check state/status/phase/step/mode/stage enums or string unions (>= 3 variants).
  for (let index = 0; index < text.length; index += 1) {
    const lineNo = index + 1;
    const header = F3_TYPE_HEADER.exec(code[index] ?? "");
    if (!header) continue;
    const blockEnd = Math.min(text.length, index + 20);
    let snippet = "";
    let touchesChanged = !onlyLines;
    for (let cursor = index; cursor < blockEnd; cursor += 1) {
      const part = text[cursor] ?? "";
      snippet += `${part}\n`;
      if (onlyLines?.has(cursor + 1)) touchesChanged = true;
      if (
        cursor > index &&
        (/;\s*$/u.test(code[cursor] ?? "") || /^\s*\}/u.test(code[cursor] ?? ""))
      )
        break;
    }
    if (!touchesChanged) continue;
    const isEnum = /\benum\s+/u.test(code[index] ?? "");
    if (isEnum) {
      const body = /\{([\s\S]*?)\}/u.exec(snippet)?.[1] ?? "";
      const members = body
        .split(/[,\n]/u)
        .map((part) => part.trim())
        .filter((part) => /^[A-Za-z_]\w*/u.test(part));
      if (members.length >= 3)
        return {
          family: "state_machine",
          weight: FAMILY_WEIGHTS.state_machine,
          line: lineNo,
          match: `enum ${header[1]} (${members.length} variants)`,
        };
    } else {
      const literals = new Set([...snippet.matchAll(/["'`][^"'`\n]+["'`]/gu)].map((m) => m[0]));
      if (literals.size >= 3 && snippet.includes("|"))
        return {
          family: "state_machine",
          weight: FAMILY_WEIGHTS.state_machine,
          line: lineNo,
          match: `type ${header[1]} (${literals.size} variants)`,
        };
    }
  }

  // Check >= 3 coupled lifecycle booleans.
  const bools = new Map<string, number>();
  for (let index = 0; index < code.length; index += 1) {
    const lineNo = index + 1;
    if (onlyLines && !onlyLines.has(lineNo)) continue;
    const line = code[index] ?? "";
    for (const match of line.matchAll(F3_LIFECYCLE_BOOL)) {
      const name = match[1].toLowerCase();
      if (!bools.has(name)) bools.set(name, lineNo);
    }
  }
  if (bools.size >= 3) {
    const entries = [...bools.entries()];
    return {
      family: "state_machine",
      weight: FAMILY_WEIGHTS.state_machine,
      line: entries[0][1],
      match: `${entries.length} lifecycle booleans (${entries
        .slice(0, 4)
        .map(([name]) => name)
        .join(", ")})`,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// F4: Queues / Spools / Heartbeats (weight 1)

const F4_SIGNAL = /\b(?:\w*(?:spool|heartbeat|reap|ttl)\w*|processStart\w*|setInterval)\b/iu;
const F4_MUTATION =
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|rename|renameSync|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|mkdir|mkdirSync|utimes|utimesSync|appendObserved|saveTask|dropTask)\s*\(|\b(?:db|store)\.(?:run|exec|write)\s*\(/u;
const F4_SQL_MUTATION = /\b(?:INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM)\b/iu;

/**
 * Scans one source file (or only `onlyLines` when diff-scanning) across the 4
 * concurrency/state-machine families.
 */
export function scanSourceForMachines(
  file: string,
  source: string,
  onlyLines?: ReadonlySet<number>,
): FileMachineScan {
  const { code, text } = lexViews(file, source);
  const hits: MachineHit[] = [];
  const seen = new Set<MachineFamily>();

  const record = (hit: MachineHit | null) => {
    if (!hit || seen.has(hit.family)) return;
    seen.add(hit.family);
    hits.push(hit);
  };

  // F1: Locks / Leases
  let lockPathLine: number | null = null;
  let fsOpLine: number | null = null;
  for (let index = 0; index < code.length; index += 1) {
    const lineNo = index + 1;
    if (onlyLines && !onlyLines.has(lineNo)) continue;
    const c = code[index] ?? "";
    const t = text[index] ?? "";
    const direct = F1_DIRECT_CODE.exec(c) ?? F1_DIRECT_TEXT.exec(t);
    if (direct) {
      record({
        family: "locks",
        weight: FAMILY_WEIGHTS.locks,
        line: lineNo,
        match: direct[0].trim(),
      });
      break;
    }
    if (lockPathLine === null && F1_LOCK_PATH.test(t)) lockPathLine = lineNo;
    if (fsOpLine === null && F1_FS_OP.test(c)) fsOpLine = lineNo;
  }
  if (!seen.has("locks") && lockPathLine !== null && fsOpLine !== null) {
    record({
      family: "locks",
      weight: FAMILY_WEIGHTS.locks,
      line: lockPathLine,
      match: `.lock/.reclaim + fs mutation (L${fsOpLine})`,
    });
  }

  // F2: Read -> Yield -> Write TOCTOU
  record(detectToctou(code, onlyLines));

  // F3: State Machines
  record(detectStateMachine(code, text, onlyLines));

  // F4: Queues / Spools / Heartbeats + file/DB mutation
  let f4Signal: { line: number; match: string } | null = null;
  let f4MutationLine: number | null = null;
  for (let index = 0; index < code.length; index += 1) {
    const lineNo = index + 1;
    if (onlyLines && !onlyLines.has(lineNo)) continue;
    const c = code[index] ?? "";
    const t = text[index] ?? "";
    if (!f4Signal) {
      const m = F4_SIGNAL.exec(c);
      if (m) f4Signal = { line: lineNo, match: m[0] };
    }
    if (f4MutationLine === null && (F4_MUTATION.test(c) || F4_SQL_MUTATION.test(t)))
      f4MutationLine = lineNo;
    if (f4Signal && f4MutationLine !== null) break;
  }
  if (f4Signal && f4MutationLine !== null) {
    record({
      family: "queues",
      weight: FAMILY_WEIGHTS.queues,
      line: f4Signal.line,
      match: `${f4Signal.match} + mutation (L${f4MutationLine})`,
    });
  }

  const families = hits.map((hit) => hit.family);
  const score = hits.reduce((sum, hit) => sum + hit.weight, 0);
  return { file, score, families, hits };
}

// ---------------------------------------------------------------------------
// Repository scanning

function walkDir(dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      walkDir(full, out);
    } else {
      out.push(full);
    }
  }
}

function listCandidateFiles(repoRoot: string, paths?: readonly string[]): string[] {
  if (paths && paths.length > 0) {
    const files: string[] = [];
    for (const input of paths) {
      const full = path.resolve(repoRoot, input);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) walkDir(full, files);
      else files.push(full);
    }
    return [...new Set(files)];
  }
  const git = spawnSync("git", ["ls-files", "-z"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (git.status === 0 && git.stdout)
    return git.stdout
      .split("\0")
      .filter(Boolean)
      .map((rel) => path.resolve(repoRoot, rel));
  const walked: string[] = [];
  walkDir(repoRoot, walked);
  return walked;
}

/**
 * Scans a repository (or explicit paths) for concurrency and state-machine
 * hotspots, tagging each with `unmodeled | covered | drifted` against
 * `.workit/machines.json` and reporting an explicit `notLookedAt` list.
 */
export function scanRepositoryMachines(
  repoRoot: string,
  options: { paths?: readonly string[]; top?: number } = {},
): MachineScanReport {
  const started = performance.now();
  const manifestLoad = loadMachinesManifest(repoRoot);
  const manifest = manifestLoad.ok ? manifestLoad.manifest : null;

  const sourceToModels = new Map<string, MachineEntry[]>();
  const driftCache = new Map<string, ReturnType<typeof checkModelDrift>>();
  if (manifest) {
    for (const entry of manifest.machines) {
      for (const source of entry.sources) {
        const key = toPosix(source);
        const list = sourceToModels.get(key) ?? [];
        list.push(entry);
        sourceToModels.set(key, list);
      }
    }
  }

  const skipped: Record<NotLookedAtEntry["category"], number> = {
    tests: 0,
    dist_or_vendor: 0,
    models: 0,
    unsupported_or_binary: 0,
    oversized_or_unreadable: 0,
  };

  const allFiles = listCandidateFiles(repoRoot, options.paths);
  const candidates: MachineCandidate[] = [];
  let scanned = 0;

  for (const full of allFiles) {
    const rel = toPosix(path.relative(repoRoot, full) || full);
    if (SKIP_DIR_RE.test(rel)) {
      skipped.dist_or_vendor += 1;
      continue;
    }
    if (MODEL_FILE.test(rel)) {
      skipped.models += 1;
      continue;
    }
    if (TEST_FILE.test(rel)) {
      skipped.tests += 1;
      continue;
    }
    if (!CODE_EXT.test(rel) || rel.endsWith(".d.ts")) {
      skipped.unsupported_or_binary += 1;
      continue;
    }
    let source: string;
    try {
      const stat = statSync(full);
      if (!stat.isFile() || stat.size > MAX_BYTES) {
        skipped.oversized_or_unreadable += 1;
        continue;
      }
      source = readFileSync(full, "utf8");
    } catch {
      skipped.oversized_or_unreadable += 1;
      continue;
    }
    if (source.includes("\0") || source.split("\n").some((line) => line.length > MAX_LINE_LEN)) {
      skipped.oversized_or_unreadable += 1;
      continue;
    }
    scanned += 1;
    const result = scanSourceForMachines(rel, source);
    if (result.score === 0) continue;

    const covering = sourceToModels.get(rel) ?? [];
    let status: CandidateStatus = "unmodeled";
    const driftDetails: string[] = [];
    if (covering.length > 0) {
      status = "covered";
      for (const model of covering) {
        let drift = driftCache.get(model.id);
        if (!drift) {
          drift = checkModelDrift(repoRoot, model);
          driftCache.set(model.id, drift);
        }
        if (drift.status !== "ok") {
          status = "drifted";
          if (drift.missingFiles.length)
            driftDetails.push(`${model.id}: missing files (${drift.missingFiles.join(", ")})`);
          if (drift.missingSymbols.length)
            driftDetails.push(`${model.id}: missing symbols (${drift.missingSymbols.join(", ")})`);
          if (drift.unmappedExports.length)
            driftDetails.push(
              `${model.id}: unmapped exports (${drift.unmappedExports.join(", ")})`,
            );
          if (drift.missingAwaits.length)
            driftDetails.push(`${model.id}: unmodeled awaits (${drift.missingAwaits.join(", ")})`);
          if (drift.extraAwaits.length)
            driftDetails.push(`${model.id}: stale awaits (${drift.extraAwaits.join(", ")})`);
        }
      }
    }
    candidates.push({
      ...result,
      status,
      models: covering.map((m) => m.id),
      ...(driftDetails.length ? { driftDetails } : {}),
    });
  }

  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      b.families.length - a.families.length ||
      b.hits.length - a.hits.length ||
      a.file.localeCompare(b.file),
  );

  const notLookedAtReasons: Record<NotLookedAtEntry["category"], string> = {
    tests: "test and fixture files are excluded from production hotspot ranking",
    dist_or_vendor: "generated build outputs, vendor and dependency directories are skipped",
    models: ".tla.ts model files are checked via `workit machine check`, not scanned as targets",
    unsupported_or_binary: "non-code, declaration (.d.ts) or unsupported file extensions",
    oversized_or_unreadable: "files over 512 KB, minified lines > 4000 chars, binary or unreadable",
  };
  const notLookedAt: NotLookedAtEntry[] = (Object.keys(skipped) as NotLookedAtEntry["category"][])
    .filter((category) => skipped[category] > 0)
    .map((category) => ({
      category,
      count: skipped[category],
      reason: notLookedAtReasons[category],
    }));

  const totalCandidates = candidates.length;
  const listed =
    options.top !== undefined && options.top > 0 ? candidates.slice(0, options.top) : candidates;

  return {
    candidates: listed,
    totalCandidates,
    scanned,
    manifestLoaded: manifest !== null,
    ...(manifestLoad.ok ? {} : { manifestError: manifestLoad.error }),
    notLookedAt,
    durationMs: Math.round(performance.now() - started),
  };
}
