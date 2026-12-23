// Pastes a command Workit prints for a person into each installed shell, from
// a directory that is not the checkout (#1321). zsh reads it as typed: there a
// trailing `# note` is an argument. The programs named in RECORDED are stubs
// first on PATH that write down where and with which words they ran.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const posix = process.platform !== "win32";
/** A folder name each shell splits or misreads unless it is quoted. */
export const FOLDER = "it's a repo";
export const SHELLS = (["sh", "bash", "zsh"] as const).filter((name) => Bun.which(name));
type Shell = (typeof SHELLS)[number];

const RECORDED = ["workit", "claude", "codex"];
type Recorded = { tool: string; cwd: string; argv: string[] };

export type PasteBoard = {
  /** Where the commands are pasted. */
  elsewhere: string;
  paste: (shell: Shell, command: string) => { code: number | null; out: string };
  /** The recorded programs `command` runs; it must exit 0. */
  recorded: (shell: Shell, command: string) => Recorded[];
  /** The argv of each `workit` call it makes. */
  workitCalls: (shell: Shell, command: string) => string[][];
  cleanup: () => void;
};

export const pasteBoard = (): PasteBoard => {
  const elsewhere = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-paste-")));
  const bin = path.join(elsewhere, "bin");
  const calls = path.join(elsewhere, "calls");
  mkdirSync(bin);
  for (const tool of RECORDED) {
    writeFileSync(
      path.join(bin, tool),
      `#!/bin/sh\n{ for word in ${tool} "$PWD" "$@"; do printf '%s\\0' "$word"; done; printf '\\n\\0'; } >> '${calls}'\n`,
    );
    chmodSync(path.join(bin, tool), 0o755);
  }
  const paste = (shell: Shell, command: string) => {
    const options = {
      cwd: elsewhere,
      encoding: "utf8" as const,
      timeout: 30_000,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
    };
    const ran =
      shell === "zsh"
        ? spawnSync("zsh", ["-f", "-i"], { ...options, input: `${command}\nexit $?\n` })
        : spawnSync(shell, ["-c", command], options);
    return { code: ran.status, out: `${ran.stdout}${ran.stderr}` };
  };
  const recorded = (shell: Shell, command: string): Recorded[] => {
    rmSync(calls, { force: true });
    const ran = paste(shell, command);
    expect(ran.code, `${shell}: ${command}\n${ran.out}`).toBe(0);
    if (!existsSync(calls)) return [];
    return readFileSync(calls, "utf8")
      .split("\n\0")
      .slice(0, -1)
      .map((call) => {
        const [tool = "", cwd = "", ...argv] = call.split("\0").slice(0, -1);
        return { tool, cwd, argv };
      });
  };
  return {
    elsewhere,
    paste,
    recorded,
    workitCalls: (shell, command) =>
      recorded(shell, command)
        .filter((call) => call.tool === "workit")
        .map((call) => call.argv),
    cleanup: () => rmSync(elsewhere, { recursive: true, force: true }),
  };
};

/** What `text` prints after the last `marker`: the command, up to its end or a closing backtick. */
export const printedAfter = (text: string, marker: string): string => {
  const at = text.lastIndexOf(marker);
  expect(at, `no "${marker}" in: ${text}`).toBeGreaterThanOrEqual(0);
  return text.slice(at + marker.length).split("`")[0] ?? "";
};
