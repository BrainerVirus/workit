import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { parseLandArgs } from "@/packages/workit-cli/src/verbs/pr-land";
import type { CliBin, CliRun, ForgeRunner } from "@/packages/workit-core/src/forge/exec";
import { prLandDeps } from "@/packages/workit-core/src/forge/pr-land";
import { success } from "@/packages/workit-core/src/forge/types";
import { pushPreflight } from "@/packages/workit-core/src/git/ops";
import { judgingTip } from "@/test/shared/helpers/judging-tip";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// #1438: `workit pr land <n…>` lands several verified PRs in order over a real
// bare remote and stateful fake GitHub forge (squash merges really update main).

setDefaultTimeout(90_000);

let configDir = "";
let configHome: ConfigHome;
const originalForgeDeps = { ...forgeDeps };
const originalLandDeps = { ...prLandDeps };

beforeAll(() => {
  configHome = useConfigHome("wk-pr-land-config-");
  configDir = configHome.configDir;
});
afterAll(() => configHome.restore());

const cleanups: Array<() => void> = [];
afterEach(() => {
  Object.assign(forgeDeps, originalForgeDeps);
  Object.assign(prLandDeps, originalLandDeps);
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configDir, name), { force: true });
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const runGit = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const tryGit = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });

const runCli = async (argv: string[], cwd: string, session = "lander-1") => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: session },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(judgingTip(io.cwd, argv), io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

type FakeCheck = {
  name: string;
  state: "passing" | "pending" | "failing";
  required: boolean;
};

type FakePr = {
  number: number;
  branch: string;
  base: string;
  state: "open" | "closed" | "merged";
  title: string;
  author: string;
  inMergeQueue?: boolean;
  checks?: FakeCheck[];
};

type LandHarness = {
  root: string;
  cwd: string;
  bare: string;
  prs: Map<number, FakePr>;
  statusCalls: Array<{ pr: number; at: number }>;
  mergedPrs: number[];
  ciMode: (sha: string, at: number) => "passing" | "pending" | "failing";
  tip: (branch: string) => string | null;
  git: (...args: string[]) => string;
  addPr: (
    number: number,
    branch: string,
    build: (dir: string) => void,
    opts?: { base?: string; author?: string; title?: string },
  ) => string;
  verdict: (branch: string, head?: string, result?: string, session?: string) => Promise<void>;
  clock: () => number;
  onSleep: (hook: (nowMs: number) => Promise<void> | void) => void;
};

function makeHarness(
  options: {
    autonomy?: Record<string, unknown>;
    baseFiles?: Record<string, string>;
  } = {},
): LandHarness {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-pr-land-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, "remote.git");
  const cwd = path.join(root, "work");
  const hooks = path.join(root, "hooks");
  mkdirSync(cwd);
  mkdirSync(hooks);

  runGit(root, "init", "-q", "--bare", "-b", "main", bare);
  runGit(cwd, "init", "-q", "-b", "main");
  runGit(cwd, "config", "user.name", "Test User");
  runGit(cwd, "config", "user.email", "test@example.invalid");
  runGit(cwd, "config", "commit.gpgsign", "false");
  runGit(cwd, "config", "core.hooksPath", hooks);
  runGit(cwd, "config", "core.autocrlf", "false");

  const initialFiles = {
    "README.md": "base\n",
    "shared.txt": "line-1\n",
    ...options.baseFiles,
  };
  for (const [file, text] of Object.entries(initialFiles)) {
    const dest = path.join(cwd, file);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, text);
  }
  runGit(cwd, "add", "-A");
  runGit(cwd, "commit", "-q", "-m", "chore: initial");
  runGit(cwd, "remote", "add", "origin", bare);
  runGit(cwd, "push", "-q", "-u", "origin", "main");
  runGit(cwd, "remote", "set-url", "--push", "origin", "https://github.com/o/r.git");

  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  writeFileSync(
    path.join(configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${root.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
          verification: "self",
          deleteBranch: false,
          autonomy: { push: true, pr: true, merge: "verified", ...options.autonomy },
        },
      ],
    }),
  );

  const prs = new Map<number, FakePr>();
  const statusCalls: Array<{ pr: number; at: number }> = [];
  const mergedPrs: number[] = [];
  const pollsBySha = new Map<string, number>();
  let nowMs = 0;
  let sleepHook: ((ms: number) => Promise<void> | void) | null = null;

  const tip = (branch: string): string | null => {
    const r = tryGit(bare, "rev-parse", "--verify", "-q", `refs/heads/${branch}`);
    return r.status === 0 ? r.stdout.trim() : null;
  };

  let ciMode: (sha: string, at: number) => "passing" | "pending" | "failing" = (sha) => {
    const seen = pollsBySha.get(sha) ?? 0;
    pollsBySha.set(sha, seen + 1);
    return seen === 0 ? "pending" : "passing";
  };

  const conflicts = (base: string, head: string): boolean =>
    tryGit(bare, "merge-tree", "--write-tree", base, head).status !== 0;

  const squash = (pr: FakePr): string => {
    const head = tip(pr.branch)!;
    const base = tip(pr.base)!;
    const tree = runGit(bare, "merge-tree", "--write-tree", base, head).split("\n")[0];
    const commit = runGit(
      bare,
      "-c",
      "user.name=forge",
      "-c",
      "user.email=forge@example.invalid",
      "commit-tree",
      tree,
      "-p",
      base,
      "-m",
      `${pr.title} (#${pr.number})`,
    );
    runGit(bare, "update-ref", `refs/heads/${pr.base}`, commit, base);
    pr.state = "merged";
    mergedPrs.push(pr.number);
    return commit;
  };

  const out = (value: unknown): CliRun => ({
    status: 0,
    stdout: JSON.stringify(value),
    stderr: "",
    timedOut: false,
    missing: false,
  });
  const err = (stderr: string): CliRun => ({
    status: 1,
    stdout: "",
    stderr,
    timedOut: false,
    missing: false,
  });

  const runner: ForgeRunner = (bin: CliBin, args: readonly string[]): CliRun => {
    if (args[0] === "auth" && args[1] === "token")
      return {
        status: 0,
        stdout: "gho_token_for_octo_0000000000000000\n",
        stderr: "",
        timedOut: false,
        missing: false,
      };
    if (args[0] !== "api") return err(`unexpected ${bin} ${args.join(" ")}`);
    let method = "GET";
    let endpoint = "";
    let query = "";
    const vars: Record<string, string> = {};
    for (let i = 1; i < args.length; i += 1) {
      const a = args[i];
      if (a === "-X") method = args[++i];
      else if (a === "-f" || a === "-F") {
        const pair = args[++i];
        const eq = pair.indexOf("=");
        const k = pair.slice(0, eq);
        const v = pair.slice(eq + 1);
        if (k === "query") query = v;
        else vars[k] = v;
      } else if (!endpoint) endpoint = a;
    }

    if (method === "GET" && endpoint === "user") return out({ login: "octo" });
    if (method === "GET" && endpoint === "repos/o/r")
      return out({ default_branch: "main", full_name: "o/r" });
    if (method === "GET" && /^repos\/o\/r\/branches\/[^/]+$/u.test(endpoint))
      return out({ name: endpoint.split("/").pop(), protected: true });
    if (method === "GET" && endpoint.startsWith("repos/o/r/rules/branches/")) return out([]);
    if (method === "POST" && /^repos\/o\/r\/statuses\/[0-9a-f]+$/u.test(endpoint)) return out({});

    const prMetaMatch = /^repos\/o\/r\/pulls\/(\d+)$/u.exec(endpoint);
    if (method === "GET" && prMetaMatch) {
      const pr = prs.get(Number(prMetaMatch[1]));
      if (!pr) return err("HTTP 404: Not Found");
      return out({
        number: pr.number,
        state: pr.state === "merged" ? "closed" : pr.state,
        merged: pr.state === "merged",
        title: pr.title,
        user: { login: pr.author },
        base: { ref: pr.base },
        head: { ref: pr.branch, repo: { full_name: "o/r" } },
      });
    }

    const mergeMatch = /^repos\/o\/r\/pulls\/(\d+)\/merge$/u.exec(endpoint);
    if (method === "PUT" && mergeMatch) {
      const pr = prs.get(Number(mergeMatch[1]));
      if (!pr || pr.state !== "open") return err("HTTP 405: not open");
      const head = tip(pr.branch);
      if (vars.sha && vars.sha !== head) return err("HTTP 409: head mismatch");
      const base = tip(pr.base)!;
      if (conflicts(base, head!)) return err("HTTP 405: Pull Request is not mergeable");
      const sha = squash(pr);
      return out({ merged: true, sha, message: "merged" });
    }

    if (endpoint === "graphql" && query.includes("object(expression:")) {
      return out({
        data: { repository: { object: { oid: tip("main") ?? "base", statusCheckRollup: null } } },
      });
    }

    if (endpoint === "graphql" && vars.number) {
      const num = Number(vars.number);
      const pr = prs.get(num);
      if (!pr) return err("Could not resolve to a PullRequest");
      statusCalls.push({ pr: num, at: nowMs });
      const head = tip(pr.branch)!;
      const baseTip = tip(pr.base);
      const ci = pr.state === "open" ? ciMode(head, nowMs) : "passing";
      const dirty = pr.state === "open" && baseTip !== null && conflicts(baseTip, head);
      const customChecks = pr.checks;
      const checkNodes = customChecks
        ? customChecks.map((check, index) => ({
            __typename: "CheckRun",
            name: check.name,
            status: check.state === "pending" ? "IN_PROGRESS" : "COMPLETED",
            conclusion:
              check.state === "pending" ? null : check.state === "passing" ? "SUCCESS" : "FAILURE",
            detailsUrl: null,
            databaseId: index + 1,
            checkSuite: null,
            isRequired: check.required,
          }))
        : [
            {
              __typename: "CheckRun",
              name: "test",
              status: ci === "pending" ? "IN_PROGRESS" : "COMPLETED",
              conclusion: ci === "pending" ? null : ci === "passing" ? "SUCCESS" : "FAILURE",
              detailsUrl: null,
              databaseId: 1,
              checkSuite: null,
              isRequired: false,
            },
          ];
      const anyFailing = customChecks
        ? customChecks.some((check) => check.state === "failing")
        : ci === "failing";
      const anyRequiredFailing = customChecks
        ? customChecks.some((check) => check.required && check.state === "failing")
        : ci === "failing";
      const anyPending = customChecks
        ? customChecks.some((check) => check.state === "pending")
        : ci === "pending";
      const rollupState = anyFailing ? "FAILURE" : anyPending ? "PENDING" : "SUCCESS";
      const mergeState = dirty
        ? "DIRTY"
        : anyRequiredFailing || anyPending
          ? "BLOCKED"
          : anyFailing
            ? "UNSTABLE"
            : "CLEAN";
      return out({
        data: {
          repository: {
            pullRequest: {
              number: pr.number,
              title: pr.title,
              url: `https://github.com/o/r/pull/${pr.number}`,
              state: pr.state.toUpperCase(),
              isDraft: false,
              isInMergeQueue: pr.inMergeQueue === true,
              mergeable: dirty ? "CONFLICTING" : "MERGEABLE",
              mergeStateStatus: mergeState,
              baseRefName: pr.base,
              baseRefOid: baseTip,
              baseRef: baseTip ? { target: { oid: baseTip } } : null,
              headRefName: pr.branch,
              headRefOid: head,
              reviewDecision: null,
              reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: head,
                      statusCheckRollup: {
                        state: rollupState,
                        contexts: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: checkNodes,
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      });
    }

    throw new Error(`unhandled ${bin} ${method} ${endpoint}`);
  };

  Object.assign(forgeDeps, {
    runner,
    now: () => nowMs,
    sleep: async (ms: number) => {
      nowMs += ms;
      if (sleepHook) await sleepHook(nowMs);
    },
  });
  prLandDeps.pushPlan = (dir, branch) => {
    const plan = pushPreflight(dir, { branch });
    return plan.ok ? success({ ...plan.data, remote: bare, rawUrl: bare, local: true }) : plan;
  };

  const addPr = (
    number: number,
    branch: string,
    build: (dir: string) => void,
    opts: { base?: string; author?: string; title?: string } = {},
  ): string => {
    const base = opts.base ?? "main";
    const tmp = path.join(root, `prep-${number}`);
    runGit(cwd, "worktree", "add", "-q", "-b", branch, tmp, `refs/remotes/origin/${base}`);
    try {
      build(tmp);
      runGit(tmp, "push", "-q", bare, `refs/heads/${branch}:refs/heads/${branch}`);
      const sha = runGit(tmp, "rev-parse", "HEAD");
      runGit(cwd, "update-ref", `refs/remotes/origin/${branch}`, sha);
      prs.set(number, {
        number,
        branch,
        base,
        state: "open",
        title: opts.title ?? `feat: pr ${number}`,
        author: opts.author ?? "octo",
      });
      return sha;
    } finally {
      runGit(cwd, "worktree", "remove", "--force", tmp);
      runGit(cwd, "branch", "-D", branch);
    }
  };

  const verdict = async (
    branch: string,
    head?: string,
    result = "verified",
    session = "verifier-1",
  ) => {
    const sha = head ?? tip(branch)!;
    // Ensure origin/<branch> points at sha so ledger verdict --branch resolves it.
    runGit(cwd, "fetch", "-q", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
    const recorded = await runCli(
      [
        "ledger",
        "verdict",
        result,
        "--branch",
        branch,
        "--head",
        sha,
        "--kind",
        "unit",
        "--how",
        "verified in test",
        "--json",
      ],
      cwd,
      session,
    );
    expect(recorded.code, recorded.stdout + recorded.stderr).toBe(0);
  };

  return {
    root,
    cwd,
    bare,
    prs,
    statusCalls,
    mergedPrs,
    get ciMode() {
      return ciMode;
    },
    set ciMode(fn) {
      ciMode = fn;
    },
    tip,
    git: (...args) => runGit(cwd, ...args),
    addPr,
    verdict,
    clock: () => nowMs,
    onSleep: (hook) => {
      sleepHook = hook;
    },
  };
}

// ---------------------------------------------------------------------------
// Acceptance criteria from #1438

test("Given three verified PRs where the second conflicts after the first lands, When workit pr land 11 12 13, Then the first and third merge, the second is skipped naming its conflicting file, the last line summarizes both, and the user checkout stays on main", async () => {
  const h = makeHarness();
  const h1 = h.addPr(11, "feature/one", (dir) => {
    writeFileSync(path.join(dir, "shared.txt"), "from-pr-11\n");
    writeFileSync(path.join(dir, "one.txt"), "one\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: one");
  });
  const h2 = h.addPr(12, "feature/two", (dir) => {
    writeFileSync(path.join(dir, "shared.txt"), "from-pr-12\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: two");
  });
  const h3 = h.addPr(13, "feature/three", (dir) => {
    writeFileSync(path.join(dir, "three.txt"), "three\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: three");
  });

  await h.verdict("feature/one", h1);
  await h.verdict("feature/two", h2);
  await h.verdict("feature/three", h3);

  const res = await runCli(["pr", "land", "11", "12", "13"], h.cwd);
  expect(res.code, res.stdout + res.stderr).toBe(0);

  // First and third merged; second skipped with its conflicting file.
  expect(h.mergedPrs, res.stdout + res.stderr).toEqual([11, 13]);
  expect(h.prs.get(11)?.state).toBe("merged");
  expect(h.prs.get(12)?.state).toBe("open");
  expect(h.prs.get(13)?.state).toBe("merged");

  // Last line names what landed, what was skipped, and the conflicting file.
  const lines = res.stdout.trimEnd().split("\n");
  expect(lines.at(-1)).toBe("landed: PR #11, PR #13; skipped: PR #12 (conflict: shared.txt)");

  // User's main checkout never switched branches.
  expect(h.git("branch", "--show-current")).toBe("main");
});

test("Given a PR whose verdict arrives ten minutes later, When workit pr land 11 --verdict-wait 30m, Then it waits via the local ledger (no forge polling during verdict wait) and lands without a second call", async () => {
  const h = makeHarness();
  const head = h.addPr(11, "feature/delayed", (dir) => {
    writeFileSync(path.join(dir, "delayed.txt"), "ok\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: delayed");
  });
  h.ciMode = () => "passing";

  let recorded = false;
  let callsBeforeWait = 0;
  h.onSleep(async (nowMs) => {
    if (callsBeforeWait === 0) callsBeforeWait = h.statusCalls.length;
    if (!recorded && nowMs >= 10 * 60_000) {
      recorded = true;
      await h.verdict("feature/delayed", head);
    }
  });

  const res = await runCli(
    ["pr", "land", "11", "--verdict-wait", "30m", "--interval", "1m", "--json"],
    h.cwd,
  );
  expect(res.code, res.stdout + res.stderr).toBe(0);
  const data = res.json().data;
  expect(data.landed, res.stdout + res.stderr).toHaveLength(1);
  expect(data.landed[0]).toMatchObject({
    pr: 11,
    branch: "feature/delayed",
    waitedForVerdictMs: 10 * 60_000,
  });
  expect(data.skipped).toEqual([]);
  expect(h.mergedPrs).toEqual([11]);
  // During the 10-minute verdict wait (10 intervals), the forge was NOT polled for each interval.
  expect(h.statusCalls.length - callsBeforeWait).toBeLessThanOrEqual(3);
});

test("Given a rebase that changes the head in a way pr merge does not carry, Then the old head's verdict is NOT accepted for the new head; once a verdict for the new head arrives, it lands", async () => {
  const baseChangelog =
    "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- base item\n\n## [1.0.0] - 2026-01-01\n\n### Added\n\n- init\n";
  const mainChangelog =
    "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- base item\n- main item\n\n## [1.0.0] - 2026-01-01\n\n### Added\n\n- init\n";
  const prChangelog =
    "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- base item\n- pr item\n\n## [1.0.0] - 2026-01-01\n\n### Added\n\n- init\n";

  // Marking CHANGELOG.md as a risk path ensures pr merge does not auto-carry across
  // a changelog merge driver rewrite (plain merge-tree conflicts, and lane-none does not apply).
  const h = makeHarness({
    baseFiles: {
      "CHANGELOG.md": baseChangelog,
      ".workit/risk-paths": "CHANGELOG.md\n",
    },
  });
  const oldHead = h.addPr(11, "feature/rebased-verdict", (dir) => {
    writeFileSync(path.join(dir, "CHANGELOG.md"), prChangelog);
    writeFileSync(path.join(dir, "feat.txt"), "feature\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: changelog entry");
  });
  // Record verdict ONLY for oldHead.
  await h.verdict("feature/rebased-verdict", oldHead);

  // Advance main so PR #11 is behind main and rebasing merges CHANGELOG.md, changing the head and diff.
  writeFileSync(path.join(h.cwd, "CHANGELOG.md"), mainChangelog);
  h.git("add", "-A");
  h.git("commit", "-q", "-m", "feat: main changelog entry");
  h.git("push", "-q", h.bare, "refs/heads/main:refs/heads/main");
  h.git("fetch", "-q", "origin", "main");

  // With --verdict-wait 0: rebase succeeds and pushes a new head, CI passes,
  // but the old head's verdict MUST NOT count for the new head!
  const first = await runCli(["pr", "land", "11", "--verdict-wait", "0s", "--json"], h.cwd);
  expect(first.code, first.stdout + first.stderr).toBe(0);
  const newHead = h.tip("feature/rebased-verdict")!;
  expect(newHead, first.stdout + first.stderr).not.toBe(oldHead);
  expect(first.json().data.landed).toEqual([]);
  expect(first.json().data.skipped).toEqual([
    expect.objectContaining({ pr: 11, reason: "needs_verdict" }),
  ]);
  expect(h.mergedPrs).toEqual([]);

  // Now record a verdict for the NEW head and run again -> lands!
  await h.verdict("feature/rebased-verdict", newHead);
  const second = await runCli(["pr", "land", "11", "--verdict-wait", "0s", "--json"], h.cwd);
  expect(second.code, second.stdout + second.stderr).toBe(0);
  expect(second.json().data.landed).toEqual([expect.objectContaining({ pr: 11, head: newHead })]);
  expect(h.mergedPrs).toEqual([11]);
});

test("Given --after dependencies, When a prerequisite PR is skipped, Then its direct and transitive dependents are skipped while independent PRs still land", async () => {
  const h = makeHarness();
  // PR #11 conflicts with main immediately.
  const h1 = h.addPr(11, "feature/base-conflict", (dir) => {
    writeFileSync(path.join(dir, "shared.txt"), "pr-11-change\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: conflict");
  });
  const h2 = h.addPr(12, "feature/dep-on-11", (dir) => {
    writeFileSync(path.join(dir, "dep12.txt"), "12\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: 12");
  });
  const h3 = h.addPr(13, "feature/dep-on-12", (dir) => {
    writeFileSync(path.join(dir, "dep13.txt"), "13\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: 13");
  });
  const h4 = h.addPr(14, "feature/independent", (dir) => {
    writeFileSync(path.join(dir, "ind14.txt"), "14\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: 14");
  });

  // Advance main to conflict with PR #11.
  writeFileSync(path.join(h.cwd, "shared.txt"), "main-change\n");
  h.git("add", "-A");
  h.git("commit", "-q", "-m", "feat: main shared");
  h.git("push", "-q", h.bare, "refs/heads/main:refs/heads/main");
  h.git("fetch", "-q", "origin", "main");

  await h.verdict("feature/base-conflict", h1);
  await h.verdict("feature/dep-on-11", h2);
  await h.verdict("feature/dep-on-12", h3);
  await h.verdict("feature/independent", h4);

  const res = await runCli(
    ["pr", "land", "11", "12", "--after", "11", "13", "14", "--after", "13:12", "--json"],
    h.cwd,
  );
  expect(res.code, res.stdout + res.stderr).toBe(0);
  const data = res.json().data;
  expect(data.landed.map((entry: { pr: number }) => entry.pr)).toEqual([14]);
  expect(data.skipped).toEqual([
    expect.objectContaining({ pr: 11, reason: "conflict", conflicts: ["shared.txt"] }),
    expect.objectContaining({ pr: 12, reason: "dependency_skipped", dependency: 11 }),
    expect.objectContaining({ pr: 13, reason: "dependency_skipped", dependency: 12 }),
  ]);
  expect(data.summary).toBe(
    "landed: PR #14; skipped: PR #11 (conflict: shared.txt), PR #12 (after PR #11), PR #13 (after PR #12)",
  );
});

test("Given a branch with an earlier resolved merge of main whose rebase conflicts, When workit pr land runs, Then it aborts the rebase, falls back to merging origin/main, pushes, waits for CI and verdict, and lands", async () => {
  const h = makeHarness({ baseFiles: { "notes.txt": "v1\n" } });

  // Create feature/merged from M1 modifying notes.txt.
  const tmp = path.join(h.root, "prep-merge-fallback");
  runGit(h.cwd, "worktree", "add", "-q", "-b", "feature/merged", tmp, "refs/remotes/origin/main");
  writeFileSync(path.join(tmp, "notes.txt"), "v1-feature\n");
  runGit(tmp, "add", "-A");
  runGit(tmp, "commit", "-q", "-m", "feat: feature edit to notes");

  // Advance main to M2 editing notes.txt differently.
  writeFileSync(path.join(h.cwd, "notes.txt"), "v2-main\n");
  h.git("add", "-A");
  h.git("commit", "-q", "-m", "feat: main edit to notes");
  h.git("push", "-q", h.bare, "refs/heads/main:refs/heads/main");
  h.git("fetch", "-q", "origin", "main");

  // Merge M2 into feature/merged and resolve notes.txt cleanly.
  const mergedAttempt = tryGit(tmp, "merge", "--no-ff", "origin/main");
  expect(mergedAttempt.status).not.toBe(0); // conflict expected
  writeFileSync(path.join(tmp, "notes.txt"), "v2-main-and-feature\n");
  runGit(tmp, "add", "notes.txt");
  runGit(tmp, "commit", "-q", "-m", "chore: merge origin/main into feature/merged");

  // Push feature/merged as PR #11 and clean up prep worktree.
  runGit(tmp, "push", "-q", h.bare, "refs/heads/feature/merged:refs/heads/feature/merged");
  const initialHead = runGit(tmp, "rev-parse", "HEAD");
  h.git("update-ref", "refs/remotes/origin/feature/merged", initialHead);
  runGit(h.cwd, "worktree", "remove", "--force", tmp);
  runGit(h.cwd, "branch", "-D", "feature/merged");
  h.prs.set(11, {
    number: 11,
    branch: "feature/merged",
    base: "main",
    state: "open",
    title: "feat: merged branch",
    author: "octo",
  });

  // Advance main to M3 on an unrelated file -> PR #11 is behind main; rebase conflicts on notes.txt,
  // while merging origin/main (M3) succeeds cleanly!
  writeFileSync(path.join(h.cwd, "other.txt"), "m3\n");
  h.git("add", "-A");
  h.git("commit", "-q", "-m", "feat: unrelated m3");
  h.git("push", "-q", h.bare, "refs/heads/main:refs/heads/main");
  h.git("fetch", "-q", "origin", "main");

  // Verdict arrives on the new merge head after push + CI pass.
  let verifiedNewHead = false;
  h.onSleep(async () => {
    const tip = h.tip("feature/merged");
    if (!verifiedNewHead && tip && tip !== initialHead) {
      verifiedNewHead = true;
      await h.verdict("feature/merged", tip);
    }
  });

  const res = await runCli(
    ["pr", "land", "11", "--verdict-wait", "10m", "--interval", "1m", "--json"],
    h.cwd,
  );
  expect(res.code, res.stdout + res.stderr).toBe(0);
  const data = res.json().data;
  expect(data.landed, res.stdout + res.stderr).toHaveLength(1);
  expect(data.landed[0]).toMatchObject({ pr: 11, branch: "feature/merged", updated: "merged" });
  expect(data.skipped).toEqual([]);
  expect(h.mergedPrs).toEqual([11]);
});

test("Given another ci wait is already running for the same head and ends while checks are still pending, When workit pr land runs, Then it joins the running wait and continues waiting up to --ci-timeout", async () => {
  const h = makeHarness();
  const head = h.addPr(11, "feature/join-ci", (dir) => {
    writeFileSync(path.join(dir, "join.txt"), "ok\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: join ci");
  });
  await h.verdict("feature/join-ci", head);

  // Another waiter runs for 2 minutes, then exits while CI is still pending; CI turns green at 4 minutes.
  const otherWaitEndsAt = 2 * 60_000;
  const ciPassesAt = 4 * 60_000;
  prLandDeps.liveCiWaiter = (_cwd, pr, waitHead, nowMs = 0) =>
    pr === 11 && waitHead === head && nowMs < otherWaitEndsAt
      ? {
          pr: 11,
          head,
          pid: 999999,
          start: null,
          host: "local",
          startedAt: 0,
          deadline: otherWaitEndsAt,
        }
      : null;
  h.ciMode = (_sha, at) => (at >= ciPassesAt ? "passing" : "pending");

  const res = await runCli(
    ["pr", "land", "11", "--ci-timeout", "10m", "--interval", "1m", "--json"],
    h.cwd,
  );
  expect(res.code, res.stdout + res.stderr).toBe(0);
  const data = res.json().data;
  expect(data.landed, res.stdout + res.stderr).toHaveLength(1);
  expect(data.landed[0]).toMatchObject({ pr: 11, joinedCiWait: true });

  // No CI poll occurred during (0, otherWaitEndsAt) while joining the active waiter.
  const pollsDuringJoin = h.statusCalls.filter((call) => call.at > 0 && call.at < otherWaitEndsAt);
  expect(pollsDuringJoin).toEqual([]);
  expect(h.clock()).toBeGreaterThanOrEqual(ciPassesAt);
});

test("Given no merge grant, When workit pr land runs, Then it refuses with grant_required (exit 3) without touching any PR", async () => {
  const h = makeHarness({ autonomy: { merge: false } });
  h.addPr(11, "feature/no-grant", (dir) => {
    writeFileSync(path.join(dir, "ng.txt"), "ng\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: no grant");
  });

  const res = await runCli(["pr", "land", "11", "--json"], h.cwd);
  expect(res.code).toBe(3);
  expect(res.json().error).toContain("grant_required");
  expect(h.mergedPrs).toEqual([]);
});

test("Given --dry-run, When workit pr land runs on a clean PR and a conflicting PR, Then nothing mutates and conflicts are reported", async () => {
  const h = makeHarness();
  const h1 = h.addPr(11, "feature/dry-ok", (dir) => {
    writeFileSync(path.join(dir, "dry.txt"), "ok\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: dry ok");
  });
  const h2 = h.addPr(12, "feature/dry-conflict", (dir) => {
    writeFileSync(path.join(dir, "shared.txt"), "dry-conflict\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: dry conflict");
  });
  writeFileSync(path.join(h.cwd, "shared.txt"), "main-dry\n");
  h.git("add", "-A");
  h.git("commit", "-q", "-m", "feat: main dry");
  h.git("push", "-q", h.bare, "refs/heads/main:refs/heads/main");
  h.git("fetch", "-q", "origin", "main");

  await h.verdict("feature/dry-ok", h1);
  await h.verdict("feature/dry-conflict", h2);

  const res = await runCli(["pr", "land", "11", "12", "--dry-run", "--json"], h.cwd);
  expect(res.code, res.stdout + res.stderr).toBe(0);
  expect(h.mergedPrs).toEqual([]);
  expect(res.json().data).toMatchObject({
    dryRun: true,
    wouldLand: [expect.objectContaining({ pr: 11, branch: "feature/dry-ok" })],
    skipped: [expect.objectContaining({ pr: 12, reason: "conflict", conflicts: ["shared.txt"] })],
    summary: "would land: PR #11; would skip: PR #12 (conflict: shared.txt)",
  });
});

test("parseLandArgs validates positional PR numbers, --after forms, duplicates and ordering contradictions", () => {
  expect(parseLandArgs(["10", "11", "--after", "10", "12"])).toMatchObject({
    items: [
      { pr: 10, after: [] },
      { pr: 11, after: [10] },
      { pr: 12, after: [] },
    ],
  });
  expect(parseLandArgs(["#10", "#11", "#12", "--after", "#12:#10,#11"])).toMatchObject({
    items: [
      { pr: 10, after: [] },
      { pr: 11, after: [] },
      { pr: 12, after: [10, 11] },
    ],
  });
  expect(parseLandArgs(["--after", "9", "10", "11"])).toMatchObject({
    items: [
      { pr: 10, after: [9] },
      { pr: 11, after: [9] },
    ],
  });
  expect(parseLandArgs(["10", "10"])).toBe("duplicate PR number: 10");
  expect(parseLandArgs(["10", "--after", "10"])).toBe(
    "PR #10 cannot depend on itself (--after 10)",
  );
  expect(parseLandArgs(["11", "10", "--after", "11:10"])).toBe(
    "PR #11 depends on PR #10, which appears later in the list; put 10 before 11",
  );
  expect(parseLandArgs([])).toBe("pass at least one PR number to land");
});

test("Given a PR with a failing optional check, When --allow-failing + --reason is passed, Then it lands with the waiver; naming a required check refuses without merging", async () => {
  const h = makeHarness();
  const h1 = h.addPr(11, "feature/optional-fail", (dir) => {
    writeFileSync(path.join(dir, "opt.txt"), "ok\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: optional check");
  });
  const h2 = h.addPr(12, "feature/required-fail", (dir) => {
    writeFileSync(path.join(dir, "req.txt"), "ok\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: required check");
  });
  // Without branch protection listing required checks, all checks gate unless waived;
  // setting isRequired: false marks flake-opt as optional and test as required on PR #12.
  h.prs.get(11)!.checks = [
    { name: "test", state: "passing", required: false },
    { name: "flake-opt", state: "failing", required: false },
  ];
  h.prs.get(12)!.checks = [
    { name: "test", state: "passing", required: true },
    { name: "required-lint", state: "failing", required: true },
  ];

  await h.verdict("feature/optional-fail", h1);
  await h.verdict("feature/required-fail", h2);

  const okRes = await runCli(
    [
      "pr",
      "land",
      "11",
      "--allow-failing",
      "flake-opt",
      "--reason",
      "known optional flake",
      "--json",
    ],
    h.cwd,
  );
  expect(okRes.code, okRes.stdout + okRes.stderr).toBe(0);
  expect(okRes.json().data.landed).toHaveLength(1);
  expect(okRes.json().data.landed[0]).toMatchObject({
    pr: 11,
    waived: [expect.objectContaining({ check: "flake-opt" })],
  });
  expect(h.mergedPrs).toEqual([11]);

  const refusedRes = await runCli(
    [
      "pr",
      "land",
      "12",
      "--allow-failing",
      "required-lint",
      "--reason",
      "try waiving required",
      "--json",
    ],
    h.cwd,
  );
  expect(refusedRes.code, refusedRes.stdout + refusedRes.stderr).toBe(0);
  expect(refusedRes.json().data.landed).toEqual([]);
  expect(refusedRes.json().data.skipped).toEqual([
    expect.objectContaining({ pr: 12, reason: "waiver_refused" }),
  ]);
  expect(h.mergedPrs).toEqual([11]);
});

test("Given a pre-existing failed verdict, When workit pr land runs with --verdict-wait 30m, Then it skips immediately with failed_verdict and zero sleeps; a failed verdict arriving mid-wait also stops early", async () => {
  const h = makeHarness();
  const h1 = h.addPr(11, "feature/already-failed", (dir) => {
    writeFileSync(path.join(dir, "f1.txt"), "bad\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: already failed");
  });
  const h2 = h.addPr(12, "feature/fails-mid-wait", (dir) => {
    writeFileSync(path.join(dir, "f2.txt"), "bad2\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: fails mid wait");
  });
  h.ciMode = () => "passing";
  await h.verdict("feature/already-failed", h1, "failed");

  const immediate = await runCli(
    ["pr", "land", "11", "--verdict-wait", "30m", "--interval", "1m", "--json"],
    h.cwd,
  );
  expect(immediate.code, immediate.stdout + immediate.stderr).toBe(0);
  expect(immediate.json().data.skipped).toEqual([
    expect.objectContaining({ pr: 11, reason: "failed_verdict" }),
  ]);
  expect(h.clock()).toBe(0);

  let failedMidWait = false;
  h.onSleep(async (nowMs) => {
    if (!failedMidWait && nowMs >= 2 * 60_000) {
      failedMidWait = true;
      await h.verdict("feature/fails-mid-wait", h2, "failed");
    }
  });
  const midWait = await runCli(
    ["pr", "land", "12", "--verdict-wait", "30m", "--interval", "1m", "--json"],
    h.cwd,
  );
  expect(midWait.code, midWait.stdout + midWait.stderr).toBe(0);
  expect(midWait.json().data.skipped).toEqual([
    expect.objectContaining({ pr: 12, reason: "failed_verdict" }),
  ]);
  expect(h.clock()).toBe(2 * 60_000);
  expect(h.mergedPrs).toEqual([]);
});

test("Given a PR already in a merge queue, When workit pr land runs, Then it skips with in_merge_queue without rebasing or force-pushing", async () => {
  const h = makeHarness();
  const oldHead = h.addPr(11, "feature/queued", (dir) => {
    writeFileSync(path.join(dir, "q.txt"), "queued\n");
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "-m", "feat: queued");
  });
  h.prs.get(11)!.inMergeQueue = true;

  // Advance main so PR #11 would be behind main if not guarded.
  writeFileSync(path.join(h.cwd, "main-extra.txt"), "x\n");
  h.git("add", "-A");
  h.git("commit", "-q", "-m", "feat: main extra");
  h.git("push", "-q", h.bare, "refs/heads/main:refs/heads/main");
  h.git("fetch", "-q", "origin", "main");

  const res = await runCli(["pr", "land", "11", "--json"], h.cwd);
  expect(res.code, res.stdout + res.stderr).toBe(0);
  expect(res.json().data.skipped).toEqual([
    expect.objectContaining({ pr: 11, reason: "in_merge_queue" }),
  ]);
  expect(h.tip("feature/queued")).toBe(oldHead);
});

test("Given an existing clean worktree behind the remote PR head that hits a rebase conflict, When workit pr land runs, Then the worktree is restored back to its previousLocalTip", async () => {
  const h = makeHarness();
  const branch = "feature/owner-restore";
  const ownerDir = path.join(h.root, "owner-wt");
  runGit(h.cwd, "worktree", "add", "-q", "-b", branch, ownerDir, "refs/remotes/origin/main");

  // Commit 1 is where ownerDir stays (previousLocalTip).
  writeFileSync(path.join(ownerDir, "shared.txt"), "branch-c1\n");
  runGit(ownerDir, "add", "-A");
  runGit(ownerDir, "commit", "-q", "-m", "feat: c1");
  const previousLocalTip = runGit(ownerDir, "rev-parse", "HEAD");

  // Commit 2 is pushed to the bare remote as the PR head, then ownerDir resets back to c1.
  writeFileSync(path.join(ownerDir, "extra.txt"), "branch-c2\n");
  runGit(ownerDir, "add", "-A");
  runGit(ownerDir, "commit", "-q", "-m", "feat: c2");
  runGit(ownerDir, "push", "-q", h.bare, `refs/heads/${branch}:refs/heads/${branch}`);
  const prHead = runGit(ownerDir, "rev-parse", "HEAD");
  h.git("update-ref", `refs/remotes/origin/${branch}`, prHead);
  runGit(ownerDir, "reset", "--quiet", "--hard", previousLocalTip);
  h.prs.set(11, {
    number: 11,
    branch,
    base: "main",
    state: "open",
    title: "feat: owner restore",
    author: "octo",
  });

  // Advance main modifying shared.txt so rebase conflicts.
  writeFileSync(path.join(h.cwd, "shared.txt"), "main-conflict\n");
  h.git("add", "-A");
  h.git("commit", "-q", "-m", "feat: main conflict");
  h.git("push", "-q", h.bare, "refs/heads/main:refs/heads/main");
  h.git("fetch", "-q", "origin", "main");

  const res = await runCli(["pr", "land", "11", "--json"], h.cwd);
  expect(res.code, res.stdout + res.stderr).toBe(0);
  expect(res.json().data.skipped).toEqual([
    expect.objectContaining({ pr: 11, reason: "conflict", conflicts: ["shared.txt"] }),
  ]);
  // Owner worktree must be cleanly restored back to previousLocalTip, not left at prHead.
  expect(runGit(ownerDir, "rev-parse", "HEAD")).toBe(previousLocalTip);
});

// 2026-12-31: with several `pr land` running, each merge made the CHANGELOG.md of the others conflict
// while they waited for their CI, and they were skipped.
const entries = (...lines: string[]) =>
  `# Changelog\n\n## [Unreleased]\n\n### Added\n\n${lines.map((line) => `- ${line}\n`).join("")}\n## [1.0.0] - 2026-01-01\n\n### Added\n\n- init\n`;

/** PR #12 waits for its CI in an idle worktree when another `pr land` merges #11; both change `file`. */
const landWhileAnotherLands = async (
  file: string,
  text: (pr: number) => string,
  ciOfOldHead: "passing" | "pending",
) => {
  const h = makeHarness({ baseFiles: { "CHANGELOG.md": entries("base") } });
  const open = (pr: number, branch: string) =>
    h.addPr(pr, branch, (dir) => {
      writeFileSync(path.join(dir, file), text(pr));
      writeFileSync(path.join(dir, `${pr}.txt`), `${pr}\n`);
      runGit(dir, "add", "-A");
      runGit(dir, "commit", "-q", "-m", `feat: ${pr}`);
    });
  const first = open(11, "feature/one");
  const old = open(12, "feature/two");
  await h.verdict("feature/one", first);
  await h.verdict("feature/two", old);
  const idle = path.join(h.root, "idle");
  h.git("worktree", "add", "-q", idle, "-b", "feature/two", old);

  let other: Awaited<ReturnType<typeof runCli>> | null = null;
  let started = false;
  h.ciMode = (sha) => (sha !== old ? "passing" : other ? ciOfOldHead : "pending");
  h.onSleep(async () => {
    if (started) return;
    started = true;
    other = await runCli(["pr", "land", "11", "--json"], h.cwd, "lander-2");
  });
  const res = await runCli(["pr", "land", "12", "--verdict-wait", "0s", "--json"], h.cwd);
  expect(h.mergedPrs[0], JSON.stringify(other)).toBe(11);
  return { h, idle, old, res, data: res.json().data };
};

test.each(["passing", "pending"] as const)(
  "Given two open PRs that both add to CHANGELOG.md, When the other one lands during the CI wait and the old head's CI is %s, Then pr land updates the branch in its idle worktree, the verdict carries over and it lands",
  async (ci) => {
    const { h, idle, old, res, data } = await landWhileAnotherLands(
      "CHANGELOG.md",
      (pr) => entries("base", `entry ${pr}`),
      ci,
    );
    expect(data.skipped, res.stdout).toEqual([]);
    expect(data.landed).toEqual([expect.objectContaining({ pr: 12, updated: "rebased" })]);
    const head = h.tip("feature/two");
    expect(head).not.toBe(old);
    expect(runGit(idle, "rev-parse", "HEAD")).toBe(head!);
    expect(runGit(h.bare, "show", "main:CHANGELOG.md")).toBe(
      entries("base", "entry 11", "entry 12").trim(),
    );
  },
);

test("Given two open PRs that change the same line of a source file, When the other one lands during the CI wait, Then pr land skips with the conflict and leaves branch and worktree as they were", async () => {
  const { h, idle, old, data } = await landWhileAnotherLands(
    "shared.txt",
    (pr) => `from ${pr}\n`,
    "passing",
  );
  expect(data.landed).toEqual([]);
  expect(data.skipped).toEqual([
    expect.objectContaining({ pr: 12, reason: "conflict", conflicts: ["shared.txt"] }),
  ]);
  expect(h.tip("feature/two")).toBe(old);
  expect(runGit(idle, "rev-parse", "HEAD")).toBe(old);
  expect(runGit(idle, "status", "--porcelain")).toBe("");
});
