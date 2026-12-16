// #1204 S1: effectsOf resolves a shell command's effects once (variables,
// cd, wrappers, nested scripts, /dev/null, the host scratchpad, git config).
// Each row is one call, no hook process and no temp dirs (fs is injected).
import { describe, expect, test } from "bun:test";
import { effectsOf } from "@/packages/workit-core/src/hooks/shell-effects";
import type { EffectsEnv } from "@/packages/workit-core/src/hooks/shell-effects";

const ctx = (extra: Partial<EffectsEnv> = {}): EffectsEnv => ({
  cwd: "/home/u/repo-x",
  env: { HOME: "/home/u", TMPDIR: "/tmp" },
  dialect: "posix",
  fs: { realpath: (file) => file, exists: () => false },
  ...extra,
});

const of = (command: string, extra?: Partial<EffectsEnv>) => effectsOf(command, ctx(extra));
const argvs = (command: string, extra?: Partial<EffectsEnv>) =>
  of(command, extra).commands.map((facts) => facts.argv.join(" "));

describe("paths", () => {
  test("an in-chain assignment is followed into the path it removes (#1185)", () => {
    const effects = of("D=/tmp/x; rm -rf $D");
    expect(effects.removes).toEqual([{ raw: "$D", abs: "/tmp/x", cause: "tmp", segment: 1 }]);
    expect(effects.unresolved).toEqual([]);
  });

  test("a variable the chain never set and the env lacks is an unset fact", () => {
    const effects = of("rm -rf $S");
    expect(effects.removes).toEqual([{ raw: "$S", abs: null, segment: 0 }]);
    expect(effects.unresolved).toEqual([{ kind: "var-unset", word: "$S", segment: 0 }]);
  });

  test("a variable only the process env sets is not followed (decision 420f3463)", () => {
    const effects = of("rm -rf $S", { env: { HOME: "/home/u", S: "/tmp/s" } });
    expect(effects.removes[0].abs).toBeNull();
    expect(effects.unresolved).toEqual([{ kind: "var-opaque", word: "$S", segment: 0 }]);
  });

  test("cd into a variable's dir moves what a relative path names", () => {
    const effects = of("H=/tmp/h; cd $H/copy && rm -f .git");
    expect(effects.removes.map((item) => item.abs)).toEqual(["/tmp/h/copy/.git"]);
    expect(effects.unresolved).toEqual([]);
  });

  test("an assignment before || is not trusted where the other branch reads it", () => {
    const effects = of("A=/tmp/a || rm -rf $A");
    expect(effects.removes).toEqual([{ raw: "$A", abs: null, segment: 1 }]);
    expect(effects.unresolved).toEqual([{ kind: "var-opaque", word: "$A", segment: 1 }]);
    expect(of("A=/tmp/a && rm -rf $A").removes[0].abs).toBe("/tmp/a");
  });

  test("an unknown variable in an argument that is no path is not a fact", () => {
    const effects = of("echo $X");
    expect(effects.unresolved).toEqual([]);
    expect(effects.commands[0].argv).toEqual(["echo", "$X"]);
  });

  test("~ is the env's HOME, unknown without one", () => {
    expect(of("rm -rf ~/x").removes[0].abs).toBe("/home/u/x");
    const homeless = of("rm -rf ~/x", { env: {} });
    expect(homeless.removes[0].abs).toBeNull();
    expect(homeless.unresolved).toEqual([{ kind: "var-unset", word: "$HOME", segment: 0 }]);
  });

  test("a single-quoted $ is literal", () => {
    expect(of("rm '$D'").removes[0].abs).toBe("/home/u/repo-x/$D");
  });

  test("find -exec rm removes under its root; {} is a glob fact", () => {
    const effects = of("find /tmp/w -name x -exec rm -f {} +");
    expect(effects.removes.map((item) => item.abs)).toEqual(["/tmp/w"]);
    expect(effects.unresolved).toEqual([{ kind: "glob", word: "{}", segment: 0 }]);
  });

  test("a redirect to /dev/null is a dev-null write", () => {
    expect(of("cmd > /dev/null 2>&1").writes).toEqual([
      { raw: "/dev/null", abs: "/dev/null", cause: "dev-null", segment: 0 },
    ]);
  });

  test("a write under the host scratchpad is caused scratch", () => {
    const scratch = "/tmp/claude-1000/p/scratchpad";
    const effects = of(`mkdir -p ${scratch}/a`, { scratchDirs: [scratch] });
    expect(effects.writes).toEqual([
      { raw: `${scratch}/a`, abs: `${scratch}/a`, cause: "scratch", segment: 0 },
    ]);
  });

  test("a /tmp path that embeds the repo path is under tmp, not the repo (#1185)", () => {
    const [removed] = of("rm -rf /tmp/-home-u-repo-x").removes;
    expect(removed).toEqual({
      raw: "/tmp/-home-u-repo-x",
      abs: "/tmp/-home-u-repo-x",
      cause: "tmp",
      segment: 0,
    });
  });

  test("containment uses the real path: a link out of /tmp is not tmp", () => {
    const fs = {
      exists: (file: string) => file === "/tmp/link",
      realpath: (file: string) => (file === "/tmp/link" ? "/home/u/repo-x/.git" : file),
    };
    const [removed] = of("rm -rf /tmp/link/workit", { fs }).removes;
    expect(removed.abs).toBe("/tmp/link/workit");
    expect(removed.cause).toBeUndefined();
  });

  test("a for list gives one path per value", () => {
    const effects = of("for d in a b; do rm -rf $d; done");
    expect(effects.removes.map((item) => item.abs)).toEqual([
      "/home/u/repo-x/a",
      "/home/u/repo-x/b",
    ]);
  });
});

describe("git", () => {
  test("git fetch runs no hooks and writes nothing", () => {
    const effects = of("git fetch -q origin");
    expect(effects.git).toEqual([
      {
        dir: "/home/u/repo-x",
        argv: ["fetch", "-q", "origin"],
        sub: "fetch",
        configOverrides: [],
        env: {},
        runsHooks: false,
      },
    ]);
    expect([...effects.writes, ...effects.removes]).toEqual([]);
  });

  test("-c core.hooksPath on commit is an override on a hook verb", () => {
    const [git] = of("git -c core.hooksPath=/dev/null commit -m x").git;
    expect(git.configOverrides).toEqual([{ key: "core.hookspath", value: "/dev/null", via: "-c" }]);
    expect(git.runsHooks).toBe(true);
  });

  test("git config --global core.hooksPath is a config write, global", () => {
    const [git] = of("git config --global core.hooksPath /x").git;
    expect(git.configOverrides).toEqual([
      { key: "core.hookspath", value: "/x", via: "config-write", scope: "global" },
    ]);
    expect(of("git config --unset core.hooksPath").git[0].configOverrides).toEqual([
      { key: "core.hookspath", value: null, via: "config-write", scope: "local" },
    ]);
    expect(of("git config core.hooksPath").git[0].configOverrides).toEqual([]);
  });

  test.each(["pull", "rebase"])("git -c core.hooksPath=x %s runs hooks", (verb) => {
    const [git] = of(`git -c core.hooksPath=x ${verb}`).git;
    expect(git.runsHooks).toBe(true);
    expect(git.configOverrides[0].key).toBe("core.hookspath");
  });

  test("GIT_CONFIG_PARAMETERS and GIT_CONFIG_KEY_n are overrides", () => {
    const [git] = of(
      "GIT_CONFIG_PARAMETERS=\"'core.hooksPath'='/x'\" GIT_CONFIG_KEY_0=Core.HooksPath GIT_CONFIG_VALUE_0=/y git rebase",
    ).git;
    expect(git.configOverrides).toEqual([
      { key: "core.hookspath", value: "/y", via: "GIT_CONFIG_KEY" },
      { key: "core.hookspath", value: "/x", via: "GIT_CONFIG_PARAMETERS" },
    ]);
  });

  test("cd and -C move the dir git runs in", () => {
    expect(of("cd /tmp/a && git -C b status").git[0].dir).toBe("/tmp/a/b");
  });
});

describe("commands past wrappers", () => {
  test("timeout -k 5 900 zsh -c runs each part of the script", () => {
    const effects = of("timeout -k 5 900 zsh -c 'go vet && go test'");
    expect(effects.commands.map((facts) => facts.argv.join(" "))).toEqual(["go vet", "go test"]);
    expect(effects.heavy.chain).toBe(true);
  });

  test("env -i A=1 make lint is make lint under A=1", () => {
    const [facts] = of("env -i A=1 make lint").commands;
    expect(facts).toEqual({
      name: "make",
      argv: ["make", "lint"],
      env: { A: "1" },
      wrappers: ["env"],
    });
  });

  test("flock … bash -c 'heavy | tail' is one heavy line, not a chain", () => {
    const effects = of("flock -w 1800 /tmp/l bash -c 'npx playwright test | tail'");
    expect(effects.commands.map((facts) => facts.argv.join(" "))).toEqual([
      "playwright test",
      "tail",
    ]);
    expect(effects.commands[0].wrappers).toEqual(["npx"]);
    expect(effects.heavy.lines.map((facts) => facts.name)).toEqual(["playwright"]);
    expect(effects.heavy.chain).toBe(false);
  });

  test("flock <file> -c '<script>' runs the script", () => {
    expect(argvs("flock /tmp/l -c 'make test'")).toEqual(["make test"]);
  });

  test("a command substitution's commands are listed after its command", () => {
    const effects = of('echo "== round $i: $(npx playwright test)"');
    expect(effects.commands.map((facts) => facts.name)).toEqual(["echo", "playwright"]);
    expect(effects.heavy.chain).toBe(false);
  });

  test("nested scripts past the depth cap are a depth fact", () => {
    const deep = 'bash -c \'bash -c "bash -c \\"bash -c \\\\\\"bash -c true\\\\\\"\\""\'';
    const effects = of(deep);
    expect(effects.opaque).toBe(false);
    expect(effects.unresolved.map((item) => item.kind)).toContain("depth");
  });
});

describe("pgrep/pkill -f", () => {
  test("a pattern in the shell's own command line matches the shell", () => {
    const effects = of('while pgrep -f "workit check --cwd"; do sleep 10; done');
    expect(effects.selfMatch).toEqual([
      { tool: "pgrep", pattern: "workit check --cwd", matchesOwnShell: true },
    ]);
  });

  test("a bracketed pattern does not", () => {
    expect(of("pkill -f '[p]laywright'").selfMatch).toEqual([
      { tool: "pkill", pattern: "[p]laywright", matchesOwnShell: false },
    ]);
  });
});

describe("never throws", () => {
  test("an over-deep unterminated $( nest is opaque", () => {
    const effects = of(`echo ${"$(".repeat(200)}`);
    expect(effects.opaque).toBe(true);
    expect(effects.commands).toEqual([]);
  });

  test("a PowerShell Remove-Item of $env:TEMP is a fact, resolved or not", () => {
    const unset = of("Remove-Item $env:TEMP\\x -Recurse", { dialect: "powershell" });
    expect(unset.removes).toEqual([{ raw: "$env:TEMP\\x", abs: null, segment: 0 }]);
    expect(unset.unresolved).toEqual([{ kind: "var-unset", word: "$env:TEMP", segment: 0 }]);
    const literal = of("Remove-Item -Path C:/w/x -Recurse", { dialect: "powershell" });
    expect(literal.removes).toHaveLength(1);
  });
});
