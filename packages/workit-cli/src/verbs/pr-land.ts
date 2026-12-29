// `workit pr land <n…>` (#1438): land several independent verified PRs one
// after the other, in order. Flag parsing, forge connection and rendering live
// here; the landing engine lives in core (forge/pr-land.ts).
import { cleanupLines } from "@workit-dev/core/src/core/cleanup";
import { workspaceDeleteBranch } from "@workit-dev/core/src/core/workspaces";
import {
  landPullRequests,
  type PrLandItem,
  type PrLandOutcome,
} from "@workit-dev/core/src/forge/pr-land";
import type { MergeInput } from "@workit-dev/core/src/forge/pr-ops";
import type { MergeMethod } from "@workit-dev/core/src/forge/types";
import { actorFromEnv } from "@workit-dev/core/src/ledger";
import { closest } from "../help";
import { emit, ok, type Io } from "../output";
import { progressFor } from "../progress";
import {
  announce,
  BACKGROUND_HINT,
  connect,
  forgeDeps,
  forgeFail,
  parseDuration,
  positiveInt,
  pushAuth,
  usage,
  type FlagSpec,
} from "./forge-common";

const LAND_USAGE =
  "workit pr land <n…> [--after <n|pr:dep>…] [--verdict-wait 30m] [--ci-timeout 30m] [--interval 30s] [--squash|--merge|--rebase | --method squash|merge|rebase] [--delete-branch | --keep-branch] [--base-red-ok --reason <why>] [--others-pr --reason <why>] [--allow-failing <check>… --reason <why>] [--dry-run] [--json]";

const METHODS: ReadonlySet<string> = new Set<MergeMethod>(["squash", "merge", "rebase"]);
const isMergeMethod = (value: string): value is MergeMethod => METHODS.has(value);
const LAND_FLAGS: FlagSpec = {
  squash: "boolean",
  merge: "boolean",
  rebase: "boolean",
  "delete-branch": "boolean",
  "keep-branch": "boolean",
  "base-red-ok": "boolean",
  "others-pr": "boolean",
  "dry-run": "boolean",
  method: "value",
  "verdict-wait": "value",
  "ci-timeout": "value",
  interval: "value",
  reason: "value",
  "allow-failing": "list",
  after: "list",
};
const ALL_FLAGS = Object.keys(LAND_FLAGS);

const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 12) : "?");

const prLabel = (kind: string, number: number): string =>
  `${kind === "github" ? "PR #" : "MR !"}${number}`;

type AfterRule =
  | { kind: "explicit"; target: number; deps: number[] }
  | { kind: "positional"; attachTo: number | null; deps: number[] };

type ParsedLandArgs = {
  items: PrLandItem[];
  values: Record<string, string>;
  booleans: Set<string>;
  lists: Record<string, string[]>;
};

const parsePrNumber = (raw: string, label: string): number | string => {
  const cleaned = raw.replace(/^[#!]/u, "");
  const parsed = positiveInt(cleaned, label);
  if (parsed === null || typeof parsed === "string")
    return `${label} must be a positive integer (got ${JSON.stringify(raw)})`;
  return parsed;
};

const parseDepList = (raw: string, flag: string): number[] | string => {
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.some((part) => !part)) return `${flag} requires a PR number`;
  const nums: number[] = [];
  for (const part of parts) {
    const parsed = parsePrNumber(part, flag);
    if (typeof parsed === "string") return parsed;
    nums.push(parsed);
  }
  return nums;
};

/**
 * Parse `workit pr land` arguments while preserving the position of `--after`
 * relative to positional PR numbers:
 * - `--after <pr>:<dep>[,<dep>…]` attaches `<dep>` to `<pr>` from any position.
 * - `--after <dep>` right after a PR number attaches `<dep>` to that PR
 *   (`workit pr land 10 11 --after 10 12` makes 11 depend on 10).
 * - `--after <dep>` before any PR number attaches `<dep>` to all listed PRs
 *   other than `<dep>` itself.
 */
export function parseLandArgs(argv: readonly string[]): ParsedLandArgs | string {
  const values: Record<string, string> = {};
  const booleans = new Set<string>();
  const lists: Record<string, string[]> = {};
  const order: number[] = [];
  const seen = new Set<number>();
  const afterRules: AfterRule[] = [];
  let lastPr: number | null = null;

  const pushPr = (raw: string): string | null => {
    const parsed = parsePrNumber(raw, "PR number");
    if (typeof parsed === "string") return parsed;
    if (seen.has(parsed)) return `duplicate PR number: ${parsed}`;
    seen.add(parsed);
    order.push(parsed);
    lastPr = parsed;
    return null;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      for (const rest of argv.slice(index + 1)) {
        const err = pushPr(rest);
        if (err) return err;
      }
      break;
    }
    if (arg === "--json") continue;
    if (!arg.startsWith("--")) {
      const err = pushPr(arg);
      if (err) return err;
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    const kind = Object.hasOwn(LAND_FLAGS, name) ? LAND_FLAGS[name] : undefined;
    if (kind === "boolean") {
      if (eq >= 0) return `--${name} takes no value`;
      booleans.add(name);
      continue;
    }
    if (!kind) {
      const near = closest(name, ALL_FLAGS);
      return `unknown option --${name}${near ? `; did you mean --${near}?` : ""}`;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++index];
    if (value === undefined || value === "" || (eq < 0 && value.startsWith("--")))
      return `--${name} requires a value`;
    if (name === "after") {
      if (value.includes(":")) {
        const colon = value.indexOf(":");
        const targetRaw = value.slice(0, colon).trim();
        const depsRaw = value.slice(colon + 1).trim();
        const target = parsePrNumber(targetRaw, "--after");
        if (typeof target === "string") return target;
        const deps = parseDepList(depsRaw, "--after");
        if (typeof deps === "string") return deps;
        afterRules.push({ kind: "explicit", target, deps });
      } else {
        const deps = parseDepList(value, "--after");
        if (typeof deps === "string") return deps;
        afterRules.push({ kind: "positional", attachTo: lastPr, deps });
      }
    } else if (kind === "list") {
      (lists[name] ??= []).push(value);
    } else {
      values[name] = value;
    }
  }

  if (order.length === 0) return "pass at least one PR number to land";

  const afterByPr = new Map<number, Set<number>>(order.map((pr) => [pr, new Set<number>()]));
  for (const rule of afterRules) {
    if (rule.kind === "explicit") {
      if (!afterByPr.has(rule.target))
        return `--after ${rule.target}:${rule.deps.join(",")}: PR #${rule.target} is not in the list to land`;
      for (const dep of rule.deps) afterByPr.get(rule.target)!.add(dep);
    } else if (rule.attachTo !== null) {
      for (const dep of rule.deps) afterByPr.get(rule.attachTo)!.add(dep);
    } else {
      for (const pr of order) {
        for (const dep of rule.deps) {
          if (dep !== pr) afterByPr.get(pr)!.add(dep);
        }
      }
    }
  }

  const indexOf = new Map<number, number>(order.map((pr, idx) => [pr, idx]));
  const items: PrLandItem[] = [];
  for (const pr of order) {
    const deps = [...(afterByPr.get(pr) ?? [])];
    for (const dep of deps) {
      if (dep === pr) return `PR #${pr} cannot depend on itself (--after ${dep})`;
      const depPos = indexOf.get(dep);
      if (depPos !== undefined && depPos > indexOf.get(pr)!)
        return `PR #${pr} depends on PR #${dep}, which appears later in the list; put ${dep} before ${pr}`;
    }
    items.push({ pr, after: deps });
  }

  return { items, values, booleans, lists };
}

export async function land(
  argv: string[],
  io: Io,
  options: { squashHeader?: MergeInput["squashHeader"] } = {},
): Promise<number> {
  const parsed = parseLandArgs(argv);
  if (typeof parsed === "string") return usage(io, parsed, LAND_USAGE);

  const { items, values, booleans, lists } = parsed;
  const baseRedOk = booleans.has("base-red-ok");
  const othersPr = booleans.has("others-pr");
  const allowFailing = (lists["allow-failing"] ?? []).map((name) => name.trim());
  const reason = values.reason?.trim();

  if (baseRedOk && !reason)
    return usage(
      io,
      "--base-red-ok needs --reason <why merging onto a red base is fine>",
      LAND_USAGE,
    );
  if (othersPr && !reason)
    return usage(
      io,
      "--others-pr needs --reason <why the user asked you to merge PRs someone else authored>",
      LAND_USAGE,
    );
  if (allowFailing.some((name) => !name))
    return usage(io, "--allow-failing needs a check name", LAND_USAGE);
  if (allowFailing.length && !reason)
    return usage(
      io,
      "--allow-failing needs --reason <why the failing optional check may be ignored>",
      LAND_USAGE,
    );
  if (reason !== undefined && !baseRedOk && !othersPr && !allowFailing.length)
    return usage(
      io,
      "--reason is only used with --base-red-ok, --others-pr or --allow-failing",
      LAND_USAGE,
    );
  if (booleans.has("delete-branch") && booleans.has("keep-branch"))
    return usage(io, "pass --delete-branch or --keep-branch, not both", LAND_USAGE);

  const aliases = (["squash", "merge", "rebase"] as const).filter((name) => booleans.has(name));
  if (aliases.length > 1 || (aliases.length === 1 && values.method !== undefined))
    return usage(io, "pass one of --squash, --merge, --rebase or --method", LAND_USAGE);
  const method: string = aliases[0] ?? values.method ?? "squash";
  if (!isMergeMethod(method)) {
    const near = closest(method, METHODS);
    return usage(
      io,
      `--method must be squash, merge or rebase (got "${method}"${near ? `; did you mean ${near}?` : ""})`,
      LAND_USAGE,
    );
  }

  const verdictWaitMs = parseDuration(values["verdict-wait"] ?? "30m");
  if (verdictWaitMs === null || verdictWaitMs < 0 || verdictWaitMs > 6 * 3_600_000)
    return usage(io, "--verdict-wait must be a duration from 0 to 6h (e.g. 30m, 0s)", LAND_USAGE);
  const ciTimeoutMs = parseDuration(values["ci-timeout"] ?? "30m");
  if (ciTimeoutMs === null || ciTimeoutMs < 0 || ciTimeoutMs > 6 * 3_600_000)
    return usage(io, "--ci-timeout must be a duration from 0 to 6h (e.g. 30m, 90s)", LAND_USAGE);
  const intervalMs = parseDuration(values.interval ?? "30s");
  if (intervalMs === null || intervalMs < 1000 || intervalMs > 600_000)
    return usage(io, "--interval must be between 1s and 10m", LAND_USAGE);

  const dryRun = booleans.has("dry-run");
  if (!dryRun) {
    announce(
      io,
      `pr land ${items.map((item) => `#${item.pr}`).join(" ")}: landing ${items.length} PR${items.length === 1 ? "" : "s"} in order (verdict wait ${values["verdict-wait"] ?? "30m"}, CI timeout ${values["ci-timeout"] ?? "30m"});${BACKGROUND_HINT}`,
    );
  }

  const connected = connect(io);
  if (!connected.ok) return forgeFail(io, connected);

  const progress = progressFor(io).start(
    dryRun ? `Checking ${items.length} PRs` : `Landing ${items.length} PRs`,
  );
  const result = await landPullRequests(
    {
      cwd: io.cwd,
      resolved: connected.data,
      sleep: forgeDeps.sleep,
      now: forgeDeps.now,
    },
    {
      items,
      method,
      deleteBranch: booleans.has("delete-branch"),
      implicitDelete: !booleans.has("keep-branch") && workspaceDeleteBranch(io.cwd),
      actor: actorFromEnv(io.env),
      env: io.env,
      dryRun,
      ciTimeoutMs,
      verdictWaitMs,
      intervalMs,
      baseRedOk: baseRedOk && reason ? { reason } : null,
      othersPr: othersPr && reason ? { reason } : null,
      allowFailing: allowFailing.length && reason ? { checks: allowFailing, reason } : null,
      ...(options.squashHeader ? { squashHeader: options.squashHeader } : {}),
      pushAuth: (branch) => pushAuth(io, branch),
      onProgress: (message) => progress.label(message),
    },
  );
  progress.end(result.ok ? "done" : "failed");
  if (!result.ok) return forgeFail(io, result);

  const kind = connected.data.forge.kind;
  return emit(io, ok(result.data), (data: PrLandOutcome) => {
    const lines: string[] = [];
    if (data.dryRun) {
      for (const item of data.wouldLand)
        lines.push(
          `  would land ${prLabel(kind, item.pr)} (${item.branch} -> ${item.base})${item.needsUpdate ? " [needs update]" : ""}${item.needsVerdict ? " [awaiting verdict]" : ""}`,
        );
    } else {
      for (const item of data.landed) {
        const notes = [
          item.updated !== "none" ? item.updated : null,
          item.joinedCiWait ? "joined CI wait" : null,
          item.waitedForVerdictMs > 0
            ? `waited ${Math.round(item.waitedForVerdictMs / 1000)}s for verdict`
            : null,
          item.waived.length ? `waived ${item.waived.map((w) => w.check).join(", ")}` : null,
        ].filter(Boolean);
        lines.push(
          `  landed ${prLabel(kind, item.pr)} (${item.branch}) at ${short(item.head)}${item.mergeSha ? ` -> ${short(item.mergeSha)}` : ""}${notes.length ? ` (${notes.join(", ")})` : ""}`,
        );
        if (item.localCleanup)
          for (const line of cleanupLines(item.localCleanup, item.branch))
            lines.push(`    ${line}`);
      }
    }
    for (const item of data.alreadyMerged)
      lines.push(`  already merged ${prLabel(kind, item.pr)} (${item.branch})`);
    for (const item of data.skipped) {
      const files = item.conflicts?.length ? ` [${item.conflicts.join(", ")}]` : "";
      lines.push(
        `  skipped ${prLabel(kind, item.pr)}${item.branch ? ` (${item.branch})` : ""}: ${item.reason}${files} - ${item.detail}`,
      );
      if (item.unblock) lines.push(`    unblock: ${item.unblock}`);
    }
    // Always the final line: what landed, what was skipped, and why.
    lines.push(data.summary);
    return lines;
  });
}
