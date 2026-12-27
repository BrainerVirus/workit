// `workit machine scan|check` (#1139): deterministic concurrency/state-machine
// hotspot scanner and selective TLA-ts model & drift runner.
import { defaultBase } from "@workit-dev/core/src/git/default-base";
import { worktreeTop } from "@workit-dev/core/src/git/rev";
import { checkMachines, type MachineCheckReport } from "@workit-dev/core/src/machine/runner";
import {
  FAMILY_LABELS,
  scanRepositoryMachines,
  type MachineScanReport,
} from "@workit-dev/core/src/machine/scan";
import { git, resolveBase, toPosix } from "../test-audit/audit";
import { emit, fail, ok, type Io } from "../output";

const USAGE =
  "workit machine scan [<paths…>] [--top <n>] [--json] | workit machine check [<id|file>…] [--all] [--changed] [--base <ref>] [--json]";

type ScanFlags = {
  paths: string[];
  top: number | null;
};

type CheckFlags = {
  targets: string[];
  all: boolean;
  changed: boolean;
  base: string | null;
};

function parseScan(argv: string[]): ScanFlags | string {
  const flags: ScanFlags = { paths: [], top: null };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    if (flag === "--json") continue;
    if (raw === "--") {
      flags.paths.push(...argv.slice(index + 1));
      break;
    }
    if (flag === "--top") {
      const given = inline ?? argv[++index];
      const num = Number(given);
      if (given === undefined || given === "" || !Number.isInteger(num) || num < 1)
        return "--top requires a positive integer";
      flags.top = num;
      continue;
    }
    if (raw.startsWith("-")) return `unknown option ${raw}`;
    flags.paths.push(raw);
  }
  return flags;
}

function parseCheck(argv: string[]): CheckFlags | string {
  const flags: CheckFlags = { targets: [], all: false, changed: false, base: null };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    if (flag === "--json") continue;
    if (raw === "--") {
      flags.targets.push(...argv.slice(index + 1));
      break;
    }
    if (flag === "--all") {
      flags.all = true;
      continue;
    }
    if (flag === "--changed") {
      flags.changed = true;
      continue;
    }
    if (flag === "--base") {
      const given = inline ?? argv[++index];
      if (!given) return "--base requires a branch or ref";
      flags.base = given;
      continue;
    }
    if (raw.startsWith("-")) return `unknown option ${raw}`;
    flags.targets.push(raw);
  }
  if (flags.all && flags.changed) return "pass --all or --changed, not both";
  if (flags.all && flags.targets.length > 0) return "pass --all or <id|file>…, not both";
  if (flags.changed && flags.targets.length > 0) return "pass --changed or <id|file>…, not both";
  if (flags.base && !flags.changed) return "--base applies only with --changed";
  return flags;
}

function changedRepoFiles(repoRoot: string, explicitBase: string | null): string[] | null {
  const files = new Set<string>();
  const base = explicitBase ?? defaultBase(repoRoot);
  const fork = base ? resolveBase(repoRoot, base) : null;
  if (explicitBase && !fork) return null;
  if (fork) {
    const committed = git(repoRoot, ["diff", "--name-only", `${fork}..HEAD`]);
    if (committed.ok)
      for (const line of committed.stdout.split("\n"))
        if (line.trim()) files.add(toPosix(line.trim()));
  }
  const wt = git(repoRoot, ["diff", "--name-only", "HEAD"]);
  if (wt.ok)
    for (const line of wt.stdout.split("\n")) if (line.trim()) files.add(toPosix(line.trim()));
  const untracked = git(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
  if (untracked.ok)
    for (const line of untracked.stdout.split("\n"))
      if (line.trim()) files.add(toPosix(line.trim()));
  return [...files];
}

function renderScan(data: MachineScanReport): string[] {
  const lines: string[] = [];
  if (data.manifestError) lines.push(`warning: ${data.manifestError}`);
  if (data.candidates.length === 0) {
    lines.push(
      `machine scan: no concurrency or state-machine hotspots found (${data.scanned} files scanned; ${data.durationMs} ms)`,
    );
  } else {
    for (const candidate of data.candidates) {
      const families = candidate.families.map((f) => FAMILY_LABELS[f]).join(", ");
      const models = candidate.models.length ? ` [${candidate.models.join(", ")}]` : "";
      lines.push(
        `  score=${candidate.score}  ${candidate.status.padEnd(9)}  ${candidate.file}${models}  (${families})`,
      );
      if (candidate.driftDetails?.length) {
        for (const detail of candidate.driftDetails) lines.push(`    drift: ${detail}`);
      }
    }
    const more = data.totalCandidates - data.candidates.length;
    if (more > 0) lines.push(`... ${more} more candidate(s)`);
    lines.push(
      `machine scan: ${data.totalCandidates} candidate(s) in ${data.scanned} file(s); ${data.durationMs} ms`,
    );
  }
  if (data.notLookedAt.length > 0) {
    lines.push(
      `not looked at: ${data.notLookedAt.map((item) => `${item.count} ${item.category}`).join(", ")}`,
    );
  }
  return lines;
}

function renderCheck(data: MachineCheckReport): string[] {
  if (data.matched === 0) {
    return [
      data.mode === "changed"
        ? `machine check: 0 models affected by current changes (${data.skipped.length} skipped; ${data.durationMs} ms)`
        : `machine check: no models registered in .workit/machines.json (${data.durationMs} ms)`,
    ];
  }
  const lines: string[] = [];
  for (const result of data.results) {
    if (result.status === "ok") {
      const states = result.parts.reduce((sum, part) => sum + part.states, 0);
      lines.push(
        `ok   ${result.id}: ${result.parts.length} search(es), ${states} states, ${result.bugs.length} planted bug(s) caught (${result.durationMs} ms)`,
      );
    } else {
      lines.push(`FAIL ${result.id} (${result.status}): ${result.errors.join("; ")}`);
      for (const part of result.parts) {
        for (const violation of part.violations) {
          lines.push(`  invariant ${violation.invariant} violated in ${part.label}:`);
          for (let step = 0; step < violation.trace.length; step += 1) {
            const entry = violation.trace[step];
            lines.push(`    ${step}. ${entry.call}`);
            for (const change of entry.changed) lines.push(`         ${change}`);
          }
        }
      }
    }
  }
  lines.push(
    `machine check: ${data.results.filter((r) => r.status === "ok").length}/${data.matched} passed (${data.skipped.length} skipped; ${data.durationMs} ms)`,
  );
  return lines;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub !== "scan" && sub !== "check")
    return emit(
      io,
      fail(
        "invalid_input",
        `${sub ? `unknown machine subcommand "${sub}"` : "missing scan|check"}\nusage: ${USAGE}`,
      ),
    );

  const repoRoot = worktreeTop(io.cwd) ?? io.cwd;

  if (sub === "scan") {
    const flags = parseScan(rest);
    if (typeof flags === "string")
      return emit(io, fail("invalid_input", `${flags}\nusage: ${USAGE}`));
    const report = scanRepositoryMachines(repoRoot, {
      ...(flags.paths.length > 0 ? { paths: flags.paths } : {}),
      ...(flags.top !== null ? { top: flags.top } : {}),
    });
    return emit(io, ok(report), renderScan);
  }

  const flags = parseCheck(rest);
  if (typeof flags === "string")
    return emit(io, fail("invalid_input", `${flags}\nusage: ${USAGE}`));

  let changedFiles: string[] | undefined;
  if (flags.changed) {
    const resolved = changedRepoFiles(repoRoot, flags.base);
    if (resolved === null)
      return emit(
        io,
        fail("invalid_input", `cannot resolve base ref "${flags.base}"`, {
          unblock: "workit machine check --changed --base <branch-or-sha>",
        }),
      );
    changedFiles = resolved;
  }

  const report = await checkMachines(repoRoot, {
    ...(flags.targets.length > 0 ? { targets: flags.targets } : {}),
    all: flags.all,
    changed: flags.changed,
    ...(changedFiles !== undefined ? { changedFiles } : {}),
  });

  if (report.status === "ok") return emit(io, ok(report), renderCheck);
  if (report.status === "unavailable")
    return emit(
      io,
      fail("unavailable", report.errors.join("; "), {
        data: report,
        unblock: "install `tla` in this repository (`bun add -d tla` or `npm i -D tla`)",
      }),
    );
  return emit(
    io,
    fail("failed", report.errors.join("; ") || "machine check failed", { data: report }),
  );
}
