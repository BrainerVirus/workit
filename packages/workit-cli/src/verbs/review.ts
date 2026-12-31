// `workit review plan [--branch <b|HEAD> | --pr <n>] [--base <ref>] [--host <h>] [--tier <light|standard|hard>]` (#1261):
// computes one review ticket from the diff, ledger history, CI state and role
// models: `{ need, lane, tier, model, scope: full | delta(since, files), round,
// refuse?: "ci_red" | "rounds_exhausted" }` plus spawn advice.
import { prStatusReport } from "@workit-dev/core/src/forge/report";
import { readPrHead } from "@workit-dev/core/src/forge/pr-branch";
import { currentBranch, headSha } from "@workit-dev/core/src/git/rev";
import { actorFromEnv, branchForPr, branchHead } from "@workit-dev/core/src/ledger";
import type { RecheckFinding } from "@workit-dev/core/src/core/policy/carry";
import { JUDGE_TIERS, type JudgeTier } from "@workit-dev/core/src/core/policy/lane";
import { planReview, type ReviewPlan } from "@workit-dev/core/src/core/policy/review-plan";
import { emit, fail, ok, type Io } from "../output";
import { rulingUnblock } from "./ledger";
import { connect, parseFlags, positiveInt, usage } from "./forge-common";

const PLAN_USAGE =
  "workit review plan [--branch <b|HEAD> | --pr <n>] [--base <ref>] [--host <h>] [--tier <light|standard|hard>] [--json]";
const USAGE = "workit review plan [options] (workit help review)";

const OPEN_FINDINGS_CAP = 20;

/** Load open findings for `branch` from the workspace task store; fails open to `[]`. */
async function openBranchFindings(io: Io, branch: string): Promise<RecheckFinding[]> {
  try {
    const [{ TaskStore }, { workspaceRootFor }] = await Promise.all([
      import("@workit-dev/core/src/core/task-store"),
      import("../task"),
    ]);
    const store = new TaskStore(io.env.WORKIT_WORKSPACE_ROOT || workspaceRootFor({ cwd: io.cwd }));
    const index = store.listTaskIndex();
    const tasks = store.listTasks();
    if (!index.ok || !tasks.ok) return [];
    const keys = new Map(index.data.map((entry) => [entry.id, entry.key]));
    const out: RecheckFinding[] = [];
    for (const task of tasks.data) {
      if (keys.get(task.id) !== branch) continue;
      for (const item of task.findings) {
        if (item.data.disposition !== "open") continue;
        out.push({ id: item.id, claim: item.data.claim, source: "finding" });
        if (out.length >= OPEN_FINDINGS_CAP) return out;
      }
    }
    return out;
  } catch {
    return [];
  }
}

function spawnAdvice(ticket: ReviewPlan): string | null {
  if (ticket.refuse) return null;
  if (ticket.tier === "none" || !ticket.role) return null;
  const agent = ticket.role === "reviewer" ? "workit:reviewer" : "workit:verifier";
  const parts = [
    `subagent_type: "${agent}"`,
    ...(ticket.model ? [`model: "${ticket.model}"`] : []),
    ...(ticket.effort ? [`effort: "${ticket.effort}"`] : []),
    `tier: "${ticket.tier}"`,
  ];
  const headFlag = ticket.head ? ` --head ${ticket.head.slice(0, 12)}` : "";
  return `spawn ${parts.join(", ")} (record with \`workit ledger verdict verified|failed|blocked${headFlag} --tier ${ticket.tier} --how "<what you ran>" --branch ${ticket.branch}\`)`;
}

function renderPlan(ticket: ReviewPlan & { spawn: string | null }): string[] {
  const scopeText =
    ticket.scope.kind === "delta"
      ? `delta(since ${ticket.scope.since.slice(0, 12)}, ${ticket.scope.files.length} file${ticket.scope.files.length === 1 ? "" : "s"})`
      : "full";
  const lines = [
    `review plan for ${ticket.branch} @ ${(ticket.head ?? "no commit").slice(0, 12)}: need ${ticket.need}, tier ${ticket.tier}, round ${ticket.round}/${ticket.maxRounds}, scope ${scopeText}`,
    `lane: ${ticket.lane} (${ticket.reasons.join("; ")})`,
  ];
  if (ticket.tier !== "none") {
    lines.push(
      `model: ${ticket.model ?? "host default"}${ticket.effort ? ` (effort ${ticket.effort})` : ""}${ticket.modelSource ? ` [${ticket.modelSource}]` : ""}`,
    );
    if (ticket.verifyGuidance) lines.push(`verify: ${ticket.verifyGuidance}`);
  }
  lines.push(
    ticket.checks.length
      ? `checks: ${ticket.checks.map((name) => `workit check ${name}`).join("; ")}`
      : "checks: none",
  );
  if (ticket.scope.kind === "delta") {
    lines.push(
      `delta files: ${ticket.scope.files.length ? ticket.scope.files.join(", ") : "(no code changes since failed verdict)"}`,
    );
    if (ticket.scope.callers.length)
      lines.push(`direct callers: ${ticket.scope.callers.join(", ")}`);
    if (ticket.scope.findings.length) {
      lines.push("earlier findings:");
      for (const finding of ticket.scope.findings)
        lines.push(`  - [${finding.id}] ${finding.claim}`);
    }
  }
  if (ticket.refuse) lines.push(`refuse: ${ticket.refuse} — ${ticket.refuseReason ?? ""}`);
  if (ticket.refuse === "rounds_exhausted") lines.push(rulingUnblock(ticket.branch));
  if (!ticket.refuse && ticket.spawn) lines.push(`spawn: ${ticket.spawn}`);
  return lines;
}

async function plan(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(argv, {
    branch: "value",
    pr: "value",
    base: "value",
    host: "value",
    tier: "value",
  });
  if (typeof flags === "string") return usage(io, flags, PLAN_USAGE);
  if (flags.positionals.length)
    return usage(io, `unexpected argument ${flags.positionals[0]}`, PLAN_USAGE);
  if (flags.values.branch !== undefined && flags.values.pr !== undefined)
    return usage(io, "pass --branch or --pr, not both", PLAN_USAGE);

  const pr = positiveInt(flags.values.pr, "--pr");
  if (typeof pr === "string") return usage(io, pr, PLAN_USAGE);

  const tierFlag = flags.values.tier;
  if (tierFlag !== undefined && !(JUDGE_TIERS as readonly string[]).includes(tierFlag))
    return usage(io, `--tier must be ${JUDGE_TIERS.join("|")} (got "${tierFlag}")`, PLAN_USAGE);

  let branch: string | null = null;
  let head: string | null = null;
  let base: string | null = flags.values.base ?? null;
  let ci: string | null | undefined;

  if (pr !== null) {
    const connected = connect(io);
    if (connected.ok) {
      const report = prStatusReport(io.cwd, connected.data, {
        pr,
        logLines: 0,
        behind: false,
      });
      if (report.ok) {
        branch = report.data.doc.head.branch;
        head = report.data.doc.head.sha;
        base ??= report.data.doc.base;
        ci = report.data.doc.checks.state;
      }
    }
    if (!branch) {
      const known = branchForPr(io.cwd, pr);
      if (known.ok) {
        branch = known.branch;
      } else {
        const asked = readPrHead(io.cwd, pr);
        if (!asked.ok)
          return emit(
            io,
            fail("not_found", `cannot resolve PR ${pr}: ${asked.error}`, {
              unblock: asked.unblock,
            }),
          );
        branch = asked.pr.branches[0] ?? null;
        head = asked.pr.head;
      }
    }
    if (!branch)
      return emit(
        io,
        fail("not_found", `cannot resolve PR ${pr} to a branch`, {
          unblock: "pass --branch <branch>",
        }),
      );
  } else if (flags.values.branch !== undefined) {
    if (flags.values.branch === "HEAD") {
      branch = currentBranch(io.cwd);
      head = headSha(io.cwd);
    } else {
      branch = flags.values.branch;
      head = branchHead(io.cwd, branch);
      if (head === null)
        return emit(
          io,
          fail("not_found", `branch "${branch}" does not exist or has no commits`, {
            unblock: "pass an existing branch with --branch <branch> or --branch HEAD",
          }),
        );
    }
  } else {
    branch = currentBranch(io.cwd);
    head = headSha(io.cwd);
  }

  if (!branch)
    return emit(
      io,
      fail("invalid_input", "HEAD is detached; name the branch or PR", {
        unblock: "pass --branch <branch> or --pr <n>",
      }),
    );

  const envHost = actorFromEnv(io.env).host;
  const host = flags.values.host ?? (envHost === "cli" ? "claude_code" : envHost);
  const findings = await openBranchFindings(io, branch);
  const result = planReview(io.cwd, {
    branch,
    head,
    base,
    host,
    ...(ci !== undefined ? { ci } : {}),
    leadTier: (tierFlag as JudgeTier | undefined) ?? null,
    findings,
  });
  const doc = { ...result, spawn: spawnAdvice(result) };
  return emit(io, ok(doc), renderPlan);
}

export async function run(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "plan") return plan(rest, io);
  return usage(io, sub ? `unknown review subcommand "${sub}"` : "missing review subcommand", USAGE);
}
