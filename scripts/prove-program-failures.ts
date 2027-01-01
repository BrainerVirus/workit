#!/usr/bin/env bun
// What can go wrong between a release with the compiled program and a person's machine
// (docs/agents/compiled.md#what-can-go-wrong): each time Node goes on, or one line says what to
// do, and a guarded command is never let through. Throwaway homes and a registry on this
// machine; nothing is published, no host is started.
//
//   bun scripts/prove-program-failures.ts <workit-program>
//
// Build the packages first (`bun run build`). Linux and macOS: Windows has no program.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";
import { ownedPaths } from "../packages/workit-cli/src/install/paths";
import { programPackage } from "../packages/workit-core/src/core/program-bin.mjs";
import { startCandidateRegistry } from "../test/shared/helpers/candidate-registry";
import {
  HOSTS,
  makeHome,
  must,
  need,
  npxUpgrade,
  ON,
  packCandidate,
  packCli,
  packProgram,
  programIn,
  REFUSED,
  registered,
  removeBase,
  run,
  target,
  type Home,
} from "./prove-program-home";

const [given] = process.argv.slice(2);
if (!given || process.platform === "win32") {
  console.error("usage: bun scripts/prove-program-failures.ts <workit-program> (Linux, macOS)");
  process.exit(2);
}
const binary = path.resolve(given);
const PROGRAM = programPackage(target);

let failed = 0;
const step = async (name: string, go: () => Promise<string>): Promise<void> => {
  const began = Date.now();
  const took = () => `${((Date.now() - began) / 1000).toFixed(1)} s`;
  try {
    const said = await go();
    console.log(`ok    ${name} (${took()}): ${said}`);
  } catch (error) {
    failed += 1;
    console.log(
      `FAIL  ${name} (${took()}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};
const sh = (file: string, ...args: string[]) =>
  spawnSync(file, args, { encoding: "utf8", timeout: 120_000 });

/** What a mirror answers for the program's package, or for its file alone. */
type Mirror = { for: "package" | "file"; answer: () => Response };
const MIRRORS: Record<string, Mirror> = {
  "does not know the package (404)": {
    for: "package",
    answer: () => Response.json({ error: "Not found" }, { status: 404 }),
  },
  "forbids the package (403)": {
    for: "package",
    answer: () => Response.json({ error: "Forbidden by policy" }, { status: 403 }),
  },
  "fails on the package (502)": {
    for: "package",
    answer: () => new Response("Bad gateway", { status: 502 }),
  },
  "has no file of the package (404)": {
    for: "file",
    answer: () => new Response("Not found", { status: 404 }),
  },
  "forbids a file of this size (413)": {
    for: "file",
    answer: () => new Response("Too large", { status: 413 }),
  },
  "serves another file": { for: "file", answer: () => new Response("<html>Sign in</html>") },
};
/** A registry in front of `origin` that answers so for the program. */
const mirror = (origin: string, { for: which, answer }: Mirror) => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    fetch: async (request) => {
      const { pathname, search } = new URL(request.url);
      const asked = decodeURIComponent(pathname);
      if (asked.startsWith(`/${PROGRAM}`) && asked.endsWith(".tgz") === (which === "file"))
        return answer();
      const from = await fetch(`${origin}${pathname.slice(1)}${search}`, {
        headers: { accept: request.headers.get("accept") ?? "*/*" },
      });
      const type = from.headers.get("content-type") ?? "";
      const own = `http://127.0.0.1:${server.port}/`;
      const body = type.includes("json")
        ? (await from.text()).replaceAll(origin, own)
        : await from.arrayBuffer();
      return new Response(body, { status: from.status, headers: { "content-type": type } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/`, stop: () => void server.stop(true) };
};

const main = async (): Promise<void> => {
  const { cli, version, previous, plugins } = await packCandidate();
  const registry = await startCandidateRegistry({
    packs: [packCli(cli, version, { [PROGRAM]: version }), packProgram(binary, version)],
    previous,
  });
  registry.release();

  /** Each host's guarded command is refused, by a judge or, where `nobody` can judge, for that. */
  const guards = async (home: Home, nobody = false): Promise<void> => {
    for (const host of HOSTS) {
      const said = await registered(home.env, host, plugins[host]);
      need(REFUSED.test(said.stdout), `${host}: ${said.stdout}${said.stderr}`);
      need(said.stdout.includes("nobody judged") === nobody, `${host}: ${said.stdout}`);
    }
  };
  const command = async (home: Home, wanted: string, lines: number): Promise<string> => {
    const said = await must("workit --version", run(home.env, home.workit, ["--version"]));
    need(said.stdout.trim() === wanted, `workit is ${said.stdout}, not ${wanted}`);
    const told = said.stderr.trim().split("\n").filter(Boolean);
    need(told.length === lines, `it said ${told.length} lines, not ${lines}:\n${said.stderr}`);
    return told.join("\n");
  };
  const doctor = async (home: Home, id = "compiled_program"): Promise<string> => {
    const said = await run(home.env, home.workit, ["doctor", "--json"]);
    const report = JSON.parse(said.stdout);
    const checks: { id: string; detail: string }[] = report.checks ?? report.data.checks;
    return checks.find((check) => check.id === id)?.detail ?? "no row";
  };
  const homeOn = async (name: string, url: string, node = true): Promise<Home> => {
    const home = await makeHome(name, url, node);
    Object.assign(home.env, ON);
    return home;
  };
  const onNode = async (home: Home): Promise<string> => {
    need(!existsSync(programIn(home)), "the program is there");
    await command(home, version, 0);
    await guards(home);
    const row = await doctor(home);
    need(row.includes("is not installed: Node runs Workit"), row);
    return row;
  };
  const script = path.join(import.meta.dir, "install.sh");

  let count = 0;
  for (const [how, rule] of Object.entries(MIRRORS)) {
    const asked = mirror(registry.url, rule);
    count += 1;
    await step(`a mirror ${how}: the install goes on without the program`, async () => {
      const home = await homeOn(`mirror-${count}`, asked.url);
      // npm waits up to a minute between its tries.
      home.env.npm_config_fetch_retries = "0";
      await npxUpgrade(home);
      return onNode(home);
    });
    await step(`… and without Node it is there, or it ends in one line`, async () => {
      const home = await homeOn(`mirror-bare-${count}`, asked.url, false);
      const said = await run(home.env, "sh", [script]);
      // The script takes the file by its name, and the program installs itself from there.
      if (rule.for === "package") {
        need(said.status === 0 && existsSync(programIn(home)), `${said.status}: ${said.stderr}`);
        await command(home, version, 0);
        await guards(home);
        return "the program is installed";
      }
      const last = said.stderr.trim().split("\n").at(-1) ?? "";
      need(said.status !== 0 && last.startsWith("workit: "), `${said.status}: ${said.stderr}`);
      need(!existsSync(home.workit), "it left a command behind");
      return last;
    });
    asked.stop();
  }

  await step("npm install -g --omit=optional", async () => {
    const home = await homeOn("omit", registry.url);
    const prefix = path.join(home.dir, ".local");
    await must(
      "npm install",
      run(home.env, "npm", [
        "install",
        "-g",
        "--prefix",
        prefix,
        "--omit=optional",
        `@workit-dev/cli@${version}`,
      ]),
    );
    return onNode(home);
  });

  await step(
    "no Node and only the plugin: the hooks are off, and the session is told",
    async () => {
      const home = await homeOn("plugin", registry.url, false);
      for (const host of HOSTS) {
        const call = await registered(home.env, host, plugins[host]);
        need(call.status === 0 && call.stdout === "{}\n", `${host}: ${call.stdout}${call.stderr}`);
        need(call.stderr.includes("hook unavailable: no Node"), `${host}: ${call.stderr}`);
      }
      return "three hosts";
    },
  );
  await step("no Node and an install that is deleted by hand: a tool call is refused", async () => {
    const home = await homeOn("deleted", registry.url, false);
    await must("install.sh", run(home.env, "sh", [script]));
    await guards(home);
    rmSync(ownedPaths(home.env).root, { recursive: true });
    await guards(home, true);
    return "three hosts";
  });

  const old = await startCandidateRegistry({
    packs: [packCli(cli, version, { [PROGRAM]: version }), packProgram(binary, version)],
    previous,
  });
  await step(`from ${previous} by its own upgrade, and back by hand`, async () => {
    const home = await homeOn("back", old.url);
    await npxUpgrade(home, previous);
    await command(home, previous, 0);
    old.release();
    await must("workit upgrade", run(home.env, home.workit, ["upgrade", "--cli", "--yes"]));
    await command(home, version, 0);
    need(existsSync(programIn(home)), "the program was not installed");
    await guards(home);
    const { launcher, current, versions, root } = ownedPaths(home.env);
    const named = (): boolean => readFileSync(launcher, "utf8").includes("--program-version");
    need(named(), "the launcher does not name the program");
    // The previous version stays for this (docs/guides/install.md).
    need(existsSync(path.join(versions, previous)), `${previous} is gone`);
    symlinkSync(path.join("versions", previous), path.join(root, "back"));
    renameSync(path.join(root, "back"), current);
    need(lstatSync(current).isSymbolicLink(), "current is no link");
    const line = await command(home, previous, 1);
    await guards(home);
    await must("workit upgrade", run(home.env, home.workit, ["upgrade", "--cli", "--yes"]));
    await command(home, version, 0);
    return `back: ${line}`;
  });
  old.stop();

  if (process.platform === "linux") {
    // A home on a disk that starts no file: needs the right to mount one.
    if (sh("sudo", "-n", "true").status === 0)
      for (const node of [true, false])
        await step(
          `a home where no file may start, ${node ? "with" : "without"} Node`,
          async () => {
            const home = await homeOn(`noexec-${node}`, registry.url, node);
            const disk = path.join(home.dir, ".local", "share");
            mkdirSync(disk, { recursive: true });
            const options = `size=600m,noexec,uid=${process.getuid!()}`;
            const mounted = sh("sudo", "-n", "mount", "-t", "tmpfs", "-o", options, "tmpfs", disk);
            need(mounted.status === 0, mounted.stderr);
            try {
              // The command itself cannot start there either, as up to 5.1.0: the install says so.
              const said = node
                ? await npxUpgrade(home).catch((error: Error) => ({ stderr: error.message }))
                : await run(home.env, "sh", [script]);
              need(existsSync(programIn(home)), said.stderr);
              await guards(home, !node);
              const hook = await registered(home.env, "codex", plugins.codex);
              const lines = hook.stderr.trim().split("\n");
              // The shell's own word on a file that may not start can come before it.
              const own = lines.filter((line) => line.startsWith("[workit]"));
              need(own.length === 1 && lines.length <= 2, hook.stderr);
              return own[0];
            } finally {
              sh("sudo", "-n", "umount", disk);
            }
          },
        );
    else console.log("skip  a home where no file may start: no right to mount one here");
    if (sh("docker", "info").status === 0)
      await step("Alpine (musl), from npm", async () => {
        const inside = [
          "apk add -q git",
          "echo 'export PATH=~/.local/bin:$PATH' > ~/.profile",
          ". ~/.profile",
          "npx -y @workit-dev/cli@latest upgrade --cli --hosts=none --yes >/dev/null",
          "~/.local/bin/workit --version",
          "ls ~/.local/share/workit/current/node_modules/@workit-dev",
          "~/.local/bin/workit doctor | grep compiled_program",
        ].join(" && ");
        const env = Object.entries({ ...ON, npm_config_registry: registry.url });
        const args = ["run", "--rm", "--network", "host"];
        for (const [name, value] of env) args.push("-e", `${name}=${value}`);
        const said = await must(
          "docker",
          run({ ...process.env, PROJECT: process.cwd() } as Record<string, string>, "docker", [
            ...args,
            "node:24-alpine",
            "sh",
            "-c",
            inside,
          ]),
        );
        need(said.stdout.startsWith(version), said.stdout);
        need(!said.stdout.includes("program-"), said.stdout);
        need(said.stdout.includes("with musl): Node runs Workit"), said.stdout);
        return said.stdout.trim().split("\n").at(-1)!.trim();
      });
    else console.log("skip  Alpine: no docker here");
  }

  if (process.platform === "darwin")
    await step("macOS: signature and quarantine", async () => {
      const home = await homeOn("macos", registry.url);
      await npxUpgrade(home);
      await command(home, version, 0);
      const file = programIn(home);
      const signed = sh("codesign", "-dv", file).stderr;
      const valid = sh("codesign", "--verify", "--strict", file);
      const marks = sh("xattr", file).stdout.trim().split("\n").filter(Boolean);
      need(!marks.includes("com.apple.quarantine"), "npm's download is in quarantine");
      const told = [
        `signature ${/^Signature=(.*)$/m.exec(signed)?.[1] ?? "none"}`,
        `codesign --verify ${valid.status}`,
        `marks: ${marks.join(", ") || "none"}`,
        sh("spctl", "--status").stdout.trim() || "spctl says nothing",
      ];
      // As a browser marks a download that nobody has opened yet.
      const mark = "0081;00000000;Safari;00000000-0000-0000-0000-000000000000";
      need(sh("xattr", "-w", "com.apple.quarantine", mark, file).status === 0, "no mark");
      const marked = await must("workit, in quarantine", run(home.env, home.workit, ["--version"]));
      need(marked.stdout.trim() === version, marked.stdout);
      await guards(home);
      told.push(`in quarantine: ${marked.stderr.trim() || "it starts"}`);
      sh("xattr", "-d", "com.apple.quarantine", file);
      need(sh("codesign", "--remove-signature", file).status === 0, "the signature stays");
      const bare = await must("workit, unsigned", run(home.env, home.workit, ["--version"]));
      need(bare.stdout.trim() === version, bare.stdout);
      await guards(home);
      told.push(`unsigned: ${bare.stderr.trim() || "it starts"}`);
      return told.join("; ");
    });
  registry.stop();
};

try {
  await main();
} finally {
  removeBase();
}
console.log(
  failed === 0 ? `every failure ends well on ${target}` : `${failed} failed on ${target}`,
);
process.exitCode = failed === 0 ? 0 : 1;
