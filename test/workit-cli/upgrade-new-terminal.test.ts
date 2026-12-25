// The rule of #1389 over all combinations: after an upgrade, and after each command it
// prints, pasted as printed and in that order, a new terminal finds a working `workit`.
// Real login shells on throwaway homes; npm and Node are stand-ins.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";
import { loginPath } from "@/packages/workit-cli/src/install/login-path";
import { runUpgradeCommand } from "@/packages/workit-cli/src/upgrade";

setDefaultTimeout(180_000);

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const write = (file: string, text: string, mode = 0o644) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  chmodSync(file, mode);
};
const stage = (dir: string, version: string) => {
  const pkg = path.join(dir, "node_modules/@workit-dev/cli");
  write(path.join(pkg, "package.json"), JSON.stringify({ name: "@workit-dev/cli", version }));
  write(path.join(pkg, "dist/index.js"), `#!/bin/sh\necho ${version}\n`, 0o755);
  return pkg;
};

type Dir = "bin" | "npm" | "own";
type Place = "nothing" | "own file" | "own link" | "dangling link" | "link to npm" | "npm wrapper";
type Case = {
  here: Dir[];
  login: Dir[];
  place: Place;
  npm: boolean;
  remove: boolean;
};

const RC: Record<string, string> = { bash: ".bash_profile", zsh: ".zshrc" };

const world = (shellName: string, one: Case) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "wk-new-terminal-"));
  homes.push(home);
  const dirs = {
    bin: path.join(home, ".local/bin"),
    npm: path.join(home, "npm/bin"),
    own: path.join(home, "own"),
  };
  // Hundreds of starts: the packages are shell scripts, and their Node a shell.
  const NODE = path.join(home, "node");
  write(NODE, '#!/bin/sh\nexec /bin/sh "$@"\n', 0o755);
  const mine = path.join(home, "mine/tool");
  write(mine, "#!/bin/sh\necho mine\n", 0o755);
  write(path.join(dirs.own, "workit"), "#!/bin/sh\necho mine\n", 0o755);
  mkdirSync(dirs.npm, { recursive: true });
  mkdirSync(dirs.bin, { recursive: true });
  const entry = path.join(home, "npm/lib/node_modules/@workit-dev/cli/dist/index.js");
  if (one.npm) {
    stage(path.join(home, "npm/lib"), "8.0.0");
    symlinkSync(entry, path.join(dirs.npm, "workit"));
  }
  const linked = path.join(dirs.bin, "workit");
  if (one.place === "own file") write(linked, "#!/bin/sh\necho mine\n", 0o755);
  if (one.place === "own link") symlinkSync(mine, linked);
  if (one.place === "dangling link") symlinkSync(path.join(home, "gone"), linked);
  if (one.place === "link to npm") symlinkSync(path.join(dirs.npm, "workit"), linked);
  if (one.place === "npm wrapper") write(linked, `#!/bin/sh\nexec ${NODE} ${entry} "$@"\n`, 0o755);
  const uninstall = () => {
    rmSync(path.join(home, "npm/lib/node_modules/@workit-dev/cli"), { recursive: true });
    rmSync(path.join(dirs.npm, "workit"), { force: true });
  };
  write(
    path.join(home, "fake/npm"),
    `#!/bin/sh\nrm -r ${home}/npm/lib/node_modules/@workit-dev/cli && rm -f ${dirs.npm}/workit\n`,
    0o755,
  );
  const joined = (names: Dir[]) =>
    [...names.map((name) => dirs[name]), path.join(home, "fake"), "/usr/bin", "/bin"].join(":");
  const shell = Bun.which(shellName)!;
  const setPath =
    shellName === "fish"
      ? `set -gx PATH ${joined(one.login).replaceAll(":", " ")}\n`
      : `export PATH=${joined(one.login)}\n`;
  write(path.join(home, RC[shellName] ?? ".config/fish/conf.d/a.fish"), setPath);
  const clean = { HOME: home, SHELL: shell, TERM: "dumb", WORKIT_NODE: NODE };
  const run = (args: string[], env: NodeJS.ProcessEnv) =>
    spawnSync(shell, args, {
      encoding: "utf8",
      env,
      detached: true,
      timeout: 20_000,
      stdio: ["ignore", "pipe", "pipe"],
    } as Parameters<typeof spawnSync>[2] & { encoding: "utf8" });
  const env = {
    ...clean,
    PATH: joined(one.here),
    DISPLAY: undefined,
    WAYLAND_DISPLAY: undefined,
    ZDOTDIR: undefined,
    XDG_CONFIG_HOME: undefined,
  };
  return {
    home,
    env,
    dirs,
    /** What `workit` answers there; a system's own greeting comes before it. */
    newTerminal: () =>
      String(
        run(["-l", "-i", "-c", "workit --version"], { ...clean, PATH: "/usr/bin:/bin" }).stdout,
      )
        .trim()
        .split("\n")
        .at(-1)!,
    paste: (line: string) => run(["-c", line], { ...clean, PATH: joined(one.here) }),
    upgrade: async () => {
      let out = "";
      const code = await runUpgradeCommand(["--hosts=none", "--cli", "--yes", "--json"], {
        home,
        env,
        run: () => ({ status: 0, stdout: "" }),
        runAsync: async (command, args) => {
          if (command === "npm" && args[0] === "view") return { status: 0, stdout: "9.0.0\n" };
          if (args[1] === "install") stage(args[args.indexOf("--prefix") + 1], "9.0.0");
          if (args[1] === "uninstall") uninstall();
          return { status: 0, stdout: "" };
        },
        installNode: () => ({ node: NODE, npmCli: "npm-cli.js", version: "24.0.0" }),
        loginPath: () => loginPath(env),
        removeCopies: async () => one.remove,
        doctor: () => ({ checks: [] }),
        processes: () => [],
        out: { write: (text: string) => void (out += text) },
      });
      const row = JSON.parse(out).hosts.find((host: { host: string }) => host.host === "cli");
      const removals = ((row.details ?? []) as string[])
        .filter((line) => /^ {4}\S/u.test(line))
        .map((line) => line.trim());
      return { code, row, commands: [...(row.fix ? [row.fix as string] : []), ...removals] };
    },
  };
};

const WORKS = /^[89]\.0\.0$/u;

const cases = (): Case[] => {
  const all: Case[] = [];
  const heres: Dir[][] = [["bin", "npm"], ["npm", "bin"], ["npm"], ["bin"]];
  for (const here of heres)
    for (const login of [...heres, ["own", "npm", "bin"]] as Dir[][])
      for (const place of [
        "nothing",
        "own file",
        "own link",
        "dangling link",
        "link to npm",
        "npm wrapper",
      ] as const)
        for (const remove of [true, false]) all.push({ here, login, place, npm: true, remove });
  for (const here of [["bin"], []] as Dir[][])
    for (const login of [["bin"], [], ["own", "bin"]] as Dir[][])
      for (const place of ["nothing", "own file", "own link", "dangling link"] as const)
        all.push({ here, login, place, npm: false, remove: true });
  return all;
};

const label = (one: Case) =>
  `here ${one.here.join(":") || "-"}, new ${one.login.join(":") || "-"}, ${one.place}, ${one.npm ? "npm" : "no npm"}, ${one.remove ? "y" : "n"}`;

for (const shell of ["bash", "zsh", "fish"])
  describe.skipIf(process.platform === "win32" || !Bun.which(shell))(shell, () => {
    // bash walks every combination; for the others only how a new terminal gets its PATH differs.
    const list = cases().filter(
      (one) => shell === "bash" || (one.remove && one.here.join() !== "bin,npm"),
    );
    for (const place of new Set(list.map((one) => one.place)))
      test(`Given ${place} in the launcher's place, Then a new terminal finds a working workit after the upgrade and after each command it prints`, async () => {
        const broken: string[] = [];
        for (const one of list.filter((item) => item.place === place)) {
          const w = world(shell, one);
          const before = w.newTerminal();
          // react-doctor-disable-next-line react-doctor/async-await-in-loop -- one home at a time.
          const { code, row, commands } = await w.upgrade();
          let now = w.newTerminal();
          const log = [`${label(one)}: exit ${code}; before ${before}; after ${now}`];
          let bad = WORKS.test(before) && !WORKS.test(now);
          for (const command of commands) {
            const ran = w.paste(command);
            now = w.newTerminal();
            log.push(`  ${command}\n  -> ${ran.status} ${ran.stderr} new terminal: ${now}`);
            bad ||= !WORKS.test(now);
          }
          bad ||= code !== 0 && (!row.fix || now !== "9.0.0");
          if (bad) broken.push([...log, `  ${row.reason}`].join("\n"));
          rmSync(w.home, { recursive: true, force: true });
        }
        expect(broken.join("\n\n")).toBe("");
      });
  });

test.skipIf(process.platform === "win32")(
  "Given a home that the upgrade left with other installs, When doctor's fixes run in order, Then a new terminal finds a working workit after each",
  async () => {
    const broken: string[] = [];
    for (const one of cases().filter(({ npm, remove }) => npm && !remove)) {
      const w = world("bash", one);
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- one home at a time.
      await w.upgrade();
      const start = w.newTerminal();
      const row = runDoctor({
        home: w.home,
        env: w.env,
        only: "upgrade",
        loginPath: () => loginPath(w.env),
      }).checks.find(({ id }) => id === "cli_installs");
      const log = [`${label(one)}: ${start}`];
      let bad = false;
      for (const command of row?.fix?.split("; ") ?? []) {
        w.paste(command);
        const now = w.newTerminal();
        log.push(`  ${command} -> ${now}`);
        bad ||= WORKS.test(start) && !WORKS.test(now);
      }
      if (bad) broken.push(log.join("\n"));
      rmSync(w.home, { recursive: true, force: true });
    }
    expect(broken.join("\n\n")).toBe("");
  },
);
