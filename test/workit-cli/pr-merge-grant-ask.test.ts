import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { mergeGrantAsk } from "@/packages/workit-core/src/approvals/merge-grant-ask";
import { INLINE_TICKET_ENV, recordInlineAsk } from "@/packages/workit-core/src/approvals/store";
import { readLedger } from "@/packages/workit-core/src/ledger";
import {
  applyApprovalTicket,
  prepareShellApproval,
  type ApprovalAsks,
} from "@/packages/workit-opencode/src/v2/approvals";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import {
  fixture,
  makeForgeRepo,
  replayRunner,
  type Call,
  type ForgeRepo,
  type Reply,
} from "@/test/shared/helpers/forge-replay";

// #1149 (user decision 2026-12-09, ledger mxg7g36z): on OpenCode, a
// `workit pr merge` in a workspace that does not grant merge is asked in
// OpenCode's own prompt; the yes merges that one PR (every other gate still
// applies), a no runs nothing, and workspaces.json never changes. Claude Code
// keeps the grant's refusal, and `workit grant set` stays the user's own
// terminal step. Forge calls are replayed.

setDefaultTimeout(60_000);

const SESSION = "ses_lead";
let configHome: ConfigHome;
let stateDir = "";
const savedState = process.env.WORKIT_STATE_DIR;
const original = { ...forgeDeps };
beforeAll(() => {
  configHome = useConfigHome("wk-merge-grant-config-");
  stateDir = mkdtempSync(path.join(os.tmpdir(), "wk-merge-grant-state-"));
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
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

/** An agent shell of `host`, with no marker or session from the test runner's own host. */
const shell = (host: "opencode" | "claude_code", extra: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of Object.keys(env))
    if (
      /^(?:CODEX_|WORKIT_SESSION|CLAUDE)/u.test(name) ||
      [
        "OPENCODE",
        "OPENCODE_SESSION_ID",
        "WORKIT_HOST",
        "PI_CODING_AGENT",
        "CURSOR_AGENT",
      ].includes(name)
    )
      delete env[name];
  return {
    ...env,
    WORKIT_SESSION_ID: "author-1",
    ...(host === "opencode"
      ? { OPENCODE: "1", OPENCODE_SESSION_ID: SESSION, WORKIT_HOST: "opencode" }
      : { CLAUDECODE: "1" }),
    ...extra,
  } as Record<string, string>;
};

const run = async (argv: string[], cwd: string, env: Record<string, string>) => {
  let stdout = "";
  const io: Partial<Io> = {
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await main(argv, io);
  return { code, json: () => JSON.parse(stdout) };
};

/** A docs-only PR (lane none: no verdict needed) with green CI, in a workspace that grants no merge. */
const setup = () => {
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
  const passing = () => {
    const doc = JSON.parse(fixture("github/pr-passing.json"));
    doc.data.repository.pullRequest.updatedAt = "2020-01-01T00:00:00Z";
    return JSON.stringify(doc);
  };
  const routes: Record<string, Reply> = {
    "GET user": fixture("github/user.json"),
    "GET repos/o/r": fixture("github/repo.json"),
    "GET repos/o/r/branches/main": fixture("github/branch-main.json"),
    "GET repos/o/r/rules/branches/main": fixture("github/rules-main.json"),
    "CLI auth token --hostname github.com --user octo": "gho_token_for_octo_0000000000000000",
    "graphql find": fixture("github/find-pr.json"),
    "graphql status": () => (merged ? fixture("github/pr-merged.json") : passing()),
    "PUT repos/o/r/pulls/12/merge": () => {
      merged = true;
      return JSON.stringify({ sha: "{{BASE}}", merged: true, message: "merged" });
    },
  };
  const runner = replayRunner(routes, repo.subs);
  Object.assign(forgeDeps, { runner, sleep: async () => {}, now: () => 0 });
  const workspaces = path.join(configHome.configDir, "workspaces.json");
  writeFileSync(
    workspaces,
    JSON.stringify({
      workspaces: [
        {
          name: "brasil",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
          autonomy: { push: true, pr: true, merge: false },
        },
      ],
    }),
  );
  return { repo, runner, workspaces };
};

const merges = (calls: readonly Call[]) =>
  calls.filter((call) => call.method === "PUT" && call.endpoint.endsWith("/merge"));

const MERGE = ["pr", "merge", "--keep-branch"];
const COMMAND = "workit pr merge --keep-branch";

/** OpenCode's execute.before, then permission.evaluate, on one shell call. */
const ask = (cwd: string, command: string, asks: ApprovalAsks) => {
  prepareShellApproval(cwd, { sessionID: SESSION, id: "call-1", input: { command } }, asks);
  const event = {
    sessionID: SESSION,
    action: "shell",
    resources: [command],
    effect: "allow",
    message: undefined as string | undefined,
  };
  evaluateShellPermission(cwd, event, new Map(), asks);
  return event;
};

test("Given merge not granted and a mergeable PR, When the agent runs workit pr merge on OpenCode, Then OpenCode asks, and the yes merges that one PR and leaves workspaces.json unchanged", async () => {
  const { repo, runner, workspaces } = setup();
  const before = readFileSync(workspaces, "utf8");
  const asks: ApprovalAsks = new Map();
  const event = ask(repo.cwd, COMMAND, asks);
  expect(event.effect).toBe("ask");
  expect(event.message).toContain('Workspace "brasil" does not grant merge');
  expect(event.message).toContain(COMMAND);

  // Yes: OpenCode creates the shell and the plugin puts the ticket in its env.
  const create = { command: COMMAND, env: {} as Record<string, string | undefined> };
  applyApprovalTicket(asks, SESSION, create);
  const ticket = create.env[INLINE_TICKET_ENV];
  expect(ticket).toBeDefined();
  const merged = await run(
    [...MERGE, "--json"],
    repo.cwd,
    shell("opencode", { [INLINE_TICKET_ENV]: ticket! }),
  );
  expect(merged.code).toBe(0);
  expect(merges(runner.calls)).toHaveLength(1);
  expect(readFileSync(workspaces, "utf8")).toBe(before);
  const ledger = readLedger(repo.cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  expect(ledger.value.rows.find((row) => row.type === "approval.consumed")).toMatchObject({
    kind: "merge-grant",
    host: "opencode",
  });

  // The yes covered one call: the same ticket merges nothing more.
  const again = await run(
    [...MERGE, "--json"],
    repo.cwd,
    shell("opencode", { [INLINE_TICKET_ENV]: ticket! }),
  );
  expect(again.code).not.toBe(0);
});

test("Given a bare PR number OpenCode's prompt did not name, When the user said yes, Then nothing merges and the retry spells --pr, whose yes merges it (#1173)", async () => {
  const { repo, runner } = setup();
  const approve = (words: string[]) => {
    const command = `workit ${words.join(" ")}`;
    const asks: ApprovalAsks = new Map();
    ask(repo.cwd, command, asks);
    const create = { command, env: {} as Record<string, string | undefined> };
    applyApprovalTicket(asks, SESSION, create);
    return run(
      [...words, "--json"],
      repo.cwd,
      shell("opencode", { [INLINE_TICKET_ENV]: create.env[INLINE_TICKET_ENV]! }),
    );
  };
  const bare = await approve(["pr", "merge", "12", "--keep-branch"]);
  expect(bare.code).toBe(3);
  expect(bare.json().error).toContain("the host's prompt did not name PR 12");
  expect(bare.json().unblock).toEndWith("workit pr merge --pr 12 --keep-branch");
  expect(merges(runner.calls)).toEqual([]);

  expect((await approve(["pr", "merge", "--pr", "12", "--keep-branch"])).code).toBe(0);
  expect(merges(runner.calls)).toHaveLength(1);
});

test("Given merge not granted on OpenCode, When the call runs without the prompt's yes (the user said no, or it was not plain), Then nothing merges and the refusal names the plain call OpenCode asks on, not a terminal step", async () => {
  const { repo, runner, workspaces } = setup();
  const before = readFileSync(workspaces, "utf8");
  const refused = await run([...MERGE, "--json"], repo.cwd, shell("opencode"));
  expect(refused.code).toBe(3);
  const out = refused.json();
  expect(out.error).toContain("grant_required");
  expect(out.unblock).toContain(`so OpenCode asks the user to allow this one merge: ${COMMAND}`);
  expect(out.unblock).not.toContain("grant set");
  expect(out.unblock).not.toContain("terminal");
  expect(merges(runner.calls)).toEqual([]);
  expect(readFileSync(workspaces, "utf8")).toBe(before);
});

test("Given merge not granted on Claude Code, When pr merge runs, even with a merge-grant ticket another host recorded, Then the grant's own refusal stands", async () => {
  const { repo, runner } = setup();
  const plain = await run([...MERGE, "--json"], repo.cwd, shell("claude_code"));
  expect(plain.code).toBe(3);
  expect(plain.json().unblock).toContain("workit grant set brasil merge=verified");
  const grantAsk = mergeGrantAsk(MERGE.slice(2), repo.cwd, "brasil")!;
  const { ticket } = recordInlineAsk({
    kind: grantAsk.kind,
    argvHash: grantAsk.argvHash,
    contentHash: grantAsk.contentHash,
    host: "claude_code",
    session: null,
    agent: null,
    toolUseId: null,
  });
  const forged = await run(
    [...MERGE, "--json"],
    repo.cwd,
    shell("opencode", { [INLINE_TICKET_ENV]: ticket }),
  );
  expect(forged.code).toBe(3);
  expect(forged.json().error).toContain("approval_not_bound");
  expect(merges(runner.calls)).toEqual([]);
});

test("Given an OpenCode agent shell, When it runs workit grant set, Then it is still refused and workspaces.json is unchanged", async () => {
  const { repo, workspaces } = setup();
  const before = readFileSync(workspaces, "utf8");
  const refused = await run(
    ["grant", "set", "brasil", "merge=verified", "--json"],
    repo.cwd,
    shell("opencode"),
  );
  expect(refused.code).not.toBe(0);
  expect(readFileSync(workspaces, "utf8")).toBe(before);
});
