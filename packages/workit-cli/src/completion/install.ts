// Install the completion script for the user's shell where that shell loads it
// per user, as `workit setup` and `workit upgrade` do: zsh in <XDG data
// home>/zsh/site-functions/_workit, bash in <XDG data
// home>/bash-completion/completions/workit, fish in <XDG config
// home>/fish/completions/workit.fish. PowerShell gets the profile
// line only. No rc file is ever edited: when zsh's fpath lacks the directory,
// the lines to add are printed. Only a file carrying COMPLETION_MARKER is
// overwritten or removed.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../admin/guarded-fs";
import { workitDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import { COMPLETION_MARKER, completionScript, type Shell } from "./scripts";

type Env = NodeJS.ProcessEnv;

/**
 * The per-user XDG base for `kind` (the parent of Workit's own dir there),
 * from the one resolver: Workit's own overrides are not the shell's.
 */
export const xdgBase = (kind: "data" | "config", env: Env, platform: NodeJS.Platform): string =>
  path.dirname(
    workitDir(kind, { ...env, WORKIT_CONFIG: undefined, WORKIT_CONFIG_DIR: undefined }, platform),
  );

/** Where `shell` loads a per-user completion file from; null for PowerShell (a profile line). */
export function completionFile(
  shell: Shell,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (shell === "zsh")
    return path.join(xdgBase("data", env, platform), "zsh", "site-functions", "_workit");
  if (shell === "bash")
    return path.join(xdgBase("data", env, platform), "bash-completion", "completions", "workit");
  if (shell === "fish")
    return path.join(xdgBase("config", env, platform), "fish", "completions", "workit.fish");
  return null;
}

/** The user's shell: $SHELL's name, PowerShell on Windows, else null. */
function userShell(env: Env, platform: NodeJS.Platform = process.platform): Shell | null {
  const name = path.basename(env.SHELL ?? "").replace(/\.exe$/u, "");
  if (name === "zsh" || name === "bash" || name === "fish") return name;
  if (platform === "win32" || name === "pwsh" || name === "powershell") return "powershell";
  return null;
}

const FPATH_START = "__workit_fpath_start__";
const FPATH_END = "__workit_fpath_end__";

/**
 * The directories zsh searches for functions in a new interactive shell (the
 * one that loads completions): `zsh -i` reads ~/.zshrc, where users and Oh My
 * Zsh set $fpath; a plain `zsh -c` never does, so it reported every fpath line
 * in ~/.zshrc as missing. Markers fence the list from whatever the rc prints.
 * Null when zsh cannot run or does not answer in time.
 */
export function zshFpath(env: Env, timeoutMs = 5000): string[] | null {
  // stdout goes to a file, not a pipe: a child the rc leaves running (an agent,
  // a slow `sleep`) would hold a pipe open and make spawnSync wait for it past
  // the timeout; with a file, the wait ends when zsh exits or is killed.
  let dir: string | null = null;
  try {
    dir = mkdtempSync(path.join(os.tmpdir(), "workit-fpath-"));
    const out = path.join(dir, "fpath");
    const fd = fs.openSync(out, "w");
    try {
      spawnSync(
        "zsh",
        ["-i", "-c", `print -r -- ${FPATH_START}; print -rl -- $fpath; print -r -- ${FPATH_END}`],
        {
          env,
          timeout: timeoutMs,
          killSignal: "SIGKILL", // an interactive zsh ignores SIGTERM
          windowsHide: true,
          stdio: ["ignore", fd, "ignore"],
        },
      );
    } finally {
      fs.closeSync(fd);
    }
    return parseFpath(fs.readFileSync(out, "utf8"));
  } catch {
    return null;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** The $fpath lines between the markers; null when they are missing (rc failed or timed out). */
export function parseFpath(stdout: string): string[] | null {
  const lines = stdout.split(/\r?\n/u);
  const start = lines.lastIndexOf(FPATH_START);
  const end = lines.lastIndexOf(FPATH_END);
  return start >= 0 && end > start ? lines.slice(start + 1, end).filter(Boolean) : null;
}

const POWERSHELL_PROFILE_LINE = "workit completion powershell | Out-String | Invoke-Expression";

export type CompletionInstall = {
  shell: Shell | null;
  file: string | null;
  status: "written" | "current" | "skipped" | "failed";
  /** Lines for the user: what to add where, or why nothing was written. */
  notes: string[];
};

const owned = (file: string): boolean => {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n", 3)
      .some((line) => line.startsWith(COMPLETION_MARKER));
  } catch {
    return false;
  }
};

/** Write the completion script for the user's shell (or `shell`); none known, nothing. Never edits an rc file. */
export function installCompletion(options: {
  env: Env;
  version: string;
  platform?: NodeJS.Platform;
  shell?: Shell | null;
  fpath?: (env: Env) => string[] | null;
}): CompletionInstall {
  const platform = options.platform ?? process.platform;
  const shell = options.shell === undefined ? userShell(options.env, platform) : options.shell;
  if (!shell)
    return {
      shell,
      file: null,
      status: "skipped",
      notes: [],
    };
  const file = completionFile(shell, options.env, platform);
  if (!file)
    return {
      shell,
      file,
      status: "skipped",
      notes: [`add to your PowerShell profile ($PROFILE): ${POWERSHELL_PROFILE_LINE}`],
    };
  const script = completionScript(shell, options.version);
  const exists = fs.existsSync(file);
  if (exists && !owned(file))
    return {
      shell,
      file,
      status: "skipped",
      notes: [`${file} was not written by Workit; left as is`],
    };
  let status: CompletionInstall["status"] = "current";
  if (!exists || fs.readFileSync(file, "utf8") !== script) {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, script);
      status = "written";
    } catch (error) {
      return {
        shell,
        file,
        status: "failed",
        notes: [`could not write ${file}: ${(error as Error).message}`],
      };
    }
  }
  return { shell, file, status, notes: shellNotes(shell, file, options) };
}

function shellNotes(
  shell: Shell,
  file: string,
  options: { env: Env; fpath?: (env: Env) => string[] | null },
): string[] {
  const dir = path.dirname(file);
  if (shell === "bash")
    return [
      `bash-completion loads it in new bash sessions; without bash-completion add to ~/.bashrc: source "${file}"`,
    ];
  if (shell === "fish") return ["fish loads it in new fish sessions"];
  const fpath = (options.fpath ?? zshFpath)(options.env);
  if (fpath?.includes(dir)) return ["that directory is on zsh's $fpath: new zsh sessions load it"];
  const unknown = fpath === null;
  return [
    unknown
      ? "zsh did not report its $fpath; if new shells do not complete `workit`, add to ~/.zshrc before Oh My Zsh or compinit:"
      : "new zsh shells will not find it yet; add to ~/.zshrc before Oh My Zsh or compinit, then open a new shell:",
    `  fpath=("${dir}" $fpath)`,
    "  autoload -Uz compinit && compinit",
  ];
}

/** The completion files Workit wrote (they carry its marker), for uninstall's plan. */
export function ownedCompletionFiles(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const files: string[] = [];
  for (const shell of ["zsh", "bash", "fish"] as const) {
    const file = completionFile(shell, env, platform);
    if (file && owned(file)) files.push(file);
  }
  return files;
}

/**
 * Remove `file` only: one of Workit's completion places, still carrying
 * Workit's marker. False when it is not one, or it could not be removed.
 */
export function removeCompletion(
  file: string,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const places = (["zsh", "bash", "fish"] as const).map((shell) =>
    completionFile(shell, env, platform),
  );
  if (!places.includes(file) || !owned(file)) return false;
  try {
    rmSync(file);
    return true;
  } catch {
    // left for the next run; doctor-free: a stale script only completes old verbs
    return false;
  }
}

export function removeCompletions(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  return ownedCompletionFiles(env, platform).filter((file) =>
    removeCompletion(file, env, platform),
  );
}

const VERB: Record<CompletionInstall["status"], string> = {
  written: "written to",
  current: "up to date in",
  failed: "not written to",
  skipped: "not written to",
};

/** The human lines for an install: where it went, then the notes (rc lines as commands, the rest dimmed). */
export const completionLines = (
  result: CompletionInstall,
  paint: {
    path: (text: string) => string;
    dim: (text: string) => string;
    command: (text: string) => string;
  },
): string[] => [
  ...(result.shell && result.file && result.status !== "skipped"
    ? [`${result.shell} completion ${VERB[result.status]} ${paint.path(result.file)}`]
    : []),
  ...result.notes.map((note) =>
    note.startsWith("  ") ? `  ${paint.command(note.slice(2))}` : paint.dim(note),
  ),
];
