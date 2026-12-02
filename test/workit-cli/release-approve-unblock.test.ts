// #1019: an approve refused in a Claude Code or Pi shell names the plain
// in-agent retry first (the call its host asks the user on) and the user's own
// terminal only last; and the CLI runs the --cwd spellings with the very words
// and checkout the host's ask binds.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseGlobals } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { runRelease } from "@/packages/workit-cli/src/verbs/release";
import { inlineCallIn } from "@/packages/workit-core/src/approvals/inline";
import { INLINE_TICKET_ENV, INLINE_UNASKED_ENV } from "@/packages/workit-core/src/approvals/store";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-release-approve-")));
const spaced = path.join(base, "my repo");
mkdirSync(spaced);
afterAll(() => rmSync(base, { recursive: true, force: true }));

const MARKERS = ["CLAUDECODE", "OPENCODE", "CURSOR_AGENT", "PI_CODING_AGENT", "AI_AGENT", "AGENT"];
const DROPPED = new Set([...MARKERS, INLINE_TICKET_ENV, INLINE_UNASKED_ENV]);
const shell = (extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !DROPPED.has(name) && !name.startsWith("CODEX_"),
    ),
  ),
  ...extra,
});

/** An approve with no host ticket: refused before any config or draft is read. */
const refused = async (cwd: string, env: NodeJS.ProcessEnv, args: string[] = ["1.0.0"]) => {
  let stdout = "";
  const io: Io = {
    json: true,
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await runRelease(["notes", "approve", ...args], io, {
    interactive: () => true,
    ask: async () => "1.0.0",
  });
  const out = JSON.parse(stdout) as { error?: string; unblock?: string };
  return { code, error: out.error ?? "", unblock: out.unblock ?? "" };
};

const TERMINAL =
  "ask the user to run in a terminal outside the agent host: workit release notes approve";
/** The retry call an unblock names first, or null. */
const retryIn = (unblock: string): string | null =>
  /^retry it as its own plain call .*?: (workit release .+?); only if no prompt shows the draft, /u.exec(
    unblock,
  )?.[1] ?? null;

test("Given a Claude Code or Pi agent shell, When approve is refused, Then the unblock names the plain in-agent retry first and the outside terminal last", async () => {
  for (const [marker, host] of [
    ["CLAUDECODE", "Claude Code"],
    ["PI_CODING_AGENT", "Pi"],
  ] as const) {
    const out = await refused(base, shell({ [marker]: "1" }));
    expect(out.code, marker).toBe(3);
    expect(out.error, marker).toContain("approval_refused");
    expect(out.unblock.startsWith("retry it as its own plain call"), marker).toBe(true);
    expect(out.unblock, marker).toContain(`so ${host} asks the user on it with the draft`);
    expect(retryIn(out.unblock), marker).toBe(`workit release notes approve --cwd ${base} 1.0.0`);
    expect(out.unblock.indexOf(TERMINAL), marker).toBeGreaterThan(out.unblock.indexOf("retry"));
    expect(out.unblock.endsWith(`${TERMINAL} 1.0.0`), marker).toBe(true);
  }
});

test("Given the retry an unblock names (a --track, a checkout path with a space), When the host's hook reads it, Then it is the plain approval call in that checkout", async () => {
  const out = await refused(spaced, shell({ CLAUDECODE: "1" }), ["1.0.0", "--track", "stable"]);
  const retry = retryIn(out.unblock);
  expect(retry).toBe(`workit release notes approve --cwd '${spaced}' 1.0.0 --track stable`);
  expect(inlineCallIn(retry!)).toEqual({
    plain: true,
    words: ["release", "notes", "approve", "1.0.0", "--track", "stable"],
    cwd: spaced,
  });
});

test("Given a shell whose host asks nobody on the call (Cursor, an unasked mode, a --package call), When approve is refused, Then the outside terminal stays the one remedy", async () => {
  for (const [label, env, args] of [
    ["cursor", shell({ CURSOR_AGENT: "1" }), ["1.0.0"]],
    [
      "bypassPermissions",
      shell({ CLAUDECODE: "1", [INLINE_UNASKED_ENV]: "bypassPermissions" }),
      ["1.0.0"],
    ],
    ["package", shell({ CLAUDECODE: "1" }), ["1.0.0", "--package", "pkg-a"]],
  ] as const) {
    const out = await refused(base, env, [...args]);
    expect(out.code, label).toBe(3);
    expect(out.unblock, label).toStartWith(TERMINAL);
    expect(out.unblock, label).not.toContain("retry");
  }
});

test("Given each --cwd spelling, When the CLI parses it, Then the verb's words and checkout are the ones the host's ask binds", () => {
  for (const command of [
    `workit release --cwd ${base} notes approve 1.0.0`,
    `workit release notes approve --cwd ${base} 1.0.0`,
    `workit --cwd ${base} release notes approve 1.0.0`,
    `workit release notes approve 1.0.0 --cwd=${base}`,
    `workit --cwd /elsewhere release --cwd ${base} notes approve 1.0.0`,
  ]) {
    const parsed = parseGlobals(command.split(" ").slice(1));
    expect(inlineCallIn(command), command).toEqual({
      plain: true,
      words: parsed.rest,
      cwd: parsed.cwd,
    });
    expect(parsed.cwd, command).toBe(base);
  }
});

test("Given a checkout path with a newline or another control character, When approve is refused, Then the retry names <dir> and the unblock stays one line", async () => {
  for (const name of ["new\nline", "cr\rx", "esc\u001b[2Kx", "sep x"]) {
    const dir = path.join(base, name);
    mkdirSync(dir);
    const out = await refused(dir, shell({ CLAUDECODE: "1" }));
    expect(out.unblock, JSON.stringify(name)).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
    expect(retryIn(out.unblock), JSON.stringify(name)).toBe(
      "workit release notes approve --cwd <dir> 1.0.0",
    );
  }
});

test("Given a version or --track the shell would split, When approve is refused, Then the retry quotes them as it quotes paths, and a control character becomes a placeholder", async () => {
  const quoted = await refused(base, shell({ CLAUDECODE: "1" }), ["1.0 .0", "--track", "st able"]);
  expect(retryIn(quoted.unblock)).toBe(
    `workit release notes approve --cwd ${base} '1.0 .0' --track 'st able'`,
  );
  const control = await refused(base, shell({ CLAUDECODE: "1" }), ["1.0.0\nx", "--track", "a\rb"]);
  expect(control.unblock).not.toMatch(/[\p{Cc}]/u);
  expect(retryIn(control.unblock)).toBe(
    `workit release notes approve --cwd ${base} <version> --track <track>`,
  );
});

test("Given a checkout with no draft for the version, When approve is refused in an asking host, Then the unblock says to draft first, then the retry", async () => {
  const repo = path.join(base, "no-draft");
  mkdirSync(repo);
  spawnSync("git", ["init", "-q", "-b", "main", repo]);
  spawnSync("git", [
    "-C",
    repo,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  ]);
  const out = await refused(repo, shell({ CLAUDECODE: "1" }));
  expect(out.error).toContain("approval_refused");
  expect(out.unblock).toStartWith(
    "run `workit release notes draft 1.0.0` first (there is no draft for the host to show), then retry it as its own plain call",
  );
  expect(out.unblock).toContain(`: workit release notes approve --cwd ${repo} 1.0.0;`);
});
