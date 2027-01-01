import { printedAfter, FOLDER, pasteBoard, posix, SHELLS } from "@/test/shared/helpers/paste";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { parseGlobals } from "@/packages/workit-cli/src/main";
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as verbs from "@/packages/workit-core/src/hooks/delivery-verbs";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { unreportedMergeAsk } from "@/packages/workit-core/src/approvals/inline";
import { INLINE_TICKET_ENV, recordInlineAsk } from "@/packages/workit-core/src/approvals/store";
import { mergeGateDeps } from "@/packages/workit-core/src/forge/report";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type Call,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";
import { ALLOW, DENY, standIn, type Says } from "../shared/person-window";

// #1038: `pr merge` on a head whose CI never reported. `--unreported-ok
// --reason` merges past it with the user's yes (the host's prompt ticket),
// or `unreportedChecks: allow` pre-authorizes it; never over a failing or
// running check, and only once CI was awaited `ci wait`'s default (20 min).
// Every override is a `merge.unreported_ok` row. Forge calls are replayed.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
let stateDir = "";
const savedState = process.env.WORKIT_STATE_DIR;
const original = { ...forgeDeps };
const originalGate = { ...mergeGateDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-unreported-config-");
  stateDir = mkdtempSync(path.join(os.tmpdir(), "wk-unreported-state-"));
  process.env.WORKIT_STATE_DIR = stateDir;
});
afterAll(() => {
  configHome.restore();
  rmSync(stateDir, { recursive: true, force: true });
  if (savedState === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = savedState;
});

const repos: ForgeRepo[] = [];
afterEach(() => {
  Object.assign(forgeDeps, original);
  Object.assign(mergeGateDeps, originalGate);
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const MINUTE = 60_000;
/** The merge reads the clock this far past the wall clock (how long CI was awaited). */
const awaited = (ms: number) => {
  mergeGateDeps.now = () => Date.now() + ms;
};

const run = async (argv: string[], cwd: string, env: Record<string, string> = {}) => {
  let stdout = "";
  const io: Partial<Io> = {
    cwd,
    // An agent's shell: no person at a terminal answers here.
    env: { ...process.env, WORKIT_SESSION_ID: "author-1", CLAUDECODE: "1", ...env },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await main(argv, io);
  return { code, json: () => JSON.parse(stdout) };
};

type Node = Record<string, unknown>;
const checkRun = (name: string, status: string, conclusion: string | null): Node => ({
  __typename: "CheckRun",
  name,
  status,
  conclusion,
  detailsUrl: "https://github.com/o/r/actions/runs/1",
  databaseId: 1,
  checkSuite: { workflowRun: { databaseId: 1, workflow: { name: "CI" } } },
  isRequired: true,
});

/** The PR fixture with `nodes` on its head (none: CI never reported), settled long ago. */
const prStatus = (nodes: Node[]): string => {
  const doc = JSON.parse(fixture("github/pr-passing.json"));
  const pr = doc.data.repository.pullRequest;
  pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = nodes;
  pr.updatedAt = "2020-01-01T00:00:00Z";
  return JSON.stringify(doc);
};

const greenBase = JSON.stringify({
  data: {
    repository: {
      object: {
        oid: "basehead",
        statusCheckRollup: {
          contexts: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ ...checkRun("fast checks", "COMPLETED", "SUCCESS") }],
          },
        },
      },
    },
  },
});

/** A docs-only PR (lane none: no verdict needed) whose head reports `nodes`. */
const setup = (nodes: Node[], workspace: Record<string, unknown> = {}) => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeForgeRepo("github");
  repos.push(repo);
  repo.git("rm", "-q", "feature.txt");
  writeFileSync(path.join(repo.cwd, "README.md"), "# Feature\n");
  repo.git("add", "-A");
  repo.git("commit", "-q", "--amend", "-m", "feature");
  repo.subs["{{HEAD}}"] = repo.git("rev-parse", "HEAD");
  let merged = false;
  const routes: Record<string, Reply> = {
    "GET user": fixture("github/user.json"),
    "GET repos/o/r": fixture("github/repo.json"),
    "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
    "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
    "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
    "graphql find": fixture("github/find-pr.json"),
    "graphql status": () => (merged ? fixture("github/pr-merged.json") : prStatus(nodes)),
    "graphql branch-checks": greenBase,
    "PUT repos/o/r/pulls/12/merge": () => {
      merged = true;
      return JSON.stringify({ sha: "{{BASE}}", merged: true, message: "merged" });
    },
  };
  const runner = replayRunner(routes, repo.subs);
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
          autonomy: { merge: "verified" },
          ...workspace,
        },
      ],
    }),
  );
  return { repo, runner };
};

const merges = (calls: readonly Call[]) =>
  calls.filter((call) => call.method === "PUT" && call.endpoint.endsWith("/merge"));
const rows = (cwd: string, type: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

const OVERRIDE = ["pr", "merge", "--keep-branch", "--unreported-ok", "--reason", "external CI"];

/** The ticket Claude Code's PreToolUse puts on the call after the user's yes in its prompt. */
const hostYes = (cwd: string, args: readonly string[]): string => {
  const ask = unreportedMergeAsk(args, cwd);
  if (!ask) throw new Error("no ask for the call");
  return recordInlineAsk({
    kind: ask.kind,
    argvHash: ask.argvHash,
    contentHash: ask.contentHash,
    host: "claude_code",
    session: null,
    agent: null,
    toolUseId: null,
  }).ticket;
};

test("given CI never reported on the head, when pr merge runs without the override, then it waits and the refusal names --unreported-ok", async () => {
  const { repo, runner } = setup([]);
  const result = await run(["pr", "merge", "--keep-branch", "--json"], repo.cwd);
  expect(result.code).toBe(3);
  const out = result.json();
  expect(out.error).toStartWith("not_ready:");
  expect(out.data).toMatchObject({ reason: "not_ready", next: "WAITING_CI" });
  expect(out.unblock).toContain("--unreported-ok --reason");
  expect(merges(runner.calls)).toEqual([]);
});

test("given a required check that never reported for 21 min, when pr merge --unreported-ok runs with the host's yes, then it merges and records merge.unreported_ok with the checks and the wait", async () => {
  const { repo, runner } = setup([]);
  awaited(21 * MINUTE);
  const args = OVERRIDE.slice(2);
  const ticket = hostYes(repo.cwd, args);
  const result = await run([...OVERRIDE, "--json"], repo.cwd, { [INLINE_TICKET_ENV]: ticket });
  expect(result.code).toBe(0);
  const out = result.json();
  expect(out.data.unreported).toMatchObject({ reason: "external CI", via: "ask" });
  expect(out.data.unreported.waitedMs).toBeGreaterThanOrEqual(20 * MINUTE);
  expect(merges(runner.calls)).toHaveLength(1);
  const [row] = rows(repo.cwd, "merge.unreported_ok");
  expect(row).toMatchObject({
    pr: 12,
    head: repo.subs["{{HEAD}}"],
    reason: "external CI",
    via: "ask",
    observer: "workit_cli",
  });
  expect(row?.checks).toEqual(["fast checks", "test (ubuntu-latest)"]);
  expect(Number(row?.waitedMs)).toBeGreaterThanOrEqual(20 * MINUTE);
  expect(rows(repo.cwd, "pr.merged")[0]).toMatchObject({ unreportedOk: String(row?.id) });
});

test("given a yes the host gave on another call, when pr merge --unreported-ok runs with its ticket, then it is refused as not bound and nothing merges", async () => {
  const { repo, runner } = setup([]);
  awaited(21 * MINUTE);
  const ticket = hostYes(repo.cwd, ["--unreported-ok", "--reason", "something else"]);
  const result = await run([...OVERRIDE, "--json"], repo.cwd, { [INLINE_TICKET_ENV]: ticket });
  expect(result.code).toBe(3);
  expect(result.json().data).toMatchObject({ reason: "approval_not_bound" });
  expect(merges(runner.calls)).toEqual([]);
  expect(rows(repo.cwd, "merge.unreported_ok")).toEqual([]);
});

test("given workspace unreportedChecks=allow, when pr merge meets CI that never reported, then it merges without asking and records via setting", async () => {
  const { repo, runner } = setup([], { unreportedChecks: "allow" });
  awaited(25 * MINUTE);
  const result = await run(["pr", "merge", "--keep-branch", "--json"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.json().data.unreported).toMatchObject({ via: "setting" });
  expect(merges(runner.calls)).toHaveLength(1);
  // #1133: the workit/verdict status names the override.
  expect(result.json().data.verdictStatus).toMatchObject({ posted: true });
  expect(result.json().data.verdictStatus.description).toEndWith(" unreported-ok");
  expect(rows(repo.cwd, "merge.unreported_ok")[0]).toMatchObject({
    via: "setting",
    reason: "workspace unreportedChecks: allow",
  });
});

test("given a failing check, when pr merge --unreported-ok runs, then it is refused and nothing merges", async () => {
  const { repo, runner } = setup([checkRun("fast checks", "COMPLETED", "FAILURE")]);
  awaited(60 * MINUTE);
  const ticket = hostYes(repo.cwd, OVERRIDE.slice(2));
  const result = await run([...OVERRIDE, "--json"], repo.cwd, { [INLINE_TICKET_ENV]: ticket });
  expect(result.code).toBe(3);
  expect(result.json().data).toMatchObject({ reason: "not_ready", next: "FIX_CI" });
  expect(result.json().unblock).not.toContain("--unreported-ok");
  expect(merges(runner.calls)).toEqual([]);
  expect(rows(repo.cwd, "merge.unreported_ok")).toEqual([]);
});

test("given a running check, when pr merge --unreported-ok runs even under unreportedChecks=allow, then it is refused and nothing merges", async () => {
  const { repo, runner } = setup([checkRun("fast checks", "IN_PROGRESS", null)], {
    unreportedChecks: "allow",
  });
  awaited(60 * MINUTE);
  const result = await run([...OVERRIDE, "--json"], repo.cwd);
  expect(result.code).toBe(3);
  expect(result.json().data).toMatchObject({ reason: "not_ready", next: "WAITING_CI" });
  expect(merges(runner.calls)).toEqual([]);
  expect(rows(repo.cwd, "merge.unreported_ok")).toEqual([]);
});

test("given CI awaited less than 20 min, when pr merge --unreported-ok runs, then it is refused naming how long to wait, and the yes stays unused", async () => {
  const { repo, runner } = setup([]);
  awaited(5 * MINUTE);
  const ticket = hostYes(repo.cwd, OVERRIDE.slice(2));
  const result = await run([...OVERRIDE, "--json"], repo.cwd, { [INLINE_TICKET_ENV]: ticket });
  expect(result.code).toBe(3);
  const out = result.json();
  expect(out.error).toContain("awaited only 5 min of 20 min");
  expect(out.error).toContain("15 min more");
  expect(out.unblock).toContain("workit ci wait --timeout 16m");
  expect(merges(runner.calls)).toEqual([]);
  // Past the wait, the same yes merges: it was not used by the refusal.
  awaited(21 * MINUTE);
  const later = await run([...OVERRIDE, "--json"], repo.cwd, { [INLINE_TICKET_ENV]: ticket });
  expect(later.code).toBe(0);
  expect(merges(runner.calls)).toHaveLength(1);
});

test("given no host prompt asked, when an agent runs pr merge --unreported-ok, then it is refused as not approved and nothing is recorded", async () => {
  const { repo, runner } = setup([]);
  awaited(21 * MINUTE);
  const result = await run([...OVERRIDE, "--json"], repo.cwd);
  expect(result.code).toBe(3);
  const out = result.json();
  expect(out.error).toStartWith("not_approved:");
  expect(out.data).toMatchObject({ reason: "not_approved" });
  expect(out.unblock).toContain("Claude Code asks the user");
  expect(out.unblock).toContain("unreportedChecks=allow");
  expect(merges(runner.calls)).toEqual([]);
  expect(rows(repo.cwd, "merge.unreported_ok")).toEqual([]);
});

test("given a host with no prompt on the call, when an agent runs pr merge --unreported-ok, then the window asks: a no merges nothing, Allow merges and is recorded", async () => {
  const { repo, runner } = setup([]);
  awaited(21 * MINUTE);
  const zenity = path.join(repo.root, "zenity");
  const program = spyOn(verbs, "windowProgram").mockReturnValue(zenity);
  const asked = path.join(repo.root, "asked");
  const codex = (says: Says, session: string) => {
    standIn(zenity, asked, says);
    return run([...OVERRIDE, "--json"], repo.cwd, {
      CLAUDECODE: "",
      OPENCODE: "",
      CODEX_THREAD_ID: session,
      WORKIT_SESSION_ID: session,
      WORKIT_STATE_DIR: path.join(repo.root, `state-${session}`),
    });
  };
  try {
    const no = await codex(DENY, "c1");
    expect(no.code).toBe(3);
    expect(no.json().error).toEndWith('the user chose "Don\'t allow"');
    expect(merges(runner.calls)).toEqual([]);
    expect(readFileSync(asked, "utf8")).toMatch(/merge pull request #\d+ although its CI/u);
    // Another reason is not another question.
    rmSync(asked);
    const reworded = await run([...OVERRIDE.slice(0, -1), "other words", "--json"], repo.cwd, {
      CLAUDECODE: "",
      OPENCODE: "",
      CODEX_THREAD_ID: "c1",
      WORKIT_SESSION_ID: "c1",
      WORKIT_STATE_DIR: path.join(repo.root, "state-c1"),
    });
    expect(reworded.json().error).toContain("so it was not asked again");
    expect(existsSync(asked)).toBe(false);
    expect((await codex(ALLOW, "c2")).code).toBe(0);
    expect(merges(runner.calls)).toHaveLength(1);
    expect(rows(repo.cwd, "merge.unreported_ok")[0]).toMatchObject({ via: "ask" });
    expect(rows(repo.cwd, "person.allowed")[0]).toMatchObject({ by: "Codex", via: "window" });
  } finally {
    program.mockRestore();
  }
});

test("given --unreported-ok without --reason, when pr merge runs, then it is a usage error", async () => {
  const { repo, runner } = setup([]);
  const result = await run(["pr", "merge", "--unreported-ok", "--json"], repo.cwd);
  expect(result.code).toBe(2);
  expect(merges(runner.calls)).toEqual([]);
});

test.skipIf(!posix)(
  "given a host with no prompt on the call, when --unreported-ok is refused, then the merge and the setting it names for the user both run pasted elsewhere",
  async () => {
    const { repo } = setup([], { name: "ann's work" });
    awaited(21 * MINUTE);
    const cwd = path.join(repo.cwd, FOLDER);
    mkdirSync(cwd);
    const refused = await run([...OVERRIDE, "--json"], cwd, {
      CLAUDECODE: "",
      OPENCODE: "",
      CURSOR_AGENT: "1",
    });
    const unblock = refused.json().unblock as string;
    const board = pasteBoard();
    try {
      const merge = printedAfter(
        unblock.split("; or, if the user wants")[0] ?? "",
        "own terminal: ",
      );
      const setting = printedAfter(unblock, "own terminal): ");
      for (const shell of SHELLS) {
        const [argv = []] = board.workitCalls(shell, merge);
        const parsed = parseGlobals(argv);
        expect(parsed.cwd, shell).toBe(cwd);
        expect(parsed.rest, shell).toEqual(OVERRIDE);
        expect(board.workitCalls(shell, setting), shell).toEqual([
          ["workspace", "set", "ann's work", "unreportedChecks=allow"],
        ]);
      }
    } finally {
      board.cleanup();
    }
  },
);
