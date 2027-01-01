// One call may hold thousands of files or hundreds of pushes: what the judge looks up for one
// of them (folders, git, the grants) it looks up once for the call, so a person
// does not wait for it. The single readers are in linear-readers.test.ts.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gitSeam } from "@/packages/workit-core/src/git/run";
import * as shellWords from "@/packages/workit-core/src/hooks/shell-words";
import { literalWrites } from "@/packages/workit-core/src/hooks/write-gate";
import { confineImplementerShell } from "@/packages/workit-core/src/hooks/worktree-confine";
import { ytrackGate } from "@/packages/workit-core/src/hooks/ytrack-guard";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";
import { type ConfigHome, useConfigHome } from "../../shared/grant-home";

const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "wk-judge-once-")));
const repo = path.join(base, "repo");
const ENV: Record<string, string> = {
  HOME: base,
  USERPROFILE: base,
  WORKIT_STATE_DIR: path.join(base, ".local", "state", "workit"),
  WORKIT_CONFIG_DIR: path.join(base, ".config", "workit"),
};
const saved = { ...process.env };
let account: ConfigHome;

beforeAll(() => {
  Object.assign(process.env, ENV);
  account = useConfigHome("wk-judge-account-");
  for (const dir of [ENV.WORKIT_STATE_DIR, ENV.WORKIT_CONFIG_DIR, repo])
    mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    spawnSync("git", ["-C", repo, ...args], { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  git("init", "-q", "-b", "feature/x");
  git("remote", "add", "origin", "git@github.com:acme/app.git");
  mkdirSync(path.join(repo, ".git", "workit", "tasks"), { recursive: true });
  const workspace = {
    name: "acme",
    glob: `${base.replaceAll("\\", "/")}/**`,
    remotes: ["github.com/acme/*"],
    vcs: { provider: "github", account: "me" },
    autonomy: { push: true, pr: true, merge: true, release: false },
  };
  writeFileSync(
    path.join(account.configDir, "workspaces.json"),
    JSON.stringify({ workspaces: [workspace] }),
  );
});
afterAll(() => {
  account.restore();
  for (const key of Object.keys(ENV))
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

const judged = (command: string): string => {
  const event = { sessionID: "s", action: "shell", resources: [command], effect: "allow" };
  evaluateShellPermission(repo, event);
  return event.effect;
};
const confined = (command: string) =>
  confineImplementerShell(
    {
      host: "claude_code",
      cwd: repo,
      session: { id: "s", agentId: "a", agentType: "workit:implementer", parentId: null },
      permissionMode: null,
      transcriptPath: null,
      event: { kind: "shell.pre", command, toolUseId: null },
    },
    command,
  ).kind;

/** `part` so many times, `#` in it a number of its own. */
const repeated = (part: string, count: number): string =>
  Array.from({ length: count }, (_, at) => part.replaceAll("#", String(at))).join("");

const cpuMs = (run: () => unknown): number => {
  const before = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
};
/** The least of three readings, each of a text of its own, so none is answered from memory. */
const reading = (judge: (command: string) => unknown, command: string): number =>
  Math.min(...[1, 2, 3].map((n) => cpuMs(() => judge(command + " ".repeat(n)))));

/** How often judging `command` asks the disk or git, whatever the answer. */
const asked = (judge: (command: string) => unknown, command: string): number => {
  let count = 0;
  const counted = <T extends object>(look: T): T =>
    new Proxy(look, {
      apply: (target, self, args) => {
        count++;
        return Reflect.apply(target as never, self, args);
      },
    });
  const { native } = fs.realpathSync;
  const { spawn } = gitSeam;
  const kept = LOOKS.map((name) => [name, fs[name]] as const);
  for (const [name, look] of kept) Object.assign(fs, { [name]: counted(look) });
  Object.assign(realpathSync, { native: counted(native) });
  gitSeam.spawn = counted(spawn);
  try {
    judge(command);
    return count;
  } finally {
    Object.assign(fs, Object.fromEntries(kept));
    Object.assign(realpathSync, { native });
    gitSeam.spawn = spawn;
  }
};
const LOOKS = ["existsSync", "statSync", "lstatSync", "readFileSync", "readlinkSync"] as const;

// Twice what each costs now, for the second way a path is read on Windows.
const EACH: [text: string, limit: number][] = [
  ["rm |f# ", 2],
  ["rm -rf |f# ", 5],
  ["rm |d#/f ", 9],
  ["rm |d#/* ", 13],
  ["rm |$X#/f ", 9],
  ["rm |a/", 2],
  ["find |d# |-delete", 9],
  ["true; |cd d#; rm x; ", 9],
  ["true; |X#=~/a#; rm $X#/f; ", 9],
  ["true; |for i# in a b; do rm $i#/f; done; ", 9],
  ["true; |env -C ~/d# rm f; ", 9],
  ["true; |git commit -m m#; ", 9],
  ["true; |git push origin feature/x; ", 12],
  ["true; |gh pr merge #; ", 3],
];
test.each(EACH)(
  "Given `%s` many times, When it is judged, Then each more asks the disk and git no more than %i times",
  (text, limit) => {
    const [start, part, end = ""] = text.split("|");
    const looks = (count: number) => asked(judged, start + repeated(part, count) + end);
    const few = looks(20);
    expect(few).toBeGreaterThan(0);
    expect((looks(80) - few) / 60).toBeLessThan(limit);
  },
  60_000,
);

test.each([
  ["true; |git commit -m m#; ", judged],
  // Runs only where YouTrack is set up.
  ["true; |ytrack issue view A-#; ", (text: string) => ytrackGate(repo, text, "posix", true)],
] as const)(
  "Given `%s` twenty times or eighty, When it is judged, Then the whole command is read as often",
  (text, judge) => {
    const [start, part] = text.split("|");
    const read = (count: number): number => {
      const command = start + repeated(part, count);
      const words = spyOn(shellWords, "segmentsOf");
      const patterns = spyOn(String.prototype, "matchAll");
      try {
        judge(command);
        const texts = [...words.mock.calls.map(([given]) => given), ...patterns.mock.contexts];
        return texts.filter((given) => String(given).length >= command.length / 2).length;
      } finally {
        words.mockRestore();
        patterns.mockRestore();
      }
    };
    const few = read(20);
    expect(few).toBeGreaterThan(0);
    expect(read(80)).toBe(few);
  },
  60_000,
);

test.each(["cd d#; rm f#; ", "env -C d# rm f#; ", "X#=~/a#; rm $X#/f; "])(
  "Given `%s` hundreds of times, When it is judged, Then four times as many are about four times the work",
  (part) => {
    const small = reading(judged, `true; ${repeated(part, 400)}`);
    const large = reading(judged, `true; ${repeated(part, 1_600)}`);
    expect(large).toBeLessThan(Math.max(small, 15) * 10);
  },
  120_000,
);

test("Given many moves into folders that are not there, When the guard reads them, Then the folders it keeps in mind stay few and short", () => {
  const files = literalWrites(`${repeated("cd d#; ", 400)}rm f`, "posix", [repo]);
  // Each one is looked up, for each file of each later command.
  expect(files.join("").length).toBeLessThan(16_000);
});

test.each([
  ["the guard", judged],
  ["a worker's confinement", confined],
] as const)(
  "Given one path of thousands of folders, When %s reads it, Then four times the folders are about four times the work",
  (_reader, judge) => {
    const small = reading(judge, `rm ${"a/".repeat(6_000)}`);
    const large = reading(judge, `rm ${"a/".repeat(24_000)}`);
    expect(large).toBeLessThan(Math.max(small, 15) * 10);
  },
  120_000,
);
