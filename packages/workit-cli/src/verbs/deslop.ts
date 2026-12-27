import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { checkRoot } from "@workit-dev/core/src/check-config";
import { currentJudgment } from "@workit-dev/core/src/core/policy/current-judgment";
import { branchLane, REVIEW_LANES, type ReviewLane } from "@workit-dev/core/src/core/policy/lane";
import { commentStyle } from "@workit-dev/core/src/deslop/lex";
import {
  auditRepo,
  DEFAULT_REPO_LIMIT,
  type RepoAuditReport,
} from "@workit-dev/core/src/deslop/repo-audit";
import {
  auditRules,
  type NotLookedAt,
  type RulesAuditReport,
} from "@workit-dev/core/src/deslop/rules-audit";
import {
  DESLOP_CLASSES,
  DESLOP_PASSES,
  deslopResultLine,
  lanePasses,
  raiseLane,
  scanSource,
  type DeslopClass,
  type DeslopFinding,
  type LaneRaise,
} from "@workit-dev/core/src/deslop/scan";
import { defaultBase } from "@workit-dev/core/src/git/default-base";
import { actorFromEnv, appendObserved, codeKey } from "@workit-dev/core/src/ledger";
import { changedLines, git, resolveBase, TEST_FILE, toPosix } from "../test-audit/audit";
import { emit, fail, ok, type Envelope, type Io } from "../output";
import { standingFiles } from "../deslop/files";
import { auditTests, type TestAuditReport } from "./test-audit";

const USAGE =
  "workit deslop [scan] [--diff [<base>]] [--lane none|self|focused|full] [--json] | workit deslop [scan] <paths…> | --all | --repo | --rules [--limit <n>] [--json] | workit deslop result --removed <n> [--reshapes <n>] [--open <n>] [--lane <lane>] [--base <b>]";
const MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_LIMIT = 20;
const ADVISORY =
  "advisory: the classifier was tuned on added lines; expect false positives on old code";

type Flags = {
  base: string | null;
  diff: boolean;
  lane: ReviewLane | null;
  paths: string[];
  all: boolean;
  repo: boolean;
  rules: boolean;
  limit: number | null;
  counts: Record<"removed" | "reshapes" | "open", number | null>;
};

function parse(argv: string[], sub: "scan" | "result"): Flags | string {
  const flags: Flags = {
    base: null,
    diff: false,
    lane: null,
    paths: [],
    all: false,
    repo: false,
    rules: false,
    limit: null,
    counts: { removed: null, reshapes: null, open: null },
  };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    if (flag === "--json") continue;
    if (raw === "--") {
      const extra = argv.slice(index + 1);
      if (sub === "scan") {
        flags.paths.push(...extra);
        break;
      }
      return extra.length > 0
        ? `deslop ${sub} takes no positional arguments (got: ${extra.join(" ")})`
        : flags;
    }
    if (sub === "scan" && flag === "--diff") {
      const next =
        inline ?? (argv[index + 1] && !argv[index + 1].startsWith("-") ? argv[++index] : undefined);
      if (next) flags.base = next;
      flags.diff = true;
      continue;
    }
    if (sub === "scan" && flag === "--all") {
      flags.all = true;
      continue;
    }
    if (sub === "scan" && flag === "--repo") {
      flags.repo = true;
      continue;
    }
    if (sub === "scan" && flag === "--rules") {
      flags.rules = true;
      continue;
    }
    if (sub === "scan" && !raw.startsWith("-")) {
      flags.paths.push(raw);
      continue;
    }
    const value = (): string | null => {
      const given = inline ?? argv[++index];
      return given === undefined || given === "" ? null : given;
    };
    if (flag === "--base") {
      const given = value();
      if (!given) return "--base requires a branch";
      flags.base = given;
    } else if (sub === "scan" && flag === "--limit") {
      const given = value();
      const number = Number(given);
      if (given === null || !Number.isInteger(number) || number < 0)
        return "--limit requires a whole number of 0 or more (0 lists every file)";
      flags.limit = number;
    } else if (flag === "--lane") {
      const given = value();
      if (!given || !(REVIEW_LANES as readonly string[]).includes(given))
        return `--lane must be ${REVIEW_LANES.join(", ")}`;
      flags.lane = given as ReviewLane;
    } else if (
      sub === "result" &&
      (flag === "--removed" || flag === "--reshapes" || flag === "--open")
    ) {
      const given = value();
      const number = Number(given);
      if (given === null || !Number.isInteger(number) || number < 0)
        return `${flag} requires a whole number of 0 or more`;
      flags.counts[flag.slice(2) as keyof Flags["counts"]] = number;
    } else return `unknown option ${raw}`;
  }
  const standing = flags.all || flags.paths.length > 0;
  const audit = flags.repo || flags.rules;
  if (flags.all && flags.paths.length > 0) return "give <paths…> or --all, not both";
  if (audit && (standing || flags.diff || flags.base || flags.lane))
    return "--repo and --rules audit the repository: drop <paths…>, --all, --diff, --base and --lane";
  if (standing && (flags.diff || flags.base || flags.lane))
    return "<paths…> and --all scan whole files: drop --diff, --base and --lane";
  if (!standing && !audit && flags.limit !== null)
    return "--limit applies to <paths…>, --all, --repo or --rules";
  if (sub === "result" && flags.counts.removed === null)
    return "--removed <n> is required: the lines deslop deleted";
  return flags;
}

type ScanData = {
  base: string | null;
  fork: string;
  lane: LaneRaise & { source: "flag" | "diff"; diffReasons: string[] };
  passes: { id: string; text: string }[];
  findings: DeslopFinding[];
  counts: Record<DeslopClass, number>;
  files: number;
  testAudit: Pick<TestAuditReport, "files" | "tests" | "findings" | "summary" | "parseErrors">;
  durationMs: number;
};

type Scanned = { data: ScanData } | { failure: Envelope };

function scan(io: Io, flags: Flags): Scanned {
  const started = performance.now();
  const top = git(io.cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok)
    return {
      failure: fail(
        "unavailable",
        "deslop scan reads the branch diff: run it inside a git work tree",
        {
          unblock: "workit deslop scan --cwd <repository>",
        },
      ),
    };
  const assessed = flags.lane
    ? null
    : branchLane(io.cwd, {
        base: flags.base,
        head: null,
        workingTree: true,
        judgment: currentJudgment(io.cwd),
      });
  const base = flags.base ?? assessed?.base ?? defaultBase(io.cwd);
  const fork = resolveBase(io.cwd, base);
  if (!fork)
    return {
      failure: fail(
        "invalid_input",
        `cannot resolve a base to diff against${base ? `: ${base}` : ""}`,
        {
          unblock: "workit deslop scan --diff <base-branch-or-sha>",
        },
      ),
    };
  const changed = changedLines(io.cwd, fork);
  const baseCwd = (() => {
    try {
      return realpathSync(io.cwd);
    } catch {
      return io.cwd;
    }
  })();
  const display = (file: string) => {
    let resolved = file;
    try {
      resolved = realpathSync(file);
    } catch {
      resolved = file;
    }
    return toPosix(path.relative(baseCwd, resolved) || resolved);
  };
  const findings: DeslopFinding[] = [];
  let files = 0;
  for (const [file, lines] of changed) {
    if (!commentStyle(toPosix(file))) continue;
    let source: string;
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > MAX_BYTES) continue;
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    files += 1;
    findings.push(...scanSource(display(file), source, lines));
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const tests = [...changed.keys()]
    .filter((file) => TEST_FILE.test(toPosix(file)))
    .filter((file) => {
      try {
        return statSync(file).isFile();
      } catch {
        return false;
      }
    })
    .toSorted();
  const audit = auditTests(tests, display);
  const testFindings = audit.findings.filter((finding) => finding.severity !== "info");
  const raised = raiseLane(flags.lane ?? assessed?.lane ?? "focused", findings);
  const counts = Object.fromEntries(DESLOP_CLASSES.map((name) => [name, 0])) as Record<
    DeslopClass,
    number
  >;
  for (const finding of findings) counts[finding.class] += 1;
  const data: ScanData = {
    base,
    fork,
    lane: {
      ...raised,
      source: flags.lane ? "flag" : "diff",
      diffReasons: assessed?.reasons ?? [],
    },
    passes: lanePasses(raised.lane).map((id) => ({ id, text: DESLOP_PASSES[id] })),
    findings,
    counts,
    files,
    testAudit: {
      files: audit.files,
      tests: audit.tests,
      findings: testFindings,
      summary: audit.summary,
      parseErrors: audit.parseErrors,
    },
    durationMs: Math.round(performance.now() - started),
  };
  return { data };
}

type FileReport = {
  file: string;
  total: number;
  counts: Record<DeslopClass, number>;
  findings: DeslopFinding[];
};

type StandingData = {
  mode: "paths" | "all";
  advisory: string;
  files: FileReport[];
  counts: Record<DeslopClass, number>;
  scanned: number;
  skipped: number;
  unlisted: number;
  durationMs: number;
};

const zeroCounts = (): Record<DeslopClass, number> =>
  Object.fromEntries(DESLOP_CLASSES.map((name) => [name, 0])) as Record<DeslopClass, number>;

const slop = (counts: Record<DeslopClass, number>): number =>
  DESLOP_CLASSES.filter((name) => name !== "allowed").reduce((sum, name) => sum + counts[name], 0);

function scanStanding(io: Io, flags: Flags): { data: StandingData } | { failure: Envelope } {
  const started = performance.now();
  const files = standingFiles(io.cwd, flags.all ? "all" : flags.paths);
  if (!files)
    return {
      failure: fail(
        "unavailable",
        "deslop scan --all lists tracked files: run it inside a git work tree",
        {
          unblock: "workit deslop scan <paths…>",
        },
      ),
    };
  const baseCwd = (() => {
    try {
      return realpathSync(io.cwd);
    } catch {
      return io.cwd;
    }
  })();
  const display = (file: string) => {
    let resolved = file;
    try {
      resolved = realpathSync(file);
    } catch {
      resolved = file;
    }
    return toPosix(path.relative(baseCwd, resolved) || resolved);
  };
  const reports: FileReport[] = [];
  const counts = zeroCounts();
  let scanned = 0;
  let skipped = 0;
  for (const file of files) {
    let source: string | null = null;
    if (commentStyle(toPosix(file)))
      try {
        const stat = statSync(file);
        if (stat.isFile() && stat.size <= MAX_BYTES) source = readFileSync(file, "utf8");
      } catch {
        source = null;
      }
    if (source === null) {
      skipped += 1;
      continue;
    }
    scanned += 1;
    const findings = scanSource(display(file), source, "all");
    if (findings.length === 0) continue;
    const fileCounts = zeroCounts();
    for (const finding of findings) {
      fileCounts[finding.class] += 1;
      counts[finding.class] += 1;
    }
    reports.push({ file: display(file), total: findings.length, counts: fileCounts, findings });
  }
  reports.sort(
    (a, b) => slop(b.counts) - slop(a.counts) || b.total - a.total || a.file.localeCompare(b.file),
  );
  const limit = flags.limit ?? DEFAULT_LIMIT;
  const listed = limit === 0 ? reports : reports.slice(0, limit);
  return {
    data: {
      mode: flags.all ? "all" : "paths",
      advisory: ADVISORY,
      files: listed,
      counts,
      scanned,
      skipped,
      unlisted: reports.length - listed.length,
      durationMs: Math.round(performance.now() - started),
    },
  };
}

function standingHuman(data: StandingData): string[] {
  const perFile = (counts: Record<DeslopClass, number>) =>
    DESLOP_CLASSES.filter((name) => counts[name] > 0)
      .map((name) => `${counts[name]} ${name}`)
      .join(", ");
  return [
    ...data.files.map((file) => `${file.file}  ${perFile(file.counts)}`),
    ...(data.unlisted > 0 ? [`... ${data.unlisted} more file(s); --limit 0 lists all`] : []),
    `deslop scan: ${DESLOP_CLASSES.map((name) => `${data.counts[name]} ${name}`).join(", ")} in ${data.scanned} file(s), ${data.skipped} skipped; ${data.durationMs} ms`,
    data.advisory,
  ];
}

function human(data: ScanData): string[] {
  const lines = data.findings.map(
    (finding) =>
      `${finding.file}:${finding.line}  ${finding.class}${finding.class === "allowed" || finding.class === "suppression" ? ` (${finding.reason})` : ""}  ${finding.text}`,
  );
  for (const finding of data.testAudit.findings)
    lines.push(
      `${finding.file}:${finding.line}  test:${finding.rule} [${finding.severity}]  ${finding.why}`,
    );
  const counts = DESLOP_CLASSES.map((name) => `${data.counts[name]} ${name}`).join(", ");
  const lane = data.lane;
  lines.push(
    `deslop scan: ${counts} in ${data.files} file(s); test-audit ${data.testAudit.findings.length} finding(s) in ${data.testAudit.files} test file(s); ${data.durationMs} ms`,
    `lane ${lane.from}${lane.lane === lane.from ? "" : ` -> ${lane.lane} (${lane.reasons.join("; ")})`}${lane.source === "flag" ? " (from --lane)" : ""}`,
    ...data.passes.map((pass) => `  ${pass.text}`),
  );
  return lines;
}

function formatNotLookedAt(notLookedAt: NotLookedAt): string {
  const parts = Object.entries(notLookedAt.byReason)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([reason, count]) => `${count} ${reason}`);
  return parts.length > 0
    ? `not looked at: ${notLookedAt.total} file(s) (${parts.join(", ")})`
    : "not looked at: 0 file(s)";
}

function rulesHuman(data: RulesAuditReport, limit: number, totalFindings: number): string[] {
  const listed = limit === 0 ? data.findings : data.findings.slice(0, limit);
  const unlisted = totalFindings - listed.length;
  const lines = listed.map(
    (finding) =>
      `${finding.file}${finding.line === null ? "" : `:${finding.line}`}  ${finding.rule} [${finding.category}]  ${finding.message}`,
  );
  if (unlisted > 0) lines.push(`... ${unlisted} more finding(s); --limit 0 lists all`);
  const fileList =
    data.files.length > 0
      ? data.files.map((file) => `${file.file} (${file.lines}L/${file.bytes}B)`).join(", ")
      : "no instruction or skill files";
  lines.push(
    `deslop rules: ${totalFindings} finding(s) (${data.counts.wrong} wrong, ${data.counts.duplicate} duplicate, ${data.counts.size} size) in ${data.files.length} file(s) [${fileList}]; ${data.durationMs} ms`,
  );
  if (data.notLookedAt.total > 0) lines.push(formatNotLookedAt(data.notLookedAt));
  return lines;
}

function repoHuman(data: RepoAuditReport): string[] {
  const lines = data.findings.map(
    (finding) =>
      `${finding.file}${finding.line === null ? "" : `:${finding.line}`}  ${finding.rule} [${finding.category}]  ${finding.message}`,
  );
  if (data.unlisted > 0) lines.push(`... ${data.unlisted} more finding(s); --limit 0 lists all`);
  const rulesSummary = `rules: ${data.rules.findings.length} finding(s) (${data.rules.counts.wrong} wrong, ${data.rules.counts.duplicate} duplicate, ${data.rules.counts.size} size) in ${data.rules.files.length} file(s)`;
  const codeSummary = `code: ${data.code.counts.debug} debug, ${data.code.counts.suppression} suppression, ${data.code.counts.marker} marker in ${data.code.scanned} file(s) (advisory counts: ${data.code.counts.consoleLog} console.log, ${data.code.counts.narration} narration, ${data.code.counts.allowed} allowed)`;
  lines.push(
    rulesSummary,
    codeSummary,
    formatNotLookedAt(data.notLookedAt),
    `deslop repo: ${data.totalFindings} finding(s) in ${data.code.scanned + data.rules.files.length} file(s); ${data.durationMs} ms`,
  );
  return lines;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const nonJson = argv.filter((arg) => arg !== "--json");
  const implicitScan = nonJson[0] !== undefined && nonJson[0].startsWith("-");
  const sub = implicitScan ? "scan" : nonJson[0];
  const rest = implicitScan ? nonJson : nonJson.slice(1);
  if (sub !== "scan" && sub !== "result")
    return emit(
      io,
      fail(
        "invalid_input",
        `${sub ? `unknown deslop action "${sub}"` : "missing scan|result"}\nusage: ${USAGE}`,
      ),
    );
  const flags = parse(rest, sub);
  if (typeof flags === "string")
    return emit(io, fail("invalid_input", `${flags}\nusage: ${USAGE}`));
  if (sub === "scan" && flags.repo) {
    const report = auditRepo(checkRoot(io.cwd), {
      limit: flags.limit ?? DEFAULT_REPO_LIMIT,
    });
    return emit(io, ok(report), repoHuman);
  }
  if (sub === "scan" && flags.rules) {
    const report = auditRules(checkRoot(io.cwd));
    const limit = flags.limit ?? DEFAULT_REPO_LIMIT;
    const totalFindings = report.findings.length;
    const data =
      flags.limit !== null && flags.limit > 0
        ? { ...report, findings: report.findings.slice(0, flags.limit) }
        : report;
    return emit(io, ok(data), (value) => rulesHuman(value, limit, totalFindings));
  }
  if (sub === "scan" && (flags.all || flags.paths.length > 0)) {
    const scanned = scanStanding(io, flags);
    return "failure" in scanned
      ? emit(io, scanned.failure)
      : emit(io, ok(scanned.data), standingHuman);
  }
  if (sub === "scan") {
    const scanned = scan(io, flags);
    return "failure" in scanned ? emit(io, scanned.failure) : emit(io, ok(scanned.data), human);
  }
  let lane = flags.lane;
  if (!lane) {
    const scanned = scan(io, flags);
    if ("failure" in scanned) return emit(io, scanned.failure);
    lane = scanned.data.lane.lane;
  }
  const line = deslopResultLine({
    lane,
    removed: flags.counts.removed ?? 0,
    reshapes: flags.counts.reshapes ?? 0,
    open: flags.counts.open ?? 0,
  });
  const key = codeKey(io.cwd);
  const row = appendObserved(io.cwd, {
    type: "deslop.result",
    actor: actorFromEnv(io.env),
    ...key,
    what: line,
    lane,
    removed: flags.counts.removed ?? 0,
    reshapes: flags.counts.reshapes ?? 0,
    open: flags.counts.open ?? 0,
  });
  if (!row.ok)
    return emit(
      io,
      fail("unavailable", `deslop result not recorded: ${row.error}`, {
        data: { line },
        unblock: row.unblock ?? "retry workit deslop result",
      }),
    );
  return emit(
    io,
    ok({ line, id: String(row.value.id), branch: key.branch, head: key.head }),
    (data) => [
      `${data.line} (recorded ${data.id} on ${data.branch ?? "(detached)"} at ${(data.head ?? "?").slice(0, 12)})`,
    ],
  );
}
