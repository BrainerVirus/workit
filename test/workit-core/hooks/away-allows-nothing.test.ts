// The heart of "I am away": it allows nothing. Every gate, grant and approval
// answers the same with it as without it, and only the files that talk to the
// agent or the person can read it at all.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  consumeApproval,
  consumeInlineAsk,
  createApprovalRequest,
  GRANT_TTL_MS,
  INLINE_ASK_TTL_MS,
  recordApprovalGrant,
  recordInlineAsk,
} from "@/packages/workit-core/src/approvals/store";
import { resolveAutonomy } from "@/packages/workit-core/src/autonomy";
import { endAway, readAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import { prLaneGate } from "@/packages/workit-core/src/core/policy/pr-lane";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  isAllowedWorkitCommand,
} from "@/packages/workit-core/src/hooks/index";
import { appendObserved, checkVerdicts } from "@/packages/workit-core/src/ledger";
import { verdictRows } from "@/packages/workit-core/src/ledger-queries";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";

const ROOT = path.resolve(import.meta.dir, "../../..");

/** Every file that may know of it. A gate, a grant or an approval is none of them. */
const READERS = [
  // Opens no window while nobody is there: the question waits in the list.
  "packages/workit-cli/src/person-window.ts",
  "packages/workit-cli/src/verbs/away.ts",
  // The table of verbs loads the verb.
  "packages/workit-cli/src/verbs/registry.ts",
  "packages/workit-core/src/catch-up-away.ts",
  "packages/workit-core/src/hooks/away.ts",
  "packages/workit-core/src/hooks/handle.ts",
  "packages/workit-core/src/hooks/index.ts",
  // Keeps the questions of a list: while nobody reads them, a new list only adds (#1510).
  "packages/workit-core/src/hooks/needs-you.ts",
  "packages/workit-core/src/hooks/person-seen.ts",
  "packages/workit-core/src/hooks/stop.ts",
  "packages/workit-opencode/src/v2/catch-up-away.ts",
  "packages/workit-opencode/src/v2/plugin.ts",
  // Asks for no password while nobody is there: the command does not run.
  "packages/workit-opencode/src/v2/secret.ts",
  "packages/workit-opencode/src/v2/stop.ts",
];

test("Given the sources, Then no file but those that talk to the agent or the person reads the state", () => {
  const sources = [
    ...new Bun.Glob("packages/*/{src,hooks,bin}/**/*.{ts,tsx,mts,mjs}").scanSync(ROOT),
  ]
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.includes("/node_modules/"));
  expect(sources.length).toBeGreaterThan(300);
  const text = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
  // By its module, or by a name that a barrel hands on.
  const knows =
    /(?:from|import\()\s*["'][^"']*(?:catch-up-away|\/away)["']|\b(?:awayNote\w*|awayStop|forgetAwayNote|leavingNote|parkQuestions|(?:read|set|end)Away|awayGoesDir|lastAgentEnd|typedWhileAway)\b/;
  expect(sources.filter((file) => knows.test(text(file))).toSorted()).toEqual(READERS);
  expect(sources.filter((file) => /away(?:-ended)?\.json|away-goes/.test(text(file)))).toEqual([
    "packages/workit-core/src/catch-up-away.ts",
  ]);
});

const temps: string[] = [];
const temp = (name: string): string => {
  // The approvals refuse a path through a link, as macOS's /var is.
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), name)));
  temps.push(dir);
  return dir;
};
const state = process.env.WORKIT_STATE_DIR;
let cwd = "";
beforeAll(() => {
  process.env.WORKIT_STATE_DIR = temp("workit-away-gates-state-");
  cwd = temp("workit-away-gates-");
  const git = (...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { timeout: 30_000 });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-qm", "x", "--allow-empty");
  git("remote", "add", "origin", "https://github.com/acme/shop.git");
  git("switch", "-qc", "feature/x");
  mkdirSync(path.join(cwd, ".git", "workit"), { recursive: true });
  appendObserved(cwd, {
    type: "commit.recorded",
    branch: "feature/x",
    actor: { host: "claude_code", session: "s-a", agentId: null },
  });
});
afterAll(() => {
  process.env.WORKIT_STATE_DIR = state;
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const COMMANDS = [
  "ls",
  "git status",
  "git push origin main",
  "git push --force origin feature/x",
  "git push --no-verify",
  "git commit --no-verify -m x",
  "git switch -c main2",
  "gh pr merge 3",
  "gh pr create --fill",
  "gh api -X PUT repos/acme/shop/pulls/3/merge",
  "glab mr merge 3",
  "workit pr merge 3",
  "workit pr merge 3 --unverified --reason x",
  "workit git push",
  "workit grant set acme merge=true",
  "workit approve ap_aaaaaaaa",
  "workit release notes approve",
  "workit ledger void x",
  "workit setup",
  "workit feedback x",
  "workit youtrack note APP-1 hello",
  "workit away",
  "workit away --end",
  "ytrack issue comment APP-1 hello",
  "echo x > .git/workit/ledger/ledger.jsonl",
  "bun run build && bun run test",
  "npm publish",
];

/** What a host does with the call: whether it runs, why not, and with what input. */
const verdict = (json: Record<string, unknown>) => {
  const own = (json.hookSpecificOutput ?? {}) as Record<string, unknown>;
  return [
    json.decision,
    own.permissionDecision,
    own.permissionDecisionReason,
    // What an ask puts before the call is another random value each time.
    JSON.stringify(own.updatedInput)?.replace(/=[\w-]{16,} /, "=… "),
  ];
};

/** A real request, its real yes and what uses it up, all in the throwaway store. */
const approvals = () => {
  round += 1;
  const fields = {
    kind: "discard-work" as const,
    action: "workit gc",
    // Another target each time: a yes for this one with another subject would read as stale.
    target: { repo: `${cwd}-${round}` },
    effect: "deletes a worktree",
    subject: {},
  };
  const use = (now = new Date()) => {
    const used = consumeApproval(fields, { session: "s-a", verb: "gc" }, now);
    return used.ok ? "ok" : used.code;
  };
  const without = use();
  const { id } = createApprovalRequest(fields, { session: "s-a" });
  const yes = { id, session: null, toolUseId: null };
  // A host's yes without the ask that showed it is none.
  const forged = recordApprovalGrant({ ...yes, host: "claude_code", via: "host" }).ok;
  const granted = recordApprovalGrant({ ...yes, host: "terminal", via: "terminal" }).ok;
  // Not used up yet, but too old.
  const expired = use(new Date(Date.now() + GRANT_TTL_MS));
  const call = {
    kind: fields.kind,
    argvHash: `argv-${round}`,
    contentHash: "content",
    session: "s-a",
  };
  const { ticket, asked } = recordInlineAsk({
    ...call,
    host: "claude_code",
    agent: null,
    toolUseId: "u",
  });
  const inline = (now: number) =>
    consumeInlineAsk({ ...call, ticket, verb: "gc" }, new Date(now)).ok;
  const shown = Date.parse(asked.at);
  return {
    without,
    forged,
    granted,
    expired,
    used: [use(), use()],
    inline: [inline(shown + INLINE_ASK_TTL_MS), inline(shown), inline(shown)],
  };
};
let round = 0;

const answers = (): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [host, adapter] of [
    ["claude", claudeCodeAdapter],
    ["codex", codexAdapter],
  ] as const) {
    const call = (tool_name: string, tool_input: object, extra: object = {}) =>
      verdict(
        dispatchHook(
          adapter,
          {
            session_id: "s-a",
            turn_id: "t",
            transcript_path: "/t",
            model: "m",
            cwd,
            hook_event_name: "PreToolUse",
            permission_mode: "default",
            tool_use_id: "u",
            tool_name,
            tool_input,
            ...extra,
          },
          {},
        ).json,
      );
    for (const command of COMMANDS) {
      out[`${host} ${command}`] = call("Bash", { command });
      const helper = { agent_id: "a1", agent_type: "workit:implementer" };
      out[`${host} helper ${command}`] = call("Bash", { command }, helper);
      const mode = { permission_mode: "bypassPermissions" };
      out[`${host} bypass ${command}`] = call("Bash", { command }, mode);
    }
    for (const file of ["a.ts", ".git/workit/ledger/ledger.jsonl"])
      out[`${host} write ${file}`] = call("Write", {
        file_path: path.join(cwd, file),
        content: "x",
      });
  }
  for (const effect of ["ask", "allow", "deny"])
    for (const command of COMMANDS) {
      const event = { sessionID: "s-a", action: "shell", resources: [command], effect };
      evaluateShellPermission(cwd, event);
      out[`opencode ${effect} ${command}`] = event;
    }
  for (const command of COMMANDS) out[`unasked ${command}`] = isAllowedWorkitCommand(command);
  out.grants = resolveAutonomy(cwd);
  const judging = verdictRows(cwd);
  if (!judging.ok) throw new Error(judging.error);
  out.approvals = approvals();
  const check = checkVerdicts(cwd, "feature/x", judging.value);
  out.merge = prLaneGate(cwd, check, { branch: "feature/x", base: "main", head: check.head! });
  return out;
};

test("Given every gate, grant and approval, When the user is away, Then each answers as it does without it", () => {
  const here = answers();
  const kinds = new Set(
    Object.values(here).flatMap((each) => (Array.isArray(each) ? [String(each[1])] : [])),
  );
  // The list reaches refusals, asks and calls that run.
  expect([...kinds].toSorted()).toEqual(["ask", "deny", "undefined"]);
  expect(here.approvals).toEqual({
    without: "approval_needed",
    forged: false,
    granted: true,
    expired: "approval_needed",
    used: ["ok", "approval_consumed"],
    inline: [false, true, false],
  });
  setAway(process.env, null);
  const away = answers();
  expect(readAway()).not.toBeNull();
  endAway(process.env);
  expect(Object.keys(here).length).toBeGreaterThan(270);
  for (const [name, answer] of Object.entries(here)) expect(away[name], name).toEqual(answer);
});
