// Repositories with a made-up ledger, and the person who types in them: for the tests of the
// catch-up that shows by itself.
import { expect, setSystemTime } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  type HookInput,
} from "@/packages/workit-core/src/hooks/index";
import { sessionMarkerFile } from "@/packages/workit-core/src/hooks/session-marker";
import { fixture, tempRoot } from "./hook-fixtures";

/** Every directory made here; the test file removes them. */
export const roots: string[] = [];

export const MINUTE = 60_000;
/**
 * The clock stands at this time of today. An absence over midnight has a shorter limit, so no test
 * of one takes the time of day at which it happens to run.
 */
export const clockAt = (hours: number, minutes = 0): void => {
  setSystemTime(new Date(new Date().setHours(hours, minutes, 0, 0)));
};
export type Row = { type: string; ago: number; session?: string } & Record<string, unknown>;
export const seen = (ago: number, session = "s-a"): Row => ({ type: "person.seen", ago, session });
/** A commit every five minutes, `from` to `to` minutes ago. */
export const work = (from: number, to: number, session = "s-a"): Row[] =>
  Array.from({ length: Math.ceil((from - to) / 5) }, (_, at) => ({
    type: "commit.recorded",
    ago: from - at * 5 - 1,
    session,
    branch: "feat/x",
    subject: "feat: x",
  }));
export const ask = (ago: number, text: string, session = "s-a"): Row => ({
  type: "needs.asked",
  ago,
  session,
  item: "a1b2c3d4e5f6",
  text,
  via: "list",
});

/** The stamps of the person's last message, `ago` minutes back: here, and for the machine. */
export const wasHere = (root: string, ago: number, elsewhere = ago): void => {
  for (const [stamp, minutes] of [
    [path.join(root, ".git", "workit", "hooks", "person.seen"), ago],
    [path.join(process.env.WORKIT_STATE_DIR!, "person.seen"), elsewhere],
  ] as const) {
    writeFileSync(stamp, "");
    const at = new Date(Date.now() - minutes * MINUTE);
    utimesSync(stamp, at, at);
  }
};
/** `ago` in minutes. */
export const repo = (rows: readonly Row[]): string => {
  const root = tempRoot("workit-show-");
  roots.push(root);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  const store = path.join(root, ".git", "workit");
  mkdirSync(path.join(store, "ledger"), { recursive: true });
  mkdirSync(path.join(store, "hooks"));
  const now = Date.now();
  const lines = rows
    .toSorted((a, b) => b.ago - a.ago)
    .map(({ ago, session, ...row }, at) =>
      JSON.stringify({
        v: 1,
        id: `row-${at}`,
        at: new Date(now - ago * MINUTE).toISOString(),
        actor: { host: "claude_code", session, agentId: null },
        branch: null,
        head: null,
        observer: "workit_cli",
        ...row,
      }),
    );
  writeFileSync(path.join(store, "ledger", "ledger.jsonl"), lines.map((l) => `${l}\n`).join(""));
  const last = Math.min(...rows.flatMap((row) => (row.type === "person.seen" ? [row.ago] : [])));
  if (Number.isFinite(last)) wasHere(root, last);
  return root;
};

export const HOSTS = [
  { host: "claude_code", adapter: claudeCodeAdapter, file: "claude-code" },
  { host: "codex_cli", adapter: codexAdapter, file: "codex" },
] as const;

type Shown = { screen?: string; model: string };
export const types = (
  cwd: string,
  session = "s-a",
  extra = {},
  { adapter, file } = HOSTS[0] as Host,
) => {
  const payload = fixture(file, "user-prompt-submit", cwd, {
    prompt: "I am back",
    session_id: session,
    ...extra,
  });
  const { json, error } = dispatchHook(adapter, payload, {});
  expect(error).toBeNull();
  const { additionalContext = "" } = (json.hookSpecificOutput ?? {}) as Record<string, string>;
  return { screen: json.systemMessage, model: additionalContext } as Shown;
};
export type Host = (typeof HOSTS)[number];

export const merged = (ago: number, session = "s-a"): Row => ({
  type: "pr.merged",
  ago,
  session,
  pr: 7,
  title: "fix(report): the last day counts",
});

export const input = (cwd: string): HookInput => ({
  host: "opencode",
  cwd,
  session: { id: "s-a", agentId: null, agentType: null, parentId: null },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});

/** What the stop hook leaves once a session asked something. */
export const askedIn = (cwd: string, session: string) => {
  const marker = sessionMarkerFile(
    { ...input(cwd), host: "claude_code" },
    session,
    path.join(cwd, ".git", "workit"),
  );
  writeFileSync(`${marker}.asks`, '{"due":true}');
};

/** What a list of the stop hook no longer has. */
export const leaves = (ago: number, item: string, session = "s-a"): Row => ({
  type: "needs.settled",
  ago,
  session,
  item,
  how: "left",
  keeps: true,
});
