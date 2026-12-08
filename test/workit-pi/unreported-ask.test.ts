// #1038, Pi: a plain `workit pr merge … --unreported-ok` shows the call in
// Pi's TUI dialog; Approve runs it with its ticket, and Reject or a dismissed
// dialog blocks it saying nothing was merged.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { unreportedMergeAsk } from "@/packages/workit-core/src/approvals/inline";
import { consumeInlineAsk, INLINE_TICKET_ENV } from "@/packages/workit-core/src/approvals/store";
import { enforceToolPolicy } from "@/packages/workit-pi/src/tools";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "workit-pi-unreported-")));
const saved = { state: process.env.WORKIT_STATE_DIR, config: process.env.WORKIT_CONFIG };
let run = 0;
beforeAll(() => {
  mkdirSync(path.join(base, "config"), { recursive: true });
  process.env.WORKIT_CONFIG = path.join(base, "config");
  spawnSync("git", ["init", "-q", base], { timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
});
beforeEach(() => {
  run += 1;
  process.env.WORKIT_STATE_DIR = path.join(base, `state-${run}`);
});
afterAll(() => {
  for (const [key, value] of [
    ["WORKIT_STATE_DIR", saved.state],
    ["WORKIT_CONFIG", saved.config],
  ] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(base, { recursive: true, force: true });
});

const ctx = (answer: string | undefined, shown: string[] = []) =>
  ({
    cwd: base,
    mode: "tui",
    hasUI: true,
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "pi-session" },
    ui: {
      select: async (title: string) => {
        shown.push(title);
        return answer;
      },
    },
  }) as never;

const COMMAND = "workit pr merge --pr 12 --unreported-ok --reason x";
const ARGS = ["--pr", "12", "--unreported-ok", "--reason", "x"];

const call = async (context: never) => {
  const event = { toolName: "bash", toolCallId: "call-1", input: { command: COMMAND } };
  const result = await enforceToolPolicy(event as never, context);
  return { result, command: event.input.command };
};

test("Given Pi's TUI, When the user approves the merge override, Then the call runs with a ticket bound to it", async () => {
  const shown: string[] = [];
  const { result, command } = await call(ctx("Approve once", shown));
  expect(result).toBeUndefined();
  expect(shown[0]).toContain("CI never reported");
  const prefix = `${INLINE_TICKET_ENV}=`;
  expect(command.startsWith(prefix) && command.endsWith(` ${COMMAND}`)).toBe(true);
  const ask = unreportedMergeAsk(ARGS, base)!;
  const used = consumeInlineAsk({
    ticket: command.slice(prefix.length, -COMMAND.length - 1),
    kind: ask.kind,
    argvHash: ask.argvHash,
    contentHash: ask.contentHash,
    verb: "pr merge --unreported-ok",
    session: "pi-session",
  });
  expect(used.ok).toBe(true);
});

test("Given Pi's TUI, When the user rejects or dismisses the merge override, Then the call is blocked saying nothing was merged", async () => {
  for (const answer of ["Reject", undefined]) {
    const { result, command } = await call(ctx(answer));
    expect(result, String(answer)).toMatchObject({
      block: true,
      reason: expect.stringContaining("nothing was merged"),
    });
    expect(JSON.stringify(result)).not.toContain("posted");
    expect(command).toBe(COMMAND);
  }
});
