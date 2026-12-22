import "@/test/shared/state-isolation";
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { runCheckCommand } from "@/packages/workit-core/src/checks";

// `runCheckCommand` settles by its own limit whatever the runtime loses. A
// regression here is a run that never settles, so each test's own timeout is
// the assertion that it did.
setDefaultTimeout(process.platform === "win32" ? 60_000 : 30_000);

const MAIN = path.join(import.meta.dir, "../../packages/workit-cli/src/main.ts");
const dirs: string[] = [];
const leftovers: number[] = [];
const temp = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const pid of leftovers.splice(0))
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A pid whose process has ended and was reaped. */
const reapedPid = (): number =>
  spawnSync(process.execPath, ["-e", ""], { stdio: "ignore", timeout: 20_000 }).pid;

/** A child the test drives itself: only the events it emits ever arrive. */
const fakeChild = (fields: { pid: number; exitCode?: number | null }) => {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => false,
    unref: () => {},
    ...fields,
  });
  return { child, spawn: (() => child) as unknown as typeof spawn };
};

/** The command exits with `code` after it starts a process outside its group that keeps its pipes open. */
const escapee = (code: number): string[] => [
  process.execPath,
  "-e",
  `const { spawn } = require("node:child_process");
   const held = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
   held.unref();
   require("node:fs").writeSync(1, "held " + held.pid + "\\n");
   process.exit(${code});`,
];
const heldPid = (log: string): number => {
  const pid = Number(/held (\d+)/u.exec(log)?.[1]);
  if (pid) leftovers.push(pid);
  return pid;
};

test("Given a child reaped before spawn returned, with its events emitted and its pipes closed, When the run starts, Then it settles with the real exit code", async () => {
  // oven-sh/bun#45483: under `bun test` on macOS, `exit` and `close` fire while
  // spawn() is still on the stack, so no listener ever hears them.
  const { child, spawn } = fakeChild({ pid: reapedPid(), exitCode: 5 });
  for (const pipe of [child.stdout, child.stderr]) {
    const closed = new Promise((resolve) => pipe.once("close", resolve));
    pipe.destroy();
    await closed;
  }
  const run = await runCheckCommand(["x"], { cwd: os.tmpdir(), timeoutMs: 500, spawn });
  expect(run).toMatchObject({ exitCode: 5, signal: null, timedOut: false });
  expect(run.log).toContain("output may be incomplete");
});

test("Given a child whose exit and close never arrive and whose pipes stay open, When the timeout passes, Then the run settles as timed out with the output it read", async () => {
  const { child, spawn } = fakeChild({ pid: reapedPid() });
  // "é" cut in half: the bytes read so far still count.
  child.stdout.write(Buffer.concat([Buffer.from("partial "), Buffer.from([0xc3])]));
  const run = await runCheckCommand(["x"], { cwd: os.tmpdir(), timeoutMs: 200, spawn });
  expect(run).toMatchObject({ exitCode: 137, signal: "SIGKILL", timedOut: true });
  expect(run.log).toContain("partial \ufffd");
  expect(run.log).toContain("output may be incomplete");
});

test.skipIf(process.platform === "win32")(
  "Given a group kill that throws, When the timeout fires, Then the command itself is killed and the run settles as timed out",
  async () => {
    const real = process.kill.bind(process);
    const kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid < 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      return real(pid, signal);
    });
    let pid = 0;
    try {
      const run = await runCheckCommand(["sleep", "60"], {
        cwd: os.tmpdir(),
        timeoutMs: 200,
        onSpawn: (started) => {
          pid = started;
          leftovers.push(started);
        },
      });
      expect(run).toMatchObject({ exitCode: 137, timedOut: true });
    } finally {
      kill.mockRestore();
    }
    expect(running(pid)).toBe(false);
  },
);

test("Given every kill throws, When the timeout fires, Then the run still settles as timed out", async () => {
  const { spawn } = fakeChild({ pid: reapedPid() });
  const kill = spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  });
  try {
    const run = await runCheckCommand(["x"], { cwd: os.tmpdir(), timeoutMs: 200, spawn });
    expect(run.timedOut).toBe(true);
  } finally {
    kill.mockRestore();
  }
});

test.skipIf(process.platform === "win32")(
  "Given a process outside the group that keeps the pipes open, When the command exits, Then the run settles with its real exit code and says output may be incomplete",
  async () => {
    const run = await runCheckCommand(escapee(3), { cwd: os.tmpdir(), timeoutMs: 20_000 });
    expect(heldPid(run.log)).toBeGreaterThan(0);
    expect(run).toMatchObject({ exitCode: 3, timedOut: false });
    expect(run.log).toContain("output may be incomplete");
  },
);

test("Given an output sink that throws, When the run settles at its limit, Then it still settles", async () => {
  const { spawn } = fakeChild({ pid: reapedPid() });
  const run = await runCheckCommand(["x"], {
    cwd: os.tmpdir(),
    timeoutMs: 200,
    spawn,
    onStderr: () => {
      throw new Error("EPIPE");
    },
  });
  expect(run.timedOut).toBe(true);
});

test("Given an ordinary command, When it runs, Then its log is its own output and nothing else", async () => {
  const run = await runCheckCommand(
    [process.execPath, "-e", 'console.log("out"); console.error("err"); process.exitCode = 4'],
    { cwd: os.tmpdir(), timeoutMs: 20_000 },
  );
  expect(run).toMatchObject({ exitCode: 4, signal: null, timedOut: false, spawnError: null });
  expect(run.log.trim().split("\n").toSorted()).toEqual(["err", "out"]);
});

test.skipIf(process.platform === "win32")(
  "Given `workit check --timeout` on a command that leaves a pipe holder behind, When the command exits, Then the CLI prints the note and exits with the command's code",
  () => {
    const cwd = temp("wk-settle-repo-");
    spawnSync("git", ["init", "-q", "-b", "feature/settle"], { cwd, timeout: 20_000 });
    const home = temp("wk-settle-home-");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      WORKIT_STATE_DIR: path.join(home, "state"),
      WORKIT_SESSION_ID: "settle",
    };
    const child = spawnSync(
      process.execPath,
      [MAIN, "check", "--cwd", cwd, "--timeout", "20", "--name", "held", "--", ...escapee(3)],
      { env, encoding: "utf8", timeout: 25_000 },
    );
    heldPid(child.stdout);
    expect({ status: child.status, stderr: child.stderr }).toMatchObject({ status: 3 });
    expect(child.stdout).toContain("output may be incomplete");
  },
);
