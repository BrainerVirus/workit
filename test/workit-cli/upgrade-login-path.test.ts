// #1389: an old copy of the CLI goes only when a new terminal's `workit` is then
// the new one. Throwaway homes, a fake npm, real login shells on those homes.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FoundInstall } from "@/packages/workit-cli/src/install/discover";
import { lineCounts, loginPath, profileLine } from "@/packages/workit-cli/src/install/login-path";
import { foundWithout } from "@/packages/workit-cli/src/install/verify";
import { runUpgradeCommand } from "@/packages/workit-cli/src/upgrade";

const NODE = Bun.which("node") ?? "";
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
const tempHome = () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "wk-login-path-"));
  homes.push(home);
  return home;
};
const write = (file: string, text: string, mode = 0o644) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  chmodSync(file, mode);
};
const stage = (dir: string, version: string) => {
  const pkg = path.join(dir, "node_modules/@workit-dev/cli");
  write(path.join(pkg, "package.json"), JSON.stringify({ name: "@workit-dev/cli", version }));
  write(
    path.join(pkg, "dist/index.js"),
    `#!/usr/bin/env node\nconsole.log("${version}");\n`,
    0o755,
  );
  return pkg;
};

/** A command a person runs, bounded. */
const shell = (line: string, env?: NodeJS.ProcessEnv) =>
  spawnSync("sh", ["-c", line], {
    encoding: "utf8",
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
    ...(env ? { env } : {}),
  });

const SYSTEM = ["/usr/bin", "/bin"];

/** A person with an npm global 8.0.0 in ~/npm, who answers y to its removal. */
const world = () => {
  const home = tempHome();
  const npm = path.join(home, "npm");
  const pkg = stage(path.join(npm, "lib"), "8.0.0");
  mkdirSync(path.join(npm, "bin"));
  symlinkSync(path.join(pkg, "dist/index.js"), path.join(npm, "bin/workit"));
  symlinkSync(NODE, path.join(npm, "bin/node"));
  const bin = path.join(home, ".local/bin");
  const upgrade = async (here: string[], login: string[] | null) => {
    let out = "";
    const code = await runUpgradeCommand(["--hosts=none", "--cli", "--yes", "--json"], {
      home,
      env: { PATH: [...here, ...SYSTEM].join(":"), WORKIT_NODE: NODE, SHELL: "/bin/sh" },
      run: () => ({ status: 0, stdout: "" }),
      runAsync: async (command, args) => {
        if (command === "npm" && args[0] === "view") return { status: 0, stdout: "9.0.0\n" };
        const prefix = args[args.indexOf("--prefix") + 1];
        if (args[1] === "install") stage(prefix, "9.0.0");
        if (args[1] === "uninstall") {
          rmSync(path.join(prefix, "lib/node_modules/@workit-dev/cli"), { recursive: true });
          rmSync(path.join(prefix, "bin/workit"), { force: true });
        }
        return { status: 0, stdout: "" };
      },
      installNode: () => ({ node: NODE, npmCli: "npm-cli.js", version: "24.0.0" }),
      loginPath: () => login && [...login, ...SYSTEM],
      removeCopies: async () => true,
      doctor: () => ({ checks: [] }),
      processes: () => [],
      out: { write: (text: string) => void (out += text) },
    });
    const row = JSON.parse(out).hosts.find((one: { host: string }) => one.host === "cli");
    return { code, row, details: (row.details ?? []).join("\n") as string };
  };
  /** What `workit --version` prints in a new terminal with `dirs` on PATH. */
  const terminal = (dirs: string[]) =>
    shell("workit --version", {
      HOME: home,
      PATH: [...dirs, ...SYSTEM].join(":"),
      WORKIT_NODE: NODE,
    }).stdout.trim();
  return { home, pkg, npm: path.join(npm, "bin"), bin, upgrade, terminal };
};

describe.skipIf(process.platform === "win32")("the old copy", () => {
  test("Given a new terminal whose PATH leads to the launcher once the npm copy is gone, Then the copy goes", async () => {
    const w = world();
    const { code, row } = await w.upgrade([w.bin, w.npm], [w.npm, w.bin]);
    expect(code, JSON.stringify(row)).toBe(0);
    expect(existsSync(w.pkg)).toBe(false);
    expect(w.terminal([w.npm, w.bin])).toBe("9.0.0");
  });

  test.each([
    ["behind the npm copy", true],
    ["before the npm copy", false],
  ])(
    "Given a file of the person's own in the launcher's place, %s on PATH, Then that file and the npm copy stay, both are named, and the fix ends at the new command",
    async (_where, npmFirst) => {
      const w = world();
      const own = path.join(w.bin, "workit");
      const text = "#!/bin/sh\necho my own tool\n";
      write(own, text, 0o755);
      const dirs = npmFirst ? [w.npm, w.bin] : [w.bin, w.npm];
      const { code, row, details } = await w.upgrade(dirs, dirs);
      expect(code).toBe(1);
      expect(existsSync(w.pkg)).toBe(true);
      expect(readFileSync(own, "utf8")).toBe(text);
      expect(details).toContain(
        `the other installs stay: in a new terminal \`workit\` would start ${own}, not the new command`,
      );
      expect(row.fix).toContain(`mv -n ${own} `);
      // The fix as printed; npm is the only program it does not have here.
      write(path.join(w.home, "fake/npm"), `#!/bin/sh\nrm -r ${w.pkg} ${w.npm}/workit\n`, 0o755);
      const env = { HOME: w.home, PATH: [path.join(w.home, "fake"), ...SYSTEM].join(":") };
      const fixed = shell(row.fix, env);
      expect(fixed.status, fixed.stderr).toBe(0);
      expect(w.terminal(dirs)).toBe("9.0.0");
    },
  );

  test("Given a file of the person's own that prints the new version, Then it does not pass for the new command", async () => {
    const w = world();
    write(path.join(w.bin, "workit"), "#!/bin/sh\necho 9.0.0\n", 0o755);
    const { code, row } = await w.upgrade([w.bin, w.npm], [w.bin, w.npm]);
    expect(code).toBe(1);
    expect(row.reason).toContain("a file of your own");
    expect(existsSync(w.pkg)).toBe(true);
  });

  test("Given the launcher's folder on PATH in this terminal only, Then the npm copy stays, and the fix brings the folder into every new terminal", async () => {
    const w = world();
    const { code, row, details } = await w.upgrade([w.bin, w.npm], [w.npm]);
    expect(code).toBe(1);
    expect(existsSync(w.pkg)).toBe(true);
    expect(w.terminal([w.npm])).toBe("8.0.0");
    expect(details).toContain(`the other installs stay: ${w.bin} is not on PATH in a new terminal`);
    expect(row.reason).toContain(`a new terminal runs ${w.npm}/workit (8.0.0)`);
    expect(shell(row.fix).status).toBe(0);
    expect(loginPath({ HOME: w.home, SHELL: "/bin/sh" }, "darwin")?.[0]).toBe(w.bin);
  });

  test("Given a login shell that does not answer, Then nothing is removed and the row says why", async () => {
    const w = world();
    const { row, details } = await w.upgrade([w.bin, w.npm], null);
    expect(existsSync(w.pkg)).toBe(true);
    expect(row.status).toBe("updated");
    expect(details).toContain("the PATH of a new terminal could not be read");
  });
});

describe.skipIf(process.platform === "win32")("the PATH of a new terminal", () => {
  test.each(["linux", "darwin"] as const)(
    "Given startup files that print and set PATH (%s), Then it is theirs, without this terminal's own",
    (platform) => {
      const HOME = tempHome();
      write(path.join(HOME, ".profile"), `echo hello\nexport PATH="$HOME/mine:$PATH"\necho bye\n`);
      const dirs = loginPath({ HOME, SHELL: "/bin/bash", PATH: "/only/here:/bin" }, platform);
      expect(dirs?.[0]).toBe(path.join(HOME, "mine"));
      expect(dirs).not.toContain("/only/here");
    },
  );

  test("Given a Linux desktop whose shell does not read ~/.profile, Then the PATH its login set there counts", () => {
    const calls: [string, string | undefined][] = [];
    const run = (file: string, _args: string[], env: NodeJS.ProcessEnv) => {
      calls.push([file, env.PATH]);
      const PATH = file === "/bin/sh" ? `/home/a/.local/bin:${env.PATH}` : `/zsh:${env.PATH}`;
      return { status: 0, stdout: `motd <workit-path>${PATH}</workit-path>` };
    };
    const env = { HOME: "/home/a", SHELL: "/usr/bin/zsh", PATH: "/only/here" };
    expect(loginPath({ ...env, WAYLAND_DISPLAY: "wayland-0" }, "linux", run)?.slice(0, 2)).toEqual([
      "/zsh",
      "/home/a/.local/bin",
    ]);
    expect(loginPath(env, "linux", run)).not.toContain("/home/a/.local/bin");
    expect(calls.every(([, PATH]) => !PATH?.includes("/only/here"))).toBe(true);
  });

  test("Given bash on a Linux desktop, whose terminals read ~/.bashrc alone, Then the line goes there and a new terminal has it", () => {
    const HOME = tempHome();
    const env = { HOME, SHELL: "/bin/bash", PATH: "/usr/bin:/bin", DISPLAY: ":0" };
    write(path.join(HOME, ".bash_profile"), "export PATH=/login/only:$PATH\n");
    expect(loginPath(env, "linux")).not.toContain("/login/only");
    const line = profileLine(env, path.join(HOME, "bin"), "linux");
    expect(line).toContain(`>> ${path.join(HOME, ".bashrc")} `);
    shell(line);
    expect(loginPath(env, "linux")?.[0]).toBe(path.join(HOME, "bin"));
    expect(lineCounts(env, "linux")).toBe("open a new terminal");
    // Any other shell there reads its ~/.profile at the login only: said so.
    expect(lineCounts({ ...env, SHELL: "/bin/dash" }, "linux")).toBe("log out and in again");
  });

  test("Given a shell that fails, hangs or is not a known one, Then the PATH is unknown", () => {
    const failed = () => ({ status: null, stdout: "" });
    expect(loginPath({ HOME: "/h", SHELL: "/bin/zsh" }, "darwin", failed)).toBeNull();
    expect(loginPath({ HOME: "/h", SHELL: "/usr/bin/nu" }, "darwin", failed)).toBeNull();
  });
});

/** A Windows whose `reg.exe` and PowerShell answer so; a program without an answer runs into the timeout. */
const windows = (answers: { machine?: string; user?: string; powershell?: string }) => {
  const asked: string[] = [];
  const run = (file: string, args: string[]) => {
    asked.push(path.win32.basename(file));
    const key = args[1]?.startsWith("HKLM") ? answers.machine : answers.user;
    if (file === "C:\\Windows\\System32\\reg.exe" && key !== undefined)
      return key === ""
        ? { status: 1, stdout: "" }
        : { status: 0, stdout: `\r\n${args[1]}\r\n    Path    ${key}\r\n\r\n` };
    if (file.endsWith("powershell.exe") && answers.powershell)
      return { status: 0, stdout: `<workit-path>${answers.powershell}</workit-path>` };
    return { status: null, stdout: "" };
  };
  return { asked, run };
};
const HERE = { Path: "C:\\here", SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\Ann Lee" };

test.each([
  [
    "the machine's and the user's",
    "REG_EXPAND_SZ    %SystemRoot%\\system32;%NONE%\\x;C:\\Program Files\\nodejs\\",
    "REG_EXPAND_SZ    %userprofile%\\bin;",
    ["C:\\Windows\\system32", "C:\\Program Files\\nodejs\\", "C:\\Users\\Ann Lee\\bin"],
  ],
  ["the machine's where the user has none", "REG_SZ    C:\\Windows", "", ["C:\\Windows"]],
])(
  "On Windows the PATH of a new terminal is %s, without a start of PowerShell",
  (_name, machine, user, dirs) => {
    const { asked, run } = windows({ machine, user });
    expect(loginPath(HERE, "win32", run)).toEqual(dirs);
    expect(asked).toEqual(["reg.exe", "reg.exe"]);
  },
);

test("On Windows PowerShell is asked where reg.exe gives no answer or may have lost a letter", () => {
  const powershell = "C:\\Windows;C:\\npm;;C:\\Users\\José\\bin";
  const dirs = ["C:\\Windows", "C:\\npm", "C:\\Users\\José\\bin"];
  const machine = "REG_SZ    C:\\Windows";
  for (const answers of [
    {},
    { machine },
    { machine, user: "REG_SZ    C:\\Users\\Jos\uFFFD\\bin" },
    { machine, user: "REG_SZ    C:\\Users\\Jos?\\bin" },
  ])
    expect(loginPath(HERE, "win32", windows({ ...answers, powershell }).run)).toEqual(dirs);
  // Its code page can write such a name with plain letters.
  const jose = { ...HERE, USERPROFILE: "C:\\Users\\José" };
  const plain = { machine, user: "REG_SZ    C:\\Users\\Jose\\bin", powershell };
  expect(loginPath(jose, "win32", windows(plain).run)).toEqual(dirs);
  expect(loginPath(HERE, "win32", windows({}).run)).toBeNull();
});

test("On Windows the line for the profile quotes an apostrophe", () => {
  expect(profileLine({}, "C:\\Users\\O'Neil\\workit", "win32")).toContain(
    "SetEnvironmentVariable('Path', 'C:\\Users\\O''Neil\\workit;' + ",
  );
});

describe("what `workit` is once the copies are gone", () => {
  const at = { launcher: "/w/install/bin/workit.cmd", linked: "/w/install/bin/workit.cmd" };
  const install = (file: string, kind: FoundInstall["kind"], index: number | null) =>
    ({
      path: file,
      realpath: file,
      version: null,
      kind,
      manager: null,
      prefix: null,
      packageDir: kind === "npm" ? `${path.dirname(file)}/node_modules/@workit-dev/cli` : null,
      pathIndex: index,
      runs: null,
    }) satisfies FoundInstall;
  const npm = install("/npm/workit.cmd", "npm", 0);
  const own = install("/own/workit.cmd", "wrapper", 1);
  const wrapper = { ...install("/tools/workit.cmd", "wrapper", 0), runs: "/npm/workit.cmd" };

  test("On Windows the launcher counts only when nothing of the person's own comes before it", () => {
    const launcher = install(at.launcher, "owned", 2);
    expect(foundWithout([npm, launcher], [npm], at, "win32")).toEqual({
      path: at.launcher,
      launcher: true,
    });
    expect(foundWithout([npm, own, launcher], [npm], at, "win32")).toEqual({
      path: own.path,
      launcher: false,
    });
    expect(foundWithout([npm], [npm], at, "win32")).toEqual({ path: null, launcher: false });
  });

  test("A replaced wrapper leads to the launcher on POSIX and is gone on Windows", () => {
    expect(foundWithout([wrapper, own], [wrapper], at, "linux").launcher).toBe(true);
    expect(foundWithout([wrapper, own], [wrapper], at, "win32").path).toBe(own.path);
  });
});
