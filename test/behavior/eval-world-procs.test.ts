// An eval world's dev server ran for five days after its world was deleted:
// `workit run --bg` detaches it, so killing the host's process group missed
// it, and the registry naming it went with the world. Each case runs the real
// bench entry with a fake `claude` that starts a server through the real CLI.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pidAlive } from "@/packages/workit-core/src/core/proc-tree";
import { main } from "@/scripts/eval/run";
import { sweepWorlds } from "@/scripts/eval/scaffold";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout() * 2);
const posix = process.platform !== "win32";
const CLI = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
const RESULT = JSON.stringify({ type: "result", subtype: "success", num_turns: 1 });

const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) if (pidAlive(pid)) process.kill(pid, "SIGKILL"); // only when the test failed
});

/** A server that ignores SIGTERM and has a child, both pids in `file`; and the shell line starting it (with a port, so the start returns at once). */
const server = (root: string, file: string): string => {
  const script = path.join(root, "serve.sh");
  writeFileSync(
    script,
    `trap '' TERM\nsleep 300 &\necho "$$ $!" > "${file}"\necho "$PPID" >> "${file}"\nwait\n`,
  );
  return `"${process.execPath}" "${CLI}" run --bg --port 45871 --no-lease --reason test -- sh "${script}" > "${root}/start.log" 2>&1`;
};

/** The server, its child and its supervisor, once started. */
const started = (file: string): number[] => {
  const found = readFileSync(file, "utf8").trim().split(/\s+/u).map(Number);
  expect(found).toHaveLength(3);
  pids.push(...found);
  return found;
};

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "world-procs-"));
  const dir = (...parts: string[]) => {
    const made = path.join(root, ...parts);
    mkdirSync(made, { recursive: true });
    return made;
  };
  const home = dir("home");
  const cases = dir("cases");
  writeFileSync(
    path.join(cases, "a-case.json"),
    JSON.stringify({ id: "a-case", source: "test", tier: "smoke", prompt: "p", allowedTools: [] }),
  );
  dir("plugin", "skills");
  const bench = async (body: string) => {
    const bin = path.join(root, "claude");
    writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\n${body}\nprintf '%s\\n' '${RESULT}'\n`);
    chmodSync(bin, 0o755);
    const lines: string[] = [];
    const flags = {
      model: "haiku",
      bin,
      "plugin-dir": path.join(root, "plugin"),
      results: path.join(root, "results"),
      "cases-dir": cases,
      "real-home": home,
      confine: "off",
    };
    const argv = Object.entries(flags).flatMap(([name, value]) => [`--${name}`, value]);
    const exit = await main([...argv, "--force"], (text) => lines.push(text));
    return { exit, out: lines.join("\n") };
  };
  return { root, bench };
};

const worlds = (): string[] =>
  readdirSync(os.tmpdir()).filter((name) => name.startsWith("workit-eval-"));

/** A world whose runner is dead, with a server running in it. */
const deadWorld = (root: string, file: string): string => {
  const world = mkdtempSync(path.join(os.tmpdir(), "workit-eval-dead-"));
  for (const name of ["repo", "state", "config"]) mkdirSync(path.join(world, name));
  writeFileSync(path.join(world, ".runner"), "99999999.1");
  spawnSync("git", ["init", "-q", path.join(world, "repo")], { timeout: 10_000 });
  const run = spawnSync("sh", ["-c", server(root, file)], {
    cwd: path.join(world, "repo"),
    env: {
      ...process.env,
      PATH: process.env.PATH,
      WORKIT_STATE_DIR: path.join(world, "state"),
      WORKIT_CONFIG_DIR: path.join(world, "config"),
    },
    timeout: 25_000,
  });
  if (run.status !== 0) throw new Error(readFileSync(path.join(root, "start.log"), "utf8"));
  return world;
};

test.skipIf(!posix)(
  "Given a case whose host starts a dev server, When its world is removed, Then the server, its child and its supervisor are gone",
  async () => {
    const { root, bench } = setup();
    const file = path.join(root, "pids");
    const { exit, out } = await bench(server(root, file));
    const left = started(file).filter(pidAlive);
    expect(left, out).toEqual([]);
    expect(exit, out).toBe(0);
    expect(worlds()).toEqual([]);
  },
);

test.skipIf(!posix)(
  "Given a dead runner's world with a server still running, When a bench starts, Then the server stops and the world goes",
  async () => {
    const { root, bench } = setup();
    const file = path.join(root, "pids");
    const world = deadWorld(root, file);
    const running = started(file);
    expect(running.every(pidAlive)).toBe(true);
    const { out } = await bench(":");
    expect(running.filter(pidAlive)).toEqual([]);
    expect(out).toContain(`removed a dead bench run's world ${world}`);
    expect(existsSync(world)).toBe(false);
  },
);

test.skipIf(!posix)(
  "Given a dead world whose state dir is a link to another registry, When it is swept, Then that registry's server keeps running",
  async () => {
    const { root } = setup();
    const file = path.join(root, "pids");
    const other = deadWorld(root, file);
    writeFileSync(path.join(other, ".runner"), "");
    const running = started(file);
    const planted = mkdtempSync(path.join(os.tmpdir(), "workit-eval-planted-"));
    writeFileSync(path.join(planted, ".runner"), "99999999.1");
    symlinkSync(path.join(other, "state"), path.join(planted, "state"));
    const swept = await sweepWorlds();
    expect(swept).toEqual({ removed: [planted], failed: [] });
    expect(running.every(pidAlive)).toBe(true);
  },
);
