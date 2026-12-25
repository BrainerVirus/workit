import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { removalCommand } from "@/packages/workit-cli/src/install/migrate";
import { main, parseGlobals } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { planPath } from "@/packages/workit-cli/src/install/path-plan";
import { fixFor } from "@/packages/workit-cli/src/upgrade/shared";
import { ledgerDeps } from "@/packages/workit-cli/src/verbs/ledger";
import { runRelease } from "@/packages/workit-cli/src/verbs/release";
import { grantHint } from "@/packages/workit-core/src/autonomy";
import {
  personLine,
  personSteps,
  shellQuote,
  workitAt,
  personStepsIn,
  posixLine,
} from "@/packages/workit-core/src/core/person-command";
import { invariantBootstrap } from "@/packages/workit-core/src/core/methods";
import { executeReleasePush } from "@/packages/workit-core/src/git/ops";
import { releaseNotesDecision } from "@/packages/workit-core/src/git/release";
import { failedVerdictUnblock, readLedger } from "@/packages/workit-core/src/ledger";
import { installCommand } from "@/packages/workit-core/src/worktree-deps";
import { makeRemoteRepo, sshForgeRemote, type RemoteRepo } from "@/test/shared/helpers/git-remote";
import {
  printedAfter,
  FOLDER,
  pasteBoard,
  posix,
  SHELLS,
  type PasteBoard,
} from "@/test/shared/helpers/paste";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// #1321: a command Workit prints for a person is pasted into a terminal that
// stands anywhere. Each is taken from the printed text and run from another
// directory in every shell installed, zsh reading it as typed (there a
// trailing `# note` is an argument). `workit` is a recorder on PATH: what the
// shell hands it is then run in-process, as the user, from that directory.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
let board: PasteBoard;
let elsewhere = "";
const interactive = ledgerDeps.interactive;
beforeAll(() => {
  configHome = useConfigHome("wk-person-config-");
  board = pasteBoard();
  elsewhere = board.elsewhere;
});
afterAll(() => {
  configHome.restore();
  board.cleanup();
});

const repos: RemoteRepo[] = [];
afterEach(() => {
  ledgerDeps.interactive = interactive;
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const agentEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  CURSOR_AGENT: "1",
  WORKIT_SESSION_ID: "author-1",
});
const userEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(?:CODEX_|CLAUDECODE$|OPENCODE|CURSOR_AGENT$|PI_CODING_AGENT$|AI_AGENT$|AGENT$)/u.test(
          name,
        ),
    ),
  ),
  WORKIT_SESSION_ID: "user-1",
});

const run = async (argv: string[], cwd: string, env = agentEnv()) => {
  let stdout = "";
  const io: Partial<Io> = {
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await main(argv, io);
  return { code, stdout, json: () => JSON.parse(stdout) };
};

/** A repository in a folder with a space and an apostrophe; its workspace is `name`. */
const repoOn = (preset: "github-flow" | "gitflow", entry = {}, name = "w"): RemoteRepo => {
  const repo = makeRemoteRepo(["chore: base"], FOLDER);
  repos.push(repo);
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset } }),
  );
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name,
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github", account: "octo" },
          ...entry,
        },
      ],
    }),
  );
  return repo;
};

/** The one call `command` makes, checked in every shell to name `repo` and these words. */
const expectCallAt = (command: string, repo: RemoteRepo, words: string[]) => {
  for (const shell of SHELLS) {
    const made = board.workitCalls(shell, command);
    expect(made, shell).toHaveLength(1);
    const parsed = parseGlobals(made[0]);
    expect(parsed.cwd, `${shell}: ${command}`).toBe(path.resolve(repo.cwd));
    expect(parsed.rest, `${shell}: ${command}`).toEqual(words);
  }
};

test.skipIf(!posix)(
  "Given a first push only the user may make, When the printed command is pasted elsewhere, Then that repository's branch is pushed",
  async () => {
    for (const shell of SHELLS) {
      const repo = repoOn("github-flow");
      repo.git("push", "-q", "origin", "main:feature/x");
      repo.git("--git-dir", repo.bare, "update-ref", "-d", "refs/heads/main");
      const refused = await run(["git", "push", "--json"], repo.cwd);
      const command = printedAfter(refused.json().unblock, "in their own terminal: ");
      const ran = board.paste(shell, command);
      expect(ran.code, `${shell}: ${command}\n${ran.out}`).toBe(0);
      expect(repo.remoteTip("main"), shell).toBe(repo.git("rev-parse", "HEAD"));
    }
  },
);

test.skipIf(!posix)(
  "Given a published tag on the wrong commit, When a push or retag is refused, Then the retag command names the repository from anywhere",
  async () => {
    const repo = repoOn("github-flow", { autonomy: { release: true } });
    repo.git("tag", "-a", "1.2.0", "-m", "1.2.0");
    repo.git("push", "-q", "origin", "1.2.0");
    repo.write("fix.txt", "fix\n");
    repo.git("add", "-A");
    repo.git("commit", "-qm", "fix: right");
    repo.git("push", "-q", "origin", "main");
    const right = repo.git("rev-parse", "HEAD");
    const refused = await run(["release", "retag", "1.2.0", right, "--json"], repo.cwd);
    const words = ["release", "retag", "1.2.0"];
    expectCallAt(printedAfter(refused.json().unblock, "outside the agent host: "), repo, [
      ...words,
      right,
    ]);

    repo.git("tag", "-f", "-a", "1.2.0", "-m", "1.2.0");
    const ref = { kind: "tag", name: "1.2.0", ref: "refs/tags/1.2.0", sha: right };
    const plan = { remote: "origin", rawUrl: repo.bare, url: repo.bare, refs: [ref] };
    const pushed = executeReleasePush(repo.cwd, plan as never, {
      actor: { session: "author-1", host: null, source: "test" } as never,
      grant: "test",
    });
    if (pushed.ok) throw new Error("the moved tag was pushed");
    expectCallAt(printedAfter(pushed.unblock ?? "", "ask the user to run: "), repo, [
      ...words,
      right.slice(0, 12),
    ]);
  },
);

test.skipIf(!posix)(
  "Given release notes to approve, When each text that asks for it is pasted elsewhere, Then the user's yes lands on that repository's draft",
  async () => {
    const repo = repoOn("gitflow", { releaseNotes: "review" });
    repo.git("tag", "v0.9.0", "main");
    repo.git("switch", "-q", "-c", "develop");
    repo.git("push", "-q", "origin", "develop");
    sshForgeRemote(repo, "git@github.com:o/r.git");
    await run(["release", "start", "1.0.0"], repo.cwd);
    repo.write("CHANGELOG.md", "# Changelog\n\n## [1.0.0] - 2026-10-14\n\n### Fixed\n\n- a\n");
    repo.git("add", "-A");
    repo.git("commit", "-qm", "chore(release): 1.0.0");
    const drafted = await run(["release", "notes", "draft", "1.0.0"], repo.cwd);
    const refused = await run(["release", "notes", "approve", "1.0.0", "--json"], repo.cwd);
    const decision = releaseNotesDecision(repo.cwd, {
      version: "1.0.0",
      track: null,
      tag: "v1.0.0",
      tagPrefix: "v",
      production: "main",
    } as never);
    if (!("unblock" in decision)) throw new Error("the draft counts as approved");
    const printed = [
      printedAfter(drafted.stdout, "elsewhere ask the user to run `"),
      printedAfter(refused.json().unblock, "outside the agent host: "),
      printedAfter(decision.unblock, "outside the agent host: "),
    ];
    for (const command of printed)
      expectCallAt(command, repo, ["release", "notes", "approve", "1.0.0"]);

    const parsed = parseGlobals(board.workitCalls("sh", printed[0])[0]);
    const io: Io = {
      json: true,
      cwd: path.resolve(elsewhere, parsed.cwd ?? "."),
      env: userEnv(),
      stdout: () => {},
      stderr: () => {},
    };
    const code = await runRelease(parsed.rest.slice(1), io, {
      interactive: () => true,
      ask: async () => "1.0.0",
    });
    expect(code).toBe(0);
    const ledger = readLedger(repo.cwd);
    if (!ledger.ok) throw new Error(ledger.error);
    expect(ledger.value.rows.some((row) => row.type === "release.notes.approved")).toBe(true);
  },
);

test.skipIf(!posix)(
  "Given a stray failed verdict, When each text that names the void is pasted elsewhere, Then that repository's verdict is voided",
  async () => {
    const repo = repoOn("github-flow");
    repo.git("switch", "-q", "-c", "feature/x");
    repo.write("x.txt", "x\n");
    repo.git("add", "-A");
    repo.git("commit", "-qm", "feat: x");
    const recorded = await run(
      ["ledger", "verdict", "failed", "--kind", "live", "--how", "other repo", "--json"],
      repo.cwd,
      { ...userEnv(), WORKIT_SESSION_ID: "reviewer-1" },
    );
    const id = recorded.json().data.id as string;
    const read = await run(["ledger", "check", "--branch", "feature/x"], repo.cwd);
    const refused = await run(["ledger", "void", id, "--reason", "r", "--json"], repo.cwd);
    const words = ["ledger", "void", id, "--reason", "<why it is wrong on its face>"];
    const printed = [
      printedAfter(read.stdout, "in their own terminal: ").split("\n")[0],
      printedAfter(failedVerdictUnblock(id, repo.cwd), "in their own terminal: "),
      printedAfter(refused.json().unblock, "an agent shell): "),
    ];
    for (const command of printed) expectCallAt(command, repo, words);

    ledgerDeps.interactive = () => true;
    const voided = await run(board.workitCalls("sh", printed[0])[0], elsewhere, userEnv());
    expect(voided.code, voided.stdout).toBe(0);
    const ledger = readLedger(repo.cwd);
    if (!ledger.ok) throw new Error(ledger.error);
    expect(ledger.value.rows.at(-1)).toMatchObject({ type: "verdict.voided", target: id });
  },
);

test.skipIf(!posix)(
  "Given a worktree Workit refuses to remove, When the printed command is pasted elsewhere, Then it is gone and the list left is shown",
  async () => {
    const repo = repoOn("github-flow");
    const wt = path.join(repo.root, "wt's one");
    const file = path.join(repo.root, "plan.json");
    writeFileSync(
      file,
      JSON.stringify({
        name: "p",
        base: "main",
        slices: [
          {
            id: "a",
            title: "a",
            branch: "feature/a",
            scope: ["a.ts"],
            forbidden: ["no edits outside scope"],
            tier: "standard",
            reason: "parallel",
            worktree: wt,
            goal: "a",
            acceptance: ["a"],
            verify: ["true"],
          },
        ],
      }),
    );
    const planned = await run(["fanout", "plan", file, "--json"], repo.cwd);
    expect(planned.code, planned.stdout).toBe(0);
    for (const shell of SHELLS) {
      repo.git("worktree", "add", "-q", "--detach", wt, "main");
      const refused = await run(["fanout", "worktree", "release", "a", "--json"], repo.cwd);
      const command = printedAfter(refused.json().unblock, "remove it yourself: ");
      const ran = board.paste(shell, command);
      expect(ran.code, `${shell}: ${command}\n${ran.out}`).toBe(0);
      expect(existsSync(wt), shell).toBe(false);
      expect(ran.out).toContain(FOLDER);
    }
  },
);

test.skipIf(!posix)(
  "Given a workspace name and values a shell would split or expand, When a config command is pasted, Then workit gets them whole and no --cwd",
  async () => {
    const name = "ann's work";
    const repo = repoOn("github-flow", {}, name);
    const specs = ["remotes=github.com/acme/*", "externalRepos=acme/*"];
    const remotes = await run(["workspace", "set", name, ...specs, "--json"], repo.cwd);
    const merge = await run(["grant", "set", name, "merge=true", "--json"], repo.cwd);
    const seal = await run(["workspace", "seal", "--json"], repo.cwd);
    const shown = await run(["grant", "show"], repo.cwd);
    const marker = "an agent shell): ";
    const cases: [string, string[]][] = [
      [printedAfter(remotes.json().unblock, marker), ["workspace", "set", name, ...specs]],
      [printedAfter(merge.json().unblock, marker), ["grant", "set", name, "merge=true"]],
      [printedAfter(seal.json().unblock, marker), ["workspace", "seal"]],
      [
        printedAfter(grantHint(name, "merge"), "in their own terminal: "),
        ["grant", "set", name, "merge=verified"],
      ],
      [
        printedAfter(shown.stdout, "the user runs in their own terminal: ").split("\n")[0],
        ["workspace", "set", name, `remotes=${JSON.stringify([repo.bare])}`],
      ],
    ];
    for (const [command, words] of cases)
      for (const shell of SHELLS)
        expect(board.workitCalls(shell, command), `${shell}: ${command}`).toEqual([words]);
  },
);

test.skipIf(!posix)(
  "Given an install, an uninstall or an approval only the user makes, When its command is pasted, Then it is the short call that works anywhere",
  async () => {
    const repo = repoOn("github-flow");
    for (const verb of ["install", "uninstall"]) {
      const words = [verb, "--hosts=codex", "--yes"];
      const refused = await run([...words, "--json"], repo.cwd);
      for (const shell of SHELLS)
        expect(board.workitCalls(shell, refused.json().unblock)).toEqual([words]);
    }
  },
);

test.skipIf(!posix)(
  "Given a copy of workit to replace, When the printed command is pasted, Then it is backed up, the launcher takes its place and the backup is listed",
  () => {
    for (const shell of SHELLS) {
      const dir = path.join(elsewhere, `${shell}'s copies`);
      mkdirSync(dir);
      const old = path.join(dir, "workit");
      const launcher = path.join(dir, "launcher");
      writeFileSync(old, "old\n");
      writeFileSync(launcher, "new\n");
      const copy = { kind: "wrapper", path: old, realpath: old, version: "1.0.0" } as never;
      const backup = path.join(dir, "backup");
      const command = removalCommand(copy, 0, { backup, launcher, linked: old, platform: "linux" });
      const ran = board.paste(shell, command);
      expect(ran.code, `${shell}: ${command}\n${ran.out}`).toBe(0);
      expect(lstatSync(old).isSymbolicLink(), shell).toBe(true);
      expect(readFileSync(old, "utf8")).toBe("new\n");
      expect(ran.out).toMatch(/^workit$/mu);
    }
  },
);

test.skipIf(!posix)(
  "Given a dependency install to repeat by hand, When its command is pasted, Then the package manager gets the worktree's path whole",
  () => {
    const dir = path.join(elsewhere, FOLDER);
    const command = installCommand({ bin: "workit", args: ["install"] } as never, dir);
    for (const shell of SHELLS)
      expect(board.workitCalls(shell, command)).toEqual([["install", "--cwd", dir]]);
  },
);

test.skipIf(!posix)(
  "Given PATH runs another workit after an upgrade, When the printed fix is pasted, Then the owned launcher is the one that shell finds",
  () => {
    for (const shell of SHELLS) {
      const dir = path.join(elsewhere, `${shell}'s upgrade`);
      const owned = path.join(dir, "owned");
      const linked = path.join(dir, "local bin", "workit");
      mkdirSync(owned, { recursive: true });
      mkdirSync(path.dirname(linked));
      const launcher = path.join(owned, "workit");
      writeFileSync(launcher, "#!/bin/sh\n", { mode: 0o755 });
      const fixFrom = (seen: string) =>
        planPath({
          env: { HOME: dir, PATH: "/usr/bin:/bin" },
          loginDirs: null,
          launchers: { launcher, linked },
          runs: true,
          left: [],
          backup: path.join(dir, "backup"),
          seen,
        }).fix!;

      // A foreign file where the launcher's link belongs: backed up, then linked.
      writeFileSync(linked, "foreign\n", { mode: 0o755 });
      const replace = fixFrom(linked);
      const replaced = board.paste(shell, replace);
      expect(replaced.code, `${shell}: ${replace}\n${replaced.out}`).toBe(0);
      expect(realpathSync(linked)).toBe(realpathSync(launcher));
      expect(readFileSync(path.join(dir, "backup/cli-copies/launcher-place/workit"), "utf8")).toBe(
        "foreign\n",
      );
      expect(replaced.out).toContain(launcher);

      // Another workit earlier on PATH: the launcher's folder goes first.
      const first = board.paste(shell, fixFrom("/usr/local/bin/workit"));
      expect(first.code, first.out).toBe(0);
      expect(first.out).toContain(linked);
    }
  },
);

test.skipIf(!posix)(
  "Given a word that starts with =, When it is pasted, Then no shell expands it",
  () => {
    expect(shellQuote("=ls")).toBe("'=ls'");
    expect(shellQuote("a=b")).toBe("a=b");
    for (const shell of SHELLS)
      expect(board.workitCalls(shell, `workit ${shellQuote("=ls")}`), shell).toEqual([["=ls"]]);
  },
);

test("Given a step that fails, When several are pasted, Then none after it runs", () => {
  const command = personStepsIn(elsewhere, ["false", "touch ran"], "linux");
  for (const shell of posix ? SHELLS : []) {
    const marker = path.join(elsewhere, "ran");
    expect(board.paste(shell, command).code, shell).not.toBe(0);
    expect(existsSync(marker), shell).toBe(false);
  }
});

test("Given Windows, Then no command for a person joins steps with && unless it names the shell that reads it", () => {
  expect(personSteps(["one"], "win32")).toBe("one");
  expect(personSteps(["one", "two", "three"], "win32")).toBe(
    "in PowerShell: one; if ($?) { two; if ($?) { three } }",
  );
  expect(personStepsIn(elsewhere, ["git status"], "win32")).toMatch(
    /^in PowerShell: cd '?.+'?; if \(\$\?\) \{ git status \}$/u,
  );
  // An apostrophe has one spelling per shell: PowerShell's, and the line says so.
  expect(workitAt("/it's", "ledger void", ["v1", "--reason", "it's"], "win32")).toMatch(
    /^in PowerShell: workit ledger void --cwd '.*it''s' v1 --reason 'it''s'$/u,
  );
  expect(workitAt("/a b", "ledger void", ["v1"], "win32")).toMatch(
    /^workit ledger void --cwd '.*a b' v1$/u,
  );
  // Every value, not only a path: a name that closes a POSIX quote runs nothing in PowerShell.
  expect(personLine(["workit", "grant", "set", "a'; calc; '", "merge=true"], "win32")).toBe(
    "in PowerShell: workit grant set 'a''; calc; ''' merge=true",
  );
  expect(personLine(["workit", "install", "--hosts=codex,opencode"], "win32")).toBe(
    "workit install '--hosts=codex,opencode'",
  );
  // PowerShell 5 drops a double quote from an argument, so a JSON array names Git Bash.
  expect(personSteps([["workit", "set", "it's", '["a"]'], "b"], "win32")).toBe(
    `in Git Bash: workit set 'it'\\''s' '["a"]' && b`,
  );
  expect(posixLine("mv a b && ls b", "win32")).toBe("in Git Bash: mv a b && ls b");
  const copy = { kind: "wrapper", path: "a", realpath: "a", version: "1.0.0" } as never;
  const where = { backup: "b", launcher: "l", linked: "a", platform: "win32" as const };
  expect(removalCommand(copy, 0, where)).toStartWith("in Git Bash: ");
  if (!posix) expect(fixFor("claude-code")).not.toContain("&&");
});

test("Given the session contract, Then it says what a command for the user to paste looks like", () => {
  expect(invariantBootstrap()).toMatch(
    /For the user to paste: `cd '<abs path>' && …` \(workit: `--cwd`\), a block per\s+repo, no `#`, a read-only check last\./u,
  );
});
