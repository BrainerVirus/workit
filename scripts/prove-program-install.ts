#!/usr/bin/env bun
// Installs, upgrades, breaks, uses and removes Workit with the compiled program, on the
// system it runs on (docs/agents/compiled.md), in throwaway homes and from a registry on
// this machine that serves the packed candidate. Nothing is published, no host is started.
//
//   bun scripts/prove-program-install.ts <workit-program> [--previous <version>]
//
// Build the packages first (`bun run build`); the program must be of the packages' version.
// --previous is the release people come from: the newest on npm before that version.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { entryOf, ownedPaths } from "../packages/workit-cli/src/install/paths";
import {
  INSTALL_MARK,
  programPackage,
  STARTED_SUFFIX,
} from "../packages/workit-core/src/core/program-bin.mjs";
import { stateDir } from "../packages/workit-core/src/core/workit-paths.mjs";
import { startCandidateRegistry } from "../test/shared/helpers/candidate-registry";
import {
  base,
  GUARDED,
  HOSTS,
  makeHome,
  mcpTools,
  must,
  need,
  npxUpgrade,
  ON,
  packCandidate,
  packCli,
  packProgram,
  pathKey,
  programDir,
  programIn,
  REFUSED,
  registered,
  removeBase,
  run,
  says,
  sizeOf,
  target,
  WINDOWS,
  type Home,
  type Ran,
} from "./prove-program-home";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { previous: { type: "string" } },
});
if (!positionals[0]) {
  console.error("usage: bun scripts/prove-program-install.ts <workit-program> [--previous <v>]");
  process.exit(2);
}
const binary = path.resolve(positionals[0]);
if (WINDOWS && process.env.CI !== "true") {
  console.error("on Windows this changes the user's own PATH: it runs on a CI machine alone");
  process.exit(2);
}
let failed = 0;

const step = async (name: string, go: () => unknown): Promise<boolean> => {
  const began = Date.now();
  const took = () => `${((Date.now() - began) / 1000).toFixed(1)} s`;
  try {
    const said = await go();
    console.log(`ok    ${name} (${took()})${typeof said === "string" ? `: ${said}` : ""}`);
    return true;
  } catch (error) {
    failed += 1;
    console.log(
      `FAIL  ${name} (${took()}): ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
};

/** Which runtime answers, in doctor's own words. */
const runtime = async (home: Home): Promise<"program" | "node"> => {
  const said = await run(home.env, home.workit, ["doctor", "--json"]);
  const report = JSON.parse(said.stdout);
  const checks: { id: string; detail: string }[] = report.checks ?? report.data.checks;
  const row = checks.find((check) => check.id === "runtime")!;
  return /compiled program/.test(row.detail) ? "program" : "node";
};

/** `workit uninstall`'s picker, the one place that removes the command, in a real terminal. */
const uninstall = async (home: Home): Promise<string> => {
  let screen = "";
  const child = Bun.spawn([...(WINDOWS ? ["cmd.exe", "/d", "/c"] : []), home.workit, "uninstall"], {
    cwd: home.dir,
    env: { ...home.env, TERM: "xterm-256color" },
    terminal: { cols: 200, rows: 100, data: (_terminal, chunk) => (screen += String(chunk)) },
  });
  const shows = async (words: string): Promise<void> => {
    for (let look = 0; look < 120; look += 1) {
      if (screen.includes(words)) return;
      await Bun.sleep(500);
    }
    child.kill();
    throw new Error(`the picker never showed "${words}"\n${screen.slice(-2000)}`);
  };
  const [space, down, enter] = [" ", "\u001b[B", "\r"];
  await shows("Enter to continue");
  // The command is the last of the six rows.
  for (const key of [down, down, down, down, down, space, enter]) {
    child.terminal!.write(key);
    await Bun.sleep(300);
  }
  await shows("Apply uninstall?");
  child.terminal!.write("y");
  const code = await Promise.race([child.exited, Bun.sleep(120_000).then(() => -1)]);
  need(code === 0, `workit uninstall exited ${code}\n${screen.slice(-3000)}`);
  const { root, launcher, linked, versions } = ownedPaths(home.env);
  const mark = path.join(stateDir(home.env), INSTALL_MARK);
  for (const left of [launcher, linked, versions, mark])
    need(!existsSync(left), `${path.relative(root, left)} is still there\n${screen.slice(-3000)}`);
  // Where Windows moves the program that ran the uninstall, until it can be removed.
  const moved = () => readdirSync(root).filter((name) => name.startsWith(".gone-"));
  for (let look = 0; look < 70 && moved().length > 0; look += 1) await Bun.sleep(1000);
  need(moved().length === 0, `left in ${root}: ${moved().join(", ")}`);
  return "launcher, link and versions are gone";
};

/** The hook of the packed Claude Code plugin, as Claude Code starts it. */
const hook = (home: Home, plugin: string, command: string): Promise<Ran> =>
  run(
    {
      ...home.env,
      WORKIT_NATIVE: "0",
      WORKIT_CLAUDE_RUNTIME: "dist",
      CLAUDE_PLUGIN_ROOT: plugin,
    },
    Bun.which("node"),
    [path.join(plugin, "bin", "workit-hook.mjs")],
    JSON.stringify({
      session_id: "prove",
      transcript_path: "",
      cwd: home.env.PROJECT,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
      permission_mode: "default",
    }),
  );

const BROKEN: Record<string, (file: string) => void> = {
  missing: (file) => rmSync(file),
  empty: (file) => truncateSync(file, 0),
  "cut short": (file) => truncateSync(file, Math.floor(statSync(file).size / 3)),
  "another program": (file) => {
    rmSync(file);
    copyFileSync(Bun.which("git"), file);
    // A copy can keep an old date on macOS; the launcher sees by the date that the file is another.
    utimesSync(file, new Date(), new Date());
  },
  ...(WINDOWS
    ? {
        // Its code is negative, as that of a missing DLL or a bad CPU instruction.
        "crashing at its start": (file: string) => {
          const [source, exe] = [path.join(base, "crash.cs"), path.join(base, "crash.exe")];
          writeFileSync(source, "class P { static int Main() { return -1073741819; } }");
          const csc = ["Framework64", "FrameworkArm64", "Framework"]
            .map((name) =>
              path.join(process.env.SystemRoot, "Microsoft.NET", name, "v4.0.30319/csc.exe"),
            )
            .find(existsSync);
          need(csc, "there is no C# compiler here");
          const made = spawnSync(csc, ["/nologo", `/out:${exe}`, source], { timeout: 60_000 });
          need(made.status === 0, `csc: ${made.stdout}`);
          // As long as the program: a wrong size is found before anything starts.
          const bytes = Buffer.alloc(statSync(file).size);
          readFileSync(exe).copy(bytes);
          rmSync(file);
          writeFileSync(file, bytes);
        },
      }
    : {
        "blocked (not executable)": (file: string) => {
          spawnSync("chmod", ["a-x", file], { timeout: 10_000 });
        },
        "says its version, then stops": (file: string) => {
          rmSync(file);
          writeFileSync(
            file,
            `#!/bin/sh\n[ "$1" = --program-version ] && exec echo workit-program\nkill -9 $$\n`,
            { mode: 0o755 },
          );
        },
      }),
};

const main = async (): Promise<void> => {
  const {
    cli,
    manifest,
    version: candidate,
    previous,
    plugins,
  } = await packCandidate(values.previous);
  const plugin = plugins["claude-code"];
  await step("switch off: the packed CLI names no compiled program", () => {
    need(!JSON.stringify(manifest).includes("workit-dev/program-"), "it does");
    return `${candidate}, ${(statSync(cli.tarball).size / 1024 / 1024).toFixed(1)} MB packed`;
  });

  // The same CLI as a release with the switch on for this system packs it.
  const cliOn = packCli(cli, candidate, { [programPackage(target)]: candidate });
  const programPack = packProgram(binary, candidate);
  console.log(
    `packed ${programPack.packageName}: ${(statSync(programPack.tarball).size / 1024 / 1024).toFixed(1)} MB, ${(programPack.bytes / 1024 / 1024).toFixed(1)} MB unpacked`,
  );

  const off = await startCandidateRegistry({ packs: [cli], previous });
  const on = await startCandidateRegistry({
    packs: [cliOn, programPack],
    previous,
  });
  /** 5.2.0's compiled binary re-execs itself on the new entry (fixed in 5.3.0+); run 5.2.0 directly on Node so env stays untouched. */
  const upgradeFromPrevious = (home: Home) =>
    previous === "5.2.0"
      ? run(home.env, Bun.which("node"), [
          entryOf(ownedPaths(home.env).current),
          "upgrade",
          "--cli",
          "--yes",
        ])
      : run(home.env, home.workit, ["upgrade", "--cli", "--yes"]);

  try {
    const plain = await makeHome("off", off.url, true);
    await step(`switch off: upgrade from ${previous}`, async () => {
      await npxUpgrade(plain, previous);
      await says(plain, previous);
      off.release();
      await must("workit upgrade", upgradeFromPrevious(plain));
      await says(plain, candidate);
      need(!existsSync(programDir(plain)), "a compiled program was installed");
      const { launcher, current } = ownedPaths(plain.env);
      need(
        !readFileSync(launcher, "utf8").includes("--program-version"),
        "the launcher names the program",
      );
      need((await runtime(plain)) === "node", "Node does not run it");
      const { files, mb } = sizeOf(current);
      return `Node runs it; ${files} files, ${mb} MB`;
    });
    await step("switch off: uninstall", () => uninstall(plain));

    const both = await makeHome("on", on.url, true);
    Object.assign(both.env, ON);
    const installed = await step(`switch on: upgrade from ${previous}`, async () => {
      await npxUpgrade(both, previous);
      await says(both, previous);
      on.release();
      await must("workit upgrade", upgradeFromPrevious(both));
      await says(both, candidate);
      need(existsSync(programIn(both)), "no compiled program was installed");
      need((await runtime(both)) === "program", "Node still runs it");
      need(
        WINDOWS || existsSync(path.join(stateDir(both.env), INSTALL_MARK)),
        "nothing says so to start.sh",
      );
      const { files, mb } = sizeOf(ownedPaths(both.env).current);
      return `the program runs it; ${files} files, ${mb} MB`;
    });
    if (installed) {
      const file = programIn(both);
      await step("switch on: the command starts the program once", async () => {
        // The launcher of Windows still starts it twice.
        if (WINDOWS) return "not on Windows";
        for (let i = 0; i < 2; i += 1) {
          await says(both, candidate);
          const told = readFileSync(`${file}${STARTED_SUFFIX}`, "utf8");
          need(told === "1", `the program did not say that it started: "${told}"`);
        }
      });
      const kept = `${file}.kept`;
      copyFileSync(file, kept);
      // The system checks a new file at its first start, for seconds on a slow machine; an install
      // starts the program once by itself.
      await run(both.env, kept, ["--program-version"]);
      const guarded = GUARDED;
      const wanted = await hook(both, plugin, guarded);
      await step("switch on: a guarded command is refused", () => {
        need(
          /"permissionDecision":"(?:deny|ask)"/.test(wanted.stdout),
          wanted.stdout + wanted.stderr,
        );
        need(wanted.stderr === "", wanted.stderr);
      });
      for (const [how, damage] of Object.entries(BROKEN))
        await step(`the program is ${how}: Node takes over`, async () => {
          damage(file);
          const said = await run(both.env, both.workit, ["--version"]);
          const hooked = await hook(both, plugin, guarded);
          renameSync(kept, `${kept}.2`);
          rmSync(file, { force: true });
          copyFileSync(`${kept}.2`, file);
          renameSync(`${kept}.2`, kept);
          // Node's answer, or on a slow machine the refusal of a call that nobody judged in time.
          const late = hooked.stdout.includes("this call was not judged");
          need(
            REFUSED.test(hooked.stdout) && (late || hooked.stdout === wanted.stdout),
            `the hook answered ${hooked.stdout.slice(0, 300)}${hooked.stderr}`,
          );
          const lines = hooked.stderr.trim().split("\n").filter(Boolean);
          need(
            lines.length === (how === "missing" ? 0 : 1) + (late ? 1 : 0),
            `the hook said:\n${hooked.stderr}`,
          );
          if (how.startsWith("says")) return `the hook: ${lines[0]}`;
          need(said.stdout.trim() === candidate, `workit said ${said.stdout}${said.stderr}`);
          const own = said.stderr.trim().split("\n").filter(Boolean);
          need(own.length === 1, `workit said:\n${said.stderr}`);
          return `${own[0]}${late ? "; the hook refused, out of time" : ""}`;
        });
      rmSync(kept, { force: true });
    }
    // With Node there.
    for (const host of HOSTS)
      await step(`the hook of ${host} refuses a guarded command`, async () => {
        const said = await registered(both.env, host, plugins[host]);
        need(REFUSED.test(said.stdout), said.stdout + said.stderr);
      });
    await step("the MCP servers start as the plugins say", async () => {
      await mcpTools(both.env, "codex", plugins.codex);
      await mcpTools(both.env, "antigravity", plugins.antigravity);
    });
    await step("switch on: uninstall", () => uninstall(both));

    const bare = await makeHome("no-node", on.url, false);
    Object.assign(bare.env, ON);
    const alone = await step("no Node: install", async () => {
      need(!Bun.which("node", { PATH: bare.env[pathKey(bare.env)] }), "there is a Node on PATH");
      const script = path.join(import.meta.dir, WINDOWS ? "install.ps1" : "install.sh");
      const done = await must(
        path.basename(script),
        WINDOWS
          ? run(bare.env, "powershell.exe", [
              "-NoProfile",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              script,
            ])
          : run(bare.env, "sh", [script]),
      );
      need(existsSync(bare.workit), `no workit after\n${done.stdout}${done.stderr}`);
      await says(bare, candidate);
      need((await runtime(bare)) === "program", "not the program");
      const { files, mb } = sizeOf(ownedPaths(bare.env).current);
      return `${files} files, ${mb} MB`;
    });
    if (alone) {
      await step("no Node: use", async () => {
        const use = (...args: string[]) =>
          must(`workit ${args.join(" ")}`, run(bare.env, bare.workit, args));
        await use("task", "start", "Without Node");
        const check = await use("check", "--name", "git", "--", "git", "--version");
        need(/git version/.test(check.stdout + check.stderr), "the check did not run git");
        await use("ledger", "list");
        // A project's own settings for Bun, and the person's, are not for Workit.
        const project = bare.env.PROJECT;
        const elsewhere = path.join(bare.dir, "elsewhere");
        writeFileSync(path.join(project, ".env"), `WORKIT_STATE_DIR=${elsewhere}\n`);
        writeFileSync(path.join(project, "bunfig.toml"), 'preload = ["./theirs.js"]\n');
        writeFileSync(path.join(project, "theirs.js"), 'throw new Error("theirs");\n');
        // workit.cmd leaves the variables as they are, and there is no Node here to go on.
        const bunOwn = WINDOWS
          ? []
          : [
              { BUN_OPTIONS: "--preload=./theirs.js" },
              { BUN_OPTIONS: "--env-file=.env" },
              { BUN_BE_BUN: "1" },
            ];
        for (const theirs of [{}, ...bunOwn]) {
          const home = { ...bare, env: { ...bare.env, ...theirs } };
          const what = JSON.stringify(theirs);
          const said = await says(home, candidate);
          need(said.stderr === "", `${what}: ${said.stderr}`);
          await must(
            what,
            run(home.env, home.workit, ["check", "--name", "git", "--", "git", "--version"]),
          );
          if (!WINDOWS) {
            const call = await registered(home.env, "codex", plugins.codex);
            need(REFUSED.test(call.stdout) && call.stderr === "", `${what}: ${call.stderr}`);
          }
        }
        need(!existsSync(elsewhere), "the project's .env moved Workit's state");
        const again = await use("upgrade", "--cli", "--yes");
        return again.stdout.trim().split("\n").at(-1);
      });
      // On Windows the hooks and the MCP servers start with Node.
      if (!WINDOWS) {
        const file = programIn(bare);
        const kept = `${file}.kept`;
        copyFileSync(file, kept);
        for (const host of HOSTS)
          await step(`no Node: the hooks of ${host}`, async () => {
            const said = await registered(bare.env, host, plugins[host]);
            need(REFUSED.test(said.stdout) && said.stderr === "", said.stdout + said.stderr);
            need(!said.stdout.includes("nobody judged"), said.stdout);
            for (const [how, damage] of Object.entries(BROKEN)) {
              damage(file);
              const broken = await registered(bare.env, host, plugins[host]);
              rmSync(file, { force: true });
              copyFileSync(kept, file);
              need(
                REFUSED.test(broken.stdout) && broken.stdout.includes("nobody judged"),
                `${how}: ${broken.stdout}${broken.stderr}`,
              );
            }
            return `refused by the program, and by the start file when it is ${Object.keys(BROKEN).join(", ")}`;
          });
        rmSync(kept);
        await step("no Node: the MCP servers", async () => {
          const codex = await mcpTools(bare.env, "codex", plugins.codex);
          return `codex ${codex} tools, antigravity ${await mcpTools(bare.env, "antigravity", plugins.antigravity)}`;
        });
      }
      await step("no Node: uninstall", () => uninstall(bare));
    }
  } finally {
    off.stop();
    on.stop();
  }
};

try {
  await main();
} finally {
  removeBase();
}
console.log(
  failed === 0
    ? `Workit's compiled program installs, runs, falls back and leaves on ${target}`
    : `${failed} step(s) failed on ${target}`,
);
process.exitCode = failed === 0 ? 0 : 1;
