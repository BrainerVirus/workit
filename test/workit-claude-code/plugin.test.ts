// S14 plugin shape: manifest, marketplace entry, hooks registration, agents,
// generated skills, and the source/dist resolution of the local pin.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  WORKIT_METHOD_SKILLS,
  renderSkillText,
} from "@/packages/workit-core/src/core/skill-manifests";
import { SUPPORT_MATRIX } from "@/packages/workit-core/src/core/support-matrix";
import {
  SYNC_MANIFEST_PATHS,
  syncManifests,
} from "@/packages/workit-core/scripts/sync-release-manifests";
import { WORKER_ORDERS } from "@/packages/workit-core/src/worker-orders";
import { installedPlugin, PLUGIN_DIR } from "./plugin-helpers";

const REPO = path.resolve(PLUGIN_DIR, "..", "..");
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const CLI_VERSION = json(path.join(REPO, "packages", "workit-cli", "package.json")).version;

const frontmatter = (file: string): Record<string, string> => {
  const text = readFileSync(file, "utf8");
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) throw new Error(`${file}: no frontmatter`);
  return Object.fromEntries(
    match[1].split("\n").map((line) => {
      const index = line.indexOf(":");
      return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
    }),
  );
};

test("the plugin manifest is versioned with its package and kept in lockstep by the release sync", () => {
  const manifest = json(path.join(PLUGIN_DIR, ".claude-plugin", "plugin.json"));
  const pkg = json(path.join(PLUGIN_DIR, "package.json"));
  // Claude reads the version from plugin.json; npm from package.json.
  expect(manifest.version).toBe(pkg.version);
  // Not compared with the current release: a branch cut before the latest
  // release legitimately carries the previous version until the
  // post-release manifest sync, which owns both files.
  const synced = [
    "packages/workit-claude-code/package.json",
    "packages/workit-claude-code/.claude-plugin/plugin.json",
  ];
  for (const rel of synced) expect(SYNC_MANIFEST_PATHS, rel).toContain(rel);
  const tree = mkdtempSync(path.join(tmpdir(), "workit-claude-sync-"));
  try {
    for (const rel of SYNC_MANIFEST_PATHS) {
      mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
      cpSync(path.join(REPO, rel), path.join(tree, rel));
    }
    syncManifests(tree, "workit-dev-v99.0.0");
    for (const rel of synced) expect(json(path.join(tree, rel)).version, rel).toBe("99.0.0");
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
  expect(manifest.name).toBe("workit");
  expect(manifest.repository).toBe("https://github.com/BrainerVirus/workit");
  // Default component scan: no path overrides that could drift from the layout.
  for (const key of ["hooks", "skills", "agents", "commands", "mcpServers"])
    expect(manifest[key], key).toBeUndefined();
  // Everything runtime is bundled, so an npm-sourced install needs no node_modules.
  expect(pkg.dependencies).toBeUndefined();
});

test("the root marketplace installs the published npm package and pins no version", () => {
  const market = json(path.join(REPO, ".claude-plugin", "marketplace.json"));
  const pkg = json(path.join(PLUGIN_DIR, "package.json"));
  expect(market.name).toBe("workit");
  expect(market.plugins).toHaveLength(1);
  const [entry] = market.plugins;
  expect(entry.name).toBe("workit");
  expect(entry.source).toEqual({ source: "npm", package: pkg.name });
  // plugin.json carries the version; a second one makes validate/tag reject.
  expect(entry.version).toBeUndefined();
});

test("hooks.json registers the designed events through the exec-form launcher, never a shell", () => {
  const hooks = json(path.join(PLUGIN_DIR, "hooks", "hooks.json")).hooks as Record<
    string,
    Array<{
      matcher?: string;
      hooks: Array<{ type: string; command: string; args?: string[]; if?: string }>;
    }>
  >;
  expect(Object.keys(hooks).toSorted()).toEqual(
    // Only events whose hook changes Claude's behavior are registered:
    // PreCompact asks the summary for the lines worth keeping, PostCompact saves them.
    // PostToolUse records raw git commits for the session; Stop continues a
    // turn once on an unmet obligation; SubagentStop is never blocked.
    // StopFailure says that an API error ended a subagent.
    // SessionEnd stops the ended session's background processes (#328).
    [
      "PostCompact",
      "PostToolUse",
      "PreCompact",
      "PreToolUse",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "StopFailure",
      "SubagentStart",
      "SubagentStop",
      "UserPromptSubmit",
    ].toSorted(),
  );
  for (const [event, groups] of Object.entries(hooks))
    for (const group of groups)
      for (const hook of group.hooks) {
        expect(hook.type, event).toBe("command");
        // So it is on Windows; Linux and macOS: test/workit-core/hook-start.test.ts.
        expect(hook.command, event).toBe("node");
        expect(hook.args, event).toEqual(["${CLAUDE_PLUGIN_ROOT}/bin/workit-hook.mjs"]);
      }
  expect(hooks.SessionStart[0].matcher).toBe("startup|resume|clear|compact|fork");
  // Every Bash command: branch policy on git forms and the before-write gate
  // on recognizable shell writes (S17); file-writing tools for the write gate;
  // the Skill tool records each Workit skill load.
  expect(hooks.PreToolUse.map((group) => [group.matcher, group.hooks[0].if])).toEqual([
    ["Bash", undefined],
    ["PowerShell", undefined],
    ["Edit|Write|MultiEdit|NotebookEdit", undefined],
    // A subagent spawn that names no model gets its role's default (#420).
    ["Agent|Task", undefined],
    ["Skill", undefined],
    // A question to the person waits from here until PostToolUse has its answer.
    ["AskUserQuestion", undefined],
  ]);
  // No `if` filter: it misses `cd x && git commit`, `bash -c` and absolute git
  // paths. The launcher answers a PostToolUse without `commit` before the
  // runtime loads.
  expect(hooks.PostToolUse.map((group) => [group.matcher, group.hooks[0].if])).toEqual([
    ["Bash|PowerShell", undefined],
    ["AskUserQuestion|TaskStop", undefined],
  ]);
});

test("agents: each carries its model, verifier, reviewer and decider are read-only, implementer runs in the lead's Workit worktree without host isolation", () => {
  const agents = path.join(PLUGIN_DIR, "agents");
  expect(readdirSync(agents).toSorted()).toEqual([
    "babysitter.md",
    "decider.md",
    "implementer.md",
    "reviewer.md",
    "verifier.md",
  ]);
  // D1: each agent file carries its role's model (and the decider its effort).
  expect(
    Object.fromEntries(
      readdirSync(agents).map((file) => {
        const meta = frontmatter(path.join(agents, file));
        return [meta.name, [meta.model, meta.effort ?? null] as [string, string | null]];
      }),
    ),
  ).toEqual({
    babysitter: ["haiku", null],
    decider: ["fable", "high"],
    implementer: ["sonnet", null],
    reviewer: ["opus", null],
    verifier: ["sonnet", null],
  });
  expect(frontmatter(path.join(agents, "decider.md")).disallowedTools).toContain("Edit");
  for (const name of ["verifier", "reviewer"]) {
    const meta = frontmatter(path.join(agents, `${name}.md`));
    expect(meta.name).toBe(name);
    expect(meta.disallowedTools).toContain("Write");
    expect(meta.disallowedTools).toContain("Edit");
    expect(meta.tools).not.toContain("Write");
  }
  const implementer = frontmatter(path.join(agents, "implementer.md"));
  // Claude Code's isolation refused every wrapped git (#310): no `isolation:`
  // key; the lead's `workit fanout worktree create` worktree, `workit <verb> --cwd`.
  expect(Object.hasOwn(implementer, "isolation")).toBe(false);
  expect(readFileSync(path.join(agents, "implementer.md"), "utf8")).not.toMatch(/^isolation:/mu);
  expect(readFileSync(path.join(agents, "implementer.md"), "utf8")).toContain("goal, scope (files");
  // Author is not verifier: the read-only agents record ledger verdicts, the
  // implementer never verdicts its own work.
  const body = (name: string) => readFileSync(path.join(agents, `${name}.md`), "utf8");
  for (const name of ["verifier", "reviewer"])
    expect(body(name), name).toContain("workit ledger verdict");
  expect(body("verifier")).toMatch(/never pass `--self`/);
  // The worker orders, not the agent file, carry the implementer's no-self-verdict rule.
  expect(WORKER_ORDERS).toContain("records a verdict on its own work");
  expect(body("implementer")).not.toMatch(/workit ledger verdict/);
  expect(body("implementer")).toContain("workit git --cwd <worktree> branch");
  expect(body("implementer")).toContain("workit fanout worktree create <slice>");
  // Subagents inherit the lead's (author's) WORKIT_SESSION_ID, so verdicts use
  // the session the SubagentStart hook names.
  for (const name of ["verifier", "reviewer"]) {
    expect(body(name), name).toContain("--session <id>");
    expect(body(name), name).not.toContain("--as ");
  }
  expect(body("implementer")).toContain("MODE: resume");
  // Plugin subagents may ignore these keys; the design forbids relying on them.
  for (const name of ["verifier", "reviewer", "implementer"]) {
    const meta = frontmatter(path.join(agents, `${name}.md`));
    for (const key of ["hooks", "mcpServers", "permissionMode"])
      expect(meta[key], `${name}.${key}`).toBeUndefined();
  }
});

test("skills are generated from workit-core, namespaced without the workit- prefix, and never committed", () => {
  const skills = path.join(installedPlugin(), "skills");
  const expected = WORKIT_METHOD_SKILLS.map((name) => name.replace(/^workit-/, "")).toSorted();
  expect(readdirSync(skills).toSorted()).toEqual(expected);
  for (const name of expected) {
    const file = path.join(skills, name, "SKILL.md");
    expect(frontmatter(file).name, name).toBe(name);
    const source = readFileSync(
      path.join(REPO, "packages", "workit-core", "skills", `workit-${name}`, "SKILL.md"),
      "utf8",
    );
    // Only the frontmatter name and the cross-skill references (rendered as
    // Skill tool calls) change; other host mapping lives in the session addendum.
    expect(readFileSync(file, "utf8"), name).toBe(
      renderSkillText(source, "claude-code").replace(`name: workit-${name}`, `name: ${name}`),
    );
  }
  const tracked = spawnSync("git", ["ls-files", "packages/workit-claude-code/skills"], {
    cwd: REPO,
    encoding: "utf8",
  });
  expect(tracked.stdout.trim()).toBe("");
});

test.skipIf(process.platform === "win32")(
  "given the local pin, bin/workit --version resolves the monorepo source; the installed layout resolves dist/",
  () => {
    const trace = (dir: string) =>
      spawnSync(path.join(dir, "bin", "workit"), ["--version"], {
        encoding: "utf8",
        env: { ...process.env, WORKIT_SHIM_TRACE: "1" },
        timeout: 60_000,
      });
    const pinned = trace(PLUGIN_DIR);
    expect(pinned.status, pinned.stderr).toBe(0);
    expect(pinned.stderr).toMatch(/workit-shim: source .*workit-cli[\\/]src[\\/]main\.ts/);
    expect(pinned.stdout.trim()).toBe(CLI_VERSION);
    const installed = trace(installedPlugin());
    expect(installed.status, installed.stderr).toBe(0);
    expect(installed.stderr).toContain(`workit-shim: dist ${installedPlugin()}/dist/workit.js`);
    expect(installed.stdout.trim()).toBe(CLI_VERSION);
  },
  90_000,
);

test("CI pins the support-matrix Claude Code CLI", () => {
  const ci = readFileSync(path.join(REPO, ".github", "workflows", "ci.yml"), "utf8");
  expect(ci).toContain(`CLAUDE_CODE_VERSION: "${SUPPORT_MATRIX.claudeCode.cli}"`);
  expect(ci).toContain("plugin validate --strict packages/workit-claude-code");
  expect(ci).toContain("plugin validate --strict .");
});
