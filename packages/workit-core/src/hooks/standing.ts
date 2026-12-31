// Standing-order deltas for running workers (#320, decision mvi7psa4). A
// worker's brief carries the orders in force when it was rendered; an order
// the lead adds or clears later reaches the worker on its next hooked tool
// call, once per revision (standing-signal.ts). A worker of a fanout is a
// subagent or child of one of its leads, a session id handed out under one
// (`<lead>:<x>`, `<lead>-w-<slice>`), or any session on one of its slice
// branches; the lead itself is never one, nor is a subagent of the lead whose
// type is not a Workit worker or judge (W2.27). An agent that its branch, or
// the worktree it is bound to, ties to slices works only for those fanouts, so
// a lead running two fanouts never hands one's orders to the other's workers.
import fs from "node:fs";
import path from "node:path";
import { currentBranch } from "../git/rev";
import { activeStanding, type ReadRow } from "../ledger";
import {
  gitStoreDir,
  readStandingRev,
  readStandingSeen,
  standingSeenFile,
  writeStandingSeen,
} from "./standing-signal";
import type { HostDescriptor } from "./descriptor";
import { antigravityDescriptor } from "./hosts/antigravity-descriptor";
import { CLAUDE_CODE_DESCRIPTOR } from "./hosts/claude-code";
import { codexDescriptor } from "./hosts/codex";
import { OPENCODE_DESCRIPTOR } from "./hosts/opencode";
import type { HookInput, HostId } from "./protocol";
import { workitRole } from "./steering";
import { boundWorktree, standingRows } from "../ledger-queries";

type PlanSlice = {
  id: string;
  branch: string;
  base: string;
  dependsOn: string[];
  /** When this run of it was planned. */
  since: string;
};
type Plan = { name: string; leads: string[]; branches: string[]; slices: PlanSlice[] };

/** The fanout plans of a store, as far as a hook needs them. */
export const readPlans = (store: string): Plan[] => {
  const dir = path.join(store, "fanouts");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const plans: Plan[] = [];
  for (const name of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as Record<
        string,
        unknown
      >;
      if (typeof raw.name !== "string" || !Array.isArray(raw.slices)) continue;
      const texts = (value: unknown): string[] =>
        Array.isArray(value)
          ? value.filter((item): item is string => typeof item === "string" && item !== "")
          : [];
      const text = (value: unknown): string => (typeof value === "string" ? value : "");
      const slices = (raw.slices as (Record<string, unknown> | null)[]).map((slice) => ({
        id: text(slice?.id),
        branch: text(slice?.branch),
        base: text(slice?.base),
        dependsOn: texts(slice?.dependsOn),
        since: text(slice?.hashSince) || text(raw.createdAt),
      }));
      plans.push({
        name: raw.name,
        leads: texts([raw.leadSession, ...texts(raw.formerLeads)]),
        branches: texts(slices.map(({ branch }) => branch)),
        slices: slices.filter(({ id, branch }) => id && branch),
      });
    } catch {
      // An unreadable plan has no workers to tell.
    }
  }
  return plans;
};

/** The lead a subagent or child reports to, when the host names it. */
const leadOf = (input: HookInput): string | null =>
  input.session.parentId ??
  (input.session.agentId ? input.session.id : null) ??
  (input.session.id.includes(":") ? input.session.id.split(":")[0] : null);

export const HOST_DESCRIPTORS: Readonly<Record<HostId, HostDescriptor>> = {
  claude_code: CLAUDE_CODE_DESCRIPTOR,
  opencode: OPENCODE_DESCRIPTOR,
  codex_cli: codexDescriptor("codex_cli"),
  codex_desktop: codexDescriptor("codex_desktop"),
  antigravity_cli: antigravityDescriptor("antigravity_cli"),
  antigravity_t3: antigravityDescriptor("antigravity_t3"),
};

/**
 * A subagent of the lead whose host names its type works for the lead's
 * fanouts only as a Workit worker or judge (W2.27), spelled its host's way
 * (workitRole: `workit:implementer` on Claude Code, `workit-implementer`
 * elsewhere), so the orders and the role steering agree: an inventory or Explore
 * agent of the same lead gets no orders unless it sits on a slice branch.
 * A host that names no type (OpenCode children) keeps the lead link alone.
 */
const workerOfLead = (input: HookInput): boolean =>
  input.session.agentType === null ||
  workitRole(HOST_DESCRIPTORS[input.host], input.session.agentType) !== null;

/** "slice" when its branch ties the agent to one of the plan's slices, "lead" for the lead link alone. */
const worksFor = (
  plan: Plan,
  input: HookInput,
  branches: readonly string[],
): "slice" | "lead" | null => {
  const session = input.session.id;
  if (plan.leads.includes(session) && !input.session.agentId) return null;
  if (branches.some((branch) => plan.branches.includes(branch))) return "slice";
  const lead = leadOf(input);
  if (lead && plan.leads.includes(lead) && workerOfLead(input)) return "lead";
  return plan.leads.some((each) => session.startsWith(`${each}-w-`)) ? "lead" : null;
};

/** The branches of the agent's cwd and of the worktree a `worktree.bound` row binds it to. */
const agentBranches = (input: HookInput): string[] => {
  const { id, agentId } = input.session;
  const bound = agentId ? boundWorktree(input.cwd, id, agentId) : null;
  const dirs = bound === null ? [input.cwd] : [input.cwd, bound];
  return dirs.map((dir) => currentBranch(dir)).filter((branch): branch is string => !!branch);
};

type Standing = {
  rev: string;
  orders: Map<string, ReadRow>;
  rows: readonly ReadRow[];
  fanouts: Set<string>;
};

/**
 * Orders in force now for every fanout this agent works for, keyed by row id:
 * the fanouts whose slices it sits on, else every fanout its lead link gives.
 */
const standingFor = (input: HookInput, store: string, rev: string): Standing => {
  const orders = new Map<string, ReadRow>();
  const recorded = standingRows(input.cwd);
  const rows = recorded.ok ? recorded.value : [];
  const branches = agentBranches(input);
  const matched = readPlans(store).map((plan) => ({
    plan,
    how: worksFor(plan, input, branches),
  }));
  const tied = matched.some(({ how }) => how === "slice");
  const plans = matched.filter(({ how }) => (tied ? how === "slice" : how !== null));
  for (const { plan } of plans)
    for (const row of activeStanding(rows, plan.name, plan.leads.length ? plan.leads : null))
      orders.set(row.id, row);
  return {
    rev,
    orders,
    rows,
    fanouts: new Set(plans.map(({ plan }) => plan.name)),
  };
};

/** The same store path the launchers' fast paths compute, so they read the same seen file. */
const located = (input: HookInput) => {
  const store = input.session.id ? gitStoreDir(input.cwd) : null;
  const rev = store ? readStandingRev(store) : null;
  if (!store || rev === null) return null;
  return {
    store,
    rev,
    file: standingSeenFile(store, input.session.id, input.session.agentId),
  };
};

/**
 * A new subagent's brief already carries the orders in force: its baseline,
 * so only later changes reach it.
 */
export const seedStanding = (input: HookInput): void => {
  try {
    const where = located(input);
    if (!where) return;
    const now = standingFor(input, where.store, where.rev);
    writeStandingSeen(where.file, {
      rev: where.rev,
      ids: [...now.orders.keys()],
    });
  } catch {
    // Without a baseline the first delta recaps every order in force.
  }
};

const fanoutOf = (row: ReadRow): string => (typeof row.fanout === "string" ? row.fanout : "?");

/** The orders added and dropped since `ids`, as one model-visible block, or null. */
const changedSince = (now: Standing, ids: readonly string[]): string | null => {
  const known = new Set(ids);
  const added = [...now.orders.values()].filter((row) => !known.has(row.id));
  const byId = new Map(now.rows.map((row) => [row.id, row]));
  // An order of a fanout this agent no longer works for was not lifted.
  const dropped = ids
    .filter((id) => !now.orders.has(id))
    .map((id) => byId.get(id))
    .filter((row): row is ReadRow => row !== undefined && now.fanouts.has(fanoutOf(row)));
  if (!added.length && !dropped.length) return null;
  const fanouts = [...new Set([...added, ...dropped].map(fanoutOf))].join(", ");
  const lines = [
    `Workit: the lead changed the standing orders for fanout ${fanouts} while you run. They apply to you now and override your brief's STANDING list.`,
    ...added.map((row) => `  - new: ${String(row.what)}`),
    ...dropped.map(
      (row) =>
        `  - no longer in force: ${String(row.what)}${row.stop ? " (the stop is lifted: continue your brief)" : ""}`,
    ),
  ];
  if (added.some((row) => row.stop === true))
    lines.push(
      "Stop now: make no further changes, close what you opened, and report to the lead with your branch, head SHA, what is done and what is not.",
    );
  return lines.join("\n");
};

/**
 * What changed since this agent last saw the standing orders; null when
 * nothing did or it works for no fanout. An agent seen for the first time is
 * told every order in force. Marks the revision seen, so a host that keeps
 * each answer in the transcript gets the block once.
 */
export const standingDelta = (input: HookInput): string | null => {
  try {
    const where = located(input);
    if (!where) return null;
    const seen = readStandingSeen(where.file);
    if (seen.rev === where.rev) return null;
    const now = standingFor(input, where.store, where.rev);
    writeStandingSeen(where.file, {
      rev: where.rev,
      ids: [...now.orders.keys()],
    });
    return changedSince(now, seen.ids);
  } catch {
    return null;
  }
};

const sinceStart = new Map<string, { rev: string; text: string | null }>();

/**
 * For a host that rebuilds its context on every model call (OpenCode): the
 * changes since this agent's first call, on every call while they stand.
 * The first call records the baseline (its brief carries those orders); the
 * ledger is read again only when the revision moves.
 */
export const standingSinceStart = (input: HookInput): string | null => {
  try {
    const store = input.session.id ? gitStoreDir(input.cwd) : null;
    if (!store) return null;
    const rev = readStandingRev(store) ?? "";
    const file = standingSeenFile(store, input.session.id, input.session.agentId);
    const cached = sinceStart.get(file);
    if (cached?.rev === rev) return cached.text;
    let text: string | null = null;
    if (rev) {
      const now = standingFor(input, store, rev);
      const seen = readStandingSeen(file);
      let ids = seen.ids;
      if (seen.rev === null) {
        // Seen before any order existed: every order is new to it.
        ids = cached ? [] : [...now.orders.keys()];
        writeStandingSeen(file, { rev, ids });
      }
      text = changedSince(now, ids);
    }
    sinceStart.set(file, { rev, text });
    if (sinceStart.size > 256) sinceStart.delete(sinceStart.keys().next().value!);
    return text;
  } catch {
    return null;
  }
};
