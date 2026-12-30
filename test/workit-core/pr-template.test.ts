import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  WORKIT_PR_TEMPLATE,
  checkPrBody,
  honestPrBody,
  markdownHeadings,
  resolvePrTemplate,
  uncheckUnbacked,
  type PrTemplate,
} from "@/packages/workit-core/src/core/pr-template";
import type { NamedCheck } from "@/packages/workit-core/src/check-config";
import { actorFromEnv, appendObserved } from "@/packages/workit-core/src/ledger";

// Which template a PR body fills (`prTemplate`) and what `workit pr create`
// counts as unfilled: a missing template heading, or a template comment left in.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A plain directory (no git: repoRoot falls back to it) holding `files`. */
const repoWith = (files: Record<string, string>): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "wk-pr-template-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
};

const picked = (cwd: string, setting: string) => {
  const result = resolvePrTemplate(cwd, setting);
  if (!result.ok) throw new Error(`expected a template, got ${result.reason}`);
  return result.template;
};

test("Given a repo with .github/pull_request_template.md, When prTemplate is auto, Then that file is the template", () => {
  const cwd = repoWith({ ".github/pull_request_template.md": "## What\n\n## Why\n" });
  const template = picked(cwd, "auto");
  expect(template).toMatchObject({
    source: "repo",
    path: ".github/pull_request_template.md",
    enforced: true,
  });
  expect(template.headings).toEqual(["What", "Why"]);
});

test("Given no repo template, When prTemplate is auto, Then Workit's template applies; When it is repo, Then it is refused naming the paths searched", () => {
  const cwd = repoWith({});
  expect(picked(cwd, "auto")).toMatchObject({ source: "workit", path: null, enforced: false });
  expect(picked(cwd, "auto").headings).toEqual(["Proof", "Not tried"]);
  const refused = resolvePrTemplate(cwd, "repo");
  expect(refused.ok).toBe(false);
  if (refused.ok) return;
  expect(refused.reason).toBe("pr_template_missing");
  expect(refused.lookedIn).toContain(".github/pull_request_template.md");
  expect(refused.lookedIn).toContain(".gitlab/merge_request_templates/Default.md");
});

test("Given a repo template, When prTemplate is workit, Then Workit's template applies", () => {
  const cwd = repoWith({ ".github/pull_request_template.md": "## What\n" });
  expect(picked(cwd, "workit")).toMatchObject({ content: WORKIT_PR_TEMPLATE, enforced: true });
});

test("Given GitLab Default.md and Feature.md, When prTemplate is auto, Then Default.md applies; When it names Feature.md, Then Feature.md applies", () => {
  const cwd = repoWith({
    ".gitlab/merge_request_templates/Default.md": "## Default\n",
    ".gitlab/merge_request_templates/Feature.md": "## Feature\n",
  });
  expect(picked(cwd, "auto").path).toBe(".gitlab/merge_request_templates/Default.md");
  const feature = picked(cwd, ".gitlab/merge_request_templates/Feature.md");
  expect(feature.path).toBe(".gitlab/merge_request_templates/Feature.md");
  expect(feature.headings).toEqual(["Feature"]);
});

test("Given one file in .github/PULL_REQUEST_TEMPLATE/, When prTemplate is auto, Then it is the template; Given two, Then none is guessed", () => {
  const one = repoWith({ ".github/PULL_REQUEST_TEMPLATE/change.md": "## Change\n" });
  expect(picked(one, "auto").path).toBe(".github/PULL_REQUEST_TEMPLATE/change.md");
  const two = repoWith({
    ".github/PULL_REQUEST_TEMPLATE/a.md": "## A\n",
    ".github/PULL_REQUEST_TEMPLATE/b.md": "## B\n",
  });
  expect(picked(two, "auto").source).toBe("workit");
});

test("Given prTemplate names a file the repo lacks, Then it is refused naming that file", () => {
  const result = resolvePrTemplate(repoWith({}), "docs/pr.md");
  expect(result).toEqual({
    ok: false,
    reason: "pr_template_missing",
    setting: "docs/pr.md",
    lookedIn: ["docs/pr.md"],
  });
});

test("Given headings inside a code fence or an HTML comment, Then they are not template headings", () => {
  expect(
    markdownHeadings("# Title\n<!-- ## Hidden -->\n```md\n## Example\n```\n### Notes ###\n"),
  ).toEqual(["Title", "Notes"]);
});

const TEMPLATE: PrTemplate = {
  setting: "auto",
  source: "repo",
  path: ".github/pull_request_template.md",
  content: "## Summary\n<!-- what changed -->\n\n## Testing\n- [ ] unit\n- [ ] manual\n",
  headings: ["Summary", "Testing"],
  enforced: true,
};

test("Given a template with Summary and Testing, When the body omits Testing, Then Testing is missing", () => {
  expect(checkPrBody("## Summary\nFixes x\n", TEMPLATE)).toEqual({
    missingHeadings: ["Testing"],
    leftComments: [],
  });
});

test("Given a body that keeps the template's comment, Then the comment counts as unfilled", () => {
  expect(
    checkPrBody("## Summary\n<!--  what\nchanged -->\n## Testing\n- [x] unit\n", TEMPLATE),
  ).toEqual({ missingHeadings: [], leftComments: ["<!-- what changed -->"] });
});

test("Given both headings at any level and case, the comment replaced and the checkboxes unticked, Then the body is filled", () => {
  expect(
    checkPrBody(
      "### summary\nFixes x <!-- a note of my own -->\n\n## Testing\n- [ ] unit\n- [ ] manual\n",
      TEMPLATE,
    ),
  ).toEqual({ missingHeadings: [], leftComments: [] });
});

test("Given an empty body, When Workit's template applies, Then both of its headings are missing", () => {
  const workit = picked(repoWith({}), "workit");
  expect(checkPrBody("", workit).missingHeadings).toEqual(["Proof", "Not tried"]);
});

test("Given Workit's template as printed, When the guidance comments stay, Then each counts as unfilled but the proof markers do not", () => {
  const left = checkPrBody(WORKIT_PR_TEMPLATE, picked(repoWith({}), "workit"));
  expect(left.missingHeadings).toEqual([]);
  expect(left.leftComments).toHaveLength(4);
  expect(left.leftComments.join("\n")).not.toContain("workit:proof");
});

test("This repository's template is the one Workit ships", () => {
  expect(readFileSync(".github/PULL_REQUEST_TEMPLATE.md", "utf8")).toBe(WORKIT_PR_TEMPLATE);
});

const named = (name: string, ...argv: string[]): NamedCheck => ({ name, argv, accepts: [argv] });
const CHECKS = [
  named("lint", "bun", "run", "lint"),
  named("typecheck", "bun", "run", "typecheck"),
  named("test", "bun", "run", "test"),
];
const TICKED_BODY = `## What and why

x

## Verification

- [x] \`bun run lint\`, \`bun run typecheck\`
- [x] \`bun run test\` on the affected files
- [x] \`bun run test:e2e\`, which no check here runs
- [x] Exercised on the affected host(s) or CLI:

## Checklist

- [x] README updated`;

test("Given ticked boxes and some checks that passed, When gated, Then a box keeps its tick only when every configured check it names passed; one that names none stays as written", () => {
  const none = uncheckUnbacked(TICKED_BODY, CHECKS, new Set());
  expect(none.unchecked).toEqual([
    "`bun run lint`, `bun run typecheck`",
    "`bun run test` on the affected files",
  ]);
  expect(none.body).toBe(
    TICKED_BODY.replace("- [x] `bun run lint`", "- [ ] `bun run lint`").replace(
      "- [x] `bun run test` on",
      "- [ ] `bun run test` on",
    ),
  );
  const some = uncheckUnbacked(TICKED_BODY, CHECKS, new Set(["lint", "test"]));
  expect(some.unchecked).toEqual(["`bun run lint`, `bun run typecheck`"]);
  const all = new Set(["lint", "typecheck", "test"]);
  expect(uncheckUnbacked(TICKED_BODY, CHECKS, all)).toEqual({ body: TICKED_BODY, unchecked: [] });
});

test("Given a check whose command is one word, When a ticked box uses that word in a sentence, Then it keeps its tick; `workit check <name>` still loses it", () => {
  const checks = [named("test", "pytest")];
  const body = "- [x] Added pytest fixtures\n- [x] `workit check test`\n";
  expect(uncheckUnbacked(body, checks, new Set())).toEqual({
    body: "- [x] Added pytest fixtures\n- [ ] `workit check test`\n",
    unchecked: ["`workit check test`"],
  });
});

test("Given a parent box over boxes of its own, a CRLF body and no final newline, Then each box answers for itself and only the ticks change", () => {
  const body = "- [x] all green\r\n  - [x] `bun run lint`\r\n  - [x] `bun run test`";
  expect(uncheckUnbacked(body, CHECKS, new Set(["lint"])).body).toBe(
    "- [x] all green\r\n  - [x] `bun run lint`\r\n  - [ ] `bun run test`",
  );
});

test("Given a real repo whose ledger has a clean passing workit check lint on HEAD and a test pass on an older commit or of another command only, When pr create gates the body, Then the lint box keeps its tick and the test box does not", () => {
  const cwd = repoWith({
    ".workit/checks.json": JSON.stringify({
      checks: {
        lint: ["bun", "run", "lint"],
        typecheck: ["bun", "run", "typecheck"],
        test: ["bun", "run", "test"],
      },
    }),
  });
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd,
      encoding: "utf8",
    }).stdout.trim();
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "chore: base");
  const old = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "chore: head");
  const head = git("rev-parse", "HEAD");
  const actor = actorFromEnv({});
  const row = (fields: Record<string, unknown>) =>
    expect(appendObserved(cwd, { type: "check", actor, dirty: false, ...fields }).ok).toBe(true);
  for (const name of ["lint", "typecheck"]) row({ name, head, result: "passed", configured: true });
  row({ name: "test", head: old, result: "passed", configured: true });
  row({ name: "test", head, result: "passed", configured: false });
  const gated = honestPrBody(cwd, TICKED_BODY);
  expect(gated.body).toContain("- [x] `bun run lint`, `bun run typecheck`");
  expect(gated.body).toContain("- [ ] `bun run test` on");
});
