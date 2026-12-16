// #1182, decision 420f3463 item 2: `pgrep -f`/`pkill -f <pattern>` matches the
// command line of the shell that runs it. pkill kills that shell (exit 144); a
// `while pgrep -f …` wait never ends. The hook denies it once, naming the same
// command with the pattern's first character bracketed; it never rewrites.
import { expect, test } from "bun:test";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { tempRoot } from "./hook-fixtures";

const bash = (command: string) => {
  const out = dispatchHook(claudeCodeAdapter, {
    hook_event_name: "PreToolUse",
    session_id: "s-pkill",
    cwd: tempRoot("workit-pkill-"),
    tool_name: "Bash",
    tool_input: { command },
  }).json as {
    hookSpecificOutput?: {
      additionalContext?: string;
      permissionDecision?: string;
      permissionDecisionReason?: string;
      updatedInput?: unknown;
    };
  };
  return out.hookSpecificOutput ?? {};
};

test.each([
  ["pkill -f playwright", "pkill -f '[p]laywright'"],
  ["pkill -f workit", "pkill -f '[w]orkit'"],
  ["pgrep -f workit", "pgrep -f '[w]orkit'"],
  [
    'while pgrep -f "workit check --cwd" >/dev/null; do sleep 10; done',
    "while pgrep -f '[w]orkit check --cwd' >/dev/null; do sleep 10; done",
  ],
  ["pkill -9 -f 'npx vite'", "pkill -9 -f '[n]px vite'"],
  ["pkill -KILL -f vite", "pkill -KILL -f '[v]ite'"],
  // A cluster's value-taking flag takes the rest of the cluster or the next word.
  ["pgrep -fu root sshd", "pgrep -fu root '[s]shd'"],
  ["pgrep -fa -u root sshd", "pgrep -fa -u root '[s]shd'"],
  ["pkill -fUroot sshd", "pkill -fUroot '[s]shd'"],
  ["pgrep --euid=root -f sshd", "pgrep --euid=root -f '[s]shd'"],
  // The first literal letter is bracketed, never one in a class, escape or quantifier.
  ["pgrep -f 'wor.it'", "pgrep -f '[w]or.it'"],
  ["pgrep -f '.{0}workit'", "pgrep -f '.{0}[w]orkit'"],
  ["pgrep -f '\\Sfoo'", "pgrep -f '\\S[f]oo'"],
])(
  "Given `%s`, When the hook judges it, Then it is denied with the bracketed retry and not rewritten",
  (command, retry) => {
    const out = bash(command);
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toContain(`Retry as: ${retry}\n`);
    expect(out.updatedInput).toBeUndefined();
    // The retry itself passes: the deny fires once.
    expect(bash(retry).permissionDecision ?? "allow").toBe("allow");
  },
);

test.each([
  ["pkill -f '[p]laywright'"],
  ["pkill -f '[w]orkit'"],
  ["while pgrep -f '[w]orkit check --cwd' >/dev/null; do sleep 10; done"],
  ["pkill workit"],
  ["pgrep workit"],
  ["pgrep -l node"],
  ["echo hi"],
  // No literal letter to bracket safely: steer, do not fence.
  ["pgrep -f '[a-z]+'"],
  ["pgrep -f '.*'"],
  // A bracketed letter that still matches its own line (`x` elsewhere in it) is no fix.
  ["pgrep -f '.*x'"],
  // -x matches a whole command line exactly, -A leaves out pgrep's own ancestors.
  ["pgrep -fx workit"],
  ["pkill -f --exact workit"],
  ["pgrep -fA workit"],
  ["pgrep -f --ignore-ancestors workit"],
])("Given `%s`, When the hook judges it, Then it is allowed and not nudged", (command) => {
  const out = bash(command);
  expect(out.permissionDecision ?? "allow").toBe("allow");
  expect(out.additionalContext ?? "").not.toContain("pgrep -f");
});
