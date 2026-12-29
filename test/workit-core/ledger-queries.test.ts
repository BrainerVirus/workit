// Every named query against the reader it replaced (test/fixtures/ledger/whole-read.ts):
// same rows, same numbers, same place in the chain, over each branch, head,
// PR, fanout and tree the ledger names. The fixture holds the odd lines a real
// ledger collects. WORKIT_PARITY_LEDGER=<copy of a ledger.jsonl> compares a
// real one too (never point it at the live file).
import { afterAll, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs, {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  branchHold,
  checkVerdicts,
  ledgerPath,
  readLedger,
  sealed,
  type LedgerResult,
  type ReadRow,
} from "@/packages/workit-core/src/ledger";
import * as ask from "@/packages/workit-core/src/ledger-queries";
import { wholeRead } from "@/test/fixtures/ledger/whole-read";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const value = <T>(result: LedgerResult<T>): T => {
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

const git = (cwd: string, ...args: string[]): string => {
  const run = spawnSync(
    "git",
    ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args],
    {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  if (run.status !== 0) throw new Error(run.stderr);
  return run.stdout.trim();
};

/** A repo on feature/x (renamed from feature/old), and its ledger file, still missing. */
const repo = (): { root: string; file: string; head: string } => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-ledger-queries-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "base");
  git(root, "switch", "-q", "-c", "feature/old");
  writeFileSync(path.join(root, "a.ts"), "export const a = 1;\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "change");
  git(root, "branch", "-m", "feature/x");
  const file = value(ledgerPath(root));
  mkdirSync(path.dirname(file), { recursive: true });
  return { root, file, head: git(root, "rev-parse", "HEAD") };
};

/** Past the clock tick in which another write would leave the same stat. */
const settle = (file: string): void => {
  const past = new Date(Date.now() - 5_000);
  utimesSync(file, past, past);
};

const HEADS = ["a".repeat(40), "b".repeat(40)];

/** Rows of every type the queries know, on several branches, with the odd lines between them. */
const oddLedger = (file: string, head: string): void => {
  const start = Date.now() - 3_600_000;
  const judge = { host: "opencode", session: "lead:judge", agentId: null };
  let n = 0;
  let previous: string | null = null;
  const lines: string[] = [];
  const add = (row: Record<string, unknown>, options: { at?: number; raw?: string } = {}) => {
    n += 1;
    const id = `row-${n}`;
    const at = new Date(options.at ?? start + n * 1000).toISOString();
    const full = {
      actor: { host: "opencode", session: "lead", agentId: null },
      observer: "workit_cli",
      ...row,
    };
    const { line } = sealed(full, id, at, previous);
    previous = line.trim();
    lines.push(line.trim());
    return id;
  };
  const odd = (line: string) => lines.push(line);
  // From before the hash chain, one with keys in another order and spaces.
  odd(
    '{"v":1,"id":"old-1","at":"2025-01-01T00:00:00.000Z","type":"decision","what":"legacy","branch":"main"}',
  );
  odd(
    '{ "type" : "check", "branch" : "feature/x", "id":"old-2", "at":"2025-01-01T00:00:01.000Z", "observer":"workit_cli","name":"test","result":"passed","head":"' +
      head +
      '"}',
  );
  for (const branch of ["feature/x", "feature/old", "feature/é", "main"])
    for (const on of [head, ...HEADS]) {
      add({ type: "commit.recorded", branch, head: on, sha: on, session: "lead" });
      for (const name of ["test", "lint"])
        for (const result of ["failed", "passed", "interrupted"])
          add({ type: "check", branch, head: on, name, result, tree: `tree-${on}`, dirty: false });
      add({ type: "push.verified", branch, head: on, pushed: on !== HEADS[1] });
      add({
        type: "pr.status",
        branch,
        head: on,
        pr: 7,
        repo: "acme/app",
        state: "open",
        checks: "passing",
      });
      add({ type: "pr.linked", branch, pr: 7, repo: "acme/app", issue: "12", tracker: "github" });
      add({ type: "pr.gate", branch, head: on, pr: 7 });
      add({ type: "branch.hold", branch, why: "not yet" });
      if (on !== HEADS[1]) add({ type: "branch.hold.cleared", branch });
      const failed = add({
        type: "verdict",
        actor: judge,
        observer: "agent_asserted",
        kind: "review",
        result: "failed",
        branch,
        head: on,
        base: "main",
      });
      add({
        type: "verdict",
        actor: judge,
        observer: "agent_asserted",
        kind: "review",
        result: "verified",
        branch,
        head: on,
        base: "main",
        supersedes: failed,
      });
      if (on === HEADS[0])
        add({ type: "verdict.voided", branch, target: `row-${n}`, reason: "wrong repo" });
      add({ type: "pr.merge.intent", branch, head: on, pr: 7, base: "main" });
      add({ type: "pr.merged", branch, head: on, pr: 7, base: "main", mergeSha: on });
      add({ type: "delivery.verified", branch, pr: 7, expect: "merged" });
      add({ type: "fanout.worktree.creating", branch, fanout: "plan", slice: "a", path: "/w/a" });
      add({
        type: "fanout.worktree.created",
        branch,
        fanout: "plan",
        slice: "a",
        path: "/w/a",
        scratch: "/s/a",
      });
      add({ type: "handoff", branch, head: on, next: "do it", nextGiven: true });
    }
  const order = add({ type: "standing", fanout: "plan", what: "no pushes" });
  add({ type: "standing", fanout: "plan", what: "no merges", supersedes: order });
  add({ type: "standing.cleared", fanout: "plan", target: order });
  add({
    type: "worktree.bound",
    actor: { host: "h", session: "lead", agentId: "ag" },
    worktree: "/w/a",
  });
  add({
    type: "skill.loaded",
    actor: { host: "h", session: "s1", agentId: null },
    skill: "workit-debug",
  });
  add({ type: "issue.commented", issue: 3, repo: "acme/app", bodyHash: "h1", url: "u" });
  add({ type: "release.started", branch: "release/1.0.0" });
  add({ type: "decision", what: "keep", keep: ["branch:feature/x"] });
  // Supersede links the reader refuses: another type, an unknown row.
  add({ type: "decision", what: "wrong", supersedes: order });
  add({ type: "decision", what: "gone", supersedes: "row-none" });
  // A hand-appended row that names one to supersede: the link counts until the chain is verified.
  const kept = add({ type: "decision", what: "stands" });
  odd(
    JSON.stringify({
      id: "by-hand",
      at: new Date(start).toISOString(),
      type: "decision",
      actor: { host: "opencode", session: "lead" },
      supersedes: kept,
    }),
  );
  // Blank, torn, not a row, an unknown type, escapes JSON need not write.
  odd("");
  odd("   \t");
  odd(lines.at(-3)?.slice(0, 90) ?? "");
  odd('{"v":1,"id":"torn"' + (lines[4] ?? ""));
  odd("[1,2]");
  odd('{"v":1,"id":"","at":"2026-01-01T00:00:00.000Z","type":"check"}');
  add({ type: "future.thing", branch: "feature/x", nested: { type: "check", branch: "main" } });
  odd(
    '{"id":"esc","at":"2026-01-01T00:00:00.000Z","type":"\\u0063heck","branch":"feature\\/x","head":"' +
      head +
      '","observer":"workit_cli","name":"unit","result":"passed"}',
  );
  odd(
    '{"id":"num","at":"2026-01-01T00:00:00.000Z","type":"pr.status","branch":7,"head":null,"pr":"7","actor":"me"}',
  );
  // Edited after it was written, and a line written twice.
  odd(
    (lines.find((line) => line.includes('"result":"passed","tree"')) ?? "").replace(
      '"passed"',
      '"skipped"',
    ),
  );
  odd(lines[12] ?? "");
  // From the verdict mirror: older than its neighbours, and at the same instant as one.
  for (const at of [start + 5_500, start + 9_000])
    add(
      {
        type: "verdict",
        observer: "agent_asserted",
        kind: "review",
        result: "verified",
        branch: "feature/x",
        head,
        base: "main",
        mirroredFrom: "/elsewhere",
      },
      { at },
    );
  // A clock that ran backwards.
  add(
    { type: "check", branch: "feature/x", head, name: "test", result: "passed", tree: "t" },
    { at: start + 5_000 },
  );
  writeFileSync(file, `\n${lines.join("\n\n")}\n${(lines[30] ?? "").slice(0, 200)}`);
  settle(file);
};

const strip = ({
  seq: _s,
  superseded: _d,
  supersedeIgnored: _i,
  integrity: _c,
  integrityReason: _r,
  ...row
}: ReadRow) => row;
const by = (rows: readonly ReadRow[], key: "branch" | "head"): Map<string | null, ReadRow[]> => {
  const groups = new Map<string | null, ReadRow[]>();
  for (const row of rows) groups.set(row[key], [...(groups.get(row[key]) ?? []), row]);
  return groups;
};
const some = <T>(all: Iterable<T | null | undefined>): NonNullable<T>[] =>
  [...new Set(all)].filter((each): each is NonNullable<T> => each !== null && each !== undefined);

/** Every query's answer beside what the whole ledger says, for all the values the ledger holds. */
function compare(root: string, file: string, cold: () => void): number {
  const plain = value(wholeRead(root, file, {}));
  const chain = value(wholeRead(root, file, { integrity: true }));
  const sound = chain.rows.filter((row) => row.integrity !== "unverified");
  const cli = (row: ReadRow) => row.observer === "workit_cli";
  let asked = 0;
  const same = (got: unknown, want: unknown, what: string) => {
    asked += 1;
    if (!Bun.deepEquals(got, want)) expect({ what, got }).toEqual({ what, got: want } as never);
  };
  const rows = plain.rows;
  const branches = some(rows.map((row) => row.branch));
  const heads = some(rows.map((row) => row.head));
  const prs = some(rows.map((row) => row.pr));

  // The first of each kind runs cold (no index in memory); the rest reuse it or not, as a process would.
  cold();
  same(value(readLedger(root)), plain, "whole");
  same(value(readLedger(root, { integrity: true })), chain, "whole, chained");
  same(
    value(ask.decisionRows(root)),
    { ...plain, rows: rows.filter((r) => r.type === "decision") },
    "decisions",
  );
  same(
    value(ask.standingRows(root)),
    rows.filter((r) => /^standing(\.cleared)?$/.test(r.type)),
    "standing",
  );
  same(
    value(ask.voidRows(root)),
    rows.filter((r) => r.type === "verdict.voided"),
    "voids",
  );
  same(
    value(ask.mergeRows(root)),
    sound.filter((r) => cli(r) && /^pr\.merge(d|\.intent)$/.test(r.type)),
    "merges",
  );
  const judging = value(ask.verdictRows(root));
  const types = /^(verdict(\.voided)?|commit\.recorded|task\.opened|stack\.restacked)$/;
  same(
    judging.filter((r) => types.test(r.type) || r.integrity === "unverified"),
    chain.rows.filter((r) => types.test(r.type) || r.integrity === "unverified"),
    "judging",
  );
  for (const last of [1, 20, rows.length + 5])
    same(
      value(ask.listedRows(root, { last })),
      { ...plain, rows: rows.slice(-last) },
      `list ${last}`,
    );
  for (const type of some(rows.map((row) => row.type)))
    same(
      value(ask.listedRows(root, { type, last: 7 })).rows,
      rows.filter((r) => r.type === type).slice(-7),
      `list ${type}`,
    );
  for (const row of [rows[0], rows[Math.floor(rows.length / 2)], rows.at(-1)] as ReadRow[]) {
    same(
      value(ask.rowNamed(root, row.id)),
      rows.find((r) => r.id === row.id),
      `row ${row.id}`,
    );
    same(value(ask.rowNamed(root, `#${row.seq}`)), row, `row #${row.seq}`);
  }
  same(value(ask.rowNamed(root, "nothing")), null, "no such row");
  const checksOn = by(
    rows.filter((r) => r.type === "check"),
    "head",
  );
  const chainedOn = by(sound, "branch");
  const plainOn = by(rows, "branch");
  for (const branch of branches) {
    const mine = plainOn.get(branch) ?? [];
    same(value(ask.branchRows(root, branch)), chainedOn.get(branch) ?? [], `branch ${branch}`);
    same(
      value(ask.liveHold(root, branch)),
      ((hold) => hold && strip(hold))(branchHold(mine, branch)),
      `hold ${branch}`,
    );
    same(
      ask.lastPushedHead(root, branch),
      mine.findLast((r) => r.type === "push.verified" && r.pushed === true && cli(r) && r.head)
        ?.head ?? null,
      `push ${branch}`,
    );
    same(
      value(ask.deliveryRows(root, new Set([branch]))),
      mine.filter((r) => r.type === "pr.merged" || r.type === "delivery.verified"),
      `delivery ${branch}`,
    );
    same(
      value(ask.checksForVerdict(root, branch, ["row-3"])),
      rows.filter((r) => r.type === "check" && (r.branch === branch || r.id === "row-3")),
      `verdict checks ${branch}`,
    );
    same(value(ask.branchRecorded(root, branch)), true, `recorded ${branch}`);
    const brief = value(ask.handoffRows(root, branch, 10));
    same(
      brief.rows.filter((r) => r.branch === branch),
      mine,
      `handoff ${branch}`,
    );
    same(
      [brief.rows.slice(-10), brief.skipped],
      [rows.slice(-10), plain.skipped],
      `handoff newest ${branch}`,
    );
  }
  same(value(ask.branchRecorded(root, "no/such")), false, "unknown branch");
  // The cheap reads: from the end of the file without an index, then with one.
  const scans = (label: string, sample: number, fresh: () => void) => {
    const pick = <T>(all: T[]): T[] =>
      all.filter((_, at) => at % Math.max(1, Math.floor(all.length / sample)) === 0);
    for (const head of pick(heads)) {
      fresh();
      same(
        value(ask.checksAt(root, [head])),
        (checksOn.get(head) ?? []).map(strip),
        `${label} checks ${head}`,
      );
      fresh();
      same(
        value(ask.commitRow(root, head)) !== null,
        rows.some((r) => r.type === "commit.recorded" && (r.sha === head || r.head === head)),
        `${label} commit ${head}`,
      );
    }
    for (const pr of pick(prs)) {
      fresh();
      same(
        ask.lastMergeOf(root, pr),
        ((r) => (r ? strip(r) : null))(
          rows.findLast((r) => r.type === "pr.merged" && r.pr === pr && cli(r)),
        ),
        `${label} merge ${pr}`,
      );
      const named = rows.findLast(
        (r) =>
          r.pr === pr && r.branch && /^pr\.(created|status|merged|linked)$/.test(r.type) && cli(r),
      );
      fresh();
      same(ask.branchOfPr(root, pr), named?.branch ?? null, `${label} branch of ${pr}`);
      const status = rows.findLast(
        (r) => r.type === "pr.status" && r.pr === pr && cli(r) && typeof r.repo === "string",
      );
      if (status) {
        fresh();
        same(
          value(ask.lastPrStatus(root, { number: pr, repo: String(status.repo) })),
          strip(status),
          `${label} status ${pr}`,
        );
      }
    }
    for (const branch of pick(branches)) {
      fresh();
      same(
        value(ask.liveHold(root, branch)),
        ((hold) => hold && strip(hold))(branchHold(plainOn.get(branch) ?? [], branch)),
        `${label} hold ${branch}`,
      );
    }
    fresh();
    same(
      value(ask.linkRows(root)),
      rows.filter((r) => r.type === "pr.linked").map(strip),
      `${label} links`,
    );
    same(
      ask.releaseRows(root),
      rows.filter((r) => r.type.startsWith("release.")).map(strip),
      `${label} release`,
    );
    same(
      value(ask.createdWorktrees(root)),
      rows.filter((r) => /^fanout\.worktree\.creat(ed|ing)$/.test(r.type)).map(strip),
      `${label} worktrees`,
    );
    for (const session of pick(
      some(rows.filter((r) => r.type === "skill.loaded").map((r) => r.actor.session)),
    ))
      same(
        ask.loadedSkills(root, session),
        new Set(
          rows
            .filter(
              (r) =>
                r.type === "skill.loaded" &&
                r.actor.session === session &&
                typeof r.skill === "string",
            )
            .map((r) => String(r.skill)),
        ),
        `${label} skills ${session}`,
      );
    for (const r of pick(
      rows.filter((each) => each.type === "worktree.bound" && each.actor.agentId),
    )) {
      const last = rows.findLast(
        (o) =>
          o.type === "worktree.bound" &&
          o.actor.session === r.actor.session &&
          o.actor.agentId === r.actor.agentId &&
          typeof o.worktree === "string",
      );
      same(
        ask.boundWorktree(root, String(r.actor.session), String(r.actor.agentId)),
        last?.worktree ?? null,
        `${label} bound`,
      );
    }
    for (const r of pick(rows.filter((each) => each.type === "issue.commented" && each.bodyHash)))
      same(
        ask.commentedBefore(root, String(r.bodyHash), () => true),
        strip(
          rows.findLast(
            (o) => o.type === "issue.commented" && o.bodyHash === r.bodyHash,
          ) as ReadRow,
        ),
        `${label} comment`,
      );
    for (const r of pick(rows.filter((each) => each.type === "check" && each.tree && each.name))) {
      const last = rows.findLast(
        (o) =>
          o.type === "check" &&
          o.tree === r.tree &&
          o.name === r.name &&
          cli(o) &&
          o.result !== "interrupted",
      );
      same(
        value(ask.newestCheckOnTree(root, String(r.name), String(r.tree), () => true)),
        last ? strip(last) : null,
        `${label} tree`,
      );
    }
  };
  scans("indexed", heads.length, () => {});
  scans("cold", 25, cold);
  for (const head of heads) {
    same(
      value(ask.prStatusesAt(root, head)),
      sound.filter((r) => r.type === "pr.status" && r.head === head && cli(r)),
      `statuses ${head}`,
    );
  }
  for (const name of some(rows.map((r) => (typeof r.fanout === "string" ? r.fanout : null)))) {
    const plan = { name, slices: [{ branch: branches[0] ?? "" }] };
    same(
      value(ask.fanoutRows(root, plan)),
      rows.filter((r) => r.fanout === name || r.branch === branches[0]),
      `fanout ${name}`,
    );
  }
  for (const r of sound.filter((each) => each.type === "pr.gate").slice(-20))
    same(
      ask.gateRows(root, String(r.branch), r.head),
      chain.rows.filter((o) => o.type === "pr.gate" && o.branch === r.branch && o.head === r.head),
      "gate",
    );
  // Verdicts read from the judging rows alone are the ones read from everything.
  const live = git(root, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
  for (const branch of live)
    same(
      checkVerdicts(root, branch, judging),
      checkVerdicts(root, branch, chain.rows),
      `verdicts ${branch}`,
    );
  return asked;
}

test("G a ledger with blank, torn, edited, repeated, legacy, escaped and imported lines, W each query runs cold and warm, T it answers what reading the whole file answers", () => {
  const { root, file, head } = repo();
  oddLedger(file, head);
  const whole = value(wholeRead(root, file, { integrity: true }));
  // The fixture is odd in every way it claims.
  expect(whole.skipped).toBe(5);
  expect(whole.integrity?.legacy).toBe(2);
  expect(new Set(whole.integrity?.unverified.map((row) => row.reason))).toEqual(
    new Set(["unsigned", "hash_mismatch", "duplicate_id"]),
  );
  expect(whole.rows.filter((row) => row.superseded).length).toBeGreaterThan(2);
  expect(whole.rows.filter((row) => row.supersedeIgnored)).toHaveLength(3);
  const cold = () => {
    // Another mtime: what is in memory no longer matches the file.
    const at = new Date(statSync(file).mtimeMs - 1_000);
    utimesSync(file, at, at);
  };
  expect(compare(root, file, cold)).toBeGreaterThan(150);
}, 60_000);

test("G no ledger, W asked, T every query is empty", () => {
  const { root } = repo();
  expect(value(ask.verdictRows(root))).toEqual([]);
  expect(value(ask.listedRows(root, { last: 5 })).rows).toEqual([]);
  expect(value(ask.liveHold(root, "feature/x"))).toBeNull();
  expect(value(ask.checksAt(root, ["x"]))).toEqual([]);
});

test("G rows longer than a block and a line cut before it, W read from either end, T both rows are found once", () => {
  const { root, file } = repo();
  const long = (id: string) =>
    JSON.stringify({
      id,
      at: "2026-01-01T00:00:00.000Z",
      type: "pr.linked",
      text: "é".repeat(900_000),
    });
  writeFileSync(file, `${long("one")}\n{"id":"cut\n\n${long("two")}\n`);
  settle(file);
  expect(value(ask.linkRows(root)).map((row) => row.id)).toEqual(["one", "two"]);
  expect(value(ask.listedRows(root, { last: 9 })).rows.map((row) => row.id)).toEqual([
    "one",
    "two",
  ]);
  expect(value(ask.linkRows(root)).map((row) => row.id)).toEqual(["one", "two"]);
});

test("G an index in memory, W the file is appended to, edited in place or replaced, T the next query reads it again", () => {
  const { root, file } = repo();
  const row = (id: string, what: string) =>
    `${JSON.stringify({ id, at: "2026-01-01T00:00:00.000Z", type: "decision", what })}\n`;
  const whats = () => value(ask.decisionRows(root)).rows.map((each) => each.what);
  writeFileSync(file, row("1", "aa"));
  settle(file);
  expect(whats()).toEqual(["aa"]);
  appendFileSync(file, row("2", "bb"));
  expect(whats()).toEqual(["aa", "bb"]);
  // The same size, written at once after a read.
  writeFileSync(file, readFileSync(file, "utf8").replace("bb", "cc"));
  expect(whats()).toEqual(["aa", "cc"]);
  rmSync(file);
  expect(whats()).toEqual([]);
});

/** Rename at `at` (epoch ms), whatever the clock says: the reflog keeps whole seconds. */
const renameAt = (root: string, at: number, from: string, to: string): void => {
  const run = spawnSync("git", ["branch", "-m", from, to], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      PATH: process.env.PATH,
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
      GIT_COMMITTER_DATE: `@${Math.floor(at / 1000)} +0000`,
    },
  });
  if (run.status !== 0) throw new Error(run.stderr);
};

test("G a supersede link across a rename and an index in memory, W the branch is renamed away and back with no ledger write, T each read follows the name it has now", () => {
  const { root, file } = repo();
  const actor = { host: "opencode", session: "lead:judge", agentId: null };
  // After the branch was made, in steps of its own: no wait between them counts.
  const start = Date.now() + 60_000;
  const minute = (nth: number): number => start + nth * 60_000;
  const verdict = (id: string, branch: string, at: number, more: object = {}) =>
    sealed(
      { type: "verdict", observer: "agent_asserted", kind: "review", actor, branch, ...more },
      id,
      new Date(at).toISOString(),
      null,
    ).line;
  renameAt(root, minute(0), "feature/x", "feature/old");
  renameAt(root, minute(2), "feature/old", "feature/new");
  // Judged as feature/old, renamed, then superseded as feature/new.
  writeFileSync(
    file,
    verdict("bad", "feature/old", minute(1)) +
      verdict("good", "feature/new", minute(3), { supersedes: "bad" }),
  );
  settle(file);
  const marks = () => {
    for (const integrity of [false, true])
      expect(value(readLedger(root, { integrity }))).toEqual(
        value(wholeRead(root, file, { integrity })),
      );
    return value(ask.verdictRows(root)).map((row) => [row.superseded, row.supersedeIgnored]);
  };
  const linked = [
    [true, false],
    [false, false],
  ];
  const loose = [
    [false, false],
    [false, true],
  ];
  expect(marks()).toEqual(linked);
  renameAt(root, minute(4), "feature/new", "feature/other");
  expect(marks()).toEqual(loose);
  // The other way: what is in memory was read under the other name.
  settle(file);
  expect(marks()).toEqual(loose);
  renameAt(root, minute(5), "feature/other", "feature/new");
  expect(marks()).toEqual(linked);
});

test("G a file cut to fewer rows while it is scanned, W read from either end, T the answer is what the file holds now, once each", () => {
  const { root, file } = repo();
  const row = (id: string) =>
    `${JSON.stringify({ id, at: "2026-01-01T00:00:00.000Z", type: "pr.linked", pad: "x".repeat(700_000) })}\n`;
  const reads = {
    forward: () => value(ask.listedRows(root, { last: 9 })).rows,
    backward: () => value(ask.linkRows(root)),
  };
  for (const [name, read] of Object.entries(reads)) {
    writeFileSync(file, ["1", "2", "3", "4"].map(row).join(""));
    settle(file);
    const original = fs.readSync;
    let calls = 0;
    const spy = spyOn(fs, "readSync").mockImplementation(((
      ...args: Parameters<typeof original>
    ) => {
      if ((calls += 1) === 3) writeFileSync(file, row("1"));
      return original(...args);
    }) as typeof original);
    try {
      expect([name, read().map((each) => each.id)]).toEqual([name, ["1"]]);
    } finally {
      spy.mockRestore();
    }
  }
});

/** One of each way in: rows by number, the newest lines, the whole file. */
const askAll = (root: string) => [
  ask.decisionRows(root),
  ask.standingRows(root),
  ask.liveHold(root, "feature/x"),
  readLedger(root),
];
const unavailable = Array.from({ length: 4 }, () => ({ ok: false, code: "unavailable" }));

test("G something in the ledger's place that is no regular file and says it holds 0 bytes (a directory on Windows), W asked, T unavailable, never empty", () => {
  const { root, file } = repo();
  writeFileSync(file, "");
  const original = fs.fstatSync;
  const spy = spyOn(fs, "fstatSync").mockImplementation(((fd: number) =>
    Object.assign(original(fd), { size: 0, isFile: () => false })) as typeof original);
  try {
    expect(askAll(root)).toMatchObject(unavailable);
  } finally {
    spy.mockRestore();
  }
  rmSync(file);
  mkdirSync(file);
  expect(askAll(root)).toMatchObject(unavailable);
});

test("G no ledger or one of 0 bytes, W asked, T ok and empty", () => {
  const { root, file } = repo();
  const empty = () => {
    const [decisions, standing, hold, whole] = askAll(root);
    expect(decisions).toMatchObject({ ok: true, value: { rows: [], skipped: 0 } });
    expect(standing).toEqual({ ok: true, value: [] });
    expect(hold).toEqual({ ok: true, value: null });
    expect(whole).toMatchObject({ ok: true, value: { rows: [], skipped: 0 } });
  };
  empty();
  writeFileSync(file, "");
  empty();
});

test("G a read that gives 0 bytes before the end of an unchanged file, W read from either end, T unavailable, never part of the rows", () => {
  const { root, file } = repo();
  const row = (id: string) =>
    `${JSON.stringify({ id, at: "2026-01-01T00:00:00.000Z", type: "pr.linked", pad: "x".repeat(700_000) })}\n`;
  writeFileSync(file, ["1", "2", "3", "4"].map(row).join(""));
  settle(file);
  const original = fs.readSync;
  for (const read of [() => ask.listedRows(root, { last: 9 }), () => ask.linkRows(root)]) {
    let calls = 0;
    const spy = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof original>) =>
      (calls += 1) >= 3 ? 0 : original(...args)) as typeof original);
    try {
      expect(read()).toMatchObject({ ok: false, code: "unavailable" });
      expect(calls).toBeGreaterThanOrEqual(3);
    } finally {
      spy.mockRestore();
    }
  }
});

const real = process.env.WORKIT_PARITY_LEDGER;
test.skipIf(!real)(
  "G a copy of a real ledger, W each query runs over all its branches and heads, T it answers what reading the whole file answers",
  () => {
    const { root, file } = repo();
    copyFileSync(String(real), file);
    settle(file);
    const cold = () => {
      const at = new Date(statSync(file).mtimeMs - 1_000);
      utimesSync(file, at, at);
    };
    console.log(`parity: ${compare(root, file, cold)} answers compared`);
  },
  600_000,
);
