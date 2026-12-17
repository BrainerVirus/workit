// #1204 S1: effectsOf resolves a shell command's effects once (variables,
// cd, wrappers, nested scripts, /dev/null, the host scratchpad, git config).
// Each row is one call, no hook process and no temp dirs (fs is injected).
// Commands are written POSIX-style; an expected path is that text resolved
// on the platform the test runs on (`/tmp/x` is `D:\\tmp\\x` on Windows).
import { describe, expect, test } from "bun:test";
import path from "node:path";
import { effectsOf } from "@/packages/workit-core/src/hooks/shell-effects";
import type { EffectsEnv, EffectsFs } from "@/packages/workit-core/src/hooks/shell-effects";

const P = (posix: string) => path.resolve(posix);

const ctx = (extra: Partial<EffectsEnv> = {}): EffectsEnv => ({
  cwd: P("/home/u/repo-x"),
  env: { HOME: P("/home/u"), TMPDIR: P("/tmp") },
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
    expect(effects.removes).toEqual([{ raw: "$D", abs: P("/tmp/x"), cause: "tmp", segment: 1 }]);
    expect(effects.unresolved).toEqual([]);
  });

  test("a variable the chain never set and the env lacks is an unset fact", () => {
    const effects = of("rm -rf $S");
    expect(effects.removes).toEqual([{ raw: "$S", abs: null, segment: 0 }]);
    expect(effects.unresolved).toEqual([{ kind: "var-unset", word: "$S", segment: 0 }]);
  });

  test("a variable only the process env sets is not followed (decision 420f3463)", () => {
    const effects = of("rm -rf $S", { env: { HOME: P("/home/u"), S: P("/tmp/s") } });
    expect(effects.removes[0].abs).toBeNull();
    expect(effects.unresolved).toEqual([{ kind: "var-opaque", word: "$S", segment: 0 }]);
  });

  test("cd into a variable's dir moves what a relative path names", () => {
    const effects = of("H=/tmp/h; cd $H/copy && rm -f .git");
    expect(effects.removes.map((item) => item.abs)).toEqual([P("/tmp/h/copy/.git")]);
    expect(effects.unresolved).toEqual([]);
  });

  test("an assignment before || is not trusted where the other branch reads it", () => {
    const effects = of("A=/tmp/a || rm -rf $A");
    expect(effects.removes).toEqual([{ raw: "$A", abs: null, segment: 1 }]);
    expect(effects.unresolved).toEqual([{ kind: "var-opaque", word: "$A", segment: 1 }]);
    expect(of("A=/tmp/a && rm -rf $A").removes[0].abs).toBe(P("/tmp/a"));
  });

  test("an unknown variable in an argument that is no path is not a fact", () => {
    const effects = of("echo $X");
    expect(effects.unresolved).toEqual([]);
    expect(effects.commands[0].argv).toEqual(["echo", "$X"]);
  });

  test("~ is the env's HOME, unknown without one", () => {
    expect(of("rm -rf ~/x").removes[0].abs).toBe(P("/home/u/x"));
    const homeless = of("rm -rf ~/x", { env: {} });
    expect(homeless.removes[0].abs).toBeNull();
    expect(homeless.unresolved).toEqual([{ kind: "var-unset", word: "$HOME", segment: 0 }]);
  });

  test("a single-quoted $ is literal", () => {
    expect(of("rm '$D'").removes[0].abs).toBe(P("/home/u/repo-x/$D"));
  });

  test("find -exec rm removes under its root; {} is a glob fact", () => {
    const effects = of("find /tmp/w -name x -exec rm -f {} +");
    expect(effects.removes.map((item) => item.abs)).toEqual([P("/tmp/w")]);
    expect(effects.unresolved).toEqual([{ kind: "glob", word: "{}", segment: 0 }]);
  });

  test("a redirect to /dev/null is a dev-null write", () => {
    expect(of("cmd > /dev/null 2>&1").writes).toEqual([
      { raw: "/dev/null", abs: "/dev/null", cause: "dev-null", segment: 0 },
    ]);
  });

  test("a write under the host scratchpad is caused scratch", () => {
    const scratch = "/tmp/claude-1000/p/scratchpad";
    const effects = of(`mkdir -p ${scratch}/a`, { scratchDirs: [P(scratch)] });
    expect(effects.writes).toEqual([
      { raw: `${scratch}/a`, abs: P(`${scratch}/a`), cause: "scratch", segment: 0 },
    ]);
  });

  test("temp and scratch roots resolve only when a path needs a cause (#1231)", () => {
    const resolutions = (command: string) => {
      let count = 0;
      const effects = of(command, {
        scratchDirs: [P("/tmp/claude-1000/p/scratchpad")],
        fs: { realpath: (file) => (count++, file), exists: () => true },
      });
      return { count, effects };
    };
    expect(resolutions("echo hi && git status").count).toBe(0);

    const one = resolutions("rm -rf /tmp/a");
    const two = resolutions("rm -rf /tmp/a /tmp/b");
    expect(two.effects.removes.map((effect) => effect.cause)).toEqual(["tmp", "tmp"]);
    // The roots resolve once per call; each further path adds only its own.
    expect(two.count - one.count).toBe(1);
  });

  test("a /tmp path that embeds the repo path is under tmp, not the repo (#1185)", () => {
    const [removed] = of("rm -rf /tmp/-home-u-repo-x").removes;
    expect(removed).toEqual({
      raw: "/tmp/-home-u-repo-x",
      abs: P("/tmp/-home-u-repo-x"),
      cause: "tmp",
      segment: 0,
    });
  });

  test("containment uses the real path: a link out of /tmp is not tmp", () => {
    const fs = {
      exists: (file: string) => file === P("/tmp/link"),
      realpath: (file: string) => (file === P("/tmp/link") ? P("/home/u/repo-x/.git") : file),
    };
    const [removed] = of("rm -rf /tmp/link/workit", { fs }).removes;
    expect(removed.abs).toBe(P("/tmp/link/workit"));
    expect(removed.cause).toBeUndefined();
  });

  test("a for list gives one path per value", () => {
    const effects = of("for d in a b; do rm -rf $d; done");
    expect(effects.removes.map((item) => item.abs)).toEqual([
      P("/home/u/repo-x/a"),
      P("/home/u/repo-x/b"),
    ]);
  });
});

describe("git", () => {
  test("git fetch runs no hooks and writes nothing", () => {
    const effects = of("git fetch -q origin");
    expect(effects.git).toEqual([
      {
        dir: P("/home/u/repo-x"),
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
    expect(of("cd /tmp/a && git -C b status").git[0].dir).toBe(P("/tmp/a/b"));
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

  test("an unquoted heredoc body's substitutions run; a quoted delimiter's body is text", () => {
    expect(argvs("cat <<EOF\n$(rm -rf build) `make test`\nEOF")).toEqual([
      "cat",
      "rm -rf build",
      "make test",
    ]);
    expect(argvs("cat <<-EOF\n\t$(echo $(make test))\n\tEOF")).toEqual([
      "cat",
      "echo $(make test)",
      "make test",
    ]);
    for (const delimiter of ["'EOF'", '"EOF"', "\\EOF", 'E"OF"'])
      expect(argvs(`cat <<${delimiter}\n$(rm -rf build)\nEOF`), delimiter).toEqual(["cat"]);
    expect(argvs("cat <<EOF\n\\$(rm -rf build)\nEOF")).toEqual(["cat"]);
  });

  test("PowerShell: a `$( )` in a double-quoted string or here-string runs; single quotes are text", () => {
    const ps = (command: string) => argvs(command, { dialect: "powershell" });
    expect(ps('echo "== $i: $(npx playwright test)"')).toEqual([
      "playwright test",
      "echo == $i: $(npx playwright test)",
    ]);
    expect(ps('echo "$(git commit -m "x")"')).toContain("git commit -m x");
    expect(ps('$x = @"\n$(rm -rf build)\n"@')).toContain("rm -rf build");
    expect(ps("echo '$(rm -rf build)'")).toEqual(["echo $(rm -rf build)"]);
    expect(ps('echo "`$(rm -rf build)"')).toEqual(["echo $(rm -rf build)"]);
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

/** A filesystem where `dirs` exist and each `links` key is a link to its value. */
const linked = (dirs: string[], links: Record<string, string>): EffectsFs => {
  const real = (file: string) => links[file] ?? file;
  const known = new Set([...dirs, ...Object.keys(links)].map(P));
  return {
    exists: (file) => known.has(file) || path.parse(file).root === file,
    realpath: (file) => real(file),
  };
};

describe("a cd that may not run leaves the directory unknown (verifier mxq5wher #1)", () => {
  test.each([
    ["true || cd /; rm x", 2],
    ["if x; then cd /; fi; rm .git/workit", 3],
    ["while x; do cd /; done; rm y", 3],
    ["cd / & rm z", 1],
    ["cd / | cat; rm w", 2],
    ["false && cd /; rm x", 2],
    ["case $x in a) cd /;; esac; rm y", 4],
  ])("%s", (command, segment) => {
    const effects = of(command);
    expect(effects.removes).toEqual([
      expect.objectContaining({ abs: null, segment }) as unknown as (typeof effects.removes)[0],
    ]);
    expect(effects.unresolved.map((item) => item.kind)).toContain("cd-unknown");
  });

  test("a cd into a directory that is not there fails: the shell stays where it was", () => {
    const effects = of("cd /nonexist; rm x");
    expect(effects.removes[0].abs).toBeNull();
    expect(effects.unresolved.map((item) => item.kind)).toContain("cd-unknown");
    const there = of("cd /a; rm x", { fs: linked(["/a"], {}) });
    expect(there.removes[0].abs).toBe(P("/a/x"));
  });

  test("an assignment in a brace group or an if condition is not definite", () => {
    expect(of("A=/x; { A=/repo; }; rm $A").removes[0].abs).toBeNull();
    expect(of("A=/x; if A=/repo; then :; fi; rm $A").removes[0].abs).toBeNull();
  });

  test("a subshell's cd does not leak", () => {
    expect(of("( cd / ); rm v").removes[0].abs).toBe(P("/home/u/repo-x/v"));
  });

  test("a cd after && holds for the rest of its && chain only", () => {
    expect(of("cd /a && rm b").removes[0].abs).toBe(P("/a/b"));
    expect(of("cd /a && cd b && rm c").removes[0].abs).toBe(P("/a/b/c"));
    expect(of("cd /a && cd b; rm c").removes[0].abs).toBeNull();
  });
});

describe("`..` after a link resolves on the real filesystem (verifier mxq5wher #2)", () => {
  const scratch = "/tmp/claude-1000/p/scratchpad";
  const fs = linked(
    [
      "/tmp",
      "/tmp/claude-1000",
      "/tmp/claude-1000/p",
      scratch,
      "/home/u/repo-x",
      "/home/u/repo-x/.git",
    ],
    {
      [P(`${scratch}/link`)]: P("/home/u/repo-x/.git"),
      [P("/tmp/l")]: P("/home/u/repo-x"),
    },
  );
  const linkedOf = (command: string) => of(command, { fs, scratchDirs: [P(scratch)] });

  test("rm <scratch>/link/../x is the repo's x, not scratch", () => {
    const [removed] = linkedOf(`rm ${scratch}/link/../x`).removes;
    expect(removed.abs).toBe(P("/home/u/repo-x/x"));
    expect(removed.cause).toBeUndefined();
  });

  test("rm /tmp/l/../y is beside the repo, not under /tmp", () => {
    const [removed] = linkedOf("rm /tmp/l/../y").removes;
    expect(removed.abs).toBe(P("/home/u/y"));
    expect(removed.cause).toBeUndefined();
  });

  test("a relative ../ from a cd into a link steps out of its target", () => {
    expect(linkedOf(`cd ${scratch}/link; rm ../x`).removes[0].abs).toBe(P("/home/u/repo-x/x"));
  });

  test("cd is logical, as the shell's is; cd -P is not", () => {
    expect(linkedOf(`cd ${scratch}/link/..; rm x`).removes[0].abs).toBe(P(`${scratch}/x`));
    expect(linkedOf(`cd -P ${scratch}/link/..; rm x`).removes[0].abs).toBe(P("/home/u/repo-x/x"));
  });

  test("a link that cannot be read before a .. is unknown", () => {
    const broken: EffectsFs = {
      exists: () => true,
      realpath: (file) => {
        if (file === P("/tmp/bad")) throw new Error("EACCES");
        return file;
      },
    };
    const effects = of("rm /tmp/bad/../z", { fs: broken });
    expect(effects.removes[0].abs).toBeNull();
    expect(effects.unresolved).toEqual([{ kind: "link", word: "/tmp/bad/../z", segment: 0 }]);
  });
});

describe("special parameters are never path text (verifier mxq5wher #3)", () => {
  test.each(["$@", "${@}/x", "$*", "$$", "$?", "$!", "$#", "$-", "${#x}", "$1", "${2:-/tmp/x}"])(
    "rm -rf %s",
    (word) => {
      const effects = of(`rm -rf ${word}`);
      expect(effects.removes.map((item) => item.abs)).toEqual([null]);
      expect(effects.unresolved.map((item) => item.kind)).toEqual(["var-opaque"]);
    },
  );
});

describe("a command decided when it runs is a fact, never nothing (verifier mxq5wher #4)", () => {
  test.each([
    ["eval $X", "substitution", "eval"],
    ['eval "$(echo rm -rf /x)"', "substitution", "eval"],
    ["$X -rf a", "substitution", "$x"],
    ["${X:-rm} a", "substitution", "${x:-rm}"],
    ['bash -c "$(cat f)"', "substitution", "bash"],
    ["sh -c $X", "substitution", "sh"],
    ["bash script.sh", "opaque-wrapper", "bash"],
    ["source f", "opaque-wrapper", "source"],
    [". f", "opaque-wrapper", "."],
    ["source <(echo rm -rf x)", "substitution", "source"],
  ])("%s", (command, kind, name) => {
    const effects = of(command);
    expect(effects.unresolved.map((item) => item.kind as string)).toContain(kind);
    expect(effects.commands[0].name).toBe(name);
    expect(effects.removes).toEqual([]);
  });

  test("after an eval or source of unknown text, relative paths are unknown", () => {
    expect(of("source f; rm x").removes[0].abs).toBeNull();
    expect(of("eval $X; rm x").removes[0].abs).toBeNull();
  });

  test("an escaped $ in eval is read by the script eval runs", () => {
    const effects = of('eval "rm -rf \\$A"');
    expect(effects.removes.map((item) => item.abs)).toEqual([null]);
    expect(effects.unresolved).toEqual([{ kind: "var-unset", word: "$A", segment: 0 }]);
  });

  test("a literal eval is followed, and its cd moves the shell", () => {
    const effects = of("eval 'cd /tmp/e'; rm x", { fs: linked(["/tmp", "/tmp/e"], {}) });
    expect(effects.removes[0].abs).toBe(P("/tmp/e/x"));
  });

  test("a PowerShell variable is set, to a value not followed", () => {
    for (const command of [
      "$env:X='/tmp/r'; Remove-Item $env:X",
      "$p = '/tmp/r'; Remove-Item $p",
    ]) {
      const effects = of(command, { dialect: "powershell" });
      expect(effects.removes.map((item) => item.abs)).toEqual([null]);
      expect(effects.unresolved.map((item) => item.kind)).toEqual(["var-opaque"]);
      expect(effects.commands.map((facts) => facts.name)).toEqual(["remove-item"]);
    }
  });

  test("busybox runs its applet", () => {
    expect(of("busybox rm -rf /tmp/b").removes[0].abs).toBe(P("/tmp/b"));
  });

  test("a -c script in single quotes is still read", () => {
    expect(of("bash -c 'rm -rf /tmp/q'").removes[0].abs).toBe(P("/tmp/q"));
  });
});
