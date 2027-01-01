// PATH as a new terminal has it, not as this one does (#1389): an `export PATH=…`
// typed here, a version manager's per-shell directory or npx's own are gone in
// the next one. POSIX: what the person's login shell prints, started with none
// of this terminal's PATH. Windows: the machine and user Path a new process gets.
import { posixLine, shellQuote } from "@workit-dev/core/src/core/person-command";
import { userHome } from "@workit-dev/core/src/core/workit-paths.mjs";
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "../admin/guarded-fs";
import { xdgBase } from "../completion/install";
import { persistentPath } from "./discover";

type ShellRun = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => { status: number | null; stdout: string };

const TIMEOUT_MS = 10_000;

const spawnShell: ShellRun = (file, args, env) => {
  // A file, not a pipe: a child the startup files leave running would hold a pipe open.
  const dir = mkdtempSync(path.join(os.tmpdir(), "workit-login-"));
  const out = path.join(dir, "path");
  const fd = openSync(out, "w");
  try {
    const options: SpawnSyncOptions & { detached: boolean } = {
      env,
      // Its own session: an interactive shell would take the terminal from this process.
      detached: process.platform !== "win32",
      stdio: ["ignore", fd, "ignore"],
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
      windowsHide: true,
    };
    const { status } = spawnSync(file, args, options);
    return { status, stdout: readFileSync(out, "utf8") };
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
};

/** The shells that take `-l -i -c` and print `"$PATH"` joined with `:`. */
const SHELLS = new Set(["bash", "dash", "fish", "ksh", "sh", "zsh"]);
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const [OPEN, CLOSE] = ["<workit-path>", "</workit-path>"];
const PRINT = `printf '%s%s%s' '${OPEN}' "$PATH" '${CLOSE}'`;
/** What a login shell's startup files may read; everything else of this terminal stays out. */
const KEPT = /^(?:HOME|USER|LOGNAME|LANG|ZDOTDIR|XDG_\w+)$/u;

const WINDOWS_PRINT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  `[Console]::Write('${OPEN}' + [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User') + '${CLOSE}')`,
].join("; ");

const WINDOWS_KEYS = [
  "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
  "HKCU\\Environment",
];
const NOT_ASCII = /[^\t -~]/u;

/**
 * The machine's and the user's Path as `reg.exe` prints them, or null where it is not sure. PowerShell
 * gives the same, but on a busy machine its start alone can take longer than the timeout. `reg.exe`
 * writes in the console's code page, which can lose a letter outside ASCII or turn it into a plain one.
 */
const registryPath = (env: NodeJS.ProcessEnv, root: string, run: ShellRun): string | null => {
  const named = new Map(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
  if (NOT_ASCII.test(`${named.get("PATH")}${named.get("USERPROFILE")}`)) return null;
  const values: string[] = [];
  for (const key of WINDOWS_KEYS) {
    const found = run(`${root}\\System32\\reg.exe`, ["query", key, "/v", "Path"], env);
    const [, type, value] = /^ +Path +REG_(SZ|EXPAND_SZ) +(.*?)\r?$/imu.exec(found.stdout) ?? [];
    // An account may have no Path of its own; the machine always has one.
    if (found.status === 1 && values.length) continue;
    if (found.status !== 0 || value === undefined) return null;
    values.push(
      type === "SZ"
        ? value
        : value.replaceAll(/%([^%]+)%/gu, (all, name) => named.get(name.toUpperCase()) ?? all),
    );
  }
  const joined = values.join(";");
  return NOT_ASCII.test(joined) || joined.includes("?") ? null : joined;
};

/** What stands between the marks; startup files may print around them. */
const marked = (stdout: string): string | null => {
  const from = stdout.lastIndexOf(OPEN);
  const to = stdout.indexOf(CLOSE, from);
  return from < 0 || to < 0 ? null : stdout.slice(from + OPEN.length, to);
};

const accountShell = (): string => {
  try {
    return os.userInfo().shell ?? "";
  } catch {
    return "";
  }
};

/** The person's login shell. */
const loginShell = (env: NodeJS.ProcessEnv): string => env.SHELL || accountShell() || "/bin/sh";

const onDesktop = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean =>
  platform === "linux" && Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);

/** The directories on PATH in a new terminal, or null when that could not be read. */
export const loginPath = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  run: ShellRun = spawnShell,
): string[] | null => {
  if (platform === "win32") {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
    const askPowershell = () => {
      const powershell = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      const args = ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PRINT];
      const found = run(powershell, args, env);
      return found.status === 0 ? marked(found.stdout) : null;
    };
    const value = registryPath(env, root, run) ?? askPowershell();
    return value?.replaceAll(";", "").trim() ? persistentPath({ PATH: value }, platform) : null;
  }
  const shell = loginShell(env);
  if (!path.posix.isAbsolute(shell) || !SHELLS.has(path.posix.basename(shell))) return null;
  const read = (file: string, flags: string[], PATH: string): string | null => {
    const kept = Object.entries(env).filter(([name]) => KEPT.test(name));
    const clean = { ...Object.fromEntries(kept), PATH, SHELL: shell, TERM: "dumb" };
    const found = run(file, [...flags, "-c", PRINT], clean);
    return marked(found.stdout) || null;
  };
  // A Linux desktop reads ~/.profile once, at its login; its terminals inherit that PATH,
  // and a bash one then reads ~/.bashrc alone.
  const desktop = onDesktop(env, platform);
  const session = (desktop && read("/bin/sh", ["-l"], SYSTEM_PATH)) || SYSTEM_PATH;
  const plain = desktop && path.posix.basename(shell) === "bash";
  const value = read(shell, plain ? ["-i"] : ["-l", "-i"], session);
  return value === null ? null : persistentPath({ ...env, Path: undefined, PATH: value }, platform);
};

/** `env` with `dirs` as its PATH. */
export const withPath = (
  env: NodeJS.ProcessEnv,
  dirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv => {
  const rest = Object.entries(env).filter(([name]) => name.toUpperCase() !== "PATH");
  return { ...Object.fromEntries(rest), PATH: dirs.join(platform === "win32" ? ";" : ":") };
};

/** When a new terminal has the line of `profileLine`: another shell of a Linux desktop reads its file at login only. */
export const lineCounts = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string =>
  onDesktop(env, platform) &&
  !["bash", "fish", "zsh"].includes(path.posix.basename(loginShell(env)))
    ? "log out and in again"
    : "open a new terminal";

/** The one command that puts `dir` first on PATH in every new terminal, and (POSIX) in this one. */
export const profileLine = (
  env: NodeJS.ProcessEnv,
  dir: string,
  platform: NodeJS.Platform = process.platform,
): string => {
  if (platform === "win32") {
    const word = `'${`${dir};`.replaceAll("'", "''")}'`;
    return `in PowerShell: [Environment]::SetEnvironmentVariable('Path', ${word} + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')`;
  }
  const shell = path.posix.basename(loginShell(env));
  if (shell === "fish") {
    // config.fish is read last, so this holds where a file before it sets PATH outright.
    const config = path.join(xdgBase("config", env, platform), "fish", "config.fish");
    const add = `fish_add_path --global --move ${shellQuote(dir)}`;
    return `mkdir -p ${shellQuote(path.dirname(config))} && printf '\\n%s\\n' ${shellQuote(add)} >> ${shellQuote(config)} && ${add}; command -v workit`;
  }
  const home = userHome(env);
  const inHome = (name: string) => path.join(home, name);
  // A login bash reads only the first of its files; a new .bash_profile would hide a ~/.profile.
  const file =
    shell === "zsh"
      ? path.join(env.ZDOTDIR ?? home, ".zshrc")
      : shell === "bash" && onDesktop(env, platform)
        ? inHome(".bashrc")
        : ((shell === "bash" ? [".bash_profile", ".bash_login"] : [])
            .map(inHome)
            .find((name) => existsSync(name)) ?? inHome(".profile"));
  const line = `export PATH=${shellQuote(dir)}:"$PATH"`;
  return posixLine(
    `printf '\\n%s\\n' ${shellQuote(line)} >> ${shellQuote(file)} && ${line} && command -v workit`,
    platform,
  );
};
