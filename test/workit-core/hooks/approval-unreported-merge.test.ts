// #1038: `workit pr merge --unreported-ok` is asked on the action itself,
// like a release notes approval: Claude Code's PreToolUse asks the user with
// the call's text and puts a ticket on that one call, which the verb uses
// once. A wrapped call is denied with its plain form; a merge without the
// flag, or under `unreportedChecks: allow`, is not asked.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inlineCallIn, unreportedMergeAsk } from "@/packages/workit-core/src/approvals/inline";
import { consumeInlineAsk, INLINE_TICKET_ENV } from "@/packages/workit-core/src/approvals/store";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { useConfigHome, type ConfigHome } from "../../shared/grant-home";

let home: ConfigHome;
let repo = "";
const savedState = process.env.WORKIT_STATE_DIR;
let run = 0;
beforeAll(() => {
  home = useConfigHome("workit-unreported-ask-");
  repo = path.join(home.home, "repo");
  mkdirSync(repo);
  spawnSync("git", ["init", "-q", repo], { timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
});
beforeEach(() => {
  run += 1;
  process.env.WORKIT_STATE_DIR = path.join(home.home, `state-${run}`);
});
afterEach(() => rmSync(path.join(home.configDir, "workspaces.json"), { force: true }));
afterAll(() => {
  if (savedState === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = savedState;
  home.restore();
});

const CALL = "workit pr merge --pr 12 --unreported-ok --reason 'external CI posts no status'";
const ARGS = ["--pr", "12", "--unreported-ok", "--reason", "external CI posts no status"];
const SESSION = "0b7c2e4a-9f1d-4c58-8a36-2d0f5e7b9c11";

type Out = {
  permissionDecision?: string;
  permissionDecisionReason?: string;
  updatedInput?: { command: string };
};
const claude = (command: string): Out =>
  dispatchHook(
    claudeCodeAdapter,
    {
      session_id: SESSION,
      transcript_path: path.join(home.home, "t.jsonl"),
      cwd: repo,
      permission_mode: "default",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
      tool_use_id: "toolu_01",
    },
    { CLAUDE_CODE_ENTRYPOINT: "cli" },
  ).json.hookSpecificOutput ?? {};

const allowInWorkspace = () =>
  writeFileSync(
    path.join(home.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        { name: "w", glob: `${repo.replaceAll("\\", "/")}/**`, unreportedChecks: "allow" },
      ],
    }),
  );

test("Given Claude Code, When the agent runs pr merge --unreported-ok as a plain call, Then the host asks once with the call's text and the call carries a ticket the verb uses once", () => {
  const out = claude(CALL);
  expect(out.permissionDecision).toBe("ask");
  expect(out.permissionDecisionReason).toContain("CI never reported");
  expect(out.permissionDecisionReason).toContain(
    "workit pr merge --pr 12 --unreported-ok --reason external CI posts no status",
  );
  const prefix = `${INLINE_TICKET_ENV}=`;
  const command = out.updatedInput?.command ?? "";
  expect(command.startsWith(prefix) && command.endsWith(` ${CALL}`)).toBe(true);
  const ticket = command.slice(prefix.length, -CALL.length - 1);
  const ask = unreportedMergeAsk(ARGS, repo)!;
  expect(ask.kind).toBe("unreported-checks");
  const use = () =>
    consumeInlineAsk({
      ticket,
      kind: ask.kind,
      argvHash: ask.argvHash,
      contentHash: ask.contentHash,
      verb: "pr merge --unreported-ok",
      session: SESSION,
    });
  expect(use().ok).toBe(true);
  expect(use()).toMatchObject({ ok: false });
});

test("Given a global option before the verb, When the agent runs pr merge --unreported-ok, Then the host still asks", () => {
  const out = claude("workit --json pr merge --pr 12 --unreported-ok --reason x");
  expect(out.permissionDecision).toBe("ask");
  expect(out.permissionDecisionReason).toContain("CI never reported");
});

test("Given a yes on one merge call, When the verb checks it for other words, Then it does not bind", () => {
  const out = claude(CALL);
  const [prefix = "", ticket = ""] =
    (out.updatedInput?.command ?? "").split(" ")[0]?.split("=") ?? [];
  expect(prefix).toBe(INLINE_TICKET_ENV);
  const other = unreportedMergeAsk(["--pr", "13", "--unreported-ok", "--reason", "x"], repo)!;
  expect(
    consumeInlineAsk({
      ticket,
      kind: other.kind,
      argvHash: other.argvHash,
      contentHash: other.contentHash,
      verb: "pr merge --unreported-ok",
      session: SESSION,
    }),
  ).toMatchObject({ ok: false, reason: "the host asked about another call" });
});

test("Given the override inside a chain, When Claude Code sees it, Then it is denied with the plain call to run instead", () => {
  const out = claude(`cd ${repo} && ${CALL}`);
  expect(out.permissionDecision).toBe("deny");
  expect(out.permissionDecisionReason).toContain("workit pr merge");
  expect(out.permissionDecisionReason).toContain("--unreported-ok");
  expect(out.updatedInput).toBeUndefined();
});

test("Given a merge without --unreported-ok, When the words are read, Then it is no inline-asked call", () => {
  expect(inlineCallIn("workit pr merge --pr 12 --squash")).toBeNull();
  expect(inlineCallIn("workit pr merge --pr 12 -- --unreported-ok")).toBeNull();
  expect(inlineCallIn(CALL)).toMatchObject({ plain: true, words: ["pr", "merge", ...ARGS] });
});

test("Given unreportedChecks=allow sealed for the repo's workspace, When the agent runs pr merge --unreported-ok, Then the host does not ask", () => {
  allowInWorkspace();
  const out = claude(CALL);
  expect(out.permissionDecision).not.toBe("ask");
  expect(out.updatedInput?.command ?? CALL).not.toContain(INLINE_TICKET_ENV);
});
