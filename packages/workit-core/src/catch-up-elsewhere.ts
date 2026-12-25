// What a session did in other repositories (docs/specs/catch-up.md): each has a
// ledger of its own, and the state dir knows in which checkouts the session or
// one of its helpers wrote last (`live-sessions/`). Read after a compaction only.
import fs from "node:fs";
import path from "node:path";
import { prFactsIn } from "./catch-up-links";
import type { Worked } from "./catch-up";
import { leadOf } from "./core/live-session";
import { stateDir } from "./core/workit-paths.mjs";
import { redactProse, redactText } from "./forge/redact";
import { str } from "./ledger";
import { recentWork } from "./ledger-queries";
import { resolveStore } from "./store/paths";

/** So many other repositories, the last used first, and so far back. */
const REPOSITORIES = 20;
const BACK_MS = 30 * 24 * 60 * 60_000;

/** A checkout that still stands: a slice's worktree is gone once it landed, one beside it is of the same repository. */
const standing = (checkout: string, worktrees: string): string | null => {
  if (fs.existsSync(checkout)) return checkout;
  const beside = path.dirname(checkout);
  if (path.dirname(beside) !== worktrees || !fs.existsSync(beside)) return null;
  const other = fs.readdirSync(beside).find((name) => !name.startsWith("."));
  return other === undefined ? null : path.join(beside, other);
};

/** The checkouts in which `lead` or a helper of it wrote last, the newest first. */
const checkoutsOf = (lead: string, state: string): string[] => {
  const dir = path.join(state, "live-sessions");
  const found: { checkout: string; at: string }[] = [];
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    try {
      const text = fs.readFileSync(path.join(dir, name), "utf8");
      if (!text.includes(lead)) continue;
      const { session, leads, checkout, heartbeatAt } = JSON.parse(text) as Record<string, unknown>;
      const own =
        (typeof session === "string" && leadOf(session) === lead) ||
        (Array.isArray(leads) && leads.includes(lead));
      if (own && typeof checkout === "string" && typeof heartbeatAt === "string")
        found.push({ checkout, at: heartbeatAt });
    } catch {
      // Being written, or damaged: another one may name the repository.
    }
  }
  return found.toSorted((a, b) => b.at.localeCompare(a.at)).map(({ checkout }) => checkout);
};

/**
 * The PRs that `session` or a helper of it opened or moved in repositories other
 * than the one of `cwd`, the last touched first, as far as Workit saw.
 * `until`: when nobody waits any more (epoch ms).
 */
export const workedElsewhere = (cwd: string, session: string, until: number): Worked[] => {
  const lead = leadOf(session);
  const state = stateDir(process.env);
  const here = resolveStore(cwd);
  const seen = new Set(here instanceof Error ? [] : [here.dir]);
  const own = seen.size;
  const all: Worked[] = [];
  for (const each of checkoutsOf(lead, state)) {
    if (Date.now() > until || seen.size - own >= REPOSITORIES) break;
    const checkout = standing(each, path.join(state, "worktrees"));
    const store = checkout && resolveStore(checkout);
    if (!store || store instanceof Error || !store.shared || seen.has(store.dir)) continue;
    seen.add(store.dir);
    const now = Date.now();
    const file = path.join(store.dir, "ledger", "ledger.jsonl");
    const read = recentWork(
      file,
      now,
      () => now - BACK_MS,
      () => false,
      until,
    );
    const rows = read.ok ? read.value.rows : [];
    for (const { pr, branch, state: stands, checks } of prFactsIn(rows)) {
      const mine = rows.findLast(
        (row) => row.pr === pr && row.actor.session !== null && leadOf(row.actor.session) === lead,
      );
      if (!mine || !branch) continue;
      const title = str(rows.findLast((row) => row.pr === pr && str(row.title))?.title);
      all.push({
        at: mine.at,
        branch: redactText(branch),
        title: title ? redactProse(title) : redactText(branch),
        pr,
        state: stands,
        checks,
        repo: path.basename(path.dirname(path.dirname(store.dir))),
      });
    }
  }
  return all.toSorted((a, b) => b.at.localeCompare(a.at));
};
