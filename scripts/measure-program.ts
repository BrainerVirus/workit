#!/usr/bin/env bun
// What a person gets from the compiled program (docs/agents/compiled.md): the same candidate
// installed without it and with it, each started in turn, as medians. Throwaway homes and a
// registry on this machine; nothing is published, no host is started.
//
//   bun scripts/measure-program.ts <workit-program> [--runs <n>]
//
// Build the packages first (`bun run build`). Linux and macOS: on Windows nothing changes.
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";
import { resolveInstallNode } from "../packages/workit-cli/src/install/node";
import { installOwned } from "../packages/workit-cli/src/install/owned";
import { ownedPaths } from "../packages/workit-cli/src/install/paths";
import { programPackage } from "../packages/workit-core/src/core/program-bin.mjs";
import { startCandidateRegistry } from "../test/shared/helpers/candidate-registry";
import {
  base,
  GUARDED,
  hookCall,
  HOSTS,
  makeHome,
  mcpServer,
  need,
  npxUpgrade,
  ON,
  packCandidate,
  packCli,
  packProgram,
  programIn,
  removeBase,
  run,
  sizeOf,
  target,
  type Env,
  type Home,
  type McpHost,
} from "./prove-program-home";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { runs: { type: "string", default: "25" } },
});
if (!positionals[0] || process.platform === "win32") {
  console.error(
    "usage: bun scripts/measure-program.ts <workit-program> [--runs <n>] (Linux, macOS)",
  );
  process.exit(2);
}
const binary = path.resolve(positionals[0]);
const runs = Number(values.runs);

const median = (numbers: number[]): number =>
  numbers.toSorted((a, b) => a - b)[Math.floor(numbers.length / 2)];
const ms = (value: number): string => `${value < 10 ? value.toFixed(1) : Math.round(value)} ms`;
const MB = 1024 * 1024;
const inMb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;

console.log(`\n| ${target} | Node | program |\n| --- | --- | --- |`);
const row = (name: string, off: string, on: string): void =>
  console.log(`| ${name} | ${off} | ${on} |`);

/** Wall and CPU time of a command and all that it starts. */
const timed = async (env: Env, command: string[], input = "", cwd = env.PROJECT) => {
  const began = performance.now();
  const child = Bun.spawn(command, {
    cwd,
    env,
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const wall = performance.now() - began;
  return { wall, cpu: Number(child.resourceUsage()!.cpuTime.total) / 1000, stdout, stderr };
};

/** The same call in both homes, in turn, the first of each uncounted. */
const compare = async (
  name: string,
  homes: readonly Home[],
  call: (home: Home) => ReturnType<typeof timed>,
  holds: (said: { stdout: string; stderr: string }) => boolean,
): Promise<void> => {
  const took = homes.map(() => ({ wall: [] as number[], cpu: [] as number[] }));
  for (let turn = 0; turn <= runs; turn += 1)
    for (const [index, home] of homes.entries()) {
      const said = await call(home);
      need(holds(said), `${name}: ${said.stdout}${said.stderr}`);
      if (turn === 0) continue;
      took[index].wall.push(said.wall);
      took[index].cpu.push(said.cpu);
    }
  const [off, on] = took.map(({ wall, cpu }) => `${ms(median(wall))} (CPU ${ms(median(cpu))})`);
  row(name, off, on);
};

/** The memory of a process and all below it: resident, and on Linux its share of what is shared. */
const memory = (pid: number): { rss: number; pss: number | null } => {
  const listed = spawnSync("ps", ["-axo", "pid=,ppid=,rss="], {
    encoding: "utf8",
    timeout: 10_000,
  });
  const all = listed.stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const tree = new Set([pid]);
  for (let before = 0; before !== tree.size;) {
    before = tree.size;
    for (const [one, parent] of all) if (tree.has(parent)) tree.add(one);
  }
  const mine = all.filter(([one]) => tree.has(one));
  const pss =
    process.platform === "linux"
      ? mine.reduce((sum, [one]) => {
          const rollup = readFileSync(`/proc/${one}/smaps_rollup`, "utf8");
          return sum + Number(/^Pss:\s+(\d+)/m.exec(rollup)?.[1]) * 1024;
        }, 0)
      : null;
  return { rss: mine.reduce((sum, one) => sum + one[2] * 1024, 0), pss };
};

/** From the start of an MCP server until it has listed its tools, and its memory a while later. */
const serve = async (env: Env, host: McpHost, plugin: string) => {
  const { file, args, messages } = mcpServer(host, plugin);
  const began = performance.now();
  const child = Bun.spawn([file, ...args], {
    cwd: plugin,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  child.stdin.write(messages);
  await child.stdin.flush();
  let said = "";
  for await (const chunk of child.stdout) {
    said += Buffer.from(chunk).toString();
    if (said.includes('"id":2')) break;
  }
  need(said.includes('"tools"'), `the MCP server of ${host} said ${said}`);
  const wall = performance.now() - began;
  await Bun.sleep(1500);
  const used = memory(child.pid);
  await child.stdin.end();
  const left = setTimeout(() => child.kill("SIGKILL"), 5000);
  await child.exited;
  clearTimeout(left);
  return { wall, ...used };
};

const main = async (): Promise<void> => {
  const { cli, version, previous, plugins } = await packCandidate();
  // Rust's package of the last release stands in for the candidate's, as both homes have one.
  const rust = { [`@workit-dev/native-${target}`]: previous };
  const names = (one: string, on: boolean) => ({
    ...rust,
    ...(on ? { [programPackage(target)]: one } : {}),
  });
  const registryOf = (one: string, on: boolean) =>
    startCandidateRegistry({
      packs: [packCli(cli, one, names(one, on)), ...(on ? [packProgram(binary, one)] : [])],
      previous,
    });
  const program = packProgram(binary, version);
  const sizes = [false, true].map((on) => {
    const own = statSync(packCli(cli, version, names(version, on)).tarball).size;
    return own + (on ? statSync(program.tarball).size : 0);
  });
  const homes: Home[] = [];
  const installs: number[] = [];
  for (const on of [false, true]) {
    const registry = await registryOf(version, on);
    registry.release();
    const home = await makeHome(on ? "program" : "node", registry.url, true);
    Object.assign(home.env, on ? ON : { WORKIT_PROGRAM: "0" });
    const began = performance.now();
    await npxUpgrade(home);
    installs.push(performance.now() - began);
    need(existsSync(programIn(home)) === on, `the program is ${on ? "not " : ""}installed`);
    homes.push(home);
    registry.stop();
  }
  const [node, compiled] = homes;
  const both = (name: string, tell: (home: Home, index: number) => string): void =>
    row(name, tell(node, 0), tell(compiled, 1));

  both("download of Workit's own packages", (_home, index) => inMb(sizes[index]));
  for (const line of [10, 25, 100])
    both(`… on a line of ${line} Mbit/s`, (_home, index) =>
      ((sizes[index] * 8) / 1e6 / line).toFixed(1).concat(" s"),
    );
  both(
    "first install, without that download",
    (_home, index) => `${(installs[index] / 1000).toFixed(1)} s`,
  );
  both("installed", (home) => `${sizeOf(ownedPaths(home.env).current).mb} MB`);

  const fresh = path.join(base, "fresh-program");
  copyFileSync(binary, fresh);
  const first = await timed(node.env, [fresh, "--program-version"]);
  const second = await timed(node.env, [fresh, "--program-version"]);
  row("first start of a new file, then the second", "", `${ms(first.wall)}, ${ms(second.wall)}`);

  const empty = (): boolean => true;
  for (const args of [
    ["--version"],
    ["task", "list"],
    ["ledger", "list"],
    ["pr", "status"],
    ["doctor"],
  ])
    await compare(
      `\`workit ${args.join(" ")}\``,
      homes,
      (home) => timed(home.env, [home.workit, ...args]),
      empty,
    );
  // Rust answers `ls` by itself for some hosts and hands `git status` on for all.
  for (const host of HOSTS)
    for (const [what, command, refused] of [
      ["`ls -la`", "ls -la", false],
      ["`git status`", "git status", false],
      ["a refused command", GUARDED, true],
    ] as const)
      await compare(
        `hook of ${host}: ${what}`,
        homes,
        (home) => {
          const call = hookCall(home.env, host, plugins[host], command);
          return timed(call.env, call.command, call.input, call.cwd);
        },
        ({ stdout }) => /"(?:deny|ask)"/.test(stdout) === refused,
      );
  for (const host of ["codex", "antigravity"] as const) {
    const took = homes.map(() => [] as Awaited<ReturnType<typeof serve>>[]);
    for (let turn = 0; turn <= Math.ceil(runs / 3); turn += 1)
      for (const [index, home] of homes.entries()) {
        const one = await serve(home.env, host, plugins[host]);
        if (turn > 0) took[index].push(one);
      }
    both(`MCP server of ${host}: start`, (_home, index) =>
      ms(median(took[index].map((one) => one.wall))),
    );
    both(`MCP server of ${host}: memory`, (_home, index) => {
      const rss = inMb(median(took[index].map((one) => one.rss)));
      return took[index][0].pss === null
        ? rss
        : `${rss} (${inMb(median(took[index].map((one) => one.pss!)))} its own share)`;
    });
  }

  // Two more releases: what stays on the disk.
  const [major, minor, patch] = version.split(".").map(Number);
  for (const next of [1, 2].map((more) => `${major}.${minor}.${patch + more}`))
    for (const [index, home] of homes.entries()) {
      const registry = await registryOf(next, index === 1);
      registry.release();
      home.env.npm_config_registry = registry.url;
      const installNode = resolveInstallNode(home.env);
      const done = await installOwned(next, {
        env: home.env,
        node: installNode!,
        run: (file, args) => run(home.env, file, args),
      });
      need(done.ok, `install of ${next}: ${JSON.stringify(done)}`);
      registry.stop();
    }
  both("after three versions, Workit's folder", (home) => {
    const { versions } = ownedPaths(home.env);
    return `${sizeOf(versions).mb} MB (${readdirSync(versions).join(", ")})`;
  });
  both(
    "after three versions, npm's own cache",
    (home) => `${sizeOf(path.join(home.dir, ".npm")).mb} MB`,
  );
};

try {
  await main();
} finally {
  removeBase();
}
