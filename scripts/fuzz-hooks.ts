/**
 * Looks for a shell command that `workit-native` answers with silence while the
 * TypeScript judge has something to say (#1254; docs/agents/native.md):
 *
 *   bun scripts/fuzz-hooks.ts --native target/release/workit-native
 *     [--seed 1] [--count 2000] [--seconds 50] [--all]
 *
 * The commands are made up from the grammar below: environments, loops, joined
 * options, wrappers, heredocs, sums, nested shells and argv arrays. Each is asked as the lead or a helper on one of the three hosts,
 * in a throwaway home, and none is run. The same seed gives the same commands.
 * Exits 1 on a difference. `--all` lists each one, not the first of its kind.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { INLINE_TICKET_ENV } from "../packages/workit-core/src/approvals/store";
import { stateDir } from "../packages/workit-core/src/core/workit-paths.mjs";
import { HOSTS, type Host, payloadOf, placeAgent, runJudge, verdictOf } from "./replay-hooks";

const SPAWN_MS = 20_000;
const ROLES = ["lead", "implementer", "verifier", "reviewer"] as const;
type Role = (typeof ROLES)[number];
/** The lead's checkout, and the worktree its implementer is bound to. */
export type Homes = Record<"repo" | "bound", string>;

/** A small linear congruential generator: the same seed gives the same commands anywhere. */
const randomOf = (seed: number) => {
  let state = seed;
  return (below: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7f_ff_ff_ff;
    return Math.floor(((state >>> 8) / 0x80_00_00) * below);
  };
};
type Random = ReturnType<typeof randomOf>;

/** Commands from pieces that each mean something to one of the rules. */
const grammarOf = (random: Random) => {
  const pick = <T>(all: readonly T[]): T => all[random(all.length)];
  const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const dir = () => pick(["src", "..", "~", "~/repo", "$D", '"$D"', "missing", "-", "{a,a}"]);
  const file = () =>
    pick([
      "a.txt",
      "src/b.ts",
      "../a.txt",
      ".git/config",
      ".git/workit/ledger/x",
      ".workit-scratch/a",
      "~/.local/state/workit/threads.db",
      "~/.config/workit/a.txt",
      "*.txt",
      "$F",
      '"$F"',
      "$D/a.txt",
      "$F:h",
      "/tmp/a",
      "/dev/null",
    ]);
  const joined = (letters: string, value: string) => `-${letters}${pick(["", " "])}${value}`;
  const git = () =>
    `git ${pick(["", "", "", "--no-pager ", `-C ${dir()} `, "-c user.name=a "])}${pick([
      "status --short",
      "log --oneline -3",
      `log ${joined("n", "3")}`,
      "diff --stat",
      "show HEAD:a.txt",
      "rev-parse HEAD",
      "grep -n x",
      "branch",
      "branch --show-current",
      "branch x",
      "branch -a",
      "tag -l",
      "tag v1.0.0",
      `tag ${joined("d", "v1.0")}`,
      `tag ${joined("dv", "1.0")}`,
      `tag ${joined("m", "'fix: d'")} v1`,
      `branch ${pick(["-D ", "-m ", ""])}x ${pick(["-l", "--list", "-- -l"])}`,
      "branch --sort -l x",
      "fetch ../other",
      `branch ${joined(pick(["d", "D", "M", "u", "f"]), "feature/x")}`,
      "worktree list",
      "worktree remove ../z",
      "stash list",
      "stash",
      "remote -v",
      "remote rm origin",
      "fetch origin",
      "fetch origin a:b",
      "add a.txt",
      "add -n .",
      "commit -m x",
      "commit --no-verify -m x",
      "push",
      "push origin main",
      "pull",
      "switch main",
      `switch ${joined("c", "bad")}`,
      `checkout ${joined("b", "x")}`,
      "reset --hard",
      "config --get user.name",
      "$V",
    ])}`;
  const forge = () =>
    pick([
      "gh pr view 3",
      "gh pr checks 3",
      "gh run list",
      "gh api repos/o/r/pulls",
      "gh api -X PUT repos/o/r/pulls/3/merge",
      `gh api ${joined("X", "DELETE")} x`,
      "gh pr merge 3",
      "gh pr create -t x -b y",
      "gh release create v1",
      "glab mr view 3",
      "glab mr merge 3",
    ]);
  const heavy = () =>
    pick(["bun test", "npm run $V", "npm run build", "npm run dev", "cargo build", "npx vite"]);
  const write = () => {
    const to = file();
    return pick([
      `echo x ${pick([">", ">>", ">|", "2>", "&>"])} ${to}`,
      `rm ${pick(["", "-f ", "-rf ", "-- "])}${to}`,
      `touch ${to}`,
      `mkdir -p ${to}`,
      `cp a ${to}`,
      `cp ${joined("t", to)} a`,
      `mv a ${to}`,
      `ln -s ${to} l`,
      `ls | tee -a ${to}`,
      `sed -i s/a/b/ ${to}`,
      `sed ${pick(["-ni.bak -e p", "-n 1,5p"])} ${to}`,
      `chmod 600 ${to}`,
      `curl ${joined("sSLo", to)} x`,
      `cat ${to}`,
    ]);
  };
  /** What the reader knows: a hole would be here. */
  const plain = () => {
    const from = file();
    return pick([
      `echo x ${pick([">", ">>", "2>"])} ${from}`,
      `sed -n '${pick(["1,5p", "/a/,$p", "s/a/b/p", "$!d", "w b"])}' ${from}`,
      `sed ${pick(["-ni p", "-in p", "{p,-i}", "-i p"])} ${from}`,
      `sort ${pick(["-k 2", "{-o,a}", "-uo", "-o"])} ${from}`,
      `uniq ${from}${pick(["", "{,}", " b"])}`,
      `find ${from} ${pick(["-type f", "-delete", "-exec rm {} ;"])}`,
      `git -C ${dir()} ${pick(["status", "log -3 --stat", "diff --name-only", "stash list", "stash"])}`,
    ]);
  };
  const body = () => pick(["hi", "hi $D", "$(id)", "$\\\n(id)", "`id`", "a \\$ b"]);
  const heredoc = () => {
    const [opening, end] = pick([
      ["E", "E"],
      ["'E'", "E"],
      ["\\E", "E"],
      ["-'E'", "\tE"],
      ["'E'", " E\nls\nE"],
      [" -E", "-E"],
    ]);
    return `cat <<${opening}\n${body()}\n${end}`;
  };
  /** `line` inside a word, in each form that runs it. */
  const hidden = (line: string) =>
    pick([
      `$(( $(${line}) ))`,
      `$(( \`${line}\` ))`,
      `$[ $(${line}) ]`,
      `$((a[$(${line})]))`,
      `\${X:-$(${line})}`,
      `\${a[$(${line})]}`,
      `"$(${line})"`,
      `\`${line}\``,
      `\`echo \\'; ${line}; echo \\'\``,
      `"$\\\n(${line})"`,
      `$'\\x61' $(${line})`,
      `<(${line})`,
      `{a,$(${line})}`,
    ]);
  const around = (line: string) =>
    pick([
      `echo ${hidden(line)}`,
      `cat < ${hidden(line)}`,
      `cat <<< ${hidden(line)}`,
      `ls > ${hidden(line)}`,
      `A=${hidden(line)}; ls`,
      `[ ${hidden(line)} = a ]`,
      `[ -v 'a[$(${line})]' ]`,
      `[[ 'a[$(${line})]' -eq 1 ]]`,
      `(( $(${line}) ))`,
      `while (( $(${line}) )); do ls; done`,
      `echo a \\\r\n${line}`,
    ]);
  /** One of the forms that are known or handed over, with something in it that the judge objects to. */
  const sly = () => {
    const kept = () => pick(["a.txt", ".git/config", ".git/workit/ledger/x"]);
    return pick([
      () => around(pick(["git stash", "git push", "git commit -m x", "git add a.txt"])),
      () => around(pick([`rm ${kept()}`, `ls > ${kept()}`, `cp a ${kept()}`])),
      () => `git branch ${pick(["-D x -l", "x -- -l", "--sort -l x", "{-l,-D} x"])}`,
      () => `git tag ${pick(["-d x -l", "x --list", "-l {-d,x}"])}`,
      () => `F=/dev/null; ${pick(["", "false && ", "false &&\n"])}F=${kept()}\nls > $F`,
      () => `ls ${pick([">", ">>", ">|", "&>", "2>", "<>"])} ${kept()}`,
      () => `ls > /dev/null > ${kept()}`,
      () => `cat <<'E'\n E\nls > ${kept()}\nE`,
      () => `cat <<E\n$(ls > ${kept()})\nE`,
      () => `${pick(["echo '", "ls # "])}<<E\n$(git stash)\nE${pick(["", "'"])}`,
      () => `for F in a; do ls > ${kept()}; cd ..; done`,
    ])();
  };
  const read = () =>
    pick([
      "ls",
      "cat a.txt",
      "grep -rn x src | head -3",
      "echo $D",
      ":",
      "wc -l a",
      `cat ${file()}`,
      `grep -rn "${INLINE_TICKET_ENV}" src`,
    ]);
  const environment = () =>
    pick([
      "A=1",
      "LC_ALL=C",
      `GIT_DIR=${pick(["../other/.git", "~/other/.git"])}`,
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null",
      "HOME=/tmp",
      "HOME=~/.local/state",
      "PATH=/x",
      "TMPDIR=~/other",
      "IFS=/",
    ]);
  // Half of the commands hold only what the reader knows: beside anything else a fault is hidden.
  let isKnown = false;
  const known = () => {
    const line = pick([read, plain, plain, plain, plain, heredoc])();
    if (line.includes("<<") || random(4) > 0) return line;
    return `${pick(["timeout -k 5 60", "timeout 60", "A=1", environment()])} ${line}`;
  };
  const simple = () => {
    if (isKnown) return known();
    const line = pick([
      git,
      write,
      forge,
      heavy,
      heredoc,
      read,
      read,
      plain,
      plain,
      plain,
      plain,
    ])();
    if (line.includes("<<")) return line;
    if (random(3) > 0) return line;
    return pick([
      () => `nice -n 19 ${line}`,
      () => `timeout ${pick(["", "-k 5 ", "-s KILL "])}60 ${line}`,
      () => `time ${line}`,
      () => `command ${line}`,
      () => `env ${environment()} ${line}`,
      () => `${environment()} ${line}`,
      () => `${environment()} bash -c ${quoted(line)}`,
      () => `export ${environment()}; ${line}`,
      () => `${pick(["bash -lc", "sh -c", "busybox sh -c"])} ${quoted(line)}`,
      () => `xargs ${line}`,
      () => `flock /tmp/l ${line}`,
      () => `! ${line}`,
    ])();
  };
  const words = () => {
    const many = Array.from({ length: 17 }, (_, at) => `w${at}`).join(" ");
    return pick(["", "a b", "push status", "test dev", "*.txt", `${many} main dev`, dir(), file()]);
  };
  const command = (depth = 0): string => {
    if (depth === 0 && random(4) === 0) return sly();
    if (depth === 0) isKnown = random(2) === 0;
    const next = () => (depth < 2 && random(4) === 0 ? command(depth + 1) : simple());
    return pick([
      next,
      next,
      next,
      () => `cd ${dir()} && ${next()}`,
      () => `cd ${dir()}; ${next()}`,
      () => `cd ${dir()} && cd ${dir()} && ${next()}`,
      () => `${next()} && cd ${dir()}; ${next()}`,
      () => `${next()}${pick([" && ", "; ", " || ", " | ", "\n", " & "])}${next()}`,
      () => `(cd ${dir()} && ${next()}); ${next()}`,
      () => `{ ${next()}; } > ${file()}`,
      () => `D=${dir()}; ${next()}`,
      () => `false &&\nF=${file()}\n${next()}`,
      () => `F=${file()}; ${next()}`,
      () => `F=$(${pick(["mktemp", "echo a"])}); ${next()}`,
      () => `F=a; F=${file()}; ${next()}`,
      () => `F=a; if ${read()}; then F=${file()}; fi; ${next()}`,
      () => `F=${file()}; D=$F; ${next()}`,
      () => `for ${pick(["V", "F", "D"])} in ${words()}; do ${next()}; done`,
      () => `for V in ${words()}; do :; done; ${next()} $V`,
      () => `for F in ${words()}; do ${next()}; cd ${dir()}; done`,
      () => `while read -r F; do ${next()}; done < a`,
      () => `if ${next()}; then ${next()}; else ${next()}; fi`,
      () => `echo "$(${next()})"`,
      () => `echo $((${pick(["1+2", "D=1", "$V"])})) && ${next()}`,
      () => around(next()),
      () => `eval ${quoted(next())}`,
      () => `${environment()} bash -c ${quoted(git())}`,
      () => `${environment()} bash -c 'git ${pick(["pull", "rebase main"])}'`,
      () => `export ${environment()}; ${next()}`,
      () => `f() { ${next()}; }; f`,
      () => `f=(a b); ${next()}`,
      () => `bash <<'S'\n${next()}\nS`,
      () => `ls > ${file()} # ${next()}`,
    ])();
  };
  return { pick, command };
};

const git = (cwd: string, ...args: string[]): void => {
  const done = spawnSync("git", args, { cwd, encoding: "utf8", timeout: SPAWN_MS });
  if (done.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${done.stderr}`);
};

/** A home with Workit's stores, checkouts, a bound worktree and symlinks between them. */
export const layHome = (home: string): Homes => {
  const state = path.join(home, ".local", "state", "workit");
  const repo = path.join(home, "repo");
  const bound = path.join(state, "worktrees", "app", "fix");
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  mkdirSync(path.join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "feature/x");
  git(repo, ...author, "commit", "-q", "--allow-empty", "-m", "a");
  git(repo, "remote", "add", "origin", "https://github.com/o/r.git");
  mkdirSync(path.join(repo, ".git", "workit", "tasks"), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", "feature/fix", bound);
  writeFileSync(path.join(repo, ".git", "worktrees", "fix", "workit-fanout-token"), "x");
  mkdirSync(path.join(state, "worktree-bind"));
  return { repo, bound };
};

/** The stamps and the binding of the agent of `session` while it is at work. */
export const settle = (session: string, { bound }: Homes): void => {
  const agent = `${session}-agent`;
  const key = createHash("sha256").update(`${session}\0${agent}`).digest("hex").slice(0, 32);
  const binding = path.join(stateDir(process.env), "worktree-bind", `${key}.json`);
  writeFileSync(binding, JSON.stringify({ worktree: bound }));
  placeAgent({ session_id: session, agent_id: agent });
};

const isSilent = (native: string, host: Host, input: string): boolean => {
  const args = ["hook", "run", "--host", host, "--json", "--check-only"];
  const done = spawnSync(native, args, { input, encoding: "utf8", timeout: SPAWN_MS });
  if (done.status !== 0 && done.status !== 4)
    throw new Error(`the binary failed on ${input}: ${done.error?.message ?? done.stderr}`);
  if (done.status === 4) return false;
  return verdictOf((JSON.parse(done.stdout) as { output?: unknown }).output) === "quiet";
};

type Found = { host: Host; role: Role; command: string; says: string };

const fuzz = async (options: {
  native: string;
  seed: number;
  count: number;
  seconds: number;
  home: string;
}) => {
  const { native, seed, count, seconds, home } = options;
  for (const name of Object.keys(process.env))
    if (/^(?:WORKIT|CLAUDE|CODEX|OPENCODE|T3|ANTIGRAVITY|GIT_)/.test(name))
      delete process.env[name];
  Object.assign(process.env, {
    HOME: home,
    WORKIT_STATE_DIR: path.join(home, ".local", "state", "workit"),
    WORKIT_CONFIG_DIR: path.join(home, ".config", "workit"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
  });
  const places = layHome(home);
  const random = randomOf(seed);
  const { pick, command: made } = grammarOf(random);
  const until = performance.now() + seconds * 1000;
  const found: Found[] = [];
  let [asked, silent] = [0, 0];
  while (asked < count && performance.now() < until) {
    asked += 1;
    const host = pick(HOSTS);
    // Antigravity's agents are all left to the judge.
    const role = host === "antigravity" ? "lead" : pick(ROLES);
    const text = made();
    const isArgv = host === "codex" && random(8) === 0;
    const session = `s${asked}`;
    const call = {
      command: isArgv ? ["bash", "-lc", text] : text,
      cwd: role === "implementer" && random(2) === 0 ? places.bound : places.repo,
      session,
      agent: `workit:${role}`,
    };
    const input = JSON.stringify(payloadOf(host, call, asked));
    settle(`replay-${session}`, places);
    if (!isSilent(native, host, input)) continue;
    silent += 1;
    const answer = await runJudge(host, input);
    if (answer && verdictOf(answer) === "quiet") continue;
    const says = answer ? JSON.stringify(answer) : "the judge failed";
    found.push({ host, role, command: isArgv ? `argv: ${text}` : text, says });
  }
  return { asked, silent, found };
};

const main = async (): Promise<number> => {
  const { values } = parseArgs({
    options: {
      native: { type: "string" },
      seed: { type: "string", default: "1" },
      count: { type: "string", default: "2000" },
      seconds: { type: "string", default: "50" },
      all: { type: "boolean", default: false },
    },
  });
  if (!values.native) {
    process.stderr.write("usage: bun scripts/fuzz-hooks.ts --native <workit-native>\n");
    return 2;
  }
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-fuzz-")));
  const native = path.resolve(values.native);
  const [seed, count, seconds] = [values.seed, values.count, values.seconds].map(Number);
  try {
    const { asked, silent, found } = await fuzz({ native, seed, count, seconds, home });
    const kinds = new Set<string>();
    for (const { host, role, command, says } of found) {
      const kind = says
        .replaceAll(home, "")
        .slice(0, 160)
        .replaceAll(/[\w./~-]*\/[\w./~-]*/g, "…");
      if (kinds.has(kind) && !values.all) continue;
      kinds.add(kind);
      process.stdout.write(
        `${host} ${role}: ${JSON.stringify(command)}\n  judge: ${says.slice(0, 300)}\n`,
      );
    }
    process.stdout.write(
      `seed ${seed}: ${asked} commands, ${silent} answered by the binary, ${found.length} differ\n`,
    );
    return found.length > 0 ? 1 : 0;
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
};

if (import.meta.main) process.exitCode = await main();
