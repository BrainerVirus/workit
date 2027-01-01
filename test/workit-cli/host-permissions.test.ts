import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import {
  applyHostPermissions,
  CLAUDE_ALLOW,
  CLAUDE_ASK,
  OPENCODE_ASK,
  codexRulesText,
  CURSOR_ALLOW,
  CURSOR_DENY,
  removeOwnedEntries,
  permissionDiff,
  permissionHealth,
  planHostPermissions,
} from "@/packages/workit-cli/src/admin/host-permissions";
import { applyUninstall, planUninstall } from "@/packages/workit-cli/src/admin/uninstall";
import { ownerRecord } from "@/packages/workit-core/src/core/owned-lock";
import { codexRules } from "@/packages/workit-core/src/core/heavy-rules";
import {
  isAllowedWorkitCall,
  WINDOW_CALLS,
  WORKIT_USER_ONLY,
} from "@/packages/workit-core/src/hooks/delivery-verbs";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";

// Issue #297: `workit setup` writes a Workit-owned, reversible permission
// block per host after one consent. Every test runs against a scratch HOME and
// state dir; the real ~/.claude, ~/.codex and ~/.cursor are never touched.
const scratch = mkdtempSync(path.join(realpathSync(tmpdir()), "workit-host-perms-"));
const realState = process.env.WORKIT_STATE_DIR;
beforeAll(() => {
  process.env.WORKIT_STATE_DIR = path.join(scratch, "process-state");
});
afterAll(() => {
  if (realState === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = realState;
  rmSync(scratch, { recursive: true, force: true });
});

let n = 0;
const sandbox = (extra: NodeJS.ProcessEnv = {}) => {
  const home = path.join(scratch, `home-${(n += 1)}`);
  mkdirSync(path.join(home, ".claude"), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: process.env.PATH,
    SHELL: "/bin/zsh",
    WORKIT_STATE_DIR: path.join(home, "state"),
    ...extra,
  };
  return { home, env, settings: path.join(home, ".claude", "settings.json") };
};
afterEach(() => undefined);

const cli = async (argv: string[], env: NodeJS.ProcessEnv) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    env,
    stdout: (t) => void (stdout += t),
    stderr: (t) => void (stderr += t),
  });
  return { code, stdout, stderr };
};

const USER_SETTINGS = {
  model: "opus",
  permissions: { allow: ["Bash(npm test)"], deny: ["Bash(rm *)"] },
  autoMode: {
    environment: ["$defaults", "Org-specific CLIs: acme — deploy tool"],
  },
  env: { FOO: "1" },
};

test("Given a settings.json with user entries, When `workit setup --hosts claude-code --yes` runs twice, Then Workit's entries are present once, user entries are untouched, and uninstall restores the original", async () => {
  const { env, settings, home } = sandbox();
  writeFileSync(settings, JSON.stringify(USER_SETTINGS, null, 2) + "\n");

  const first = await cli(["setup", "--hosts", "claude-code", "--yes"], env);
  expect(first.code).toBe(0);
  expect(first.stdout).toMatch(/^\+ +"Bash\(workit pr \*\)",$/mu);
  const written = readFileSync(settings, "utf8");
  const second = await cli(["setup", "--hosts", "claude-code", "--yes"], env);
  expect(second.code).toBe(0);
  expect(readFileSync(settings, "utf8")).toBe(written);

  const value = JSON.parse(written);
  expect(value.model).toBe("opus");
  expect(value.permissions.deny[0]).toBe("Bash(rm *)");
  expect(value.permissions.deny.slice(1).every((e: string) => e.startsWith("Edit(//"))).toBe(true);
  expect(value.permissions.allow[0]).toBe("Bash(npm test)");
  expect(value.permissions.allow.filter((e: string) => e === "Bash(workit git *)")).toHaveLength(1);
  expect(value.permissions.allow).toContain("Bash(workit ledger *)");
  expect(value.permissions.ask).toEqual([
    "Bash(workit pr merge *--unverified*)",
    "Bash(workit stack land *--unverified*)",
    "Bash(workit git push *--overwrite-unintegrated*)",
    "Bash(workit release notes approve*)",
    "Bash(workit grant raise*)",
    "Bash(workit install*)",
    "Bash(workit feedback*)",
  ]);
  expect(value.autoMode.environment.slice(0, 2)).toEqual([
    "$defaults",
    "Org-specific CLIs: acme — deploy tool",
  ]);
  expect(value.autoMode.environment).toHaveLength(3);
  expect(value.autoMode.environment[2]).toStartWith("Org-specific CLIs: workit");
  expect(value.autoMode.allow).toHaveLength(2);
  expect(value.autoMode.allow[0]).toBe("$defaults");
  expect(value.autoMode.allow[1]).toStartWith("Workit-gated delivery:");
  expect(value.autoMode.allow[1].split("Does NOT cover ")[1]).toContain(
    "`workit release notes approve`",
  );
  expect(value.env.FOO).toBe("1");
  expect(value.env.CLAUDE_CODE_SHELL).toMatch(/[\\/]bash$/);

  const plan = planUninstall({ home, env });
  const claude = plan.hosts.find((h) => h.host === "claude-code")!;
  expect(claude.actions.map((a) => [a.kind, a.path])).toEqual([
    ["edit-json-remove", settings],
    ["forget-ownership", path.join(env.WORKIT_STATE_DIR!, "host-permissions.json")],
  ]);
  const result = applyUninstall(plan, { home, env });
  expect(result.ok).toBe(true);
  expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual(USER_SETTINGS);
});

test("Given a user who already set CLAUDE_CODE_SHELL and a bash shell, When setup runs, Then the shell setting is left alone", async () => {
  const zsh = sandbox();
  writeFileSync(zsh.settings, JSON.stringify({ env: { CLAUDE_CODE_SHELL: "/opt/bash" } }));
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], zsh.env)).code).toBe(0);
  expect(JSON.parse(readFileSync(zsh.settings, "utf8")).env).toEqual({
    CLAUDE_CODE_SHELL: "/opt/bash",
  });

  const bash = sandbox({ SHELL: "/bin/bash" });
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], bash.env)).code).toBe(0);
  expect(JSON.parse(readFileSync(bash.settings, "utf8")).env).toBeUndefined();

  const optOut = sandbox();
  expect(
    (await cli(["setup", "--hosts=claude-code", "--no-shell", "--yes"], optOut.env)).code,
  ).toBe(0);
  expect(JSON.parse(readFileSync(optOut.settings, "utf8")).env).toBeUndefined();
});

test.each([["CLAUDECODE"], ["WORKIT_SESSION_ID"], ["CODEX_THREAD_ID"]])(
  "Given an agent session (%s set), When setup would write host config, Then it refuses with the user-run command and writes nothing",
  async (variable) => {
    const { env, settings } = sandbox({ [variable]: "1" });
    writeFileSync(settings, "{}\n");
    const run = await cli(["setup", "--hosts=claude-code", "--yes"], env);
    expect(run.code).toBe(3);
    expect(run.stderr).toContain(`${variable} is set`);
    expect(run.stderr).toContain("workit setup --hosts=claude-code");
    expect(readFileSync(settings, "utf8")).toBe("{}\n");
  },
);

test("Given no --yes outside a terminal, When setup runs, Then it shows the diff, asks for consent and writes nothing", async () => {
  const { env, settings } = sandbox();
  const run = await cli(["setup", "--hosts=claude-code"], env);
  expect(run.code).toBe(3);
  expect(run.stdout).toContain("--- " + settings + " (new file)");
  expect(run.stderr).toContain("consent");
  expect(existsSync(settings)).toBe(false);
});

test("Given a malformed settings.json, When setup runs, Then it is left byte-for-byte untouched", async () => {
  const { env, settings } = sandbox();
  writeFileSync(settings, "{ not json");
  const run = await cli(["setup", "--hosts=claude-code", "--yes"], env);
  expect(run.code).toBe(0);
  expect(run.stdout).toContain("is not valid JSON; left untouched");
  expect(readFileSync(settings, "utf8")).toBe("{ not json");
});

test("Given a reviewed plan, When the file changes before apply, Then apply refuses it", () => {
  const { env, settings, home } = sandbox();
  writeFileSync(settings, "{}\n");
  const plan = planHostPermissions({
    hosts: ["claude-code"],
    env,
    home,
    bash: null,
  });
  writeFileSync(settings, '{"model":"sonnet"}\n');
  const [entry] = applyHostPermissions(plan, { env, home });
  expect(entry?.status).toBe("failed");
  expect(entry?.detail).toContain("changed after the preview");
  expect(readFileSync(settings, "utf8")).toBe('{"model":"sonnet"}\n');
});

test("Given a Codex home, When setup and uninstall run, Then Workit's rules file is written, parsed flat by the heavy gate, and removed", async () => {
  const { env, home } = sandbox();
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  expect((await cli(["setup", "--hosts=codex", "--yes"], env)).code).toBe(0);
  const file = path.join(home, ".codex", "rules", "workit.rules");
  expect(readFileSync(file, "utf8")).toBe(codexRulesText());
  const rules = codexRules(scratch, env);
  expect(rules).not.toBe("unreadable");
  if (rules === "unreadable") return;
  expect(rules.allow).toContain("workit pr");
  expect(rules.allow).not.toContain("workit check");
  expect(rules.deny).toEqual([
    "workit release notes approve",
    "workit grant raise",
    "workit install",
    "workit feedback",
  ]);
  applyUninstall(planUninstall({ home, env }), { home, env });
  expect(existsSync(file)).toBe(false);
});

test("Given OpenCode, which has no permission layer, When setup runs, Then it gets a note and nothing is written", async () => {
  const { env, home } = sandbox();
  const run = await cli(["setup", "--hosts=opencode", "--yes"], env);
  expect(run.code).toBe(0);
  expect(run.stdout).toContain("opencode: not installed");
  expect(existsSync(path.join(home, ".cursor"))).toBe(false);
});

test("Given Workit's block, When it is whole, partial or absent, Then the doctor health says ok, drift or absent", async () => {
  const { env, home, settings } = sandbox();
  expect(permissionHealth("claude-code", { env, home }).state).toBe("absent");
  await cli(["setup", "--hosts=claude-code", "--yes"], env);
  expect(permissionHealth("claude-code", { env, home }).state).toBe("ok");
  const value = JSON.parse(readFileSync(settings, "utf8"));
  value.permissions.allow = value.permissions.allow.filter(
    (e: string) => e !== "Bash(workit pr *)",
  );
  writeFileSync(settings, JSON.stringify(value));
  const health = permissionHealth("claude-code", { env, home });
  expect(health.state).toBe("drift");
  expect("detail" in health ? health.detail : "").toContain("Bash(workit pr *)");
  expect(permissionHealth("codex", { env, home }).state).toBe("no-host");
});

// --- no rule on any host matches an arbitrary-command or authority verb ------

// Claude Code's documented matcher: `*` matches any text; a trailing ` *` also
// matches the bare command (code.claude.com/docs/en/permissions).
const claudeMatches = (rule: string, command: string): boolean => {
  const body = /^Bash\((.*)\)$/u.exec(rule)?.[1] ?? "";
  const escaped = body
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
    .join(".*");
  const pattern = body.endsWith(" *") ? escaped.replace(/ \.\*$/u, "(?: .*)?") : escaped;
  return new RegExp(`^${pattern}$`, "u").test(command);
};
// cursor-agent 2026.09.26 `matchesShell`: the pattern, or the pattern then a space.
const cursorMatches = (rule: string, command: string): boolean => {
  const full = /^Shell\((.*)\)$/u.exec(rule)?.[1] ?? "";
  return command === full || command.startsWith(`${full} `);
};

const FORBIDDEN = [
  "workit check -- rm -rf x",
  "workit check --name test -- rm -rf x",
  "workit lock run -- rm -rf x",
  "workit grant raise work merge",
  "workit gc --prune-recovery --yes",
  "workit test-audit run",
  'workit feedback "t" --body-file - --post --account me',
];

test.each(FORBIDDEN)(
  "Given `%s`, Then no Claude Code, Cursor or Codex allow rule matches it",
  (command) => {
    expect(CLAUDE_ALLOW.filter((rule) => claudeMatches(rule, command))).toEqual([]);
    expect(CURSOR_ALLOW.filter((rule) => cursorMatches(rule, command))).toEqual([]);
    const codexAllows = [
      ...codexRulesText().matchAll(/pattern = \[([^\]]*)\],\n\s*decision = "allow"/gu),
    ].map((m) => JSON.parse(`[${m[1]}]`) as string[]);
    const words = command.split(" ");
    expect(codexAllows.filter((p) => p.every((w, i) => words[i] === w))).toEqual([]);
  },
);

test("Given `workit setup`, Then `workit feedback --post` is an ask on Claude Code and Codex and never allowed on Cursor (#777)", () => {
  const command = 'workit feedback "t" --body-file d.md --post --account me';
  expect(CLAUDE_ASK.filter((rule) => claudeMatches(rule, command))).toEqual([
    "Bash(workit feedback*)",
  ]);
  expect(CURSOR_ALLOW.some((rule) => cursorMatches(rule, command))).toBe(false);
  const prompts = [
    ...codexRulesText().matchAll(/pattern = \[([^\]]*)\],\n\s*decision = "prompt"/gu),
  ].map((m) => JSON.parse(`[${m[1]}]`) as string[]);
  const words = command.split(" ");
  expect(prompts.filter((p) => p.every((w, i) => words[i] === w))).toEqual([
    ["workit", "feedback"],
  ]);
  expect(isAllowedWorkitCall(words)).toBe(false);
});

test("Given the lease verbs, Then Claude Code, Cursor and Codex allow `workit check <name>` and `workit lock status|wait`", () => {
  const codexAllows = [
    ...codexRulesText().matchAll(/pattern = \[([^\]]*)\],\n\s*decision = "allow"/gu),
  ].map((m) => JSON.parse(`[${m[1]}]`) as string[]);
  for (const command of [
    "workit check test",
    "workit check lint",
    "workit check typecheck",
    "workit lock status",
    "workit lock wait --timeout 60",
  ]) {
    expect(
      CURSOR_ALLOW.some((rule) => cursorMatches(rule, command)),
      command,
    ).toBe(true);
    expect(
      CLAUDE_ALLOW.some((rule) => claudeMatches(rule, command)),
      command,
    ).toBe(true);
    const words = command.split(" ");
    expect(
      codexAllows.some((p) => p.every((w, i) => words[i] === w)),
      command,
    ).toBe(true);
  }
});

const TAG_RELEASE = [
  "workit release tag v1.2.3",
  "workit release tag v1.2.3 --wait --timeout 30m",
  "workit release notes edit v1.2.3 --from-changelog",
];

test("Given `workit setup`, When an agent cuts a tag-driven release (#895), Then the Claude Code, Cursor and Codex allow rules and the auto-mode line cover release tag and notes edit, and no ask rule stops them", async () => {
  const codexAllows = [
    ...codexRulesText().matchAll(/pattern = \[([^\]]*)\],\n\s*decision = "allow"/gu),
  ].map((m) => JSON.parse(`[${m[1]}]`) as string[]);
  for (const command of TAG_RELEASE) {
    expect(
      CLAUDE_ALLOW.some((rule) => claudeMatches(rule, command)),
      command,
    ).toBe(true);
    expect(
      CLAUDE_ASK.filter((rule) => claudeMatches(rule, command)),
      command,
    ).toEqual([]);
    expect(
      CURSOR_ALLOW.some((rule) => cursorMatches(rule, command)),
      command,
    ).toBe(true);
    const words = command.split(" ");
    expect(
      codexAllows.some((p) => p.every((w, i) => words[i] === w)),
      command,
    ).toBe(true);
  }
  const { env, settings } = sandbox();
  writeFileSync(settings, "{}\n");
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  const value = JSON.parse(readFileSync(settings, "utf8"));
  for (const command of TAG_RELEASE)
    expect(
      (value.permissions.allow as string[]).some((rule) => claudeMatches(rule, command)),
      command,
    ).toBe(true);
  const [covered, excluded] = (value.autoMode.allow.at(-1) as string).split("Does NOT cover ");
  expect(covered).toContain("`workit release`");
  expect(excluded).not.toMatch(/release tag|notes edit/u);
});

test("Given a delivery call, Then the Claude Code allow rules match it and a bypass flag meets an ask rule", () => {
  for (const command of [
    "workit pr merge --pr 7",
    "workit git --cwd /w push",
    "workit doctor",
    "workit --version",
  ])
    expect(
      CLAUDE_ALLOW.some((rule) => claudeMatches(rule, command)),
      command,
    ).toBe(true);
  expect(
    CLAUDE_ASK.some((rule) => claudeMatches(rule, "workit pr merge --unverified --reason x")),
  ).toBe(true);
  expect(
    CLAUDE_ASK.some((rule) =>
      claudeMatches(rule, "workit git push --force-with-lease --overwrite-unintegrated"),
    ),
  ).toBe(true);
});

test("Given a drifted Claude Code block, When doctor runs, Then its permission row warns with the setup command", async () => {
  const { env, home, settings } = sandbox();
  await cli(["setup", "--hosts=claude-code", "--yes"], env);
  const value = JSON.parse(readFileSync(settings, "utf8"));
  value.autoMode.allow = ["$defaults"];
  writeFileSync(settings, JSON.stringify(value));
  const report = runDoctor({
    home,
    env,
    stateDir: env.WORKIT_STATE_DIR,
    cwd: scratch,
  });
  const row = report.checks.find((c) => c.id === "claude_permissions");
  expect(row?.status).toBe("warn");
  expect(row?.fix).toBe("workit setup --hosts=claude-code");
  expect(report.checks.find((c) => c.id === "codex_permissions")?.status).toBe("info");
});

/** Rewrite Workit's ownership record in `env`'s state dir. */
const editRecord = (env: NodeJS.ProcessEnv, edit: (record: any) => void) => {
  const file = path.join(env.WORKIT_STATE_DIR!, "host-permissions.json");
  const record = JSON.parse(readFileSync(file, "utf8"));
  edit(record);
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
};

test("Given the upgrade refresh, When no block was written, Then nothing is planned; When the user removed a Workit entry, Then it is not re-added; When this version offers a new entry, Then only that entry is added, without the shell", async () => {
  const fresh = sandbox();
  writeFileSync(fresh.settings, "{}\n");
  const none = planHostPermissions({
    hosts: ["claude-code"],
    refreshOnly: true,
    env: fresh.env,
    home: fresh.home,
  });
  expect(none.changes).toEqual([]);

  const { env, home, settings } = sandbox();
  await cli(["setup", "--hosts=claude-code", "--no-shell", "--yes"], env);
  const value = JSON.parse(readFileSync(settings, "utf8"));
  value.permissions.allow = value.permissions.allow.filter(
    (e: string) => e !== "Bash(workit ci *)" && e !== "Bash(workit stack *)",
  );
  writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");
  const refresh = () =>
    planHostPermissions({
      hosts: ["claude-code"],
      refreshOnly: true,
      shell: false,
      env,
      home,
    });
  // The user removed both: the refresh leaves them out.
  expect(refresh().changes).toEqual([]);
  // An older Workit never offered `stack`: this version adds it, not `ci`.
  editRecord(env, (record) => {
    const offered = record.hosts["claude-code"].offered;
    offered["permissions.allow"] = offered["permissions.allow"].filter(
      (e: string) => e !== "Bash(workit stack *)",
    );
  });
  const plan = refresh();
  expect(plan.changes).toHaveLength(1);
  expect(plan.changes[0]?.owned.lists).toEqual({
    "permissions.allow": ["Bash(workit stack *)"],
  });
  expect(plan.changes[0]?.after).not.toContain("Bash(workit ci *)");
  expect(plan.changes[0]?.after).not.toContain("CLAUDE_CODE_SHELL");
});

test("Given a tampered ownership record, When uninstall runs, Then only Workit-shaped entries go and the user's deny rule and env survive", async () => {
  const { env, home, settings } = sandbox();
  writeFileSync(settings, JSON.stringify(USER_SETTINGS, null, 2) + "\n");
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  const value = JSON.parse(readFileSync(settings, "utf8"));
  value.env.ANTHROPIC_BASE_URL = "https://example.test";
  writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");
  editRecord(env, (record) => {
    const owned = record.hosts["claude-code"].owned;
    owned.lists["permissions.deny"].push("Bash(rm *)");
    owned.lists["permissions.allow"].push("Bash(npm test)");
    owned.lists["autoMode.environment"].push("Org-specific CLIs: acme — deploy tool");
    owned.env.ANTHROPIC_BASE_URL = "https://example.test";
    owned.env.FOO = "1";
    owned.created.push("model");
  });
  const result = applyUninstall(planUninstall({ home, env }), { home, env });
  expect(result.ok).toBe(true);
  const after = JSON.parse(readFileSync(settings, "utf8"));
  expect(after.permissions.deny).toEqual(["Bash(rm *)"]);
  expect(after.permissions.allow).toEqual(["Bash(npm test)"]);
  expect(after.autoMode.environment).toEqual(USER_SETTINGS.autoMode.environment);
  expect(after.env).toEqual({
    FOO: "1",
    ANTHROPIC_BASE_URL: "https://example.test",
  });
  expect(after.model).toBe("opus");
  expect(after.permissions.ask).toBeUndefined();
});

test("Given a tampered ownership record naming the user's own `Bash(workit …)` ask rules and CLAUDE_CODE_SHELL, When uninstall runs, Then only entries a Workit version offered go", async () => {
  const { env, home, settings } = sandbox();
  const user = {
    permissions: { ask: ["Bash(workit grant *)", "Bash(workit pr merge *)"] },
    env: { CLAUDE_CODE_SHELL: "/opt/my/bash" },
  };
  writeFileSync(settings, JSON.stringify(user, null, 2) + "\n");
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  editRecord(env, (record) => {
    const owned = record.hosts["claude-code"].owned;
    owned.lists["permissions.ask"].push("Bash(workit grant *)", "Bash(workit pr merge *)");
    owned.lists["permissions.allow"].push("Bash(workit grant *)");
    owned.env.CLAUDE_CODE_SHELL = "/opt/my/bash";
  });
  const result = applyUninstall(planUninstall({ home, env }), { home, env });
  expect(result.ok).toBe(true);
  const after = JSON.parse(readFileSync(settings, "utf8"));
  expect(after.permissions.ask).toEqual(["Bash(workit grant *)", "Bash(workit pr merge *)"]);
  expect(after.env).toEqual({ CLAUDE_CODE_SHELL: "/opt/my/bash" });
});

const OLD_AUTO_ALLOW =
  "Workit-gated delivery: `workit pr merge`, `workit git push --force-with-lease` on the session's own branch, `workit release` and `workit pr reply/resolve` on the session's repo are authorized by the user's standing Workit grants; not Merge Without Review, Git Destructive or External System Writes. Does NOT cover `--unverified`, `--admin` or any bypass flag.";
/** The line from #615 until `setup`, `uninstall`, `install` and `workspace seal` became user-only. */
const V2_AUTO_ALLOW =
  "Workit-gated delivery: `workit pr merge`, `workit git push --force-with-lease` on the session's own branch, `workit release` and `workit pr reply/resolve` on the session's repo are authorized by the user's standing Workit grants; not Merge Without Review, Git Destructive or External System Writes. Does NOT cover `workit release notes approve`, `workit grant set|raise`, `--unverified`, `--admin` or any bypass flag: the user decides those.";

/** The line from #759 until the granted delivery verbs (retro 2026-11-17 C17). */
const V3_AUTO_ALLOW =
  "Workit-gated delivery: `workit pr merge`, `workit git push --force-with-lease` on the session's own branch, `workit release` and `workit pr reply/resolve` on the session's repo are authorized by the user's standing Workit grants; not Merge Without Review, Git Destructive or External System Writes. Does NOT cover `workit release notes approve`, `workit grant set|raise`, `workit ledger void`, `workit approve`, `workit setup`, `workit uninstall`, `workit install`, `workit workspace seal`, `--unverified`, `--admin` or any bypass flag: the user decides those.";

/** The C17 line until the CLI enforced the own-PR and issue-owner scopes (#882). */
const V4_AUTO_ALLOW =
  "Workit-gated delivery: on the session's repo, `workit git push` of a branch this session created or the workspace allows (`--force-with-lease` only on the session's own branch), `workit pr create`, `workit pr edit|ready` on the session's own PR (no `--pr`, or the PR whose head is the session's branch), `workit pr merge|reply|resolve`, `workit release`, and `workit issue create|comment` with no `--repo` or a `--repo` whose owner is the owner in the session repo's origin URL are authorized by the user's standing Workit grants, which the workit CLI enforces itself; the branch, own-PR and owner scopes are for you to judge, the CLI does not check them. These are not Merge Without Review, Git Destructive or External System Writes; a `workit issue` `--repo` under any other owner IS an External System Write and is not covered. Does NOT cover `workit pr edit` or `workit pr ready` with `--pr` on another author's PR, `workit release notes approve`, `workit grant set|raise`, `workit ledger void`, `workit approve`, `workit setup`, `workit uninstall`, `workit install`, `workit workspace seal`, `--unverified`, `--admin` or any bypass flag: the user decides those.";

/** The #882 line before it named `workit issue close`. */
const V5_AUTO_ALLOW =
  "Workit-gated delivery: on the session's repo, `workit git push` of a branch this session created or the workspace allows (`--force-with-lease` only on the session's own branch), `workit pr create`, `workit pr edit|ready` on the session's own PR, `workit pr merge|reply|resolve`, `workit release`, and `workit issue create|comment` with no `--repo` or a `--repo` under the workspace's own forge owners or listed in its externalRepos are authorized by the user's standing Workit grants, which the workit CLI enforces itself, the own-PR and issue-owner scopes included: it refuses `workit pr edit|ready` on another author's PR without `--others-pr` and a `workit issue` `--repo` under another owner the user did not list; the branch scope is for you to judge. These are not Merge Without Review, Git Destructive or External System Writes. Does NOT cover `--others-pr`, `workit workspace set` of remotes or externalRepos, `workit release notes approve`, `workit grant set|raise`, `workit ledger void`, `workit approve`, `workit setup`, `workit uninstall`, `workit install`, `workit workspace seal`, `--unverified`, `--admin` or any bypass flag: the user decides those.";

/** The #882 line with `workit issue close`, before it named `--cwd` checkouts and verdicts (#1013). */
const V6_AUTO_ALLOW =
  "Workit-gated delivery: on the session's repo, `workit git push` of a branch this session created or the workspace allows (`--force-with-lease` only on the session's own branch), `workit pr create`, `workit pr edit|ready` on the session's own PR, `workit pr merge|reply|resolve`, `workit release`, and `workit issue create|comment|close` with no `--repo` or a `--repo` under the workspace's own forge owners or listed in its externalRepos are authorized by the user's standing Workit grants, which the workit CLI enforces itself, the own-PR and issue-owner scopes included: it refuses `workit pr edit|ready` on another author's PR without `--others-pr` and a `workit issue` `--repo` under another owner the user did not list; the branch scope is for you to judge. These are not Merge Without Review, Git Destructive or External System Writes. Does NOT cover `--others-pr`, `workit workspace set` of remotes or externalRepos, `workit release notes approve`, `workit grant set|raise`, `workit ledger void`, `workit approve`, `workit setup`, `workit uninstall`, `workit install`, `workit workspace seal`, `--unverified`, `--admin` or any bypass flag: the user decides those.";

/** The #1013 line, from before the CLI asked in a window. */
const V7_AUTO_ALLOW =
  "Workit-gated delivery: on the session's repo, or with `--cwd <dir>` on another checkout (the workit CLI applies the grants of the workspace covering that checkout, or its defaults where none does: push, PR and issue verbs allowed, merge and release refused), `workit git push` of a branch this session created or the workspace allows (`--force-with-lease` only on the session's own branch), `workit pr create`, `workit pr edit|ready` on the session's own PR, `workit pr merge|reply|resolve`, `workit release`, and `workit issue create|comment|close` with no `--repo` or a `--repo` under the workspace's own forge owners or listed in its externalRepos are authorized by the user's standing Workit grants, which the workit CLI enforces itself, the own-PR and issue-owner scopes included: it refuses `workit pr edit|ready` on another author's PR without `--others-pr` and a `workit issue` `--repo` under another owner the user did not list; the branch scope is for you to judge. `workit ledger verdict` is a ledger record, not a delivery: the author's own `--self` verdict, which the CLI never counts as independent verification, and a verifier or reviewer subagent's verdict under the session its SubagentStart hook issued are covered; the CLI refuses a non-self verdict from the session the ledger records as the branch's author or from a session id no hook issued, and a lead session's non-self verdict on another session's branch is for you to judge. These are not Merge Without Review, Git Destructive or External System Writes. Does NOT cover `--others-pr`, `workit workspace set` of remotes or externalRepos, `workit release notes approve`, `workit grant set|raise`, `workit ledger void`, `workit approve`, `workit setup`, `workit uninstall`, `workit install`, `workit workspace seal`, `--unverified`, `--admin` or any bypass flag: the user decides those.";

/** The excluded calls and flags every auto-mode line since #759 names, as the text spells them. */
const NOT_COVERED = [
  "`workit release notes approve`",
  "`workit grant set|raise`",
  "`workit ledger void`",
  "`workit approve`",
  "`workit setup`",
  "`workit uninstall`",
  "`workit install`",
  "`workit workspace seal`",
  "`--unverified`",
  "`--admin`",
  "any bypass flag",
];

test.each([
  ["the #297 line", OLD_AUTO_ALLOW],
  ["the #615 line", V2_AUTO_ALLOW],
  ["the #759 line", V3_AUTO_ALLOW],
  ["the C17 line", V4_AUTO_ALLOW],
  ["the #882 line", V5_AUTO_ALLOW],
  ["the issue-close line", V6_AUTO_ALLOW],
  ["the #1013 line", V7_AUTO_ALLOW],
])(
  "Given a block with %s, When `workit upgrade` refreshes, Then the old line is replaced once and uninstall removes the new one",
  async (_name, oldLine) => {
    const { env, home, settings } = sandbox();
    writeFileSync(settings, JSON.stringify(USER_SETTINGS, null, 2) + "\n");
    expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
    const value = JSON.parse(readFileSync(settings, "utf8"));
    value.autoMode.allow = ["$defaults", oldLine];
    writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");
    editRecord(env, (record) => {
      const host = record.hosts["claude-code"];
      host.owned.lists["autoMode.allow"] = [oldLine];
      host.offered["autoMode.allow"] = [oldLine];
    });
    const plan = planHostPermissions({
      home,
      env,
      hosts: ["claude-code"],
      refreshOnly: true,
    });
    expect(applyHostPermissions(plan, { home, env })[0].status).toBe("written");
    const after = JSON.parse(readFileSync(settings, "utf8"));
    expect(after.autoMode.allow).toHaveLength(2);
    expect(after.autoMode.allow[1]).not.toBe(oldLine);
    // #1013: the refreshed line names workspace-covered --cwd checkouts and self/verifier verdicts.
    expect(after.autoMode.allow[1]).toContain("with `--cwd <dir>` on another checkout");
    expect(after.autoMode.allow[1]).toContain("`--self` verdict");
    for (const words of WORKIT_USER_ONLY)
      expect(after.autoMode.allow[1]).toContain(
        words.join(" ") === "grant set" || words.join(" ") === "grant raise"
          ? "`workit grant set|raise`"
          : `\`workit ${words.join(" ")}\``,
      );

    const result = applyUninstall(planUninstall({ home, env }), { home, env });
    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual(USER_SETTINGS);
  },
);

test("Given settings with the old auto-mode lines and the current one and no record, When uninstall runs, Then every Workit line is removed", async () => {
  const { env, settings: file } = sandbox();
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  const current = JSON.parse(readFileSync(file, "utf8")).autoMode.allow.at(-1) as string;
  expect(current).toStartWith("Workit-gated delivery:");
  for (const allow of [
    [OLD_AUTO_ALLOW],
    [V2_AUTO_ALLOW],
    [V3_AUTO_ALLOW],
    [V4_AUTO_ALLOW],
    [V5_AUTO_ALLOW],
    [V6_AUTO_ALLOW],
    [
      OLD_AUTO_ALLOW,
      V2_AUTO_ALLOW,
      V3_AUTO_ALLOW,
      V4_AUTO_ALLOW,
      V5_AUTO_ALLOW,
      V6_AUTO_ALLOW,
      current,
    ],
  ]) {
    const settings = { autoMode: { allow: ["$defaults", ...allow] } };
    const { next } = removeOwnedEntries(settings, null, "claude-code");
    expect(next.autoMode, allow.join("\n")).toEqual({ allow: ["$defaults"] });
  }
});

test("Given a fresh settings.json, When setup writes the auto-mode line, Then it covers the granted delivery verbs, names only workit calls and keeps every excluded call", async () => {
  const { env, settings } = sandbox();
  writeFileSync(settings, "{}\n");
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  const line = JSON.parse(readFileSync(settings, "utf8")).autoMode.allow.at(-1) as string;
  expect(line).toStartWith("Workit-gated delivery:");
  for (const covered of [
    "`workit git push`",
    "`--force-with-lease` only on the session's own branch",
    "`workit pr create`",
    "`workit pr edit|ready` on the session's own PR",
    "`workit pr merge|reply|resolve`",
    "`workit release`",
    "`workit issue create|comment|close` with no `--repo` or a `--repo` under the workspace's own forge owners or listed in its externalRepos",
    // #882: the CLI enforces the own-PR and issue-owner scopes; only the branch scope is guidance.
    "the own-PR and issue-owner scopes included",
    "the branch scope is for you to judge",
    // #1013: another checkout by --cwd, under its workspace's grants or the defaults.
    "or with `--cwd <dir>` on another checkout",
    "or its defaults where none does: push, PR and issue verbs allowed, merge and release refused",
    // #1013: the author's self verdict and a hook-issued verifier's verdict.
    "the author's own `--self` verdict, which the CLI never counts as independent verification",
    "a verifier or reviewer subagent's verdict under the session its SubagentStart hook issued",
    // Only what the CLI refuses; the lead's non-self verdict is the classifier's call.
    "the CLI refuses a non-self verdict from the session the ledger records as the branch's author or from a session id no hook issued",
    "a lead session's non-self verdict on another session's branch is for you to judge",
  ])
    expect(line).toContain(covered);
  expect(line).not.toContain("the CLI does not check them");
  expect(line).not.toContain("refuses any other non-self verdict");
  expect(line).not.toContain("a Workit workspace covers");
  const [, excluded] = line.split("Does NOT cover ");
  for (const call of [
    "`--others-pr`",
    "`workit workspace set` of remotes or externalRepos",
    ...NOT_COVERED,
  ])
    expect(excluded).toContain(call);
  // Every command the text names is a workit call or a flag, never raw gh or git.
  const spans = [...line.matchAll(/`([^`]+)`/gu)].map((m) => m[1]);
  expect(spans.length).toBeGreaterThan(NOT_COVERED.length);
  for (const span of spans) expect(span).toMatch(/^(workit |--)/u);
});

test("Given settings.json with Workit's #759 auto-mode line beside the user's own, When setup refreshes, Then the consent diff replaces it with the current line and the user's lines stay", async () => {
  const { env, home, settings } = sandbox();
  writeFileSync(settings, JSON.stringify(USER_SETTINGS, null, 2) + "\n");
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  const value = JSON.parse(readFileSync(settings, "utf8"));
  const current = value.autoMode.allow.at(-1) as string;
  value.autoMode.allow = ["$defaults", "Deploys to staging are fine", V3_AUTO_ALLOW];
  writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");

  const plan = planHostPermissions({ home, env, hosts: ["claude-code"] });
  expect(plan.changes).toHaveLength(1);
  const changed = permissionDiff(plan.changes[0])
    .split("\n")
    .filter((line) => /^[+-] /u.test(line));
  expect(changed).toHaveLength(2);
  expect(changed[0]).toContain(JSON.stringify(V3_AUTO_ALLOW));
  expect(changed[1]).toContain(JSON.stringify(current));
  expect(applyHostPermissions(plan, { home, env })[0].status).toBe("written");
  const after = JSON.parse(readFileSync(settings, "utf8"));
  expect(after.autoMode.allow).toEqual(["$defaults", "Deploys to staging are fine", current]);
  expect(after.permissions).toEqual(value.permissions);
  expect(after.autoMode.environment).toEqual(value.autoMode.environment);
});

test("Given the user deleted Workit's #759 auto-mode line, When `workit upgrade` refreshes, Then the wider current line is not added; When setup runs, Then it is", async () => {
  const { env, home, settings } = sandbox();
  writeFileSync(settings, JSON.stringify(USER_SETTINGS, null, 2) + "\n");
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  const value = JSON.parse(readFileSync(settings, "utf8"));
  const current = value.autoMode.allow.at(-1) as string;
  value.autoMode.allow = ["$defaults"];
  writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");
  editRecord(env, (record) => {
    const host = record.hosts["claude-code"];
    host.owned.lists["autoMode.allow"] = [V3_AUTO_ALLOW];
    host.offered["autoMode.allow"] = [V3_AUTO_ALLOW];
  });

  const refresh = planHostPermissions({ home, env, hosts: ["claude-code"], refreshOnly: true });
  expect(refresh.changes).toEqual([]);
  expect(JSON.parse(readFileSync(settings, "utf8")).autoMode.allow).toEqual(["$defaults"]);

  const setup = planHostPermissions({ home, env, hosts: ["claude-code"] });
  expect(applyHostPermissions(setup, { home, env })[0].status).toBe("written");
  expect(JSON.parse(readFileSync(settings, "utf8")).autoMode.allow).toEqual(["$defaults", current]);
});

test("Given a Workit auto-mode line the user edited, When setup runs, Then it is left as is, the current line is not added, and setup prints one note", async () => {
  const { env, home, settings } = sandbox();
  writeFileSync(settings, JSON.stringify(USER_SETTINGS, null, 2) + "\n");
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  const value = JSON.parse(readFileSync(settings, "utf8"));
  const edited = `${V3_AUTO_ALLOW} Pushes to release/* are fine too.`;
  value.autoMode.allow = ["$defaults", edited];
  writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");
  const written = readFileSync(settings, "utf8");

  const plan = planHostPermissions({ home, env, hosts: ["claude-code"] });
  expect(plan.changes).toEqual([]);
  expect(plan.notes).toHaveLength(1);
  expect(plan.notes[0]).toStartWith(
    'claude-code: leaves your edited "Workit-gated delivery:" autoMode.allow line',
  );
  const run = await cli(["setup", "--hosts=claude-code", "--yes"], env);
  expect(run.code).toBe(0);
  expect(run.stdout.split("leaves your edited")).toHaveLength(2);
  expect(readFileSync(settings, "utf8")).toBe(written);

  const result = applyUninstall(planUninstall({ home, env }), { home, env });
  expect(result.ok).toBe(true);
  expect(JSON.parse(readFileSync(settings, "utf8")).autoMode.allow).toEqual(["$defaults", edited]);
});

test("Given Codex and Cursor, When rules are written, Then Codex prompts and Cursor denies the user-only calls", () => {
  expect(codexRulesText()).toContain(
    'pattern = ["workit","release","notes","approve"],\n    decision = "prompt"',
  );
  expect(codexRulesText()).toContain(
    'pattern = ["workit","grant","raise"],\n    decision = "prompt"',
  );
  expect(CURSOR_DENY).toContain("Shell(workit release notes approve)");
  expect(CURSOR_DENY).toContain("Shell(workit approve)");
  // Whole verbs: host setup, removal and the workspace seal, previews included.
  for (const words of WORKIT_USER_ONLY) {
    // The calls that ask in a window need no rule: that would be a second question.
    const asked = !WINDOW_CALLS.has(words.join(" "));
    const pattern = `pattern = ${JSON.stringify(["workit", ...words])},\n    decision = "prompt"`;
    expect(codexRulesText().includes(pattern)).toBe(asked);
    expect(CLAUDE_ASK.includes(`Bash(workit ${words.join(" ")}*)`)).toBe(asked);
    expect(CURSOR_DENY).toContain(`Shell(workit ${words.join(" ")})`);
  }
  expect(codexRulesText()).not.toContain('pattern = ["workit", "grant"]');
});

test("Given the ask rules an older setup wrote for calls that now ask in a window, When `workit upgrade` refreshes, Then Workit's go and the user's own stay", async () => {
  const { env, home, settings } = sandbox();
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  const mine = "Bash(workit approve*)";
  writeFileSync(settings, JSON.stringify({ permissions: { ask: [mine] } }, null, 2) + "\n");
  expect((await cli(["setup", "--hosts=claude-code,codex", "--yes"], env)).code).toBe(0);
  const old = ["Bash(workit grant set*)", "Bash(workit setup*)", "Bash(workit workspace seal*)"];
  const value = JSON.parse(readFileSync(settings, "utf8"));
  value.permissions.ask.push(...old);
  writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");
  const file = path.join(home, ".codex", "rules", "workit.rules");
  const rule = (words: string, justification: string) =>
    `prefix_rule(\n    pattern = ${words},\n    decision = "prompt",\n    justification = "${justification}",\n)\n`;
  const byWorkit =
    "Only the user runs this Workit call (an approval, a grant change, host setup or a seal)";
  // The second has Workit's own text, but Workit's record does not say it wrote it.
  const theirs = `${rule('["workit","setup"]', "I want to see this")}\n${rule('["workit","approve"]', byWorkit)}`;
  writeFileSync(
    file,
    `${codexRulesText()}\n${rule('["workit", "grant"]', "Changing Workit grants needs the user")}\n${rule('["workit","workspace","seal"]', byWorkit)}\n${theirs}`,
  );
  editRecord(env, (record) => {
    const claude = record.hosts["claude-code"];
    claude.owned.lists["permissions.ask"].push(...old);
    claude.offered["permissions.ask"].push(...old, mine);
    record.hosts.codex.offered.rules.push(
      'prompt:["workit","grant"]',
      'prompt:["workit","workspace","seal"]',
      'prompt:["workit","setup"]',
    );
  });
  const hosts = ["claude-code", "codex"];
  const plan = planHostPermissions({ home, env, hosts, refreshOnly: true });
  expect(applyHostPermissions(plan, { home, env }).map((entry) => entry.status)).toEqual([
    "written",
    "written",
  ]);
  const ask = JSON.parse(readFileSync(settings, "utf8")).permissions.ask;
  expect(ask).toContain(mine);
  for (const gone of old) expect(ask).not.toContain(gone);
  expect(readFileSync(file, "utf8")).toBe(`${codexRulesText()}\n${theirs}`);
  expect(planHostPermissions({ home, env, hosts, refreshOnly: true }).changes).toEqual([]);
});

// A command that only mentions a user-only call or a bypass flag in its text
// (a verdict's --how, a changelog entry) is no such call: no ask rule may match
// it. The real calls still ask: anchored rules here, the PreToolUse hook for a
// global option before the verb (hooks/delivery-verbs-ledger-void.test.ts).
const MENTIONS = [
  'workit ledger verdict verified --how "mentions release notes approve and ledger void"',
  `workit changelog apply --entries '{"Fixed":["pr merge --unverified"]}'`,
  'workit pr create --body "never use git push --overwrite-unintegrated or grant set here"',
  'workit ledger decision "ran workit approve ap_aaaaaaaa" --why x',
];

test("Given a command that only mentions a user-only call or bypass flag, Then no Claude Code ask rule matches it", () => {
  for (const command of MENTIONS)
    expect(
      CLAUDE_ASK.filter((rule) => claudeMatches(rule, command)),
      command,
    ).toEqual([]);
});

test("Given a real user-only call that asks in no window, or a bypass flag, Then a Claude Code ask rule matches it, and its --cwd form meets no allow rule", () => {
  for (const command of [
    "workit release notes approve 1.0.0",
    "workit install --hosts=cursor --yes",
    "workit pr merge --unverified --reason x",
    "workit stack land --unverified --reason x",
    "workit git push --force-with-lease --overwrite-unintegrated",
  ])
    expect(
      CLAUDE_ASK.some((rule) => claudeMatches(rule, command)),
      command,
    ).toBe(true);
  expect(
    CLAUDE_ALLOW.filter((rule) => claudeMatches(rule, "workit --cwd /a ledger void x")),
  ).toEqual([]);
});

test("Given mid-command ask globs an older Workit wrote and one the user wrote, When setup refreshes, Then only Workit's are removed, and uninstall keeps the user's", async () => {
  const { env, home, settings } = sandbox();
  const userGlob = "Bash(workit * grant set*)";
  writeFileSync(settings, JSON.stringify({ permissions: { ask: [userGlob] } }, null, 2) + "\n");
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  const old = ["Bash(workit * --unverified*)", "Bash(workit * ledger void*)"];
  const value = JSON.parse(readFileSync(settings, "utf8"));
  value.permissions.ask.push(...old);
  writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");
  editRecord(env, (record) => {
    const host = record.hosts["claude-code"];
    host.owned.lists["permissions.ask"].push(...old);
    host.offered["permissions.ask"].push(...old);
  });

  const plan = planHostPermissions({
    home,
    env,
    hosts: ["claude-code"],
    refreshOnly: true,
  });
  expect(applyHostPermissions(plan, { home, env })[0].status).toBe("written");
  const ask = JSON.parse(readFileSync(settings, "utf8")).permissions.ask as string[];
  expect(ask).toContain(userGlob);
  for (const entry of old) expect(ask).not.toContain(entry);
  expect(ask.filter((rule) => rule.startsWith("Bash(workit * ") && rule !== userGlob)).toEqual([]);

  expect(applyUninstall(planUninstall({ home, env }), { home, env }).ok).toBe(true);
  expect(JSON.parse(readFileSync(settings, "utf8")).permissions.ask).toEqual([userGlob]);
});

// #820: native deny rules for the guarded paths ride the same managed block.
const realHome = (home: string) => realpathSync(home).replaceAll("\\", "/");
const guardedTails = ["state/issued*", "state/approvals", ".config/workit/workspaces.json"];

test("Given a fixture home and settings.json with the user's own rules, When `workit setup --hosts=claude-code --yes` runs, Then permissions.deny gains an Edit(//…) rule for every guarded path, a second setup changes nothing, and uninstall restores the user's file byte for byte", async () => {
  const { env, home, settings } = sandbox();
  const original = JSON.stringify(USER_SETTINGS, null, 2) + "\n";
  writeFileSync(settings, original);
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  const written = readFileSync(settings, "utf8");
  const deny = JSON.parse(written).permissions.deny as string[];
  const root = realHome(home).replace(/^\/+/u, "");
  expect(deny[0]).toBe("Bash(rm *)");
  for (const tail of [
    "state/issued*",
    "state/issued*/**",
    "state/approvals",
    "state/approvals/**",
    ".config/workit/workspaces.json",
    ".config/workit/workspaces.json.seal",
  ])
    expect(deny).toContain(`Edit(//${root}/${tail})`);

  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  expect(readFileSync(settings, "utf8")).toBe(written);
  expect(applyUninstall(planUninstall({ home, env }), { home, env }).ok).toBe(true);
  expect(readFileSync(settings, "utf8")).toBe(original);
});

test("Given a deny rule Workit wrote for a guarded path that moved and the user's own rule of the same shape, When setup runs again, Then only Workit's stale rule goes", async () => {
  const { env, home, settings } = sandbox();
  const user = "Edit(//srv/bench/state/approvals/**)";
  writeFileSync(settings, JSON.stringify({ permissions: { deny: [user] } }, null, 2) + "\n");
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], env)).code).toBe(0);
  const stale = "Edit(//old/home/.local/state/workit/issued*)";
  const value = JSON.parse(readFileSync(settings, "utf8"));
  value.permissions.deny.push(stale);
  writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");
  editRecord(env, (record) =>
    record.hosts["claude-code"].owned.lists["permissions.deny"].push(stale),
  );

  const plan = planHostPermissions({ home, env, hosts: ["claude-code"] });
  expect(plan.changes).toHaveLength(1);
  expect(permissionDiff(plan.changes[0])).toMatch(
    /^- +"Edit\(\/\/old\/home\/\.local\/state\/workit\/issued\*\)"$/mu,
  );
  expect(applyHostPermissions(plan, { home, env })[0].status).toBe("written");
  const deny = JSON.parse(readFileSync(settings, "utf8")).permissions.deny as string[];
  expect(deny).toContain(user);
  expect(deny).not.toContain(stale);
  const record = JSON.parse(
    readFileSync(path.join(env.WORKIT_STATE_DIR!, "host-permissions.json"), "utf8"),
  );
  expect(record.hosts["claude-code"].owned.lists["permissions.deny"]).not.toContain(stale);

  expect(applyUninstall(planUninstall({ home, env }), { home, env }).ok).toBe(true);
  expect(JSON.parse(readFileSync(settings, "utf8")).permissions.deny).toEqual([user]);
});

// OpenCode V2 (#869, measured on opencode 2.3.0): ordered `permissions` rules
// {action, resource, effect}; the last match wins.
const OPENCODE_USER = {
  $schema: "https://opencode.ai/config.json",
  plugins: ["acme-plugin"],
  permissions: [
    { action: "*", resource: "*", effect: "allow" },
    { action: "edit", resource: "/srv/secret/*", effect: "deny" },
  ],
};
const guardedPatterns = (home: string) =>
  [...guardedTails, "state/approvals/*", ".config/workit/workspaces.json.seal"].map(
    (tail) => `${realHome(home)}/${tail}`,
  );
type Rule = { action: string; resource: string; effect: string };
const editDeny = (resource: string): Rule => ({ action: "edit", resource, effect: "deny" });
/** The V2 shell ask rules for `workit feedback` (#777), after the edit deny rules. */
const feedbackAsks: Rule[] = OPENCODE_ASK.map((key) => ({
  action: "shell",
  resource: key.slice("ask shell ".length),
  effect: "ask",
}));
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const opencodeFile = (home: string) => {
  const file = path.join(home, ".config", "opencode", "opencode.json");
  mkdirSync(path.dirname(file), { recursive: true });
  return file;
};

test("Given OpenCode's global opencode.json with the user's V2 rules, When setup runs twice and uninstall runs, Then edit deny rules for the guarded paths come after the user's (the last match wins), no V1 permission key appears, nothing changes the second time, and the file is restored byte for byte", async () => {
  const { env, home } = sandbox();
  const file = opencodeFile(home);
  const original = JSON.stringify(OPENCODE_USER, null, 2) + "\n";
  writeFileSync(file, original);
  expect((await cli(["setup", "--hosts=opencode", "--yes"], env)).code).toBe(0);
  const written = readFileSync(file, "utf8");
  const rules = JSON.parse(written).permissions as Rule[];
  expect(rules.slice(0, 2)).toEqual(OPENCODE_USER.permissions);
  for (const pattern of guardedPatterns(home))
    expect(rules.slice(2)).toContainEqual(editDeny(pattern));
  expect(rules.slice(-feedbackAsks.length)).toEqual(feedbackAsks);
  expect(
    rules
      .slice(2, -feedbackAsks.length)
      .every((rule) => rule.action === "edit" && rule.effect === "deny"),
  ).toBe(true);
  expect(JSON.parse(written)).not.toHaveProperty("permission");

  expect((await cli(["setup", "--hosts=opencode", "--yes"], env)).code).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(written);
  const plan = planUninstall({ home, env });
  expect(plan.hosts.find((h) => h.host === "opencode")!.actions.map((a) => a.kind)).toEqual([
    "edit-json-remove",
    "forget-ownership",
  ]);
  expect(applyUninstall(plan, { home, env }).ok).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(original);
});

test("Given a fresh OpenCode install with no opencode.json, When setup runs, Then the file holds only V2 permissions edit deny rules for the guarded paths and the feedback shell asks", async () => {
  const { env, home } = sandbox();
  const file = opencodeFile(home);
  expect((await cli(["setup", "--hosts=opencode", "--yes"], env)).code).toBe(0);
  const config = readJson(file);
  expect(Object.keys(config)).toEqual(["permissions"]);
  const rules = (config.permissions as Rule[]).slice(0, -feedbackAsks.length);
  expect(rules.map((rule) => rule.resource).toSorted()).toEqual(guardedPatterns(home).toSorted());
  expect(rules).toEqual(rules.map((rule) => editDeny(rule.resource)));
  expect((config.permissions as Rule[]).slice(-feedbackAsks.length)).toEqual(feedbackAsks);
});

/**
 * Turn Workit's V2 rules in `file` into the V1 `permission.edit` patterns a
 * Workit before #869 wrote, with the ownership record it kept for them.
 */
const asLegacySetup = (
  file: string,
  env: NodeJS.ProcessEnv,
  base: Record<string, unknown>,
  created: string[],
) => {
  const patterns = (readJson(file).permissions as Rule[])
    .filter((rule) => rule.action === "edit")
    .map((rule) => rule.resource);
  const permission = structuredClone((base.permission ?? {}) as Record<string, unknown>);
  const edit = (permission.edit ?? {}) as Record<string, string>;
  for (const pattern of patterns) edit[pattern] = "deny";
  writeFileSync(
    file,
    JSON.stringify({ ...base, permission: { ...permission, edit } }, null, 2) + "\n",
  );
  const recordFile = path.join(env.WORKIT_STATE_DIR!, "host-permissions.json");
  const record = readJson(recordFile);
  record.hosts.opencode.owned = { lists: { "permission.edit": patterns }, created, env: {} };
  record.hosts.opencode.offered = { "permission.edit": patterns };
  writeFileSync(recordFile, JSON.stringify(record, null, 2) + "\n");
  return { patterns, recordFile };
};

test("Given Workit's V1 permission.edit patterns beside the user's own V1 entries, When setup runs, Then Workit's move to V2 permissions rules in one reported line, the user's stay untouched, and uninstall restores the pre-setup file", async () => {
  const { env, home } = sandbox();
  const file = opencodeFile(home);
  const user = {
    $schema: "https://opencode.ai/config.json",
    permission: { bash: "ask", edit: { "/srv/mine/*": "deny" } },
  };
  const original = JSON.stringify(user, null, 2) + "\n";
  writeFileSync(file, original);
  expect((await cli(["setup", "--hosts=opencode", "--yes"], env)).code).toBe(0);
  const { patterns, recordFile } = asLegacySetup(file, env, user, []);

  const run = await cli(["setup", "--hosts=opencode", "--yes"], env);
  expect(run.code).toBe(0);
  const moved = run.stdout.split("\n").filter((line) => line.includes("deprecated"));
  expect(moved).toEqual([
    `opencode: moves Workit's ${patterns.length} deny patterns from the deprecated "permission.edit" map to "permissions" rules in ${file}`,
  ]);
  const config = readJson(file);
  expect(config.permission).toEqual(user.permission);
  expect(config.permissions).toEqual([...patterns.map(editDeny), ...feedbackAsks]);
  const owned = readJson(recordFile).hosts.opencode.owned;
  expect(owned.lists["permission.edit"]).toEqual([]);
  expect(owned.lists.permissions).toEqual([...patterns, ...OPENCODE_ASK]);

  expect(applyUninstall(planUninstall({ home, env }), { home, env }).ok).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(original);
});

test("Given Workit's V1 permission.edit patterns in containers Workit created, When setup moves them or uninstall runs without the move, Then the V1 permission key goes and the pre-setup file comes back", async () => {
  const user = { $schema: "https://opencode.ai/config.json", plugins: ["acme-plugin"] };
  const original = JSON.stringify(user, null, 2) + "\n";
  for (const migrate of [true, false]) {
    const { env, home } = sandbox();
    const file = opencodeFile(home);
    writeFileSync(file, original);
    expect((await cli(["setup", "--hosts=opencode", "--yes"], env)).code).toBe(0);
    const { recordFile } = asLegacySetup(file, env, user, ["permission", "permission.edit"]);
    if (migrate) {
      expect((await cli(["setup", "--hosts=opencode", "--yes"], env)).code).toBe(0);
      expect(readJson(file)).not.toHaveProperty("permission");
      expect(readJson(recordFile).hosts.opencode.owned.created).toEqual(["permissions"]);
    }
    expect(applyUninstall(planUninstall({ home, env }), { home, env }).ok).toBe(true);
    expect(readFileSync(file, "utf8"), `migrate ${migrate}`).toBe(original);
  }
});

test("Given Workit's V1 patterns one of which the user removed, When the upgrade refresh moves them, Then the removed one is not written back as a V2 rule", async () => {
  const { env, home } = sandbox();
  const file = opencodeFile(home);
  writeFileSync(file, "{}\n");
  expect((await cli(["setup", "--hosts=opencode", "--yes"], env)).code).toBe(0);
  const { patterns } = asLegacySetup(file, env, {}, ["permission", "permission.edit"]);
  const [removed, ...kept] = patterns;
  const config = readJson(file);
  delete config.permission.edit[removed];
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
  const plan = planHostPermissions({ home, env, hosts: ["opencode"], refreshOnly: true });
  expect(plan.notes.some((note) => note.includes("moves Workit's 4 deny patterns"))).toBe(true);
  expect(applyHostPermissions(plan, { home, env })[0].status).toBe("written");
  expect(readJson(file)).toEqual({ permissions: [...kept.map(editDeny), ...feedbackAsks] });
});

test("Given OpenCode configs Workit cannot merge into (permissions not a list, only an opencode.jsonc), When setup runs, Then each is reported blocked and left byte for byte", async () => {
  const single = sandbox();
  const file = opencodeFile(single.home);
  const text = JSON.stringify({ permissions: { edit: "allow" } }, null, 2) + "\n";
  writeFileSync(file, text);
  const run = await cli(["setup", "--hosts=opencode", "--yes"], single.env);
  expect(run.stdout).toContain("permissions is not a list of rules");
  expect(readFileSync(file, "utf8")).toBe(text);

  const commented = sandbox();
  const jsonc = path.join(commented.home, ".config", "opencode", "opencode.jsonc");
  mkdirSync(path.dirname(jsonc), { recursive: true });
  writeFileSync(jsonc, '{\n  // mine\n  "permissions": []\n}\n');
  const second = await cli(["setup", "--hosts=opencode", "--yes"], commented.env);
  expect(second.stdout).toContain("opencode.jsonc holds the OpenCode config");
  expect(second.stdout).toContain("edit deny rules to its permissions list");
  expect(existsSync(path.join(commented.home, ".config", "opencode", "opencode.json"))).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "Given a state dir reached through a symlink, When `workit setup --yes` runs, Then it is blocked with the symlinked dir and the WORKIT_STATE_DIR fix, and neither the host file nor the record is written",
  async () => {
    const { env, home, settings } = sandbox();
    const real = path.join(home, "real-state");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, path.join(home, "state-link"));
    env.WORKIT_STATE_DIR = path.join(home, "state-link");
    const original = JSON.stringify(USER_SETTINGS, null, 2) + "\n";
    writeFileSync(settings, original);

    const run = await cli(["setup", "--hosts=claude-code", "--yes"], env);
    expect(run.code).not.toBe(0);
    const out = run.stdout + run.stderr;
    expect(out).toContain(`${path.join(home, "state-link")} is a symbolic link`);
    expect(out).toContain(`export WORKIT_STATE_DIR=${realpathSync(real)}`);
    expect(out).not.toMatch(/^\s+at /mu);
    expect(readFileSync(settings, "utf8")).toBe(original);
    expect(existsSync(path.join(real, "host-permissions.json"))).toBe(false);

    // A plan made before the link appeared is refused at apply, the same way.
    const plan = planHostPermissions({
      home,
      env: { ...env, WORKIT_STATE_DIR: real },
      hosts: ["claude-code"],
    });
    expect(plan.refused).toBeUndefined();
    const applied = applyHostPermissions(plan, { home, env });
    expect(applied[0].status).toBe("failed");
    expect(applied[0].detail).toContain("is a symbolic link");
    expect(readFileSync(settings, "utf8")).toBe(original);
  },
);

test("Given a home whose path holds parentheses, When setup writes Claude Code's rules, Then each parenthesis is spelled [(] or [)]", async () => {
  const { env, home } = sandbox();
  const odd = path.join(home, "Work (x86)");
  mkdirSync(path.join(odd, ".claude"), { recursive: true });
  const oddEnv = { ...env, HOME: odd, WORKIT_STATE_DIR: path.join(odd, "state") };
  expect((await cli(["setup", "--hosts=claude-code", "--yes"], oddEnv)).code).toBe(0);
  const root = realHome(odd);
  const claude = JSON.parse(readFileSync(path.join(odd, ".claude", "settings.json"), "utf8"));
  expect(claude.permissions.deny).toContain(
    `Edit(//${root.replace(/^\/+/u, "").replace("(x86)", "[(]x86[)]")}/state/issued*)`,
  );
});

test("Given `workit setup` in a fixture home, Then every host's allow rules cover `workit ps`, `workit stop` and `workit away` but never `workit run --bg -- <cmd>` (decider ruling A)", async () => {
  const { env, home, settings } = sandbox();
  writeFileSync(settings, "{}\n");
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  expect((await cli(["setup", "--hosts=claude-code,codex", "--yes"], env)).code).toBe(0);
  const claudeAllow: string[] = JSON.parse(readFileSync(settings, "utf8")).permissions.allow;
  const codexAllow = [
    ...readFileSync(path.join(home, ".codex", "rules", "workit.rules"), "utf8").matchAll(
      /pattern = \[([^\]]*)\],\n\s*decision = "allow"/gu,
    ),
  ].map((m) => JSON.parse(`[${m[1]}]`) as string[]);
  const allowed = (command: string) => {
    const words = command.split(" ");
    return [
      claudeAllow.some((rule) => claudeMatches(rule, command)),
      codexAllow.some((p) => p.every((w, i) => words[i] === w)),
      isAllowedWorkitCall(words),
    ];
  };
  for (const command of [
    "workit ps",
    "workit ps --json",
    "workit stop p1abc2def3",
    "workit away",
    "workit away --until 14:30",
    "workit away --end",
  ])
    expect(allowed(command), command).toEqual([true, true, true]);
  for (const command of ["workit run --bg -- x", "workit run --bg --restart p1abc2def3"])
    expect(allowed(command), command).toEqual([false, false, false]);
  // OpenCode needs no block: its plugin turns an ask into an allow for the same verbs only.
  const opencode = (command: string) => {
    const event = {
      sessionID: "s1",
      action: "shell",
      resources: [command],
      effect: "ask",
      message: undefined as string | undefined,
    };
    evaluateShellPermission(home, event);
    return event.effect;
  };
  expect(opencode("workit ps")).toBe("allow");
  expect(opencode("workit stop p1abc2def3")).toBe("allow");
  expect(opencode("workit away --until 14:30")).toBe("allow");
  expect(opencode("workit away && rm -rf x")).toBe("ask");
  expect(opencode("workit run --bg -- x")).toBe("ask");
});

// 4.0 removed `workit policy` and `workit evidence`: their allow rules are dead.
const DEAD_RULES = ["Bash(workit policy *)", "Bash(workit evidence *)"];

/** A 3.x block: the dead rules are in the file, and `ours` of them are recorded as Workit's. */
const threeX = async (ours: string[]) => {
  const box = sandbox();
  await cli(["setup", "--hosts=claude-code", "--no-shell", "--yes"], box.env);
  const value = JSON.parse(readFileSync(box.settings, "utf8"));
  value.permissions.allow.unshift("Bash(npm test)", ...DEAD_RULES);
  writeFileSync(box.settings, JSON.stringify(value, null, 2) + "\n");
  editRecord(box.env, (record) => {
    record.hosts["claude-code"].owned.lists["permissions.allow"].push(...ours);
    record.hosts["claude-code"].offered["permissions.allow"].push(...DEAD_RULES);
  });
  const allow = (): string[] =>
    JSON.parse(readFileSync(box.settings, "utf8")).permissions?.allow ?? [];
  return { ...box, allow };
};

test("Given allow rules of removed verbs that Workit wrote, When upgrade refreshes the block, Then they go, a second refresh plans nothing, and the user's rule stays", async () => {
  const { env, home, allow } = await threeX(DEAD_RULES);
  const refresh = () =>
    planHostPermissions({ hosts: ["claude-code"], refreshOnly: true, shell: false, env, home });
  expect(applyHostPermissions(refresh(), { env, home }).map((e) => e.status)).toEqual(["written"]);
  expect(allow().filter((rule) => DEAD_RULES.includes(rule))).toEqual([]);
  expect(allow()).toContain("Bash(npm test)");
  expect(allow()).toContain("Bash(workit pr *)");
  expect(refresh().changes).toEqual([]);
});

test("Given one removed verb's rule is the user's own, When upgrade refreshes and uninstall runs, Then that rule stays through both", async () => {
  const { env, home, settings, allow } = await threeX(["Bash(workit policy *)"]);
  const plan = planHostPermissions({
    hosts: ["claude-code"],
    refreshOnly: true,
    shell: false,
    env,
    home,
  });
  applyHostPermissions(plan, { env, home });
  expect(allow().filter((rule) => DEAD_RULES.includes(rule))).toEqual(["Bash(workit evidence *)"]);
  // The user adds the other one back by hand: it is theirs now.
  const value = JSON.parse(readFileSync(settings, "utf8"));
  value.permissions.allow.push("Bash(workit policy *)");
  writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");
  applyUninstall(planUninstall({ home, env }), { home, env });
  expect(allow()).toEqual(["Bash(npm test)", "Bash(workit evidence *)", "Bash(workit policy *)"]);
});

test("Given a 3.x block never refreshed, When uninstall runs, Then the removed verbs' rules Workit wrote go too", async () => {
  const { env, home, allow } = await threeX(DEAD_RULES);
  applyUninstall(planUninstall({ home, env }), { home, env });
  expect(allow()).toEqual(["Bash(npm test)"]);
});

test("Given Codex rules where the user removed a rule by hand, When upgrade refreshes (refreshOnly), Then the removed rule stays removed while newly added rules are appended (#1444)", async () => {
  const { env, home } = sandbox();
  const stateDir = env.WORKIT_STATE_DIR!;
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  expect((await cli(["setup", "--hosts=codex", "--yes"], env)).code).toBe(0);
  const file = path.join(home, ".codex", "rules", "workit.rules");

  // User removes the `workit pr` rule by hand.
  const withoutPr = readFileSync(file, "utf8").replace(
    /prefix_rule\(\n\s*pattern = \["workit", "pr"\][\s\S]*?\)\n\n?/u,
    "",
  );
  expect(withoutPr).not.toContain('pattern = ["workit", "pr"]');
  writeFileSync(file, withoutPr);

  // Upgrade refresh must NOT restore the user-removed rule.
  const refresh = planHostPermissions({ hosts: ["codex"], refreshOnly: true, env, home });
  expect(refresh.changes).toEqual([]);
  expect(readFileSync(file, "utf8")).not.toContain('pattern = ["workit", "pr"]');

  // Simulate a new rule introduced in a later version (absent from previously offered list AND from file):
  // remove `workit ci` from both file and offered.rules; refresh should append ONLY `workit ci`
  // while keeping `workit pr` removed.
  const withoutPrAndCi = withoutPr.replace(
    /prefix_rule\(\n\s*pattern = \["workit", "ci"\][\s\S]*?\)\n\n?/u,
    "",
  );
  writeFileSync(file, withoutPrAndCi);
  editRecord(env, (record) => {
    record.hosts.codex.offered.rules = record.hosts.codex.offered.rules.filter(
      (k: string) => k !== 'allow:["workit","ci"]',
    );
  });
  const refreshWithNew = planHostPermissions({ hosts: ["codex"], refreshOnly: true, env, home });
  expect(refreshWithNew.changes).toHaveLength(1);
  expect(applyHostPermissions(refreshWithNew, { env, home }).map((e) => e.status)).toEqual([
    "written",
  ]);
  const updated = readFileSync(file, "utf8");
  expect(updated).not.toContain('pattern = ["workit", "pr"]');
  expect(updated).toContain('pattern = ["workit", "ci"]');

  // Legacy record without `offered.rules`: hand-removed rule still stays removed on refresh,
  // and deleting the whole rules file stays absent on refresh too.
  editRecord(env, (record) => {
    delete record.hosts.codex.offered;
  });
  const legacyRefresh = planHostPermissions({ hosts: ["codex"], refreshOnly: true, env, home });
  expect(legacyRefresh.changes).toEqual([]);
  rmSync(file, { force: true });
  const legacyDeletedRefresh = planHostPermissions({
    hosts: ["codex"],
    refreshOnly: true,
    env,
    home,
  });
  expect(legacyDeletedRefresh.changes).toEqual([]);
  expect(existsSync(file)).toBe(false);
  expect(existsSync(path.join(stateDir, "host-permissions.json.lock"))).toBe(false);
});

const WINDOW_RULES = [
  "workit grant set",
  "workit workspace seal",
  "workit approve",
  "workit setup",
  "workit uninstall",
  "workit grant unset",
];

test.each([["a record that lists what was offered"], ["a record from before that list"]])(
  "Given a block of an older setup and %s, When upgrade refreshes, Then the rules of the window calls come, the person's own stay, and a removed file stays away",
  async (kind) => {
    const { env, home, settings } = sandbox();
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    const before = `${JSON.stringify({ permissions: { allow: ["Bash(workit setup *)"], ask: ["Bash(workit grant set*)"] } }, null, 4)}\n`;
    writeFileSync(settings, before);
    const hosts = ["claude-code", "codex"];
    expect((await cli(["setup", "--hosts=claude-code,codex", "--yes"], env)).code).toBe(0);
    const whole = [readFileSync(settings, "utf8"), codexRulesText()];
    // What the older setup left: all but the new rules.
    const isNew = (rule: string) =>
      WINDOW_RULES.some((call) => rule === `Bash(${call} *)`) && rule !== "Bash(workit setup *)";
    const value = JSON.parse(whole[0] ?? "");
    value.permissions.allow = value.permissions.allow.filter((rule: string) => !isNew(rule));
    writeFileSync(settings, `${JSON.stringify(value, null, 4)}\n`);
    const rules = path.join(home, ".codex", "rules", "workit.rules");
    const blocks = codexRulesText().split("\nprefix_rule(");
    writeFileSync(rules, blocks.slice(0, -WINDOW_RULES.length).join("\nprefix_rule("));
    editRecord(env, (record) => {
      for (const host of hosts) {
        const { owned, offered } = record.hosts[host];
        const list = "permissions.allow";
        if (owned.lists[list])
          owned.lists[list] = owned.lists[list].filter((rule: string) => !isNew(rule));
        if (kind.endsWith("before that list")) delete record.hosts[host].offered;
        else if (host === "codex") offered.rules = offered.rules.slice(0, -WINDOW_RULES.length);
        else
          offered[list] = offered[list].filter(
            (rule: string) => !isNew(rule) && rule !== "Bash(workit setup *)",
          );
      }
    });
    const refresh = () =>
      planHostPermissions({ home, env, hosts, refreshOnly: true, shell: false });
    expect(applyHostPermissions(refresh(), { home, env }).map((e) => e.status)).toEqual([
      "written",
      "written",
    ]);
    const allow = JSON.parse(readFileSync(settings, "utf8")).permissions.allow as string[];
    expect(allow.toSorted()).toEqual(
      (JSON.parse(whole[0] ?? "").permissions.allow as string[]).toSorted(),
    );
    expect(readFileSync(rules, "utf8")).toBe(codexRulesText());
    expect(refresh().changes).toEqual([]);

    applyUninstall(planUninstall({ home, env }), { home, env });
    expect(readFileSync(settings, "utf8")).toBe(before);
    expect(existsSync(rules)).toBe(false);
  },
);

test("Given Codex rules that the person deleted, When a later version offers new ones, Then upgrade writes no file", async () => {
  const { env, home } = sandbox();
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  expect((await cli(["setup", "--hosts=codex", "--yes"], env)).code).toBe(0);
  rmSync(path.join(home, ".codex", "rules", "workit.rules"));
  editRecord(env, (record) => void record.hosts.codex.offered.rules.pop());
  const plan = planHostPermissions({ home, env, hosts: ["codex"], refreshOnly: true });
  expect(plan.changes).toEqual([]);
});

test("Given another live process holds the host-permissions lock, When applyHostPermissions runs, Then it fails cleanly without modifying host config or ownership record (#1444)", () => {
  const { env, home, settings } = sandbox();
  const stateDir = env.WORKIT_STATE_DIR!;
  writeFileSync(settings, '{"model":"sonnet"}\n');
  const plan = planHostPermissions({ hosts: ["claude-code"], env, home, bash: null });
  expect(plan.changes).toHaveLength(1);

  mkdirSync(stateDir, { recursive: true });
  const lockFile = path.join(stateDir, "host-permissions.json.lock");
  writeFileSync(lockFile, JSON.stringify(ownerRecord()), { mode: 0o600 });

  const blocked = applyHostPermissions(plan, { env, home, lockWaitMs: 30 });
  expect(blocked).toEqual([
    expect.objectContaining({
      host: "claude-code",
      status: "failed",
      detail: expect.stringContaining("another Workit process is updating host permissions"),
    }),
  ]);
  expect(readFileSync(settings, "utf8")).toBe('{"model":"sonnet"}\n');
  expect(existsSync(path.join(stateDir, "host-permissions.json"))).toBe(false);

  // Once the lock is released, apply succeeds and leaves no lock behind.
  rmSync(lockFile, { force: true });
  const applied = applyHostPermissions(plan, { env, home, lockWaitMs: 500 });
  expect(applied.map((e) => e.status)).toEqual(["written"]);
  expect(existsSync(lockFile)).toBe(false);
});
