import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { Wizard } from "../../packages/workit-cli/src/steps";
import { renderInk, UNWRAPPED } from "../shared/helpers/ink-tty";
import {
  createInitialDraft,
  reducer,
  type WizardDraft,
} from "../../packages/workit-cli/src/wizard-state";
import {
  applySetupPreview,
  buildSetupPreview,
  type SetupMutation,
  type SetupPreviewInput,
} from "../../packages/workit-cli/src/admin/setup";
import { setWorkspaceEditorValue } from "../../packages/workit-cli/src/logic";
import {
  loadWorkspacesFrom,
  matchWorkspace,
  resolveWorkspaceFrom,
  resolveWorkspaceFromEntries,
  type WorkspaceConfig,
} from "../../packages/workit-core/src/core/workspaces";
import { isolatedEnv } from "../shared/helpers/packages";
import type { ToolkitConfig } from "../../packages/workit-core/src/core/config";
import { emptyDetection, type HostId } from "../../packages/workit-cli/src/admin/detect-hosts";

// React reports a render-loop or act() problem through console.error only; a
// wizard that logs one is broken even when every frame still looks right.
let consoleError: ReturnType<typeof spyOn<Console, "error">>;
beforeEach(() => {
  consoleError = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  const calls = consoleError.mock.calls.map((call) => String(call[0]));
  consoleError.mockRestore();
  expect(calls).toEqual([]);
});

// Task 15 (WZ-12, WZ-16): the workspace draft supports current-project setup and
// add/edit/remove, every accepted pattern shows a match preview produced by the
// SHARED core matcher (workspaces.ts — never duplicated), the workspaces screen
// renders real controls, and the preview emits accurate update-workspaces
// mutations (no rewrite claim when the draft equals disk).

const ENTER = "\r";
const ESC = "\x1b\x1b\x1b";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const SPACE = " ";
const BACKSPACE = "\x7f";

const noop = () => {};
const availableHosts = {
  ...emptyDetection(),
  opencode: { detected: true, configured: false },
};

const seedConfig: ToolkitConfig = {
  locale: "en",
  localeOptions: ["en", "es-CL"],
  branchPolicy: {
    preset: "gitflow",
    allowed: ["feature/*", "bugfix/*", "hotfix/*", "release/*"],
    protected: ["main", "develop"],
  },
  commitPolicy: { preset: "conventional" },
};

const tmp = (prefix: string) => mkdtempSync(path.join(os.tmpdir(), prefix));
const clean = (dir: string) => rmSync(dir, { recursive: true, force: true });

test("draft workspace preview resolver matches disk specificity and preserves ambiguity errors", () => {
  const dir = tmp("wk-ws-resolve-");
  const root = path.join(dir, "work");
  const repo = path.join(root, "app");
  mkdirSync(repo, { recursive: true });
  const entries: WorkspaceConfig[] = [
    { name: "broad", glob: `${root}/**`, vcs: { provider: "github" } },
    { name: "repo", glob: `${repo}/**`, vcs: { provider: "gitlab" } },
  ];
  try {
    writeFileSync(path.join(dir, "workspaces.json"), JSON.stringify({ workspaces: entries }));
    expect(resolveWorkspaceFromEntries(repo, entries)?.name).toBe("repo");
    expect(resolveWorkspaceFrom(repo, dir)?.name).toBe("repo");
    const ambiguous = [
      { name: "first", glob: `${repo}/**` },
      { name: "second", glob: `${repo}/**` },
    ];
    expect(() => resolveWorkspaceFromEntries(repo, ambiguous)).toThrow(/ambiguous workspace/);
    writeFileSync(path.join(dir, "workspaces.json"), JSON.stringify({ workspaces: ambiguous }));
    expect(() => resolveWorkspaceFrom(repo, dir)).toThrow(/ambiguous workspace/);
  } finally {
    clean(dir);
  }
});

function withConfigDir(configDir: string, workspaces?: WorkspaceConfig[]): void {
  process.env.WORKIT_CONFIG = configDir;
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify(seedConfig), "utf8");
  if (workspaces) {
    writeFileSync(
      path.join(configDir, "workspaces.json"),
      JSON.stringify({ workspaces }, null, 2) + "\n",
      "utf8",
    );
  }
}

function draftWith(workspaces: WorkspaceConfig[]): WizardDraft {
  return {
    screen: "workspaces",
    mode: "custom",
    returnToSummary: false,
    values: {
      platforms: [],
      locale: "en",
      branchPreset: "gitflow",
      branchAllowed: "",
      branchProtected: "",
      commitPolicy: { preset: "conventional" },
      baseUrl: "",
      vcsProvider: "gitlab",
      issueTracker: "youtrack",
      basePath: "",
      workspaces,
      applyProject: false,
    },
    errors: {},
    cancelled: false,
    workspaceDraft: null,
    workspaceIndex: null,
  };
}

const entry = (name: string, glob: string): WorkspaceConfig => ({
  name,
  glob,
  vcs: { provider: "gitlab" },
});

const previewValues = (over: Partial<SetupPreviewInput> = {}): SetupPreviewInput => ({
  platforms: [],
  locale: "en",
  branchPreset: "gitflow",
  branchAllowed: "feature/*, bugfix/*",
  branchProtected: "main, develop",
  baseUrl: "",
  vcsProvider: "skip",
  workspaces: [],
  applyProject: false,
  ...over,
});

async function gotoWorkspaces(tty: Awaited<ReturnType<typeof renderInk>>) {
  // start (Choose each step: DOWN+ENTER), platforms SPACE+ENTER, locale ENTER,
  // branchPreset ENTER (gitflow skips the custom screens), issueTracker ENTER
  // (YouTrack default), youtrack ENTER on the empty base URL.
  await tty.keys(DOWN, ENTER, SPACE, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER);
  expect(tty.lastFrame()).toContain("Step 5 — Workspaces");
}

// ---------------------------------------------------------------------------
// Shared matcher (WZ-12): the wizard preview routes through core, not a copy.
// ---------------------------------------------------------------------------

test("matchWorkspace is the shared authoritative matcher", () => {
  expect(matchWorkspace("/work/**", "/work/repo")).toBe(true);
  expect(matchWorkspace("/work/**", "/work/repo/deep")).toBe(true);
  expect(matchWorkspace("/work/**", "/work")).toBe(true);
  expect(matchWorkspace("/work/**", "/home/work/repo")).toBe(false);
  expect(matchWorkspace("**/repo", "/repo")).toBe(true);
  expect(matchWorkspace("/work/*", "/work/a/b")).toBe(false);
});

test("loadWorkspacesFrom parses the on-disk list and ignores non-arrays", () => {
  const dir = tmp("wk-ws-load-");
  try {
    expect(loadWorkspacesFrom(dir)).toEqual([]);
    writeFileSync(path.join(dir, "workspaces.json"), "{ not json", "utf8");
    expect(loadWorkspacesFrom(dir)).toEqual([]);
    writeFileSync(
      path.join(dir, "workspaces.json"),
      JSON.stringify({ workspaces: [entry("work", "/work/**")] }),
      "utf8",
    );
    expect(loadWorkspacesFrom(dir)).toEqual([entry("work", "/work/**")]);
  } finally {
    clean(dir);
  }
});

// ---------------------------------------------------------------------------
// Reducer transitions (pure)
// ---------------------------------------------------------------------------

test("workspaceAdd starts an empty draft; workspaceSave appends the entry", () => {
  let d = reducer(draftWith([]), { type: "workspaceAdd" });
  expect(d.screen).toBe("workspaceName");
  expect(d.workspaceDraft).toEqual({
    name: "",
    glob: "",
    vcs: { provider: "gitlab" },
  });
  d = reducer(d, { type: "workspaceDraftName", value: "work" });
  d = reducer(d, { type: "workspaceDraftGlob", value: "/work/**" });
  d = reducer(d, { type: "workspaceSave" });
  expect(d.screen).toBe("workspaces");
  expect(d.values.workspaces).toEqual([entry("work", "/work/**")]);
});

test("workspaceEdit loads the entry and save replaces it, preserving unrelated fields", () => {
  const original: WorkspaceConfig = {
    ...entry("work", "/work/**"),
    youtrack: { link_issues: true },
  };
  let d = reducer(draftWith([original]), { type: "workspaceEdit", index: 0 });
  expect(d.screen).toBe("workspaceName");
  expect(d.workspaceDraft?.name).toBe("work");
  d = reducer(d, { type: "workspaceDraftGlob", value: "/other/**" });
  d = reducer(d, { type: "workspaceSave" });
  expect(d.values.workspaces).toEqual([{ ...original, glob: "/other/**" }]);
  expect(d.values.workspaces[0].youtrack).toEqual({ link_issues: true });
});

test("workspaceEdit with a provider-less entry preserves the shape", () => {
  let d = reducer(draftWith([{ name: "plain", glob: "/p/**" }]), {
    type: "workspaceEdit",
    index: 0,
  });
  d = reducer(d, { type: "workspaceSave" });
  expect(d.values.workspaces[0].vcs).toBeUndefined();
});

test("advanced workspace reducer preserves unknown fields and round-trips profiles and release tracks", () => {
  const original = {
    name: "repo",
    glob: "/work/repo/**",
    customLegacy: { keep: true },
    vcs: {
      provider: "github" as const,
      account: "team",
      defaultTargetBranch: "main",
      tokenFile: "/secret/token",
    },
  };
  let draft = draftWith([original]);
  draft = reducer(draft, { type: "workspaceAdvancedOpen", index: 0 });
  draft = reducer(draft, { type: "workspaceProfileCreate", name: "release" });
  draft = reducer(draft, {
    type: "workspaceProfileSet",
    name: "release",
    field: "branchPolicy.preset",
    value: "github-flow",
  });
  draft = reducer(draft, {
    type: "workspaceProfileSet",
    name: "release",
    field: "commitPolicy.preset",
    value: "ticket-prefix",
  });
  const profileBeforeDuplicate = draft;
  draft = reducer(draft, { type: "workspaceProfileCreate", name: " release " });
  expect(draft).toBe(profileBeforeDuplicate);
  draft = reducer(draft, { type: "workspaceProfileDefault", name: "release" });
  draft = reducer(draft, { type: "workspaceTrackCreate", name: "production" });
  draft = reducer(draft, {
    type: "workspaceTrackSet",
    name: "production",
    field: "versionSource.kind",
    value: "package-json",
  });
  draft = reducer(draft, {
    type: "workspaceTrackSet",
    name: "production",
    field: "versionSource.path",
    value: "apps/web/package.json",
  });
  draft = reducer(draft, {
    type: "workspaceTrackSet",
    name: "production",
    field: "versionSource.field",
    value: "version",
  });
  draft = reducer(draft, {
    type: "workspaceTrackSet",
    name: "production",
    field: "requiredChecks",
    value: "lint, test",
  });
  const trackBeforeDuplicate = draft;
  draft = reducer(draft, { type: "workspaceTrackCreate", name: "production" });
  expect(draft).toBe(trackBeforeDuplicate);
  draft = reducer(draft, { type: "workspaceSave" });
  const saved = draft.values.workspaces[0];
  expect(saved.customLegacy).toEqual({ keep: true });
  expect(saved.vcs).toEqual({
    provider: "github",
    account: "team",
    defaultTargetBranch: "main",
    tokenFile: "/secret/token",
  });
  expect(saved.defaultProfile).toBe("release");
  expect(saved.profiles?.release).toMatchObject({
    branchPolicy: { preset: "github-flow" },
    commitPolicy: { preset: "ticket-prefix" },
  });
  expect(saved.releaseTracks?.production).toMatchObject({
    versionSource: {
      kind: "package-json",
      path: "apps/web/package.json",
      field: "version",
    },
    requiredChecks: ["lint", "test"],
  });
  const inherited = setWorkspaceEditorValue(
    { ...saved, commitPolicy: { preset: "custom", pattern: "foo" } },
    "commitPolicy.preset",
    "inherit",
  );
  expect(inherited.commitPolicy).toBeUndefined();
});

test("first scoped field edit inherits the selected global preset without copying policy lists", () => {
  let draft = draftWith([entry("repo", "/work/repo/**")]);
  draft = reducer(draft, {
    type: "set",
    field: "branchPreset",
    value: "github-flow",
  });
  draft = reducer(draft, { type: "globalCommitPreset", value: "custom" });
  draft = reducer(draft, { type: "globalCommitPattern", value: "^WKT" });
  draft = reducer(draft, { type: "workspaceAdvancedOpen", index: 0 });
  draft = reducer(draft, {
    type: "workspaceAdvancedSet",
    field: "branchPolicy.allowed",
    value: "feature/*",
  });
  draft = reducer(draft, {
    type: "workspaceAdvancedSet",
    field: "commitPolicy.pattern",
    value: "^WKT-\\d+",
  });
  expect(draft.workspaceDraft?.branchPolicy).toEqual({
    preset: "github-flow",
    allowed: ["feature/*"],
  });
  expect(draft.workspaceDraft?.branchPolicy?.protected).toBeUndefined();
  expect(draft.workspaceDraft?.commitPolicy).toEqual({
    preset: "custom",
    pattern: "^WKT-\\d+",
  });
});

test("workspaceRemove splices the entry out", () => {
  const d = reducer(draftWith([entry("work", "/work/**"), entry("personal", "/p/**")]), {
    type: "workspaceRemove",
    index: 0,
  });
  expect(d.values.workspaces).toEqual([entry("personal", "/p/**")]);
  // an out-of-range index is a no-op
  expect(
    reducer(draftWith([entry("work", "/work/**")]), {
      type: "workspaceRemove",
      index: 5,
    }),
  ).toEqual(draftWith([entry("work", "/work/**")]));
});

test("workspaceAddCurrent derives name + pattern from the current project path", () => {
  const d = reducer(draftWith([]), {
    type: "workspaceAddCurrent",
    path: "/home/u/proj",
  });
  expect(d.screen).toBe("workspaces");
  expect(d.values.workspaces).toEqual([
    { name: "proj", glob: "/home/u/proj/**", vcs: { provider: "gitlab" } },
  ]);
});

test("workspaceAddCurrent provider follows the wizard VCS selection", () => {
  const github = reducer(
    {
      ...draftWith([]),
      values: { ...draftWith([]).values, vcsProvider: "github" },
    },
    { type: "workspaceAddCurrent", path: "/home/u/proj" },
  );
  expect(github.values.workspaces[0].vcs?.provider).toBe("github");
  const skip = reducer(
    {
      ...draftWith([]),
      values: { ...draftWith([]).values, vcsProvider: "skip" },
    },
    { type: "workspaceAddCurrent", path: "/home/u/proj" },
  );
  // Skipped selection omits the section: no silent provider assumption.
  expect(skip.values.workspaces[0].vcs).toBeUndefined();
});

test("empty workspace name and glob block next with per-field errors", () => {
  let d = reducer(draftWith([]), { type: "workspaceAdd" });
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("workspaceName");
  expect(d.errors.workspaceName).toContain("name is required");
  d = reducer(d, { type: "workspaceDraftName", value: "work" });
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("workspaceGlob");
  expect(d.errors.workspaceGlob).toBeUndefined();
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("workspaceGlob");
  expect(d.errors.workspaceGlob).toContain("pattern is required");
  d = reducer(d, { type: "workspaceDraftGlob", value: "/work/**" });
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("workspaceProvider");
});

test("workspaceSave without a valid draft is a no-op", () => {
  const base = draftWith([]);
  expect(reducer(base, { type: "workspaceSave" })).toBe(base);
  const empty = reducer(base, { type: "workspaceAdd" });
  expect(reducer(empty, { type: "workspaceSave" }).screen).toBe("workspaceName");
});

test("back walks the workspace flow to the menu and discards the in-progress entry", () => {
  let d = reducer(draftWith([]), { type: "workspaceAdd" });
  expect(reducer(d, { type: "back" }).screen).toBe("workspaces");
  d = reducer(draftWith([]), { type: "workspaceAdd" });
  d = reducer(d, { type: "workspaceDraftName", value: "work" });
  d = reducer(d, { type: "next" }); // name -> glob
  d = reducer(d, { type: "back" });
  expect(d.screen).toBe("workspaceName");
  d = reducer(d, { type: "back" });
  expect(d.screen).toBe("workspaces");
  d = reducer(draftWith([]), { type: "workspaceAdd" });
  d = reducer(d, { type: "workspaceDraftName", value: "work" });
  d = reducer(d, { type: "next" });
  d = reducer(d, { type: "workspaceDraftGlob", value: "/work/**" });
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("workspaceProvider");
  expect(reducer(d, { type: "back" }).screen).toBe("workspaceGlob");
});

// ---------------------------------------------------------------------------
// Preview parity: the draft is authoritative but must not claim a rewrite
// when it is identical to disk (Task 13 advisory).
// ---------------------------------------------------------------------------

test("buildSetupPreview: draft identical to disk emits no update-workspaces mutation", () => {
  const dir = tmp("wk-ws-parity-same-");
  try {
    writeFileSync(
      path.join(dir, "workspaces.json"),
      JSON.stringify({ workspaces: [entry("work", "/work/**")] }, null, 2) + "\n",
      "utf8",
    );
    const preview = buildSetupPreview(previewValues({ workspaces: [entry("work", "/work/**")] }), {
      dir,
      env: {},
    });
    expect(preview.ok).toBe(true);
    expect(preview.mutations.some((m) => m.type === "update-workspaces")).toBe(false);
  } finally {
    clean(dir);
  }
});

test("buildSetupPreview: a changed draft emits update-workspaces with the new entries", () => {
  const dir = tmp("wk-ws-parity-diff-");
  try {
    writeFileSync(
      path.join(dir, "workspaces.json"),
      JSON.stringify({ workspaces: [entry("work", "/work/**")] }, null, 2) + "\n",
      "utf8",
    );
    const preview = buildSetupPreview(previewValues({ workspaces: [entry("work", "/other/**")] }), {
      dir,
      env: {},
    });
    const ws = preview.mutations.find((m) => m.type === "update-workspaces") as Extract<
      SetupMutation,
      { type: "update-workspaces" }
    >;
    expect(ws).toBeDefined();
    expect(ws.entries).toEqual([entry("work", "/other/**")]);
  } finally {
    clean(dir);
  }
});

test("buildSetupPreview: removing every workspace writes an empty list", () => {
  const dir = tmp("wk-ws-parity-removeall-");
  try {
    writeFileSync(
      path.join(dir, "workspaces.json"),
      JSON.stringify({ workspaces: [entry("work", "/work/**")] }, null, 2) + "\n",
      "utf8",
    );
    const preview = buildSetupPreview(previewValues({ workspaces: [] }), {
      dir,
      env: {},
    });
    const ws = preview.mutations.find((m) => m.type === "update-workspaces") as Extract<
      SetupMutation,
      { type: "update-workspaces" }
    >;
    expect(ws).toBeDefined();
    expect(ws.entries).toEqual([]);
  } finally {
    clean(dir);
  }
});

// ---------------------------------------------------------------------------
// Apply: workspaces write + credential preservation in one reviewed apply.
// ---------------------------------------------------------------------------

test("apply writes workspaces and preserves existing tokens (WZ-12/CA-13)", () => {
  const home = tmp("wk-ws-apply-home-");
  const dir = tmp("wk-ws-apply-cfg-");
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  try {
    const tokenPath = path.join(dir, "youtrack.token");
    writeFileSync(tokenPath, "perm_supersecret\n", { mode: 0o600 });
    const preview = buildSetupPreview(
      previewValues({
        platforms: ["opencode"],
        baseUrl: "https://yt.example.com",
        workspaces: [entry("work", "/work/**")],
      }),
      { dir, cwd: dir, env: {}, home },
    );
    expect(preview.ok).toBe(true);
    expect(preview.preserved).toContain(tokenPath);
    const result = applySetupPreview(preview, {
      home,
      configDir: dir,
      dev: repoRoot,
      cwd: dir,
      env: isolatedEnv(home, { WORKIT_CONFIG: dir }),
    });
    expect(result.ok, JSON.stringify(result.entries)).toBe(true);
    const ws = JSON.parse(readFileSync(path.join(dir, "workspaces.json"), "utf8"));
    expect(ws.workspaces).toEqual([entry("work", "/work/**")]);
    expect(readFileSync(tokenPath, "utf8")).toBe("perm_supersecret\n");
    expect(result.entries.some((e) => e.file === tokenPath && e.status === "Skipped")).toBe(true);
    expect(result.entries.some((e) => e.platform === "opencode" && e.status === "Installed")).toBe(
      true,
    );
    expect(result.doctor.length).toBe(1);
    expect(result.doctor[0].exitCode).toBe(0);
  } finally {
    clean(home);
    clean(dir);
  }
});

test("workspace preview preserves unrelated fields and rejects a changed revision before writes", () => {
  const dir = tmp("wk-ws-revision-");
  const home = tmp("wk-ws-revision-home-");
  try {
    const file = path.join(dir, "workspaces.json");
    const original = {
      futureConfig: { retain: true },
      workspaces: [entry("work", "/work/**")],
    };
    writeFileSync(file, JSON.stringify(original, null, 2) + "\n", "utf8");
    const preview = buildSetupPreview(previewValues({ workspaces: [entry("work", "/other/**")] }), {
      dir,
      env: {},
      home,
    });
    expect(preview.ok).toBe(true);

    const concurrent = JSON.parse(readFileSync(file, "utf8"));
    concurrent.futureConfig = { retain: "concurrent edit" };
    writeFileSync(file, JSON.stringify(concurrent, null, 2) + "\n", "utf8");

    const result = applySetupPreview(preview, {
      configDir: dir,
      home,
      env: {},
    });
    expect(result.ok).toBe(false);
    expect(result.entries[0]?.detail).toContain("changed after preview");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      futureConfig: { retain: "concurrent edit" },
      workspaces: [entry("work", "/work/**")],
    });
    expect(existsSync(path.join(dir, "config.json"))).toBe(false);
  } finally {
    clean(dir);
    clean(home);
  }
});

// ---------------------------------------------------------------------------
// Deterministic TTY: workspaces menu, add/edit/remove, current project, and
// the shared-matcher preview.
// ---------------------------------------------------------------------------

test("workspaces menu renders real controls, not a placeholder", async () => {
  const configDir = tmp("wk-ws-menu-cfg-");
  const project = tmp("wk-ws-menu-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root to the project so traversals skip the new
  // base-path prompt and previews derive from the env (Task 6 mechanical update).
  process.env.WORKIT_WORKSPACE_ROOT = project;
  try {
    withConfigDir(configDir);
    const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />);
    await gotoWorkspaces(tty);
    const frame = tty.lastFrame();
    expect(frame).toContain("Add workspace");
    expect(frame).toContain("Use current project");
    expect(frame).toContain("Done");
    expect(tty.inputListenerCount()).toBe(3);
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

test("advanced workspace menu exposes typed profile and release-track controls", async () => {
  const dir = tmp("wk-ws-advanced-cfg-");
  const projectRoot = tmp("wk-ws-advanced-proj-");
  const previous = process.cwd();
  process.chdir(projectRoot);
  process.env.WORKIT_WORKSPACE_ROOT = projectRoot;
  try {
    withConfigDir(dir, [entry("work", `${projectRoot}/**`)]);
    const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />);
    await gotoWorkspaces(tty);
    // Advanced workspace entries follow the stable Done position.
    await tty.keys(DOWN, DOWN, ENTER);
    expect(tty.lastFrame()).toContain("Advanced workspace settings");
    expect(tty.lastFrame()).toContain("Manage profiles");
    expect(tty.lastFrame()).toContain("Manage release tracks");
    // The changelog and docs steps are offered, both off by default.
    expect(tty.lastFrame()).toContain("Changelog step before a PR: off");
    expect(tty.lastFrame()).toContain("Docs refresh before a PR: off");
    expect(tty.lastFrame()).toContain("PR description template: auto");
    expect(tty.lastFrame()).toContain("Release notes on workit release finish: auto");
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(dir);
    clean(projectRoot);
  }
});

test("host picker disables absent hosts and supports all, clear, and manual selection", async () => {
  const dir = tmp("wk-host-picker-cfg-");
  const detection: Record<HostId, { detected: boolean; configured: boolean }> = {
    ...emptyDetection(),
    "claude-code": { detected: true, configured: false },
  };
  try {
    withConfigDir(dir, []);
    const tty = await renderInk(<Wizard onExit={noop} detection={detection} />);
    await tty.keys(DOWN, ENTER); // Choose each step -> platforms
    expect(tty.lastFrame()).toContain("OpenCode · unavailable");
    expect(tty.lastFrame()).toContain("Codex · unavailable");
    expect(tty.lastFrame()).toContain("[✓] Claude Code · detected");
    // Select all available, then clear all. OpenCode and Codex are highlighted
    // next but Space cannot select an unavailable host; Claude Code can be chosen.
    await tty.keys(SPACE);
    await tty.keys(DOWN, SPACE);
    expect(tty.lastFrame()).toContain("[ ] Claude Code · detected");
    await tty.keys(DOWN, SPACE);
    await tty.keys(DOWN, SPACE);
    expect(tty.lastFrame()).not.toContain("[✓] OpenCode");
    expect(tty.lastFrame()).not.toContain("[✓] Codex");
    await tty.keys(DOWN, SPACE);
    expect(tty.lastFrame()).toContain("[✓] Claude Code · detected");
    await tty.keys(ENTER);
    expect(tty.lastFrame()).toContain("Step 2 — Global config · Locale");
    tty.unmount();
  } finally {
    delete process.env.WORKIT_CONFIG;
    clean(dir);
  }
});

test("advanced global commit policy is reachable with named preset and pattern controls", async () => {
  const dir = tmp("wk-global-commit-cfg-");
  const projectRoot = tmp("wk-global-commit-proj-");
  const previous = process.cwd();
  process.chdir(projectRoot);
  process.env.WORKIT_WORKSPACE_ROOT = projectRoot;
  try {
    withConfigDir(dir, []);
    const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />);
    await gotoWorkspaces(tty);
    await tty.keys(DOWN, ENTER);
    expect(tty.lastFrame()).toContain("Advanced global commit policy");
    expect(tty.lastFrame()).toContain("Conventional commits");
    await tty.keys(DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, ENTER);
    expect(tty.lastFrame()).toContain("Custom pattern");
    expect(tty.lastFrame()).toContain("Regular expression matched against the commit subject line");
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(dir);
    clean(projectRoot);
  }
});

test("add flow: name → glob preview → provider → menu shows the entry with a verdict", async () => {
  const configDir = tmp("wk-ws-add-cfg-");
  const project = tmp("wk-ws-add-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root to the project so traversals skip the new
  // base-path prompt and previews derive from the env (Task 6 mechanical update).
  process.env.WORKIT_WORKSPACE_ROOT = project;
  try {
    withConfigDir(configDir);
    const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />);
    await gotoWorkspaces(tty);
    // menu highlights Done (last); UP UP -> Add workspace
    await tty.keys(UP, UP, ENTER);
    expect(tty.lastFrame()).toContain("Workspaces · Name");
    expect(tty.lastFrame()).toContain("e.g. work"); // CA-09 placeholder wiring
    await tty.keys("work", ENTER);
    // glob screen: live shared-matcher preview shows matches AND non-matches
    // (typed in two chunks — a single-burst write drops the intermediate frame
    // under Ink's renderer; real terminals deliver per keystroke)
    expect(tty.lastFrame()).toContain("e.g. /work/**"); // CA-09 placeholder wiring
    await tty.keys(`${project}/child`);
    await tty.keys(`-repo/**`);
    const globFrame = tty.lastFrame();
    expect(globFrame).toContain("Match preview (shared matcher):");
    expect(globFrame).toContain("✓ matches");
    expect(globFrame).toContain("✗ no match");
    await tty.keys(ENTER); // -> provider
    expect(tty.lastFrame()).toContain("Workspaces · Provider");
    await tty.keys(ENTER); // provider gitlab -> save -> menu
    const menu = tty.lastFrame();
    expect(menu).toContain("work");
    expect(menu).toContain(`${project}/child-repo/**`);
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

test("a matching current-project pattern renders a ✓ verdict in the menu", async () => {
  const configDir = tmp("wk-ws-verdict-cfg-");
  const project = tmp("wk-ws-verdict-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root to the project so traversals skip the new
  // base-path prompt and previews derive from the env (Task 6 mechanical update).
  process.env.WORKIT_WORKSPACE_ROOT = project;
  try {
    withConfigDir(configDir, [entry("work", `${project}/**`)]);
    const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />);
    await gotoWorkspaces(tty);
    const menu = tty.lastFrame();
    expect(menu).toContain("✓ matches work");
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

test("edit flow: change the pattern, the verdict flips and the save persists it", async () => {
  const configDir = tmp("wk-ws-edit-cfg-");
  const project = tmp("wk-ws-edit-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root to the project so traversals skip the new
  // base-path prompt and previews derive from the env (Task 6 mechanical update).
  process.env.WORKIT_WORKSPACE_ROOT = project;
  try {
    withConfigDir(configDir, [entry("work", "/work/**")]);
    const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />);
    await gotoWorkspaces(tty);
    expect(tty.lastFrame()).toContain("✗ no match work");
    // menu options: Edit(0) Remove(1) Add(2) Use current(3) Done(4); UP x4 -> Edit
    await tty.keys(UP, UP, UP, UP, ENTER);
    expect(tty.lastFrame()).toContain("Edit workspace name (work):");
    await tty.keys(ENTER); // keep name
    expect(tty.lastFrame()).toContain("Workspaces · Pattern");
    for (let i = 0; i < "/work/**".length; i++) await tty.key(BACKSPACE);
    await tty.keys(`${project}/**`, ENTER);
    await tty.keys(ENTER); // provider gitlab -> save
    const menu = tty.lastFrame();
    expect(menu).toContain("✓ matches work");
    expect(menu).toContain(`${project}/**`);
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

test("remove flow: the entry disappears from the menu", async () => {
  const configDir = tmp("wk-ws-remove-cfg-");
  const project = tmp("wk-ws-remove-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root to the project so traversals skip the new
  // base-path prompt and previews derive from the env (Task 6 mechanical update).
  process.env.WORKIT_WORKSPACE_ROOT = project;
  try {
    withConfigDir(configDir, [entry("work", "/work/**")]);
    const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />);
    await gotoWorkspaces(tty);
    // UP x3 -> Remove work
    await tty.keys(UP, UP, UP, ENTER);
    const menu = tty.lastFrame();
    expect(menu).toContain("No workspaces configured yet.");
    expect(menu).not.toContain("Remove work");
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

test("current-project setup adds the cwd pattern in one step", async () => {
  const configDir = tmp("wk-ws-current-cfg-");
  const project = tmp("wk-ws-current-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root to the project so traversals skip the new
  // base-path prompt and previews derive from the env (Task 6 mechanical update).
  process.env.WORKIT_WORKSPACE_ROOT = project;
  try {
    withConfigDir(configDir);
    const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />);
    await gotoWorkspaces(tty);
    // UP once -> Use current project
    await tty.keys(UP, ENTER);
    const menu = tty.lastFrame();
    const name = project.slice(project.lastIndexOf("/") + 1);
    expect(menu).toContain(`${name}`);
    expect(menu).toContain(`${project}/**`);
    expect(menu).toContain("✓ matches");
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

test("workspace name/glob validation blocks advancing with inline errors", async () => {
  const configDir = tmp("wk-ws-validate-cfg-");
  const project = tmp("wk-ws-validate-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root to the project so traversals skip the new
  // base-path prompt and previews derive from the env (Task 6 mechanical update).
  process.env.WORKIT_WORKSPACE_ROOT = project;
  try {
    withConfigDir(configDir);
    const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />);
    await gotoWorkspaces(tty);
    await tty.keys(UP, UP, ENTER); // Add workspace
    await tty.keys(ENTER); // empty name
    expect(tty.lastFrame()).toContain("workspace name is required");
    await tty.keys("work", ENTER);
    await tty.keys(ENTER); // empty glob
    expect(tty.lastFrame()).toContain("workspace pattern is required");
    await tty.keys(`${project}/**`, ENTER);
    expect(tty.lastFrame()).toContain("Workspaces · Provider");
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

test("back and cancel inside the workspace flow preserve state and write nothing", async () => {
  const configDir = tmp("wk-ws-nav-cfg-");
  const project = tmp("wk-ws-nav-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root to the project so traversals skip the new
  // base-path prompt and previews derive from the env (Task 6 mechanical update).
  process.env.WORKIT_WORKSPACE_ROOT = project;
  try {
    withConfigDir(configDir);
    const exitCalls: boolean[] = [];
    const tty = await renderInk(
      <Wizard onExit={(ok) => exitCalls.push(ok)} detection={availableHosts} />,
    );
    await gotoWorkspaces(tty);
    await tty.keys(UP, UP, ENTER); // Add workspace
    await tty.keys("work", ENTER);
    await tty.keys(`${project}/child-repo/**`, ENTER); // -> provider
    // provider is a select screen: 'b' walks back; Esc on a text screen backs up
    await tty.keys("b");
    expect(tty.lastFrame()).toContain("Workspaces · Pattern");
    // A single Escape at key() boundary lets Ink finish disambiguating it
    // before the text screen returns to the parent selector.
    await tty.key("\x1b");
    expect(tty.lastFrame()).toContain("Workspaces · Name");
    expect(tty.lastFrame()).toContain("work");
    // Esc alone can only back out of the name editor while the draft lives;
    // discarding the draft is asserted by the exit-path checks below instead
    // of racing the harness ESC timer here. The frame may still show the
    // editor mid-transition, so only assert we have not exited.
    await tty.keys(ESC);
    // Esc on a select screen cancels the whole wizard with no writes
    await tty.keys(ESC);
    expect(exitCalls).toEqual([false]);
    expect(existsSync(path.join(configDir, "workspaces.json"))).toBe(false);
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

test("summary shows the update-workspaces mutation after an add", async () => {
  const configDir = tmp("wk-ws-summary-cfg-");
  const project = tmp("wk-ws-summary-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root to the project so traversals skip the new
  // base-path prompt and previews derive from the env (Task 6 mechanical update).
  process.env.WORKIT_WORKSPACE_ROOT = project;
  try {
    withConfigDir(configDir);
    const exitCalls: boolean[] = [];
    const tty = await renderInk(
      <Wizard onExit={(ok) => exitCalls.push(ok)} detection={availableHosts} />,
      { columns: UNWRAPPED },
    );
    await gotoWorkspaces(tty);
    await tty.keys(UP, UP, ENTER); // Add workspace
    await tty.keys("work", ENTER);
    await tty.keys(`${project}/child-repo/**`, ENTER);
    await tty.keys(ENTER); // provider -> save -> menu (Done highlighted)
    await tty.keys(ENTER); // Done -> project
    await tty.keys("y"); // project -> summary
    const frame = tty.lastFrame();
    expect(frame).toContain("Will apply");
    expect(frame).toContain("workspaces.json");
    expect(frame).toContain("1 workspace");
    // AR-09: the host registration itself is a previewed, reviewed mutation
    expect(frame).toContain("register opencode");
    await tty.keys("y"); // apply
    expect(exitCalls).toEqual([true]);
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

test("untouched workspaces produce no update-workspaces mutation in the summary", async () => {
  const configDir = tmp("wk-ws-summary-skip-cfg-");
  const project = tmp("wk-ws-summary-skip-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root to the project so traversals skip the new
  // base-path prompt and previews derive from the env (Task 6 mechanical update).
  process.env.WORKIT_WORKSPACE_ROOT = project;
  try {
    withConfigDir(configDir, [entry("work", "/work/**")]);
    const exitCalls: boolean[] = [];
    const tty = await renderInk(
      <Wizard onExit={(ok) => exitCalls.push(ok)} detection={availableHosts} />,
    );
    await gotoWorkspaces(tty);
    await tty.keys(ENTER); // Done (default highlight) -> project
    await tty.keys("y"); // project -> summary
    const frame = tty.lastFrame();
    expect(frame).toContain("Will apply");
    expect(frame).not.toContain("workspaces.json");
    await tty.keys("y"); // apply
    expect(exitCalls).toEqual([true]);
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

test("createInitialDraft seeds workspaces from the configured dir", () => {
  const dir = tmp("wk-ws-seed-cfg-");
  try {
    withConfigDir(dir, [entry("work", "/work/**")]);
    const draft = createInitialDraft(seedConfig);
    expect(draft.values.workspaces).toEqual([entry("work", "/work/**")]);
    expect(draft.workspaceDraft).toBeNull();
    expect(draft.workspaceIndex).toBeNull();
  } finally {
    delete process.env.WORKIT_CONFIG;
    clean(dir);
  }
});

// ---------------------------------------------------------------------------
// Issue tracker selection (Task 5): None never reaches the base-url screen and
// the summary shows "—" with zero youtrack mutations; GitHub Issues links new
// workspaces through WorkspaceConfig.issues.
// ---------------------------------------------------------------------------

test("choosing None skips the baseUrl screen: summary shows — and applies no youtrack writes", async () => {
  const configDir = tmp("wk-tracker-none-cfg-");
  const project = tmp("wk-tracker-none-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root to the project so traversals skip the new
  // base-path prompt and previews derive from the env (Task 6 mechanical update).
  process.env.WORKIT_WORKSPACE_ROOT = project;
  try {
    withConfigDir(configDir);
    const exitCalls: boolean[] = [];
    const tty = await renderInk(
      <Wizard onExit={(ok) => exitCalls.push(ok)} detection={availableHosts} />,
    );
    await tty.keys(DOWN, ENTER, SPACE, ENTER, ENTER, ENTER); // -> issueTracker
    await tty.keys(DOWN, DOWN, DOWN, ENTER); // None -> vcs (youtrack skipped)
    await tty.keys(ENTER); // gitlab -> workspaces
    await tty.keys(ENTER); // Done -> project
    await tty.keys("y"); // -> summary
    const frame = tty.lastFrame();
    expect(frame).toContain("Will apply");
    expect(frame).toContain("YouTrack base URL:");
    // Full-line semantics (the harness strips newlines): the em-dash must sit
    // at line end, directly followed by the next summary line's label.
    expect(frame).toContain("YouTrack base URL: —VCS provider:");
    expect(frame).not.toContain("(skip)");
    expect(frame).not.toContain("youtrack.json");
    expect(frame).not.toContain("youtrack.token");
    await tty.keys("y"); // apply
    expect(exitCalls).toEqual([true]);
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

test("choosing GitHub Issues defaults new workspaces to github with issues linked", async () => {
  const configDir = tmp("wk-tracker-gh-cfg-");
  const project = tmp("wk-tracker-gh-proj-");
  const previous = process.cwd();
  process.chdir(project);
  // Pin the D-06 resolution root so traversals skip the base-path prompt.
  process.env.WORKIT_WORKSPACE_ROOT = project;
  let captured: WizardDraft["values"] | undefined;
  try {
    withConfigDir(configDir);
    const exitCalls: boolean[] = [];
    const tty = await renderInk(
      <Wizard
        detection={availableHosts}
        onExit={(ok, values) => {
          exitCalls.push(ok);
          if (ok && values) captured = values;
        }}
      />,
    );
    await tty.keys(DOWN, ENTER, SPACE, ENTER, ENTER, ENTER); // -> issueTracker
    await tty.keys(DOWN, ENTER); // GitHub Issues -> vcs
    await tty.keys(DOWN, ENTER); // github provider -> workspaces
    await tty.keys(UP, ENTER); // Use current project -> entry added
    const menu = tty.lastFrame();
    expect(menu).toContain("✓ matches");
    expect(menu).toContain("github");
    await tty.keys(ENTER); // Done -> project
    await tty.keys("y"); // -> summary
    expect(tty.lastFrame()).toContain("YouTrack base URL:");
    expect(tty.lastFrame()).not.toContain("(skip)");
    await tty.keys("y"); // apply
    expect(exitCalls).toEqual([true]);
    expect(captured?.issueTracker).toBe("github");
    expect(captured?.baseUrl).toBe("");
    expect(captured?.workspaces[0].vcs?.provider).toBe("github");
    expect(captured?.workspaces[0].issues).toEqual({
      provider: "github",
      link_on_pr: true,
    });
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
  }
});

// ---------------------------------------------------------------------------
// Base-path resolution (Task 6, D-06/CA-06/CA-07): without env the wizard
// prompts for the workspace root; with env every derived path comes from it;
// Step 6 prints the exact hygiene target Apply will touch.
// ---------------------------------------------------------------------------

test(
  "without env the wizard prompts for the workspace root and blocks invalid input",
  async () => {
    const configDir = tmp("wk-ws-root-cfg-");
    const project = realpathSync(tmp("wk-ws-root-proj-"));
    const previous = process.cwd();
    const prevRoot = process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_WORKSPACE_ROOT;
    process.chdir(project);
    try {
      withConfigDir(configDir);
      const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />, {
        columns: UNWRAPPED,
      });
      // start Choose each step (DOWN+ENTER), platforms SPACE+ENTER, then ENTERs to vcs
      await tty.keys(DOWN, ENTER, SPACE, ENTER, ENTER, ENTER, ENTER, ENTER); // -> vcs
      await tty.keys(ENTER); // vcs -> base-path prompt (env unset)
      expect(tty.lastFrame()).toContain("Workspace root");
      // Inferred default is pre-filled with the current project directory.
      expect(tty.lastFrame()).toContain(project);
      for (let i = 0; i < project.length; i++) await tty.key(BACKSPACE);
      await tty.keys(ENTER); // empty submit refuses to advance
      expect(tty.lastFrame()).toContain("required");
      await tty.keys("relative/path", ENTER);
      expect(tty.lastFrame()).toContain("existing absolute directory");
      for (let i = 0; i < "relative/path".length; i++) await tty.key(BACKSPACE);
      const missing = path.join(project, "missing-dir");
      await tty.keys(missing, ENTER);
      expect(tty.lastFrame()).toContain("existing absolute directory");
      for (let i = 0; i < missing.length; i++) await tty.key(BACKSPACE);
      await tty.keys(`${project}`, ENTER);
      const menu = tty.lastFrame();
      expect(menu).toContain("Use current project");
      expect(menu).toContain(`${project}`);
      tty.unmount();
    } finally {
      process.chdir(previous);
      if (prevRoot === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
      else process.env.WORKIT_WORKSPACE_ROOT = prevRoot;
      delete process.env.WORKIT_CONFIG;
      clean(configDir);
      clean(project);
    }
  },
  { timeout: 15_000 },
);

test("with WORKIT_WORKSPACE_ROOT set, current-project and previews derive from it, not cwd", async () => {
  const configDir = tmp("wk-ws-envroot-cfg-");
  const project = tmp("wk-ws-envroot-proj-");
  const root = tmp("wk-ws-envroot-dir-");
  const previous = process.cwd();
  process.chdir(project);
  process.env.WORKIT_WORKSPACE_ROOT = root;
  try {
    withConfigDir(configDir);
    const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />, {
      columns: UNWRAPPED,
    });
    await gotoWorkspaces(tty);
    const menu = tty.lastFrame();
    expect(menu).toContain(`Use current project (${root})`);
    expect(menu).not.toContain(`Use current project (${project})`);
    await tty.keys(UP, ENTER); // use current project -> entry derives from env
    const added = tty.lastFrame();
    expect(added).toContain(root.slice(root.lastIndexOf("/") + 1));
    expect(added).toContain(`${root}/**`);
    expect(added).toContain("✓ matches");
    tty.unmount();
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
    clean(root);
  }
});

// #265: the target is the git toplevel of the base path, so a base path inside
// a repository (here a subdirectory) scaffolds at the repository root.
test("Step 6 prints the git toplevel of the resolved basePath as the exact hygiene target", async () => {
  const configDir = tmp("wk-ws-step6-cfg-");
  const project = tmp("wk-ws-step6-proj-");
  const repo = realpathSync(tmp("wk-ws-step6-repo-"));
  expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
  const root = path.join(repo, "sub");
  mkdirSync(root);
  const previous = process.cwd();
  process.chdir(project);
  process.env.WORKIT_WORKSPACE_ROOT = root;
  try {
    withConfigDir(configDir, [entry("work", `${root}/**`)]);
    const tty = await renderInk(<Wizard onExit={noop} detection={availableHosts} />, {
      columns: UNWRAPPED,
    });
    await gotoWorkspaces(tty);
    await tty.keys(ENTER); // Done -> project
    const proj = tty.lastFrame();
    expect(proj).toContain(`Apply gitignore + hygiene in ${repo}?`);
    expect(proj).not.toContain(project);
    await tty.keys("y"); // -> summary
    // CA-07: the planned gitignore mutation resolves against the displayed dir
    expect(tty.lastFrame()).toContain(`append ${path.join(repo, ".gitignore")}`);
    tty.unmount(); // never apply
  } finally {
    process.chdir(previous);
    delete process.env.WORKIT_WORKSPACE_ROOT;
    delete process.env.WORKIT_CONFIG;
    clean(configDir);
    clean(project);
    clean(repo);
  }
});

test("Given the workspace editor, When changelog and docs steps are set, Then the draft stores them and off removes the key", () => {
  const draft: WizardDraft = {
    ...createInitialDraft(seedConfig),
    workspaceDraft: { name: "work", glob: "/w/**" },
  };
  const on = reducer(
    reducer(draft, { type: "workspaceStepSet", key: "changelog", value: "create" }),
    { type: "workspaceStepSet", key: "docs", value: "when-user-facing" },
  );
  expect(on.workspaceDraft).toEqual({
    name: "work",
    glob: "/w/**",
    changelog: "create",
    docs: "when-user-facing",
  });
  const invalid = reducer(on, { type: "workspaceStepSet", key: "changelog", value: "always" });
  expect(invalid.workspaceDraft?.changelog).toBe("create");
  const off = reducer(on, { type: "workspaceStepSet", key: "changelog", value: "off" });
  expect(off.workspaceDraft).toEqual({ name: "work", glob: "/w/**", docs: "when-user-facing" });
});

test("Given the workspace editor, When the PR template is set, Then the draft stores repo or workit and auto removes the key", () => {
  const draft: WizardDraft = {
    ...createInitialDraft(seedConfig),
    workspaceDraft: { name: "work", glob: "/w/**" },
  };
  const workit = reducer(draft, { type: "workspaceStepSet", key: "prTemplate", value: "workit" });
  expect(workit.workspaceDraft).toEqual({ name: "work", glob: "/w/**", prTemplate: "workit" });
  const repo = reducer(workit, { type: "workspaceStepSet", key: "prTemplate", value: "repo" });
  expect(repo.workspaceDraft?.prTemplate).toBe("repo");
  const invalid = reducer(repo, { type: "workspaceStepSet", key: "prTemplate", value: "off" });
  expect(invalid.workspaceDraft?.prTemplate).toBe("repo");
  const auto = reducer(repo, { type: "workspaceStepSet", key: "prTemplate", value: "auto" });
  expect(auto.workspaceDraft).toEqual({ name: "work", glob: "/w/**" });
});

test("Given the workspace editor, When release notes are set, Then the draft stores off or review and auto removes the key", () => {
  const draft: WizardDraft = {
    ...createInitialDraft(seedConfig),
    workspaceDraft: { name: "work", glob: "/w/**" },
  };
  const review = reducer(draft, { type: "workspaceStepSet", key: "releaseNotes", value: "review" });
  expect(review.workspaceDraft).toEqual({ name: "work", glob: "/w/**", releaseNotes: "review" });
  const off = reducer(review, { type: "workspaceStepSet", key: "releaseNotes", value: "off" });
  expect(off.workspaceDraft?.releaseNotes).toBe("off");
  const invalid = reducer(off, { type: "workspaceStepSet", key: "releaseNotes", value: "always" });
  expect(invalid.workspaceDraft?.releaseNotes).toBe("off");
  const auto = reducer(off, { type: "workspaceStepSet", key: "releaseNotes", value: "auto" });
  expect(auto.workspaceDraft).toEqual({ name: "work", glob: "/w/**" });
});
