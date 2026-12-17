// The class of tool calls a hook past its hard limit denies unjudged
// (hooks/deadline-class.ts): only those where the hook is the sole gate.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { HOST_HARD_LIMITS } from "@/packages/workit-core/src/hooks/deadline";
import { deniedUnjudged } from "@/packages/workit-core/src/hooks/deadline-class";

const ROOT = path.resolve(import.meta.dir, "../../..");

test.each([
  ["a raw gh merge", "gh pr merge 12 --squash"],
  ["a raw glab merge", "glab mr merge 7"],
  ["a raw push", "git push origin HEAD"],
  ["a push behind a cd", "cd repo && git -C . push --force"],
  ["a quoted push", "'git' \"push\""],
  ["a gh api POST", "gh api -X POST repos/o/r/pulls/1/reviews"],
  ["a gh api field write", "gh api repos/o/r/issues/1/comments -f body=hi"],
  ["a glab api method write", "glab api --method PUT projects/1/merge_requests/2/merge"],
  ["a gh api input write", "gh api graphql --input q.json"],
  ["a ytrack call", "ytrack issue update APP-1 --state Done"],
  ["a ytrack call by path", "/usr/local/bin/ytrack comment APP-1 hi"],
  ["a shell write naming a repo ledger", "echo x > .git/workit/ledger/events.jsonl"],
  ["a shell write naming the verdicts", "rm -rf ~/.local/state/workit/verdicts/abc"],
  ["a shell write naming workspaces.json", "cp a ~/.config/workit/workspaces.json"],
])("Given %s from the lead, When it is classified, Then it is in the class", (_name, command) => {
  expect(deniedUnjudged("shell", command, null)).toBe(true);
});

test.each([
  ["a plain write", "echo hi > notes.txt"],
  ["a read-only command", "git status && ls -la"],
  ["a gh api read", "gh api repos/o/r/pulls/1 --jq .state"],
  ["a gh api explicit GET", "gh api -X GET repos/o/r/pulls"],
  ["a gh view", "gh pr view 12"],
  ["a write in a Workit worktree", "echo x > ~/.local/state/workit/worktrees/workit/s/a.txt"],
  ["the workit merge verb", "workit pr merge 12"],
  ["the workit merge verb after a cd", "cd repo && workit pr merge --squash"],
  ["the workit push verb", "workit git --cwd /tmp/wt push"],
  ["the workit verb with an env prefix", "FOO=1 workit git push"],
  ["the workit youtrack verb", "workit youtrack note APP-1 hi"],
  ["a workit verb naming a registry", "workit ledger ruling verdicts"],
])(
  "Given %s from the lead, When it is classified, Then it is not in the class",
  (_name, command) => {
    expect(deniedUnjudged("shell", command, null)).toBe(false);
  },
);

test("Given an edit, When it is classified, Then only a registry path or a confined agent puts it in the class", () => {
  expect(deniedUnjudged("write", "src/a.ts\n{}", null)).toBe(false);
  expect(deniedUnjudged("write", "/repo/.git/workit/ledger/x.jsonl", null)).toBe(true);
  expect(deniedUnjudged("write", "/home/u/.local/state/workit/approvals/a.json", null)).toBe(true);
  for (const type of ["workit:implementer", "workit:verifier", "workit-reviewer"])
    expect(deniedUnjudged("write", "src/a.ts", type)).toBe(true);
  expect(deniedUnjudged("write", "src/a.ts", "general-purpose")).toBe(false);
});

test("Given a confined subagent's shell command, When it is classified, Then a possible write or script run is in the class and a read is not", () => {
  for (const type of ["workit:verifier", "workit-implementer"]) {
    expect(deniedUnjudged("shell", "echo x > out.txt", type)).toBe(true);
    expect(deniedUnjudged("shell", "node scripts/x.mjs", type)).toBe(true);
    expect(deniedUnjudged("shell", "./run.sh", type)).toBe(true);
    expect(deniedUnjudged("shell", "rg pattern src 2>/dev/null", type)).toBe(false);
    expect(deniedUnjudged("shell", "workit check --cwd /tmp/wt lint", type)).toBe(false);
    expect(deniedUnjudged("shell", "workit git --cwd /tmp/wt commit -m x -- a", type)).toBe(false);
  }
  expect(deniedUnjudged("shell", "echo x > out.txt", "Explore")).toBe(false);
});

test("Given another tool, When it is classified, Then it is never in the class", () => {
  expect(deniedUnjudged("tool", "Skill", "workit:implementer")).toBe(false);
  expect(deniedUnjudged("tool", "mcp__x__write", null)).toBe(false);
});

test("G the Claude Code launcher, W its source is read, T it holds deadline-class.ts's region equal after type erasure and the hard limit equal", () => {
  const text = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
  const region = (file: string) => {
    const all = text(file);
    const begin = all.indexOf("// deadline-class:begin");
    const end = all.indexOf("// deadline-class:end");
    expect(begin, file).toBeGreaterThan(0);
    expect(end, file).toBeGreaterThan(begin);
    return all.slice(begin, end);
  };
  const erase = (code: string, loader: "ts" | "js") =>
    new Bun.Transpiler({ loader, deadCodeElimination: false }).transformSync(
      `${code}\nexport { deniedUnjudged, LATE_DENY_REASON };`,
    );
  const launcher = "packages/workit-claude-code/bin/workit-hook.mjs";
  expect(erase(region(launcher), "js")).toBe(
    erase(region("packages/workit-core/src/hooks/deadline-class.ts"), "ts"),
  );
  const hard = /const HARD_LIMIT_MS = ([\d_]+);/.exec(text(launcher))?.[1];
  expect(Number(hard?.replaceAll("_", ""))).toBe(HOST_HARD_LIMITS.claude_code);
});
