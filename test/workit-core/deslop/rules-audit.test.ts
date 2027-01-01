import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditRules,
  MAX_RULE_BYTES,
  MAX_RULE_LINES,
} from "@/packages/workit-core/src/deslop/rules-audit";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const mkRepo = (files: Record<string, string>, initGit = true): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-rules-audit-"));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  if (initGit) {
    const init = spawnSync("git", ["init", "-q", "-b", "main"], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
    });
    if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
    const add = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8", timeout: 10_000 });
    if (add.status !== 0) throw new Error(`git add failed: ${add.stderr}`);
  }
  return root;
};

test("Given valid instruction files, scripts, paths, skills and registered MCP server, When auditRules runs, Then zero findings are reported", () => {
  const root = mkRepo({
    "package.json": JSON.stringify({
      name: "acme-app",
      workspaces: ["packages/*"],
      scripts: { test: "bun test", lint: "oxlint", "format:check": "oxfmt --check" },
    }),
    "packages/web/package.json": JSON.stringify({
      name: "@acme/web",
      scripts: { "web:build": "vite build" },
    }),
    "packages/web/src/app.ts": "export const app = 1;\n",
    "docs/guide.md": "# Guide\n",
    "src/index.ts": "export const ok = true;\n",
    ".mcp.json": JSON.stringify({ mcpServers: { workit: { command: "workit-mcp" } } }),
    ".agents/skills/deploy/SKILL.md": [
      "---",
      "name: deploy",
      "description: Deploy service safely.",
      "---",
      "# Deploy",
      "",
      "Run `bun run lint` before deploying `src/index.ts`.",
      "",
    ].join("\n"),
    "AGENTS.md": [
      "# Project rules",
      "",
      "See [guide](docs/guide.md) and `src/index.ts` and package file `src/app.ts`.",
      "Run `bun run lint`, `npm run format:check`, `pnpm run web:build`, `npm test`, and `bun test`.",
      "Use `/deploy`, `/workit-deslop`, or `/clear` when needed.",
      "ALWAYS prefer `workit` MCP server for task queries.",
      "",
    ].join("\n"),
  });

  const report = auditRules(root);
  expect(report.findings).toEqual([]);
  expect(report.counts).toEqual({ wrong: 0, duplicate: 0, size: 0 });
  expect(report.files.map((file) => file.file)).toEqual([
    "AGENTS.md",
    ".agents/skills/deploy/SKILL.md",
  ]);
});

test("Given instruction files exceeding 200 lines or 8 KB, When auditRules runs, Then rules-bloat flags each offender", () => {
  const manyLines = Array.from({ length: 205 }, (_, i) => `Rule ${i + 1}.`).join("\n") + "\n";
  const manyBytes = "# Big\n\n" + "a".repeat(8500) + "\n";
  const root = mkRepo({
    "AGENTS.md": manyLines,
    "CLAUDE.md": manyBytes,
  });

  const report = auditRules(root);
  expect(report.limits).toEqual({ lines: MAX_RULE_LINES, bytes: MAX_RULE_BYTES });
  const bloat = report.findings.filter((f) => f.rule === "rules-bloat");
  expect(bloat.map((f) => [f.file, f.category])).toEqual([
    ["AGENTS.md", "size"],
    ["CLAUDE.md", "size"],
  ]);
  expect(bloat[0].message).toContain("205 lines");
  expect(bloat[1].message).toContain("bytes");
});

test("Given broken markdown links and dead backticked repo paths alongside valid package-relative paths, When auditRules runs, Then only missing paths are flagged", () => {
  const root = mkRepo({
    "package.json": JSON.stringify({ name: "acme", workspaces: ["packages/*"] }),
    "packages/core/src/real.ts": "export const real = 1;\n",
    "src/keep.ts": "export const keep = 1;\n",
    "AGENTS.md": [
      "# Rules",
      "",
      "Valid link [keep](src/keep.ts) and package-relative `src/real.ts`.",
      "Broken link [gone](docs/missing-guide.md).",
      "Dead pointer `src/deleted.ts:42` and relative `./scripts/nope.sh`.",
      "External [site](https://example.com/missing) and placeholder `src/<name>.ts` stay ignored.",
      "",
    ].join("\n"),
  });

  const report = auditRules(root);
  expect(report.findings.map((f) => [f.rule, f.line, f.message])).toEqual([
    ["dead-path", 4, "link `docs/missing-guide.md` points at a missing file"],
    ["dead-path", 5, "pointer `src/deleted.ts:42` points at a missing file"],
    ["dead-path", 5, "pointer `./scripts/nope.sh` points at a missing file"],
  ]);
});

test("Given missing npm, bun, pnpm and yarn scripts in prose and shell fences, When auditRules runs, Then dead-script flags missing scripts and ignores existing ones or script files", () => {
  const root = mkRepo({
    "package.json": JSON.stringify({
      name: "acme",
      scripts: { lint: "oxlint", build: "tsc" },
    }),
    "scripts/one-off.ts": "export {};\n",
    "AGENTS.md": [
      "# Commands",
      "",
      "Use `bun run lint` and `bun run ./scripts/one-off.ts` and `bun test`.",
      "Old commands: `npm run old-lint` and `pnpm run deploy:prod` and `npm test`.",
      "",
      "```bash",
      "# bun run commented-out",
      "bun run build",
      "bun run missing-check",
      "yarn run stale-release",
      "```",
      "",
    ].join("\n"),
  });

  const report = auditRules(root);
  expect(report.findings.map((f) => [f.rule, f.line, f.category])).toEqual([
    ["dead-script", 4, "wrong"],
    ["dead-script", 4, "wrong"],
    ["dead-script", 4, "wrong"],
    ["dead-script", 9, "wrong"],
    ["dead-script", 10, "wrong"],
  ]);
  expect(report.findings.map((f) => f.message)).toEqual([
    "script `old-lint` (from `npm run old-lint`) is not defined in package.json",
    "script `deploy:prod` (from `pnpm run deploy:prod`) is not defined in package.json",
    "script `test` (from `npm test`) is not defined in package.json",
    "script `missing-check` (from `bun run missing-check`) is not defined in package.json",
    "script `stale-release` (from `yarn run stale-release`) is not defined in package.json",
  ]);
});

test("Given dead slash/skill refs and SKILL.md pointers, When auditRules runs, Then dead-skill-ref flags missing skills and ignores existing and host built-in commands", () => {
  const root = mkRepo({
    ".agents/skills/real-skill/SKILL.md": [
      "---",
      "name: real-skill",
      "description: Real skill.",
      "---",
      "# Real skill",
      "",
      "Do the real work.",
      "",
    ].join("\n"),
    "AGENTS.md": [
      "# Skills",
      "",
      "Valid: `/real-skill`, `/clear`, `/compact`, and `.agents/skills/real-skill/SKILL.md`.",
      "Missing slash: `/ghost-skill`.",
      "Missing skill link: [legacy](.claude/skills/legacy/SKILL.md).",
      "Missing prose invocation: run /retired-flow before release.",
      "",
    ].join("\n"),
  });

  const report = auditRules(root);
  expect(report.findings.map((f) => [f.rule, f.line])).toEqual([
    ["dead-skill-ref", 4],
    ["dead-skill-ref", 5],
    ["dead-skill-ref", 6],
  ]);
});

test("Given a tiny SKILL.md stub pointing to a nonexistent target skill, When auditRules runs, Then broken-skill-stub flags it while a valid stub passes", () => {
  const root = mkRepo({
    ".agents/skills/target/SKILL.md": [
      "---",
      "name: target",
      "description: Target skill.",
      "---",
      "# Target",
      "",
      "Full instructions for the target workflow.",
      "",
    ].join("\n"),
    ".agents/skills/good-alias/SKILL.md": [
      "---",
      "name: good-alias",
      "description: Alias for target.",
      "---",
      "Alias for `/target`. See [target](../target/SKILL.md).",
      "",
    ].join("\n"),
    ".claude/skills/bad-alias/SKILL.md": [
      "---",
      "name: bad-alias",
      "description: Old alias.",
      "---",
      "Alias for `/removed-skill`. See [removed](../removed-skill/SKILL.md).",
      "",
    ].join("\n"),
  });

  const report = auditRules(root);
  expect(report.findings.map((f) => [f.file, f.rule, f.line])).toEqual([
    [".claude/skills/bad-alias/SKILL.md", "broken-skill-stub", 5],
    [".claude/skills/bad-alias/SKILL.md", "broken-skill-stub", 5],
  ]);
});

test("Given retired or dead host/hook references, When auditRules runs, Then dead-host-ref flags them and ignores home-relative paths", () => {
  const root = mkRepo({
    ".claude/hooks/active.sh": "#!/bin/sh\nexit 0\n",
    "AGENTS.md": [
      "# Harness",
      "",
      "Active hook `.claude/hooks/active.sh` and user path `~/.claude/hooks/personal.sh`.",
      "Retired plugin `.cursor/plugins/local/workit` should be removed.",
      "Deleted hook `.claude/hooks/old-guard.sh` is gone.",
      "",
    ].join("\n"),
  });

  const report = auditRules(root);
  expect(report.findings.map((f) => [f.rule, f.line])).toEqual([
    ["dead-host-ref", 4],
    ["dead-host-ref", 5],
  ]);
  expect(report.findings[0].message).toContain(".cursor/plugins/local/workit");
  expect(report.findings[1].message).toContain(".claude/hooks/old-guard.sh");
});

test("Given phantom MCP tool directives when a repo MCP config exists, When auditRules runs, Then unregistered servers are flagged; without repo MCP config nothing is flagged", () => {
  const withConfig = mkRepo({
    ".mcp.json": JSON.stringify({
      mcpServers: {
        workit: { command: "workit-mcp" },
      },
    }),
    "AGENTS.md": [
      "# Tools",
      "",
      "ALWAYS prefer `workit` MCP server for tasks.",
      "ALWAYS prefer `context7` MCP for library docs.",
      "ALWAYS use `mcp__linear__list_issues` before editing tickets.",
      "",
    ].join("\n"),
  });

  const flagged = auditRules(withConfig);
  expect(flagged.findings.map((f) => [f.rule, f.line])).toEqual([
    ["phantom-mcp-directive", 4],
    ["phantom-mcp-directive", 5],
  ]);
  expect(flagged.findings[0].message).toContain("context7");
  expect(flagged.findings[1].message).toContain("linear");

  const withoutConfig = mkRepo({
    "AGENTS.md": ["# Tools", "", "ALWAYS prefer `context7` MCP for library docs.", ""].join("\n"),
  });
  expect(auditRules(withoutConfig).findings).toEqual([]);
});

test("Given identical and near-identical multi-line rule blocks across AGENTS.md, CLAUDE.md and GEMINI.md, When auditRules runs, Then duplicate-rules flags them while symlinked files are deduplicated", () => {
  const shared = [
    "- Never run destructive git commands directly on the protected default branch.",
    "- Always run the full unit test suite and linter before opening a pull request.",
    "- Keep commits scoped to one logical change with a Conventional Commit title.",
  ];
  const nearShared = [
    "- Never run destructive git commands directly on the protected main branch.",
    "- Always run the full unit test suite and linter before opening any pull request.",
    "- Keep commits scoped to one logical change with a Conventional Commit subject.",
  ];
  const root = mkRepo({
    "AGENTS.md": ["# Rules", "", ...shared, ""].join("\n"),
    "CLAUDE.md": ["# Claude Rules", "", ...shared, ""].join("\n"),
    "GEMINI.md": ["# Gemini Rules", "", ...nearShared, ""].join("\n"),
  });

  const report = auditRules(root);
  const dupes = report.findings.filter((f) => f.rule === "duplicate-rules");
  expect(dupes.map((f) => [f.file, f.category])).toEqual([
    ["CLAUDE.md", "duplicate"],
    ["GEMINI.md", "duplicate"],
  ]);
  expect(dupes[0].message).toContain("AGENTS.md:3");
  expect(dupes[1].message).toContain("near-duplicate");

  // Symlinked CLAUDE.md -> AGENTS.md must not produce duplicate findings.
  const linked = mkRepo({ "AGENTS.md": ["# Rules", "", ...shared, ""].join("\n") }, false);
  symlinkSync(path.join(linked, "AGENTS.md"), path.join(linked, "CLAUDE.md"));
  const linkedReport = auditRules(linked);
  expect(linkedReport.findings).toEqual([]);
  expect(linkedReport.notLookedAt).toEqual({
    total: 1,
    byReason: { duplicateSymlink: 1 },
  });
});

test("Given an always-on instruction file with a CLI --help wall or skill catalog wall, When auditRules runs, Then prose-wall flags both", () => {
  const cliRows = Array.from(
    { length: 16 },
    (_, i) => `| \`acme cmd-${i} --flag-${i}\` | Runs subcommand ${i} |`,
  );
  const skillRows = Array.from(
    { length: 11 },
    (_, i) => `- \`skill-${i}\`: handles workflow step ${i}`,
  );
  const root = mkRepo({
    "AGENTS.md": [
      "# CLI reference",
      "",
      "| Command | Description |",
      "| --- | --- |",
      ...cliRows,
      "",
      "## Skills",
      "",
      ...skillRows,
      "",
    ].join("\n"),
  });

  const report = auditRules(root);
  const walls = report.findings.filter((f) => f.rule === "prose-wall");
  expect(walls).toHaveLength(2);
  expect(walls[0].message).toContain("CLI command/flag lines");
  expect(walls[1].message).toContain("skill catalog entries");
});

test("Given a pathological repeated-flag command like 'bun' + ' -a'.repeat(50) + ' fail', When auditRules runs, Then script extraction completes linearly with no backtracking", () => {
  const evilNoRun = `bun${" -a".repeat(50)} fail`;
  const evilWithRun = `bun${" -a".repeat(200)} run ghost-script`;
  const root = mkRepo({
    "package.json": JSON.stringify({ name: "acme", scripts: { test: "bun test" } }),
    "AGENTS.md": ["# Commands", "", "```sh", evilNoRun, evilWithRun, "```", ""].join("\n"),
  });

  auditRules(mkRepo({ "AGENTS.md": "# Commands\n" }));
  // Its own CPU time, without git's, which alone can take half a second on Windows. A regular
  // expression that backtracks gives up after about a second and then finds nothing wrong.
  const before = process.cpuUsage();
  const report = auditRules(root);
  const { user, system } = process.cpuUsage(before);
  expect(report.findings.map((f) => [f.rule, f.line])).toEqual([["dead-script", 5]]);
  expect(report.findings[0].message).toContain("ghost-script");
  expect((user + system) / 1000).toBeLessThan(500);
}, 15_000);

test("Given an outside-root symlinked AGENTS.md or ../ escape path, When auditRules runs, Then outside files are skipped and ../ escapes are rejected as dead-path", () => {
  const outsideDir = mkdtempSync(path.join(os.tmpdir(), "wk-rules-outside-"));
  dirs.push(outsideDir);
  const outsideSecret = path.join(outsideDir, "outside-secret.md");
  writeFileSync(outsideSecret, "# Outside\n\nRun `bun run ghost`.\n");

  // 1. Symlinked AGENTS.md pointing outside repo root must not be read.
  const symRepo = mkRepo({ "package.json": JSON.stringify({ name: "acme", scripts: {} }) }, false);
  symlinkSync(outsideSecret, path.join(symRepo, "AGENTS.md"));
  const symReport = auditRules(symRepo);
  expect(symReport.files).toEqual([]);
  expect(symReport.findings).toEqual([]);
  expect(symReport.notLookedAt).toEqual({ total: 1, byReason: { outsideRoot: 1 } });

  // 2. Relative ../ escape pointing to an existing file outside root is treated as dead-path.
  const escapeRepo = mkRepo({}, false);
  const relEscape = path.relative(escapeRepo, outsideSecret).replaceAll("\\", "/");
  writeFileSync(
    path.join(escapeRepo, "AGENTS.md"),
    `# Rules\n\nSee [secret](${relEscape}).\nPointer \`${relEscape}\`.\n`,
  );
  const escapeReport = auditRules(escapeRepo);
  expect(escapeReport.findings.map((f) => [f.rule, f.line])).toEqual([
    ["dead-path", 3],
    ["dead-path", 4],
  ]);
});

test("Given generic MCP prose like 'Always use MCP tools' or 'Always prefer MCP over bash', When auditRules runs with a repo MCP config, Then zero phantom-mcp-directive false positives fire", () => {
  const root = mkRepo({
    ".mcp.json": JSON.stringify({ mcpServers: { workit: { command: "workit-mcp" } } }),
    "AGENTS.md": [
      "# Tools",
      "",
      "Always use MCP tools when available.",
      "Always prefer MCP over bash.",
      "Always use MCP to inspect state.",
      "Always use MCP server `ghost-mcp` for docs.",
      "",
    ].join("\n"),
  });

  const report = auditRules(root);
  expect(report.findings.map((f) => [f.rule, f.line])).toEqual([["phantom-mcp-directive", 6]]);
  expect(report.findings[0].message).toContain("ghost-mcp");
});

test("Given a short skill mentioning tools like oxfmt and bun with generic verbs, When auditRules runs, Then broken-skill-stub does not false-positive while explicit redirects still flag", () => {
  const root = mkRepo({
    ".agents/skills/format/SKILL.md": [
      "---",
      "name: format",
      "description: Format repo code.",
      "---",
      "# Format",
      "",
      "Always use `oxfmt` instead of `prettier`.",
      "Use `bun` to run scripts.",
      "",
    ].join("\n"),
    ".agents/skills/old-stub/SKILL.md": [
      "---",
      "name: old-stub",
      "description: Old redirect.",
      "---",
      "Delegates to `missing-target` and use `/missing-slash`.",
      "",
    ].join("\n"),
  });

  const report = auditRules(root);
  expect(report.findings.map((f) => [f.file, f.rule, f.line])).toEqual([
    [".agents/skills/old-stub/SKILL.md", "broken-skill-stub", 5],
    [".agents/skills/old-stub/SKILL.md", "broken-skill-stub", 5],
  ]);
});

test("Given URL routes and Unix paths like /health, /metrics, /api and /tmp in AGENTS.md, When auditRules runs, Then dead-skill-ref ignores them while flagging real skill-context refs", () => {
  const root = mkRepo({
    "AGENTS.md": [
      "# API & Runtime",
      "",
      "Endpoints `/health`, `/metrics`, and `/api` return JSON; scratch files go in `/tmp`.",
      "Run `/missing-cmd` or invoke `/wk-nonexistent` before releasing.",
      "",
    ].join("\n"),
  });

  const report = auditRules(root);
  expect(report.findings.map((f) => [f.rule, f.line])).toEqual([
    ["dead-skill-ref", 4],
    ["dead-skill-ref", 4],
  ]);
});

test("Given home-relative ~/.cursorrules and gitignored .claude/settings.local.json alongside a bloated skill, When auditRules runs, Then home/local paths pass and skill bloat uses on-demand wording", () => {
  const longSkill = [
    "---",
    "name: huge",
    "description: Huge skill.",
    "---",
    ...Array.from({ length: 205 }, (_, i) => `Step ${i + 1}.`),
    "",
  ].join("\n");
  const root = mkRepo({
    "AGENTS.md": [
      "# Harness",
      "",
      "User file `~/.cursorrules` and local `.claude/settings.local.json` are optional.",
      "Repo file `.cursorrules` is missing.",
      "",
    ].join("\n"),
    ".agents/skills/huge/SKILL.md": longSkill,
  });

  const report = auditRules(root, { limit: 1 });
  expect(report.totalFindings).toBe(2);
  expect(report.unlisted).toBe(1);
  expect(report.findings.map((f) => [f.rule, f.file])).toEqual([["dead-host-ref", "AGENTS.md"]]);

  const full = auditRules(root);
  const skillBloat = full.findings.find((f) => f.rule === "rules-bloat");
  expect(skillBloat?.message).toContain("on-demand skill size");
  expect(skillBloat?.message).not.toContain("always-on");
});
