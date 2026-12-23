import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { removalCommand } from "@/packages/workit-cli/src/install/migrate";
import { main, parseGlobals } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { fixFor } from "@/packages/workit-cli/src/upgrade/shared";
import { ledgerDeps } from "@/packages/workit-cli/src/verbs/ledger";
import { runRelease } from "@/packages/workit-cli/src/verbs/release";
import { grantHint } from "@/packages/workit-core/src/autonomy";
import {
  personSteps,
  personStepsIn,
  posixLine,
} from "@/packages/workit-core/src/core/person-command";
import { invariantBootstrap } from "@/packages/workit-core/src/core/methods";
import { executeReleasePush } from "@/packages/workit-core/src/git/ops";
import { releaseNotesDecision } from "@/packages/workit-core/src/git/release";
import { failedVerdictUnblock, readLedger } from "@/packages/workit-core/src/ledger";
import { installCommand } from "@/packages/workit-core/src/worktree-deps";
import { makeRemoteRepo, sshForgeRemote, type RemoteRepo } from "@/test/shared/helpers/git-remote";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// #1321: a command Workit prints for a person is pasted into a terminal that
// stands anywhere. Each is taken from the printed text and run from another
// directory in every shell installed, zsh reading it as typed (there a
// trailing `# note` is an argument). `workit` is a recorder on PATH: what the
// shell hands it is then run in-process, as the user, from that directory.

setDefaultTimeout(60_000);
const posix = process.platform !== "win32";

const FOLDER = "it's a repo";
const SHELLS = (["sh", "bash", "zsh"] as const).filter((name) => Bun.which(name));

let configHome: ConfigHome;
let elsewhere = "";
let bin = "";
let calls = "";
const interactive = ledgerDeps.interactive;
beforeAll(() => {
  configHome = useConfigHome("wk-person-config-");
  elsewhere = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-person-elsewhere-")));
  bin = path.join(elsewhere, "bin");
  calls = path.join(elsewhere, "calls");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "workit"),
    `#!/bin/sh\n{ for word; do printf '%s\\0' "$word"; done; printf '\\n\\0'; } >> '${calls}'\n`,
  );
  chmodSync(path.join(bin, "workit"), 0o755);
});
afterAll(() => {
  configHome.restore();
  rmSync(elsewhere, { recursive: true, force: true });
});

const repos: RemoteRepo[] = [];
afterEach(() => {
  ledgerDeps.interactive = interactive;
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

/** `command` pasted into `shell` in another directory: its exit code and output. */
const paste = (shell: (typeof SHELLS)[number], command: string) => {
  const options = {
    cwd: elsewhere,
    encoding: "utf8" as const,
    timeout: 30_000,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
  };
  const ran =
    shell === "zsh"
      ? spawnSync("zsh", ["-f", "-i"], { ...options, input: `${command}\nexit $?\n` })
      : spawnSync(shell, ["-c", command], options);
  return { code: ran.status, out: `${ran.stdout}${ran.stderr}` };
};

/** The argv of each `workit` call the pasted command makes. */
const workitCalls = (shell: (typeof SHELLS)[number], command: string): string[][] => {
  rmSync(calls, { force: true });
  const ran = paste(shell, command);
  expect(ran.code, `${shell}: ${command}\n${ran.out}`).toBe(0);
  const made: string[][] = [[]];
  for (const word of readFileSync(calls, "utf8").split("\0").slice(0, -1))
    if (word === "\n") made.push([]);
    else made.at(-1)!.push(word);
  return made.slice(0, -1);
};

/** What `text` prints after `marker`: the command, up to its end or a closing backtick. */
const after = (text: string, marker: string): string => {
  const at = text.lastIndexOf(marker);
  expect(at, `no "${marker}" in: ${text}`).toBeGreaterThanOrEqual(0);
  return text.slice(at + marker.length).split("`")[0];
};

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
    const made = workitCalls(shell, command);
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
      const command = after(refused.json().unblock, "in their own terminal: ");
      const ran = paste(shell, command);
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
    expectCallAt(after(refused.json().unblock, "outside the agent host: "), repo, [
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
    expectCallAt(after(pushed.unblock ?? "", "ask the user to run: "), repo, [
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
      after(drafted.stdout, "elsewhere ask the user to run `"),
      after(refused.json().unblock, "outside the agent host: "),
      after(decision.unblock, "outside the agent host: "),
    ];
    for (const command of printed)
      expectCallAt(command, repo, ["release", "notes", "approve", "1.0.0"]);

    const parsed = parseGlobals(workitCalls("sh", printed[0])[0]);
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
      after(read.stdout, "in their own terminal: ").split("\n")[0],
      after(failedVerdictUnblock(id, repo.cwd), "in their own terminal: "),
      `workit${after(refused.json().unblock, "an agent shell): workit")}`,
    ];
    for (const command of printed) expectCallAt(command, repo, words);

    ledgerDeps.interactive = () => true;
    const voided = await run(workitCalls("sh", printed[0])[0], elsewhere, userEnv());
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
      const command = after(refused.json().unblock, "remove it yourself: ");
      const ran = paste(shell, command);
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
      [after(remotes.json().unblock, marker), ["workspace", "set", name, ...specs]],
      [after(merge.json().unblock, marker), ["grant", "set", name, "merge=true"]],
      [after(seal.json().unblock, marker), ["workspace", "seal"]],
      [
        after(grantHint(name, "merge"), "in their own terminal: "),
        ["grant", "set", name, "merge=verified"],
      ],
      [
        after(shown.stdout, "the user runs in their own terminal: ").split("\n")[0],
        ["workspace", "set", name, `remotes=${repo.bare}`],
      ],
    ];
    for (const [command, words] of cases)
      for (const shell of SHELLS)
        expect(workitCalls(shell, command), `${shell}: ${command}`).toEqual([words]);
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
        expect(workitCalls(shell, refused.json().unblock)).toEqual([words]);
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
      const ran = paste(shell, command);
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
      expect(workitCalls(shell, command)).toEqual([["install", "--cwd", dir]]);
  },
);

test("Given a step that fails, When several are pasted, Then none after it runs", () => {
  const command = personStepsIn(elsewhere, ["false", "workit ran"], "linux");
  for (const shell of posix ? SHELLS : []) {
    rmSync(calls, { force: true });
    expect(paste(shell, command).code, shell).not.toBe(0);
    expect(existsSync(calls), shell).toBe(false);
  }
});

test("Given Windows, Then no command for a person joins steps with && unless it names the shell that reads it", () => {
  expect(personSteps(["one"], "win32")).toBe("one");
  expect(personSteps(["one", "two", "three"], "win32")).toBe(
    "in PowerShell: one; if ($?) { two; if ($?) { three } }",
  );
  expect(personStepsIn(elsewhere, ["git status"], "win32")).toMatch(
    /^in PowerShell: cd '.+'; if \(\$\?\) \{ git status \}$/u,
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
