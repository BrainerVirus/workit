// Retro 2026-11-17 C1+C2: judges (verifiers, reviewers) and implementers were
// refused read-only work: an inline script that only reads, a plain fetch,
// the host's session scratchpad, a read-only workit verb, a Workit worktree of
// another repository. Each now passes, while a write to a known path outside a
// scratch dir stays refused. These tests only dispatch the hook: no command
// below is run.
import "@/test/shared/state-isolation";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { FANOUT_TOKEN_FILE } from "@/packages/workit-core/src/hooks/worktree-confine";
import { shellMutationTargets } from "@/packages/workit-core/src/hooks/write-gate";
import { useConfigHome, type ConfigHome } from "../../shared/grant-home";
import { fixture } from "./hook-fixtures";

setDefaultTimeout(60_000);

let configHome: ConfigHome;
let root: string;
let lead: string;
let wt: string;
let away: string;
const stateBefore = process.env.WORKIT_STATE_DIR;
/** The fixture's host session id: a temp dir named for it is that session's scratchpad. */
const SESSION = "claude-session-1";

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const repo = (dir: string): void => {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", path.join(root, "no-hooks")],
  ])
    git(dir, "config", key, value);
  writeFileSync(path.join(dir, "package.json"), '{ "name": "app", "version": "1.0.0" }\n');
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "chore: base");
};

beforeAll(async () => {
  configHome = useConfigHome("wk-confine-reads-config-");
  root = mkdtempSync(path.join(os.tmpdir(), "wk-confine-reads-"));
  process.env.WORKIT_STATE_DIR = path.join(root, "state");
  lead = path.join(root, "app");
  repo(lead);
  const plan = path.join(root, "plan.json");
  writeFileSync(
    plan,
    JSON.stringify({
      name: "wave",
      trunk: "main",
      slices: [
        {
          id: "a",
          branch: "feature/a",
          tier: "standard",
          reason: "parallel",
          scope: ["a.ts"],
          goal: "ship a",
          acceptance: ["Given the app, When a runs, Then it works"],
          verify: ["workit check test"],
          forbidden: ["no edits outside SCOPE"],
        },
      ],
    }),
  );
  const cli = async (argv: string[]) => {
    let stdout = "";
    const code = await main(argv, {
      cwd: lead,
      env: { ...process.env, WORKIT_SESSION_ID: "lead-reads" },
      stdout: (text) => void (stdout += text),
      stderr: () => undefined,
    });
    if (code !== 0) throw new Error(`workit ${argv.join(" ")}: ${stdout}`);
    return JSON.parse(stdout).data;
  };
  await cli(["fanout", "plan", plan, "--json"]);
  wt = (await cli(["fanout", "worktree", "create", "a", "--json"])).path;
  // A Workit worktree of another repository: its admin dir holds the fanout token.
  const otherRepo = path.join(root, "other");
  repo(otherRepo);
  away = path.join(root, "other-wt");
  git(otherRepo, "worktree", "add", "-q", "-b", "feature/b", away);
  writeFileSync(path.join(git(away, "rev-parse", "--absolute-git-dir"), FANOUT_TOKEN_FILE), "t");
});

afterAll(() => {
  if (stateBefore === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = stateBefore;
  configHome.restore();
  rmSync(root, { recursive: true, force: true });
});

type Specific = {
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
};

/** A Claude Code PreToolUse Bash call from a subagent of `type` in `cwd`. */
const bash = (command: string, type: string, id: string, cwd = lead) => {
  const payload = fixture("claude-code", "pre-tool-use-write", cwd, {
    tool_name: "Bash",
    // Windows paths go with forward slashes; a backslash case runs only on POSIX.
    tool_input: { command: process.platform === "win32" ? command.replaceAll("\\", "/") : command },
  });
  payload.agent_id = id;
  payload.agent_type = type;
  return (dispatchHook(claudeCodeAdapter, payload, {}).json as Specific).hookSpecificOutput;
};
const verifier = (command: string) => bash(command, "workit:verifier", "ver-reads");
const implementer = (command: string) => bash(command, "workit:implementer", "impl-reads", wt);

const allowed = (run: (command: string) => Specific["hookSpecificOutput"], commands: string[]) => {
  for (const command of commands) expect(run(command)?.permissionDecision, command).toBeUndefined();
};
const denied = (
  run: (command: string) => Specific["hookSpecificOutput"],
  commands: string[],
  reason: string,
) => {
  for (const command of commands) {
    const out = run(command);
    expect(out?.permissionDecision, command).toBe("deny");
    expect(out?.permissionDecisionReason, command).toContain(reason);
  }
};

test("Given a verifier, When it runs node -e, python3 -c or a quoted heredoc to python3 - or node - that only reads the candidate, Then the hook allows it", () => {
  allowed(verifier, [
    `node -e "console.log(require('./package.json').version)"`,
    `cd ${wt} && node -e "console.log(require('./package.json').version)"`,
    `node -p "require('${wt}/package.json').name"`,
    `python3 -c "import json; print(json.load(open('${wt}/package.json'))['name'])"`,
    `git -C ${wt} show HEAD:package.json | python3 -c "import sys, json; print(json.load(sys.stdin)['name'])"`,
    "python3 - <<'EOF'\nimport json\nwith open('package.json', encoding='utf-8') as f:\n    print(json.load(f)['version'])\nEOF",
    "node - <<'EOF'\nconst fs = require('node:fs');\nprocess.stdout.write(fs.readFileSync('package.json', 'utf8'));\nEOF",
    `node -e "console.log(JSON.stringify(require('node:path').parse('${wt}/a.ts')))"`,
  ]);
});

test("Given a verifier, When it fetches plainly from a remote the lead configured, Then it is allowed; a refspec, a prune, a force, a path or a push is denied naming the scratch dir", () => {
  allowed(verifier, [
    `git -C ${wt} fetch -q origin`,
    `git -C ${wt} fetch origin main`,
    "git fetch -q origin && git log --oneline -1",
    `git -C ${away} fetch --quiet origin`,
  ]);
  denied(
    verifier,
    [
      `git -C ${wt} fetch origin main:main`,
      `git -C ${wt} fetch origin +refs/heads/main:refs/remotes/origin/main`,
      `git -C ${wt} fetch --prune origin`,
      `git -C ${wt} fetch -f origin main`,
      `git -C ${wt} fetch /tmp/elsewhere`,
      `git -C ${wt} push origin feature/a`,
    ],
    `may write only in its scratch dir ${path.join(git(lead, "rev-parse", "--show-toplevel"), ".workit-scratch")}`,
  );
});

test("Given a verifier, When it writes into its own session scratchpad, a Workit worktree's scratch of another repository or /dev/null, Then it is allowed; /tmp at large, another session's dir, the candidate and the lead's checkout stay denied", () => {
  // Claude Code's layout: <tmp>/claude-<uid>/<project>/<session id>/scratchpad. Nothing is written.
  const host = path.join(os.tmpdir(), `claude-${process.pid}`);
  const pad = path.join(host, "-proj", SESSION, "scratchpad");
  allowed(verifier, [
    `mkdir -p ${pad} && git -C ${wt} diff main > ${path.join(pad, "d.patch")}`,
    `echo x > ${path.join(away, ".workit-scratch", "probe.txt")}`,
    `git -C ${wt} log | tee /dev/null`,
  ]);
  denied(
    verifier,
    [
      `echo x > ${path.join(root, "other-session", "scratchpad", "a.txt")}`,
      `echo x > ${path.join(host, "-proj", "other-session", "a.txt")}`,
      `echo x > ${path.join(root, "x", SESSION, "a.txt")}`,
      `echo x > ${path.join(os.tmpdir(), SESSION, "a.txt")}`,
      `echo x > ${path.join(root, `${SESSION}-not`, "a.txt")}`,
      `echo x > ${path.join(wt, "a.ts")}`,
      `echo x > ${path.join(lead, "package.json")}`,
      `echo x > ${path.join(os.homedir(), "notes.txt")}`,
      `echo x > ${path.join(away, "a.ts")}`,
    ],
    "may write only in its scratch dir",
  );
});

test("Given a verifier, When it runs workit verbs, Then they pass: a judge's workit calls are not confined (#1048)", () => {
  allowed(verifier, [
    "workit grant show",
    "workit ledger show",
    "workit lease status",
    "workit task show",
    "workit task list",
    "workit doctor --json",
    `workit ledger verdict verified --cwd ${wt} --kind unit --branch feature/a --how x`,
  ]);
  // A user-only verb is asked of the user before confinement judges it: never allowed outright.
  for (const command of ["workit grant set x", "workit approve x", "workit ledger void x"])
    expect(verifier(command)?.permissionDecision, command).toBeDefined();
});

test("Given an implementer in its worktree, When it sets W=$(pwd) and loops over a glob to read, Then it is allowed; a write through $(pwd) lands in its worktree", () => {
  allowed(implementer, [
    `W=$(pwd); for f in *.ts; do grep x "$f"; done`,
    `W=$(pwd); echo a > $W/notes.txt`,
    `find . -name '*.ts' | while read f; do grep -c x "$f"; done`,
  ]);
  denied(implementer, [`cd ${lead}; W=$(pwd); echo a > $W/x`], "is bound to the worktree");
});

// #880: read-only one-liners the fail-closed rules still refused, and the escapes around them.
test("Given a verifier or an implementer, When an inline script only reads through an f-string, a template literal, a comment, a division, a string's .replace, .to_bytes or a Map's .delete, Then the hook allows it", () => {
  const reads = [
    `python3 -c "x=1; print(f'x={x}')"`,
    `python3 -c "import json; d=json.load(open('package.json')); print(f\\"{d['name']}@{d['version']}\\")"`,
    "python3 - <<'EOF'\nimport json\n# the candidate's version\nprint(json.load(open('package.json'))['version'])\nEOF",
    "node -e 'const p=require(\"./package.json\"); console.log(`${p.name}@${p.version}`)'",
    "node - <<'EOF'\n// the candidate's version\n/* it's read-only */\nconsole.log(require('./package.json').version)\nEOF",
    `python3 -c "a=[1,2]; print(len(a) / 2, 'half')"`,
    `node -e "console.log(4 / 2, 'x')"`,
    `python3 -c "from pathlib import Path; p='package.json'; print(Path(p).read_text().replace('a','b'))"`,
    `python3 -c "print((5).to_bytes(2,'big'))"`,
    `node -e "console.log(new Map().delete(1))"`,
    `node --print="require('./package.json').name"`,
  ].filter((command) => process.platform !== "win32" || !command.includes("\\"));
  allowed(verifier, reads);
  allowed(
    implementer,
    reads.map((command) => `cd ${lead} && ${command}`),
  );
});

/** The modules a `python3` here names as its standard library, or [] with no Python 3.10+. */
const pythonModules = (): string[] => {
  for (const python of ["python3", "python"]) {
    const result = spawnSync(
      python,
      ["-c", "import sys; print(' '.join(sorted(sys.stdlib_module_names)))"],
      {
        encoding: "utf8",
      },
    );
    if (result.status === 0) return result.stdout.trim().split(/\s+/);
  }
  return [];
};

test("Given every module in Python's sys.stdlib_module_names and Node's builtinModules, When inline code imports one outside the tables, Then it is a writer; one inside runs", () => {
  const cwd = realpathSync(lead);
  const writes = (command: string, runner: string) =>
    shellMutationTargets(cwd, command, "posix", true).includes(
      path.join(cwd, `.workit-runs-${runner}`),
    );
  const python = new Set(
    "json re math collections itertools functools datetime time hashlib base64 glob fnmatch csv io string textwrap statistics difflib shlex pprint typing ast tomllib configparser pathlib os sys".split(
      " ",
    ),
  );
  const names = pythonModules();
  const refused = names.filter((name) => {
    const writer = writes(`python3 -c "import ${name}"`, "python3");
    expect(writer, name).toBe(!python.has(name));
    return writer;
  }).length;
  const node = new Set(
    "path os url util crypto assert zlib querystring readline buffer fs fs/promises".split(" "),
  );
  const builtins = builtinModules.filter((module) => !module.includes(":"));
  const refusedNode = builtins.filter((name) =>
    [name, `node:${name}`]
      .map((spelled) => {
        const writer = writes(`node -e "require('${spelled}')"`, "node");
        // `fs` taken whole reaches every member: only a member or a binding is read.
        expect(writer, spelled).toBe(!node.has(name) || name.startsWith("fs"));
        return writer && !node.has(name);
      })
      .every(Boolean),
  ).length;
  // `node -e` has each builtin module as a global: one outside the tables is refused there too.
  for (const name of builtins.filter(
    (module) => /^[a-z_]\w*$/.test(module) && module !== "console",
  ))
    expect(writes(`node -e "${name}.x()"`, "node"), name).toBe(!node.has(name) || name === "fs");
  console.log(
    `property: Python ${refused} of ${names.length} refused; Node ${refusedNode} of ${builtins.length} refused`,
  );
  expect(refused).toBeGreaterThan(names.length - python.size - 1);
  expect(refusedNode).toBe(builtins.filter((name) => !node.has(name)).length);
});

// #880: the path a link command creates is a write target, also inside `cmd /c` and pwsh scripts.
test("Given ln, mklink or New-Item making a link, When a judge or an implementer runs it in the lead's checkout, Then it is denied; in the implementer's worktree or the judge's scratch it runs", () => {
  const links = [
    "ln -s src lnk",
    "ln src/a.txt lnk",
    "ln -st sub src",
    "mklink /J lnk src",
    `cmd /c "mklink /D lnk src"`,
    `cmd /c "cd sub && mklink /H lnk a.txt"`,
    `pwsh -c "New-Item -ItemType SymbolicLink -Path lnk -Target src"`,
    `pwsh -c "ni lnk -ItemType Junction -Value src"`,
    `powershell -Command "New-Item -ItemType:HardLink -Path:lnk -Target:a.txt"`,
    `pwsh -c "New-Item -ItemType SymbolicLink -Value src lnk"`,
  ];
  denied(verifier, links, "workit scratch confinement: verifier ver-reads");
  denied(
    implementer,
    links.map((command) => `cd ${lead} && ${command}`),
    "workit worktree confinement: implementer impl-reads",
  );
  allowed(implementer, links);
  const scratch = path.join(git(lead, "rev-parse", "--show-toplevel"), ".workit-scratch");
  allowed(
    verifier,
    links.map((command) => `cd ${scratch} && ${command}`),
  );
});
