import { expect, test } from "bun:test";
import { validateCommitMessagePolicy } from "@/packages/workit-core/src/core/branch";
import { conventionalRewrite } from "@/packages/workit-core/src/core/commit-flavors";

// #1159: the rewrite a conventional commit_style refusal offers.

test.each([
  ["KEY-123: fix the 2FA prompt", "fix(<scope>): fix the 2FA prompt (KEY-123)"],
  ["[KEY-7] Add the export", "feat(<scope>): add the export (KEY-7)"],
  ["KEY-9 fix(ui): the dialog", "fix(ui): the dialog (KEY-9)"],
  ["security(db): x", "fix(db): x"],
  ["feature(cli)!: drop --old", "feat(cli)!: drop --old"],
  ["Fix: the prompt", "fix(<scope>): the prompt"],
  ["Updated OpenCode docs", "chore(<scope>): updated OpenCode docs"],
  ["fixed it", "fix(<scope>): fixed it"],
])("conventionalRewrite(%p) is %p", (subject, rewrite) => {
  expect(conventionalRewrite(subject)).toBe(rewrite);
});

test.each(["the prompt", "KEY-1:", "wip(x): "])("conventionalRewrite(%p) is null", (subject) => {
  expect(conventionalRewrite(subject)).toBeNull();
});

test("a conventional refusal keeps its retry out of the error, and other presets keep their text", () => {
  const conventional = validateCommitMessagePolicy(
    "KEY-123: fix it",
    { preset: "conventional" },
    "config.json",
  );
  if (conventional.ok) throw new Error("expected a refusal");
  expect(conventional.error).toContain("(config.json conventional policy)");
  expect(conventional.error).not.toContain(conventional.correction);
  const gitmoji = validateCommitMessagePolicy("fix: x", { preset: "gitmoji" }, "config.json");
  expect(gitmoji).toMatchObject({ ok: false, correction: "use a gitmoji commit subject" });
});
