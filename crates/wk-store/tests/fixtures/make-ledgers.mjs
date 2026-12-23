// Writes ledgers.json, made-up ledgers with a row of each type, chained by the
// product's own `sealed`: bun crates/wk-store/tests/fixtures/make-ledgers.mjs
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { sealed } from "../../../../packages/workit-core/src/ledger.ts";
const sha = (t) => createHash("sha256").update(t).digest("hex");
const actor = { host: "opencode", session: "ses_lead:ses_worker", agentId: null };
const A = "a".repeat(40),
  B = "b".repeat(40);
const T0 = Date.UTC(2026, 0, 5);
const ledger = () => {
  const lines = [];
  let n = 0;
  const raw = (line) => void lines.push({ line, sha256: sha(line) });
  const add = (type, more = {}, id = `${type}-1`, at = new Date(T0 + ++n * 1000).toISOString()) => {
    const text = sealed(
      { type, actor, branch: "feat/demo", head: A, observer: "workit_cli", ...more },
      id,
      at,
      lines.at(-1)?.line ?? null,
    ).line.trim();
    raw(text);
    return text;
  };
  return { lines, raw, add };
};
const code = {
  base: "origin/main",
  baseSha: B,
  patchId: "c".repeat(40),
  diffHash: `sha256:${"d".repeat(64)}`,
  tree: "e".repeat(40),
  dirty: false,
};
const verdict = { ...code, result: "verified", kind: "live", how: "ran it", self: false };
const one = ledger();
// From before the hash chain: no hashes, and an `at` that is no time.
one.raw(
  JSON.stringify({
    v: 1,
    id: "old-1",
    at: "2025-12-01T00:00:00.000Z",
    type: "decision",
    what: "one store",
    actor,
  }),
);
one.raw(
  JSON.stringify({ v: 1, id: "old-2", at: "yesterday", type: "ruling", what: "by hand", actor }),
);
const check = one.add("check", {
  ...code,
  name: "test",
  exitCode: 0,
  result: "passed",
  durationMs: 12,
  logDigest: `sha256:${"f".repeat(64)}`,
});
one.add("decision", { what: "Rust first", why: "one core" });
one.add("ruling", {
  what: "keep the row",
  why: "the chain",
  costIfWrong: "bytes",
  supersedes: "old-2",
});
one.add("verdict", verdict);
one.add("verdict.voided", { target: "verdict-1", reason: "wrong branch" });
one.add("handoff", { note: "half way", next: "the import" });
one.add("standing", { order: "one process at a time", fanout: "demo-1", branch: null, head: null });
one.add("standing.cleared", { target: "standing-1", fanout: "demo-1", branch: null, head: null });
one.add("fanout.planned", { fanout: "demo-1", slices: ["one"], branch: null, head: null });
for (const t of [
  "fanout.worktree.creating",
  "fanout.worktree.created",
  "fanout.worktree.releasing",
  "fanout.worktree.released",
])
  one.add(t, { fanout: "demo-1", slice: "one", path: "/w/one" });
one.add("fanout.lead.changed", { fanout: "demo-1", branch: null, head: null });
for (const t of [
  "pr.created",
  "pr.linked",
  "pr.status",
  "pr.check",
  "pr.gate",
  "pr.backlink",
  "pr.retargeted",
  "pr.merge.intent",
  "pr.merged",
  "pr.merge.verified",
  "merge.unverified",
  "merge.waived",
  "merge.unreported_ok",
])
  one.add(t, { pr: 7, repo: "acme/demo" });
one.add("commit.recorded", { sha: A });
for (const t of ["push.verified", "push.noop"]) one.add(t, { pushed: t === "push.verified" });
for (const t of [
  "branch.rebased",
  "branch.hold",
  "branch.hold.cleared",
  "stack.restacked",
  "stack.branch.deleted",
  "delivery.verified",
  "cleanup.removed",
  "worktree.bound",
  "skill.loaded",
  "policy.judged",
  "task.opened",
  "ci.rerun",
  "approval.consumed",
  "lease.reaped",
  "proc.no_lease",
  "proc.stopped",
  "deslop.result",
  "issue.created",
  "issue.commented",
  "issue.closed",
])
  one.add(t);
for (const t of [
  "started",
  "tagged",
  "package_tagged",
  "pushed",
  "pr_opened",
  "merged",
  "merged_back",
  "branch_deleted",
  "remote_branch_deleted",
  "hotfix_target",
  "draft_started",
  "draft_published",
  "notes.approved",
  "notes_edited",
  "notes_skipped",
  "forge_released",
  "float_major",
  "retagged",
  "published",
  "finished",
])
  one.add(`release.${t}`, { tag: "v1.0.0" });
one.add("released", { tag: "v1.0.0", branch: null, head: null });
one.add("needs.asked", { items: ["merge #7"], session: "ses_lead" });
one.add("needs.settled", { target: "needs.asked-1", session: "ses_lead" });
one.add("person.seen", { branch: null, head: null });
one.add("a.type.of.a.later.workit", { unknown: true });
// A torn write, a line that is JSON but no row, and one line written twice.
one.raw(check.slice(0, 90));
one.raw("[1, 2]");
one.raw(check);
one.add("check", { ...code, name: "lint", exitCode: 1, result: "failed" }, "check-2");
// The verdict mirror: the same id, chained anew; and what another clone imports of it.
const {
  v: _v,
  id,
  at,
  prevHash: _p,
  rowHash: _r,
  ...fields
} = JSON.parse(one.lines.find((l) => l.line.includes('"verdict-1"')).line);
const mirror = ledger();
mirror.add("verdict", { ...fields, mirroredFrom: "/w/one/ledger.jsonl" }, id, at);
const other = ledger();
other.add("commit.recorded", { sha: B, head: B }, "other-1");
other.add("verdict", { ...fields, mirroredFrom: "/w/one/ledger.jsonl" }, id, at);
other.add("check", { ...code, name: "test", exitCode: 0, result: "passed" }, "other-2");
// Set verdicts: the id of the verdict they share, and no repository of the store.
const sets = ledger();
sets.add(
  "verdict.set",
  {
    set: "deps",
    setHash: `sha256:${"1".repeat(64)}`,
    repo: "git.example/acme/demo",
    result: "verified",
  },
  id,
  at,
);
sets.add(
  "verdict.set.voided",
  { target: id, reason: "wrong", branch: undefined, head: undefined },
  `${id}-void-1`,
);
writeFileSync(
  new URL("ledgers.json", import.meta.url),
  JSON.stringify(
    { one: one.lines, other: other.lines, mirror: mirror.lines, sets: sets.lines },
    null,
    1,
  ) + "\n",
);
