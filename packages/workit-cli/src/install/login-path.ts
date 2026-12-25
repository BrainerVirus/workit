// PATH as a new terminal has it, not as this one does (#1389): an `export PATH=…`
// typed here, a version manager's per-shell directory or npx's own are gone in
// the next one. POSIX: what the person's login shell prints, started with none
// of this terminal's PATH. Windows: the machine and user Path a new process gets.
import { posixLine, shellQuote } from "@workit-dev/core/src/core/person-command";
import { userHome } from "@workit-dev/core/src/core/workit-paths.mjs";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { persistentPath } from "./discover";

type ShellRun = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => { status: number | null; stdout: string };

const TIMEOUT_MS = 10_000;

const spawnShell: ShellRun = (file, args, env) => {
  const done = spawnSync(file, args, {
    encoding: "utf8",
    env,
    // Its own session: an interactive shell would take the terminal from this process.
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: TIMEOUT_MS,
    killSignal: "SIGKILL",
    windowsHide: true,
  } as Parameters<typeof spawnSync>[2] & { encoding: "utf8" });
  return { status: done.status, stdout: done.stdout ?? "" };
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

/** The directories on PATH in a new terminal, or null when that could not be read. */
export const loginPath = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  run: ShellRun = spawnShell,
): string[] | null => {
  if (platform === "win32") {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
    const powershell = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    const args = ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PRINT];
    const found = run(powershell, args, env);
    const value = found.status === 0 ? marked(found.stdout) : null;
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
  // A Linux desktop reads ~/.profile once, at its login; its terminals inherit that PATH.
  const desktop = platform === "linux" && Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  const session = (desktop && read("/bin/sh", ["-l"], SYSTEM_PATH)) || SYSTEM_PATH;
  const value = read(shell, ["-l", "-i"], session);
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
  if (shell === "fish")
    return posixLine(`fish -c ${shellQuote(`fish_add_path --move ${shellQuote(dir)}`)}`, platform);
  const home = userHome(env);
  // bash reads only the first of these; a new .bash_profile would hide a ~/.profile.
  const file =
    shell === "zsh"
      ? path.join(env.ZDOTDIR ?? home, ".zshrc")
      : ((shell === "bash" ? [".bash_profile", ".bash_login"] : [])
          .map((name) => path.join(home, name))
          .find((name) => existsSync(name)) ?? path.join(home, ".profile"));
  const line = `export PATH=${shellQuote(dir)}:"$PATH"`;
  return posixLine(
    `printf '\\n%s\\n' ${shellQuote(line)} >> ${shellQuote(file)} && ${line} && command -v workit`,
    platform,
  );
};
