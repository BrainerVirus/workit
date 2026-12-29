import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  LOCALE_RE,
  mergePreset,
  readConfigFromDir,
  type ToolkitConfig,
} from "@/packages/workit-core/src/core/config";
import { readSetupState } from "@/packages/workit-cli/src/admin/setup-state";
import { applySetupPreview } from "@/packages/workit-cli/src/admin/setup";
import { planHygieneFiles, ensureHygieneFiles } from "@/packages/workit-core/src/core/hygiene";
import {
  buildSetupPreview,
  collectConfigValues,
  type SetupMutation,
  type SetupPreviewInput,
} from "@/packages/workit-cli/src/logic";
import {
  createInitialDraft,
  inferWorkspaceRoot,
  reducer,
  resolveBasePath,
} from "@/packages/workit-cli/src/wizard-state";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";
import { LOCALE_LANGUAGE_MAP, filterOptions } from "@/packages/workit-cli/src/search-select";
import {
  BRANCH_PRESET_DESCRIPTIONS,
  SCREEN_PLACEHOLDERS,
  externalHostGuidance,
  platformOptions,
} from "@/packages/workit-cli/src/steps";
import {
  emptyDetection,
  preselectedPlatforms,
  type HostDetection,
  type HostId,
} from "@/packages/workit-cli/src/admin/detect-hosts";
import { REPO_ROOT } from "@/test/shared/helpers/packages";
import { cleanupLiveInkInstances } from "@/test/shared/helpers/ink-clean-probe";
import { checkSeal } from "@/packages/workit-core/src/core/grant-seal";
import { sealConfig, useConfigHome } from "../shared/grant-home";

// WZ-04-WZ-06, WZ-08, RL-02 wizard scope; CA-12, CA-14, CA-22, CA-23.
// readSetupState / mergePreset / buildSetupPreview must be pure readers: preview
// is authoritative, integrations are neutral/optional, malformed state blocks
// Apply, and nothing touches the filesystem before Apply.

const tempDir = (): string => mkdtempSync(path.join(os.tmpdir(), "workit-wizcfg-"));

function clean(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

const config = (over: Partial<ToolkitConfig["branchPolicy"]> = {}): ToolkitConfig => ({
  locale: "en",
  localeOptions: ["en", "es-CL"],
  branchPolicy: {
    preset: "gitflow",
    allowed: ["feature/*", "bugfix/*", "hotfix/*", "release/*"],
    protected: ["main", "develop"],
    ...over,
  },
  commitPolicy: { preset: "conventional" },
});

const values = (over: Partial<SetupPreviewInput> = {}): SetupPreviewInput => ({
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

const wsEntry = (name: string, glob: string) => ({
  name,
  glob,
  vcs: { provider: "gitlab" as const, defaultTargetBranch: "main" },
});

const snapshot = (dir: string): string[] => {
  const entries: string[] = [];
  for (const name of readdirSync(dir).toSorted()) {
    const p = path.join(dir, name);
    entries.push(`${name}|${statSync(p).isDirectory() ? "dir" : "file"}`);
    if (!statSync(p).isDirectory()) entries.push(readFileSync(p, "utf8"));
  }
  return entries;
};

test("wizard defaults contain no organization-specific data (WZ-04/CA-14)", () => {
  const dir = tempDir();
  try {
    process.env.WORKIT_CONFIG = dir;
    const draft = createInitialDraft(config());
    expect(draft.values.baseUrl).toBe("");
    const serialized = JSON.stringify(draft.values);
    expect(serialized).not.toContain("meetingIssue");
    expect(serialized).not.toContain("defaultMention");
    expect(serialized).not.toContain("timezone");
    expect(serialized).not.toContain("youtrack.cloud");
  } finally {
    delete process.env.WORKIT_CONFIG;
    clean(dir);
  }
});

test("unselected integrations produce no mutations (WZ-04)", () => {
  const dir = tempDir();
  try {
    const preview = buildSetupPreview(values(), { dir, env: {} });
    expect(preview.ok).toBe(true);
    expect(preview.blocked).toEqual([]);
    for (const p of [
      path.join(dir, "youtrack.json"),
      path.join(dir, "vcs.json"),
      path.join(dir, "youtrack.token"),
      path.join(dir, "gitlab.token"),
      path.join(dir, "github.token"),
    ]) {
      expect(preview.mutations.some((m) => m.path === p)).toBe(false);
    }
  } finally {
    clean(dir);
  }
});

test("a legacy token file is left untouched and reported preserved in the preview (WZ-05)", () => {
  const dir = tempDir();
  try {
    const tokenPath = path.join(dir, "youtrack.token");
    writeFileSync(tokenPath, "perm_abc123\n", { mode: 0o600 });
    const preview = buildSetupPreview(values({ baseUrl: "https://yt.example.com" }), {
      dir,
      env: {},
    });
    expect(preview.ok).toBe(true);
    expect(preview.preserved).toContain(tokenPath);
    expect(preview.mutations.some((m) => m.path === tokenPath)).toBe(false);
    expect(readFileSync(tokenPath, "utf8")).toBe("perm_abc123\n");
  } finally {
    clean(dir);
  }
});

test("Given YouTrack enabled and no ytrack, When setup previews, Then it plans no token file and names the ytrack install for the host", () => {
  const dir = tempDir();
  try {
    const preview = buildSetupPreview(
      values({ baseUrl: "https://yt.example.com/", vcsProvider: "gitlab" }),
      { dir, env: {} },
    );
    expect(preview.mutations.some((m) => m.path.endsWith(".token"))).toBe(false);
    expect(preview.mutations.some((m) => m.type === "create-file")).toBe(false);
    const yt = preview.mutations.find((m) => m.path.endsWith("youtrack.json")) as Extract<
      SetupMutation,
      { type: "merge-json" }
    >;
    expect(yt.value).toEqual({ baseUrl: "https://yt.example.com", locale: "en" });
    expect(preview.ytrack).toEqual({
      onPath: false,
      host: "yt.example.com",
      unblock: expect.stringContaining("ytrack auth login --host yt.example.com"),
    });
    expect(preview.ytrack?.unblock).toContain("https://github.com/BrainerVirus/youtrack-cli");
  } finally {
    clean(dir);
  }
});

test("Given YouTrack enabled, When setup applies without ytrack, Then a Skipped ytrack row names the install and no token file appears", () => {
  const dir = tempDir();
  try {
    const preview = buildSetupPreview(values({ baseUrl: "https://yt.example.com" }), {
      dir,
      env: {},
    });
    const result = applySetupPreview(preview, { configDir: dir, home: dir, cwd: dir, env: {} });
    const row = result.entries.find((entry) => entry.file === "ytrack");
    expect(row?.status).toBe("Skipped");
    expect(row?.detail).toContain("ytrack is not on PATH");
    expect(row?.detail).toContain("ytrack auth login --host yt.example.com");
    expect(existsSync(path.join(dir, "youtrack.token"))).toBe(false);
  } finally {
    clean(dir);
  }
});

test("malformed config blocks Apply with a path-specific diagnostic (WZ-06)", () => {
  const dir = tempDir();
  try {
    writeFileSync(path.join(dir, "config.json"), "{ not json", "utf8");
    const preview = buildSetupPreview(values(), { dir, env: {} });
    expect(preview.ok).toBe(false);
    expect(preview.mutations).toEqual([]);
    expect(preview.blocked.some((b) => b.includes("config.json"))).toBe(true);
    expect(preview.state.config.status).toBe("malformed");
  } finally {
    clean(dir);
  }
});

test("malformed youtrack.json blocks Apply and is never treated as empty (WZ-06)", () => {
  const dir = tempDir();
  try {
    writeFileSync(path.join(dir, "youtrack.json"), "not json{{", "utf8");
    const preview = buildSetupPreview(values({ baseUrl: "https://yt.example.com" }), {
      dir,
      env: {},
    });
    expect(preview.ok).toBe(false);
    expect(preview.mutations).toEqual([]);
    expect(preview.blocked.some((b) => b.includes("youtrack.json"))).toBe(true);
    expect(readFileSync(path.join(dir, "youtrack.json"), "utf8")).toBe("not json{{");
  } finally {
    clean(dir);
  }
});

test("readSetupState classifies missing/valid/malformed files", () => {
  const dir = tempDir();
  try {
    expect(readSetupState(dir).config.status).toBe("missing");
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ locale: "es-CL" }), "utf8");
    expect(readSetupState(dir).config.status).toBe("valid");
    writeFileSync(path.join(dir, "workspaces.json"), "{", "utf8");
    expect(readSetupState(dir).workspaces.status).toBe("malformed");
    expect(readSetupState(dir).workspaces.file).toBe(path.join(dir, "workspaces.json"));
  } finally {
    clean(dir);
  }
});

test("AR-07: readSetupState classifies non-object shapes as malformed on every file", () => {
  const dir = tempDir();
  try {
    for (const [name, key] of [
      ["config.json", "config"],
      ["youtrack.json", "youtrack"],
      ["vcs.json", "vcs"],
      ["workspaces.json", "workspaces"],
    ] as Array<[string, "config" | "youtrack" | "vcs" | "workspaces"]>) {
      for (const content of ["null", '"a string"', "42", "[]"]) {
        writeFileSync(path.join(dir, name), content, "utf8");
        const state = readSetupState(dir);
        expect(state[key].status, `${name} = ${content}`).toBe("malformed");
        expect(state[key].error).toContain(path.join(dir, name));
      }
      rmSync(path.join(dir, name), { force: true });
    }
  } finally {
    clean(dir);
  }
});

test("a non-object config.json blocks Apply instead of defaulting (AR-07)", () => {
  const dir = tempDir();
  try {
    writeFileSync(path.join(dir, "config.json"), "null", "utf8");
    const preview = buildSetupPreview(values(), { dir, env: {} });
    expect(preview.ok).toBe(false);
    expect(preview.mutations).toEqual([]);
    expect(preview.blocked.some((b) => b.includes("config.json"))).toBe(true);
  } finally {
    clean(dir);
  }
});

test("an existing-but-unreadable setup file is blocked, not treated as missing (EACCES)", () => {
  // root bypasses file permissions and win32 chmod is not advisory — skip both.
  if (
    process.platform === "win32" ||
    (typeof process.getuid === "function" && process.getuid() === 0)
  ) {
    return;
  }
  const dir = tempDir();
  const vcsJson = path.join(dir, "vcs.json");
  try {
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ locale: "en" }), "utf8");
    writeFileSync(vcsJson, JSON.stringify({ provider: "gitlab" }), "utf8");
    chmodSync(vcsJson, 0o000);
    const state = readSetupState(dir);
    expect(state.config.status).toBe("valid");
    expect(state.vcs.status).toBe("malformed");
    expect(state.vcs.error).toContain("vcs.json");
    // the preview blocks too — no mutations are generated against the unreadable file
    const preview = buildSetupPreview(values({ vcsProvider: "gitlab" }), { dir, env: {} });
    expect(preview.ok).toBe(false);
    expect(preview.mutations).toEqual([]);
  } finally {
    try {
      chmodSync(vcsJson, 0o644);
    } catch {
      /* file may already be gone */
    }
    clean(dir);
  }
});

test("hygiene includeOpenSource defaults to auto-detection when omitted (Task 13 advisory)", () => {
  const open = tempDir();
  const closed = tempDir();
  try {
    // open-source by npm default: package.json without `private`
    writeFileSync(path.join(open, "package.json"), JSON.stringify({ name: "demo" }), "utf8");
    // closed: explicit `private: true` and no LICENSE
    writeFileSync(
      path.join(closed, "package.json"),
      JSON.stringify({ name: "demo", private: true }),
      "utf8",
    );
    const openPlanned = planHygieneFiles(open);
    expect(openPlanned.some((p) => p.path.endsWith("LICENSE"))).toBe(true);
    const closedPlanned = planHygieneFiles(closed);
    expect(closedPlanned.some((p) => p.path.endsWith("LICENSE"))).toBe(false);
    expect(ensureHygieneFiles(open).created).toContain("LICENSE");
  } finally {
    clean(open);
    clean(closed);
  }
});

test("mergePreset resets all derived policy fields when the preset changes (RL-02)", () => {
  const current = config({ preset: "gitflow", allowed: ["feature/*"], protected: ["main"] });
  expect(mergePreset("github-flow", {}, current)).toEqual({
    preset: "github-flow",
    allowed: ["*"],
    protected: ["main"],
  });
  expect(mergePreset("trunk-based", {}, current)).toEqual({
    preset: "trunk-based",
    allowed: ["*"],
    protected: ["main"],
  });
  expect(
    mergePreset(
      "custom",
      { allowed: ["feature/*", "bugfix/*"], protectedNames: ["main", "develop"] },
      current,
    ),
  ).toEqual({
    preset: "custom",
    allowed: ["feature/*", "bugfix/*"],
    protected: ["main", "develop"],
  });
  expect(mergePreset("custom", {}, current)).toEqual({
    preset: "custom",
    allowed: current.branchPolicy.allowed,
    protected: current.branchPolicy.protected,
  });
});

test("createInitialDraft derives policy from the preset, never divergent values (RL-02/CA-23)", () => {
  const draft = createInitialDraft(
    config({ preset: "github-flow", allowed: ["feature/*"], protected: ["main", "develop"] }),
  );
  expect(draft.values.branchAllowed).toBe("*");
  expect(draft.values.branchProtected).toBe("main");
});

test("buildSetupPreview emits exact typed mutations for every section (WZ-08)", () => {
  const dir = tempDir();
  expect(spawnSync("git", ["init", "-q"], { cwd: dir }).status).toBe(0);
  try {
    const preview = buildSetupPreview(
      values({
        baseUrl: "https://yt.example.com",
        vcsProvider: "gitlab",
        workspaces: [wsEntry("work", "/work/**")],
        applyProject: true,
      }),
      { dir, cwd: dir, env: {} },
    );
    expect(preview.ok).toBe(true);
    const byType = (t: SetupMutation["type"]) => preview.mutations.filter((m) => m.type === t);

    const cfg = byType("merge-json").find((m) => m.path.endsWith("config.json"));
    expect(cfg).toBeDefined();
    expect((cfg as { value: ToolkitConfig }).value.branchPolicy).toEqual({
      preset: "gitflow",
      allowed: ["feature/*", "bugfix/*", "hotfix/*", "release/*"],
      protected: ["main", "develop", "master", "prod", "production"],
    });

    const yt = byType("merge-json").find((m) => m.path.endsWith("youtrack.json"));
    expect(yt).toBeDefined();
    const ytValue = JSON.stringify((yt as { value: unknown }).value);
    expect(ytValue).toContain("https://yt.example.com");
    expect(ytValue).not.toContain("meetingIssue");
    expect(ytValue).not.toContain("defaultMention");
    expect(ytValue).not.toContain("greeting");
    expect(ytValue).not.toContain("timezone");

    const ws = byType("update-workspaces").find((m) => m.path.endsWith("workspaces.json"));
    expect((ws as { entries: unknown[] }).entries).toEqual([wsEntry("work", "/work/**")]);

    expect(byType("create-file").some((m) => m.path.endsWith("youtrack.token"))).toBe(false);

    const gi = byType("append-gitignore").find((m) => m.path.endsWith(".gitignore"));
    expect((gi as { entries: string[] }).entries).toContain("docs/*/sdd/");
  } finally {
    clean(dir);
  }
});

// #265: `workit init` from a folder holding several projects (not a repo)
// scaffolded CHANGELOG.md, README.md, .gitignore… into that folder.
test("project files outside a git repository are refused with the child repos to cd into", () => {
  const dir = tempDir();
  const parent = tempDir();
  try {
    for (const child of ["alpha", "beta"]) {
      mkdirSync(path.join(parent, child));
      expect(spawnSync("git", ["init", "-q"], { cwd: path.join(parent, child) }).status).toBe(0);
    }
    mkdirSync(path.join(parent, "notes"));
    const preview = buildSetupPreview(values({ applyProject: true }), {
      dir,
      cwd: parent,
      env: {},
    });
    expect(preview.ok).toBe(true);
    const touchesParent = preview.mutations.filter(
      (m) =>
        m.type === "append-gitignore" || (m.type === "create-file" && m.path.startsWith(parent)),
    );
    expect(touchesParent).toEqual([]);
    expect(preview.projectRefused).toContain(`${parent} is not a git repository`);
    expect(preview.projectRefused).toContain(`cd ${path.join(parent, "alpha")}`);
    expect(preview.projectRefused).toContain(`cd ${path.join(parent, "beta")}`);
    expect(preview.projectRefused).not.toContain("notes");

    const result = applySetupPreview(preview, { configDir: dir, cwd: parent, env: {} });
    const refused = result.entries.find((e) => e.file === parent);
    expect(refused?.status).toBe("Skipped");
    expect(refused?.detail).toContain(`cd ${path.join(parent, "alpha")}`);
    expect(readdirSync(parent).toSorted()).toEqual(["alpha", "beta", "notes"]);
  } finally {
    clean(dir);
    clean(parent);
  }
});

test("collectConfigValues routes through mergePreset — no divergent persisted values (RL-02/CA-23)", () => {
  const current = config({ preset: "gitflow", allowed: ["feature/*"], protected: ["main"] });
  const github = collectConfigValues({ preset: "github-flow" }, current);
  expect(github.branchPolicy).toEqual({
    preset: "github-flow",
    allowed: ["*"],
    protected: ["main"],
  });
  const custom = collectConfigValues(
    { preset: "custom", allowed: ["codex/*"], protectedNames: ["main", "develop"] },
    current,
  );
  expect(custom.branchPolicy).toEqual({
    preset: "custom",
    allowed: ["codex/*"],
    protected: ["main", "develop"],
  });
});

test("unsupported workspace glob blocks the preview without a write mutation (RL-08/CA-31)", () => {
  const dir = tempDir();
  try {
    const okPreview = buildSetupPreview(values({ workspaces: [wsEntry("work", "/work/**")] }), {
      dir,
      cwd: dir,
      env: {},
    });
    expect(okPreview.ok).toBe(true);

    const badPreview = buildSetupPreview(
      values({ workspaces: [wsEntry("work", "/work/[abc]/**")] }),
      { dir, cwd: dir, env: {} },
    );
    expect(badPreview.ok).toBe(false);
    expect(badPreview.blocked.some((b) => b.includes("unsupported"))).toBe(true);
    expect(badPreview.mutations.some((m) => m.type === "update-workspaces")).toBe(false);
    expect(existsSync(path.join(dir, "workspaces.json"))).toBe(false);
  } finally {
    clean(dir);
  }
});

test("readSetupState and buildSetupPreview never write (no pre-Apply write, CA-12)", () => {
  const dir = tempDir();
  try {
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ locale: "es-CL" }), "utf8");
    const before = snapshot(dir);
    readSetupState(dir);
    buildSetupPreview(
      values({ baseUrl: "https://yt.example.com", vcsProvider: "gitlab", applyProject: true }),
      { dir, cwd: dir, env: {} },
    );
    expect(snapshot(dir)).toEqual(before);
    expect(existsSync(path.join(dir, "youtrack.json"))).toBe(false);
    expect(existsSync(path.join(dir, "youtrack.token"))).toBe(false);
  } finally {
    clean(dir);
  }
});

test("preview plans host registration mutations (AR-09)", () => {
  const dir = tempDir();
  const home = tempDir();
  try {
    const preview = buildSetupPreview(values({ platforms: ["opencode"] }), {
      dir,
      cwd: dir,
      env: {},
      home,
    });
    expect(preview.ok).toBe(true);
    const platformPaths = preview.mutations
      .filter((m) => m.type === "register-platform")
      .map((m) => `${m.platform}:${m.path}`);
    expect(platformPaths).toEqual([
      `opencode:${path.join(home, ".config", "opencode", "opencode.json")}`,
    ]);
  } finally {
    clean(dir);
    clean(home);
  }
});

test("existing custom token paths are never read or rewritten; canary bytes preserved (AR-10)", () => {
  const dir = tempDir();
  try {
    const ytJson = path.join(dir, "youtrack.json");
    const customYt = path.join(dir, "secrets", "yt.token");
    const vcsJson = path.join(dir, "vcs.json");
    const customGl = path.join(dir, "secrets", "gl.token");
    const customGh = path.join(dir, "secrets", "gh.token");
    mkdirSync(path.join(dir, "secrets"), { recursive: true });
    writeFileSync(
      ytJson,
      JSON.stringify({ baseUrl: "https://org.example.com", tokenFile: customYt }),
      "utf8",
    );
    writeFileSync(customYt, "canary-yt\n", { mode: 0o600 });
    writeFileSync(
      vcsJson,
      JSON.stringify({
        provider: "gitlab",
        gitlab: { host: "gitlab.example.com", tokenFile: customGl },
        github: { tokenFile: customGh },
      }),
      "utf8",
    );
    writeFileSync(customGl, "canary-gl\n", { mode: 0o600 });
    writeFileSync(customGh, "canary-gh\n", { mode: 0o600 });

    const preview = buildSetupPreview(
      values({ baseUrl: "https://new.example.com", vcsProvider: "gitlab" }),
      { dir, env: {} },
    );
    expect(preview.ok).toBe(true);
    // the custom files are preserved; the default paths are never written
    expect(preview.preserved).toEqual([customYt]);
    for (const def of [path.join(dir, "youtrack.token"), path.join(dir, "gitlab.token")]) {
      expect(preview.mutations.some((m) => m.path === def)).toBe(false);
    }
    // The draft names no token path; merge-json keeps the old key on disk only.
    const yt = preview.mutations.find((m) => m.path === ytJson) as Extract<
      SetupMutation,
      { type: "merge-json" }
    >;
    expect(JSON.stringify(yt.value)).not.toContain("tokenFile");
    const vcs = preview.mutations.find((m) => m.path === vcsJson) as Extract<
      SetupMutation,
      { type: "merge-json" }
    >;
    const v = vcs.value as { gitlab: { tokenFile?: string }; github: { tokenFile?: string } };
    expect(v.gitlab.tokenFile).toBeUndefined();
    expect(v.github.tokenFile).toBeUndefined();
    // canary bytes untouched by the pure preview
    expect(readFileSync(customYt, "utf8")).toBe("canary-yt\n");
    expect(readFileSync(customGl, "utf8")).toBe("canary-gl\n");
    expect(readFileSync(customGh, "utf8")).toBe("canary-gh\n");
  } finally {
    clean(dir);
  }
});

test('filterOptions("es") caps at 5 rows across language+nationality labels', () => {
  // Same adaptation the locale screen applies: Teams rows → picker options.
  const options = [
    ...LOCALE_LANGUAGE_MAP.map((entry) => ({ label: entry.label, value: entry.locale })),
    { label: "Other…", value: "other" },
  ];
  const matches = filterOptions(options, "es");
  expect(matches.length).toBeLessThanOrEqual(5);
  expect(matches.length).toBeGreaterThan(0);
  const labels = matches.map((m) => m.label);
  expect(labels.join(" | ")).toContain("España");
  expect(labels.join(" | ")).toContain("Latinoamérica");
  expect(labels.join(" | ")).toContain("Chile");
  // value-only matches (es-419 has no "es" in its label) are found too
  expect(matches.map((m) => m.value)).toContain("es-419");
  expect(labels.join(" | ")).not.toContain("English (United States)");
  // empty query shows the first window of the full list
  expect(filterOptions(options, "")).toEqual(options.slice(0, 5));
});

test("filterOptions folds diacritics on both sides (espanol matches Español)", () => {
  const options = LOCALE_LANGUAGE_MAP.map((entry) => ({ label: entry.label, value: entry.locale }));
  const folded = filterOptions(options, "espanol");
  expect(folded.length).toBeGreaterThan(0);
  expect(folded.map((m) => m.label).join(" | ")).toContain("Español");
  // the accented query folds too
  expect(filterOptions(options, "Español").length).toBeGreaterThan(0);
});

test("LOCALE_LANGUAGE_MAP covers every core localeOptions default exactly once", () => {
  const dir = tempDir();
  try {
    const locales = readConfigFromDir(dir).localeOptions;
    expect(locales.length).toBe(5);
    const mapLocales = LOCALE_LANGUAGE_MAP.map((entry) => entry.locale);
    for (const locale of locales) {
      expect(mapLocales, locale).toContain(locale);
    }
    expect(new Set(mapLocales).size).toBe(mapLocales.length);
    expect(LOCALE_LANGUAGE_MAP.length).toBeGreaterThanOrEqual(25);
  } finally {
    clean(dir);
  }
});

test("selecting a mapped row commits its BCP-47 locale through the reducer", () => {
  const row = LOCALE_LANGUAGE_MAP.find((entry) => entry.locale === "es-419");
  expect(row).toBeDefined();
  let d = reducer(createInitialDraft(config()), { type: "chooseMode", mode: "custom" });
  d = reducer(d, { type: "set", field: "platforms", value: ["opencode"] });
  d = reducer(d, { type: "next" }); // -> locale
  d = reducer(d, { type: "set", field: "locale", value: row!.locale });
  expect(d.errors.locale, LOCALE_RE.test(row!.locale) ? undefined : row!.locale).toBeUndefined();
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("branchPreset");
  expect(d.values.locale).toBe("es-419");
});

test("Given the setup wizard, When locale is committed, Then it goes straight to the branch preset with no timezone step", () => {
  let d = reducer(createInitialDraft(config()), { type: "chooseMode", mode: "custom" });
  d = reducer(d, { type: "set", field: "platforms", value: ["opencode"] });
  d = reducer(d, { type: "next" }); // -> locale
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("branchPreset");
  expect(reducer(d, { type: "back" }).screen).toBe("locale");
  expect(d.values).not.toHaveProperty("timezone");
});

// ---------------------------------------------------------------------------
// Issue tracker selection (Task 5): SetupValues.issueTracker gates the YouTrack
// screen exactly like skipsCustomBranch gates the custom-branch screens, and
// the github/none choices rewire workspace defaults without core edits.
// ---------------------------------------------------------------------------

// Custom preset so every branch screen is visited on the way to issueTracker.
const startCustom = (): ReturnType<typeof createInitialDraft> => {
  let d = reducer(
    createInitialDraft(config({ preset: "custom", allowed: ["feature/*"], protected: ["main"] })),
    { type: "chooseMode", mode: "custom" },
  );
  d = reducer(d, { type: "set", field: "platforms", value: ["opencode"] });
  d = reducer(d, { type: "next" }); // -> locale
  d = reducer(d, { type: "next" }); // -> branchPreset
  d = reducer(d, { type: "set", field: "branchPreset", value: "custom" });
  d = reducer(d, { type: "next" }); // -> branchAllowed
  d = reducer(d, { type: "set", field: "branchAllowed", value: "feature/*" });
  d = reducer(d, { type: "next" }); // -> branchProtected
  d = reducer(d, { type: "set", field: "branchProtected", value: "main" });
  return d;
};

test("issueTracker defaults to youtrack and sits between branchProtected and youtrack", () => {
  expect(createInitialDraft(config()).values.issueTracker).toBe("youtrack");

  let d = startCustom();
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("issueTracker");
  expect(reducer(d, { type: "back" }).screen).toBe("branchProtected");

  // Default selection YouTrack keeps the base-url screen in the flow.
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("youtrack");
  expect(reducer(d, { type: "back" }).screen).toBe("issueTracker");
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("vcs");
  expect(reducer(d, { type: "back" }).screen).toBe("youtrack");
});

test("none/github skip the youtrack screen in both directions; non-custom presets reach issueTracker", () => {
  // gitflow preset: branch screens skip straight to the new select screen
  let g = reducer(createInitialDraft(config()), { type: "chooseMode", mode: "custom" });
  g = reducer(g, { type: "set", field: "platforms", value: ["opencode"] });
  g = reducer(g, { type: "next" }); // -> locale
  g = reducer(g, { type: "next" }); // -> branchPreset
  g = reducer(g, { type: "next" }); // skips branchAllowed/branchProtected
  expect(g.screen).toBe("issueTracker");

  const atIssueTracker = reducer(startCustom(), { type: "next" });
  for (const tracker of ["none", "github"] as const) {
    let t = reducer(atIssueTracker, { type: "set", field: "issueTracker", value: tracker });
    t = reducer(t, { type: "next" });
    expect(t.screen, tracker).toBe("vcs"); // skipped forward
    t = reducer(t, { type: "back" });
    expect(t.screen, tracker).toBe("issueTracker"); // skipped backward too
  }
});

test("choosing None drops a typed base URL: preview carries zero youtrack mutations", () => {
  const dir = tempDir();
  try {
    process.env.WORKIT_CONFIG = dir;
    let d = createInitialDraft(config());
    d = reducer(d, { type: "set", field: "baseUrl", value: "https://yt.example.com" });
    d = reducer(d, { type: "set", field: "vcsProvider", value: "gitlab" });
    d = reducer(d, { type: "set", field: "issueTracker", value: "none" });
    expect(d.values.baseUrl).toBe("");
    expect(d.errors.baseUrl).toBeUndefined();
    const preview = buildSetupPreview(d.values, { dir, env: {} });
    expect(preview.ok).toBe(true);
    expect(preview.mutations.some((m) => m.path.endsWith("youtrack.json"))).toBe(false);
    expect(preview.mutations.some((m) => m.path.endsWith("youtrack.token"))).toBe(false);
    // switching back keeps the cleared value — the user retypes it deliberately
    d = reducer(d, { type: "set", field: "issueTracker", value: "youtrack" });
    expect(d.values.baseUrl).toBe("");
  } finally {
    delete process.env.WORKIT_CONFIG;
    clean(dir);
  }
});

test("github mode: new workspaces default provider github with issues linked", () => {
  const dir = tempDir();
  try {
    process.env.WORKIT_CONFIG = dir;
    let d = createInitialDraft(config());
    d = reducer(d, { type: "set", field: "issueTracker", value: "github" });
    // the tracker wins over an unrelated gitlab VCS selection (writeWorkspaces
    // validation requires the github provider for linked issues)
    d = reducer(d, { type: "set", field: "vcsProvider", value: "gitlab" });

    d = reducer(d, { type: "workspaceAddCurrent", path: "/home/u/proj" });
    expect(d.values.workspaces[0].vcs?.provider).toBe("github");
    expect(d.values.workspaces[0].issues).toEqual({ provider: "github", link_on_pr: true });

    d = reducer(d, { type: "workspaceAdd" });
    expect(d.workspaceDraft?.vcs?.provider).toBe("github");
    expect(d.workspaceDraft?.issues).toEqual({ provider: "github", link_on_pr: true });

    const preview = buildSetupPreview(d.values, { dir, cwd: dir, env: {} });
    const ws = preview.mutations.find((m) => m.type === "update-workspaces") as Extract<
      SetupMutation,
      { type: "update-workspaces" }
    >;
    expect(ws.entries[0].issues).toEqual({ provider: "github", link_on_pr: true });
    expect(ws.entries[0].vcs?.provider).toBe("github");
  } finally {
    delete process.env.WORKIT_CONFIG;
    clean(dir);
  }
});

test("changing the global tracker preserves independent workspace issue settings", () => {
  const dir = tempDir();
  try {
    process.env.WORKIT_CONFIG = dir;
    let d = createInitialDraft(config());
    d = reducer(d, { type: "set", field: "issueTracker", value: "github" });
    d = reducer(d, { type: "workspaceAddCurrent", path: "/home/u/proj" });
    expect(d.values.workspaces[0].issues).toEqual({ provider: "github", link_on_pr: true });
    for (const tracker of ["none", "youtrack"] as const) {
      let t = reducer(d, { type: "set", field: "issueTracker", value: tracker });
      expect(t.values.workspaces[0].issues, tracker).toEqual({
        provider: "github",
        link_on_pr: true,
      });
      expect(t.values.workspaces[0].name).toBe("proj"); // everything else intact
    }
    // Switching global tracker does not rewrite existing workspace overrides.
    const back = reducer(reducer(d, { type: "set", field: "issueTracker", value: "none" }), {
      type: "set",
      field: "issueTracker",
      value: "github",
    });
    expect(back.values.workspaces[0].issues).toEqual({ provider: "github", link_on_pr: true });
    // no-op guard: an unchanged tracker dispatch returns the same draft object
    expect(reducer(d, { type: "set", field: "issueTracker", value: "github" })).toBe(d);
  } finally {
    delete process.env.WORKIT_CONFIG;
    clean(dir);
  }
});

test("youtrack mode stays byte-identical: preview equals the legacy literal input", () => {
  const dir = tempDir();
  try {
    process.env.WORKIT_CONFIG = dir;
    let d = createInitialDraft(config());
    d = reducer(d, { type: "set", field: "baseUrl", value: "https://yt.example.com" });
    d = reducer(d, { type: "set", field: "vcsProvider", value: "gitlab" });
    d = reducer(d, { type: "workspaceAddCurrent", path: "/home/u/proj" });
    const legacy = values({
      baseUrl: "https://yt.example.com",
      vcsProvider: "gitlab",
      commitPolicy: { preset: "conventional" },
      workspaces: [{ name: "proj", glob: "/home/u/proj/**", vcs: { provider: "gitlab" } }],
    });
    const fromWizard = buildSetupPreview(d.values, { dir, cwd: dir, env: {} });
    const literal = buildSetupPreview(legacy, { dir, cwd: dir, env: {} });
    expect(JSON.stringify(fromWizard.mutations)).toBe(JSON.stringify(literal.mutations));
    // no issues linking leaks into youtrack-mode workspaces
    expect(
      JSON.stringify(fromWizard.mutations.filter((m) => m.type === "update-workspaces")),
    ).not.toContain('"issues"');
  } finally {
    delete process.env.WORKIT_CONFIG;
    clean(dir);
  }
});

// ---------------------------------------------------------------------------
// Base-path resolution (Task 6, D-06/CA-06/CA-07): WORKIT_WORKSPACE_ROOT env
// wins over the prompted path; without env the basePath screen gates the
// wizard with existsSync validation; process.cwd() is gone from every
// workspace-preview and hygiene-target code path.
// ---------------------------------------------------------------------------

// gitflow preset walk to the vcs screen: start (custom) → platforms → locale →
// branchPreset → issueTracker → youtrack → vcs (five `next`s after platforms).
const walkToVcs = (): ReturnType<typeof createInitialDraft> => {
  let d = reducer(createInitialDraft(config()), { type: "chooseMode", mode: "custom" });
  d = reducer(d, { type: "set", field: "platforms", value: ["opencode"] });
  for (let i = 0; i < 5; i++) d = reducer(d, { type: "next" });
  return d;
};

test("D-06: WORKIT_WORKSPACE_ROOT beats the prompted path and seeds the initial draft", () => {
  const prev = process.env.WORKIT_WORKSPACE_ROOT;
  try {
    process.env.WORKIT_WORKSPACE_ROOT = "/tmp/wk-t6-env-root";
    const d = createInitialDraft(config());
    expect(d.values.basePath).toBe("/tmp/wk-t6-env-root");
    expect(resolveBasePath(d.values)).toBe("/tmp/wk-t6-env-root");
    // a prompted value never overrides the env…
    const edited = reducer(d, { type: "set", field: "basePath", value: "/tmp/wk-t6-prompted" });
    expect(resolveBasePath(edited.values)).toBe("/tmp/wk-t6-env-root");
    // …but an explicit env argument wins over the ambient one (pure seam)
    expect(resolveBasePath(edited.values, {})).toBe("/tmp/wk-t6-prompted");
  } finally {
    if (prev === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prev;
  }
});

test("D-06: without env the basePath prompt has an inferred default, gates invalid edits, and stays reachable on Back", () => {
  const prev = process.env.WORKIT_WORKSPACE_ROOT;
  delete process.env.WORKIT_WORKSPACE_ROOT;
  try {
    let d = walkToVcs();
    d = reducer(d, { type: "next" }); // vcs -> basePath prompt (no env)
    expect(d.screen).toBe("basePath");
    // Pre-seeded with a valid inferred existing directory.
    expect(path.isAbsolute(d.values.basePath)).toBe(true);
    expect(statSync(d.values.basePath).isDirectory()).toBe(true);
    // Clearing it refuses to advance.
    d = reducer(d, { type: "set", field: "basePath", value: "" });
    d = reducer(d, { type: "next" });
    expect(d.screen).toBe("basePath");
    expect(d.errors.basePath).toContain("required");
    d = reducer(d, { type: "set", field: "basePath", value: "relative/path" });
    d = reducer(d, { type: "next" });
    expect(d.screen).toBe("basePath");
    expect(d.errors.basePath).toContain("existing absolute directory");
    const missing = path.join(os.tmpdir(), `wk-t6-missing-${process.pid}`);
    d = reducer(d, { type: "set", field: "basePath", value: missing });
    d = reducer(d, { type: "next" });
    expect(d.screen).toBe("basePath");
    expect(d.errors.basePath).toContain("existing absolute directory");
    const real = mkdtempSync(path.join(os.tmpdir(), "wk-t6-real-"));
    try {
      d = reducer(d, { type: "set", field: "basePath", value: real });
      d = reducer(d, { type: "next" });
      expect(d.screen).toBe("workspaces");
      // Issue #1385: walking back from workspaces revisits basePath so it can be changed.
      const backToBase = reducer(d, { type: "back" });
      expect(backToBase.screen).toBe("basePath");
      expect(reducer(backToBase, { type: "back" }).screen).toBe("vcs");
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  } finally {
    if (prev === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prev;
  }
});

test("D-06: with env set the basePath screen is skipped in both directions", () => {
  const prev = process.env.WORKIT_WORKSPACE_ROOT;
  try {
    process.env.WORKIT_WORKSPACE_ROOT = os.tmpdir();
    const d = walkToVcs();
    const fwd = reducer(d, { type: "next" });
    expect(fwd.screen).toBe("workspaces");
    expect(reducer(fwd, { type: "back" }).screen).toBe("vcs");
  } finally {
    if (prev === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prev;
  }
});

test("basePath gate rejects an existing FILE (directory required)", () => {
  const prev = process.env.WORKIT_WORKSPACE_ROOT;
  delete process.env.WORKIT_WORKSPACE_ROOT;
  const dir = tempDir();
  try {
    const file = path.join(dir, "passwd");
    writeFileSync(file, "root:x:0:0\n", "utf8");
    let d = walkToVcs();
    d = reducer(d, { type: "next" }); // -> basePath prompt
    d = reducer(d, { type: "set", field: "basePath", value: file });
    expect(d.errors.basePath).toContain("existing absolute directory");
    expect(reducer(d, { type: "next" }).screen).toBe("basePath"); // gated
  } finally {
    if (prev === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prev;
    clean(dir);
  }
});

test("a whitespace-only WORKIT_WORKSPACE_ROOT seed is treated as unset", () => {
  const prev = process.env.WORKIT_WORKSPACE_ROOT;
  try {
    process.env.WORKIT_WORKSPACE_ROOT = "   ";
    let d = walkToVcs();
    d = reducer(d, { type: "next" });
    expect(d.screen).toBe("basePath"); // prompt appears, never silently skipped
    expect(resolveBasePath(d.values)).toBe(d.values.basePath);
    d = reducer(d, { type: "set", field: "basePath", value: "" });
    expect(resolveBasePath(d.values)).toBe("");
    const real = mkdtempSync(path.join(os.tmpdir(), "wk-t6-ws-"));
    try {
      d = reducer(d, { type: "set", field: "basePath", value: real });
      expect(resolveBasePath(d.values, {})).toBe(real);
      d = reducer(d, { type: "next" });
      expect(d.screen).toBe("workspaces");
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  } finally {
    if (prev === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prev;
  }
});

// ---------------------------------------------------------------------------
// Display-only polish (Task 7, CA-08/CA-09): static preset descriptions on the
// branchPreset screen and an example placeholder on every TextInput screen.
// Placeholders must never reach draft values or submitted input.
// ---------------------------------------------------------------------------

test("branchPreset descriptions: gitflow hints develop + pr/merge; others are main-only (CA-08)", () => {
  const gitflow = BRANCH_PRESET_DESCRIPTIONS.gitflow;
  for (const pattern of ["feature/*", "bugfix/*", "hotfix/*", "release/*"]) {
    expect(gitflow, pattern).toContain(pattern);
  }
  expect(gitflow).toContain("develop");
  expect(/pr|merge/i.test(gitflow)).toBe(true);

  for (const preset of ["github-flow", "trunk-based"] as const) {
    expect(BRANCH_PRESET_DESCRIPTIONS[preset]).toContain("main");
    expect(BRANCH_PRESET_DESCRIPTIONS[preset]).not.toContain("develop");
  }
  expect(BRANCH_PRESET_DESCRIPTIONS.custom.length).toBeGreaterThan(0);
});

// Map-level sanity only; the rendered JSX wiring of every placeholder is
// pinned by the TTY tests in wizard-tty.test.tsx (placeholder assertions on
// each screen's frame), so deleting a placeholder prop cannot pass silently.
test("every wizard TextInput screen carries a non-empty example placeholder (CA-09)", () => {
  for (const screen of [
    "youtrack",
    "localeOther",
    "branchAllowed",
    "branchProtected",
    "workspaceName",
    "workspaceGlob",
    "branchPolicyDevelop",
  ] as const) {
    expect(SCREEN_PLACEHOLDERS[screen].trim().length, screen).toBeGreaterThan(0);
    expect(SCREEN_PLACEHOLDERS[screen], screen).toContain("e.g.");
  }
});

test("placeholders are display-only: no example text reaches draft or submitted values", () => {
  const initial = createInitialDraft(config());
  // Real branch patterns may legitimately appear in values; the "e.g. …"
  // placeholder bytes themselves may never leak into the draft.
  for (const placeholder of Object.values(SCREEN_PLACEHOLDERS)) {
    expect(JSON.stringify(initial.values)).not.toContain(placeholder);
  }
  // submitting an untouched branchPolicyDevelop keeps the develop branch unset
  let d = createInitialDraft(config());
  d = reducer(d, { type: "set", field: "branchPolicyDevelop", value: "" });
  expect(d.values.branchPolicy?.developBranch ?? "").toBe("");
});

class ExitSentinel extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

// CA-07 end-to-end: runInit resolves Apply's cwd from the base path. A hermetic
// detected OpenCode executable makes the host choice available while keeping
// the fixture independent of the developer's installed Codex app.
test("runInit apply resolves its cwd from the base path, never the process cwd", async () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-t6-drive-")));
  // The base path is a subdirectory of a repository: project files land at
  // the repository's toplevel (#265), never in the process cwd.
  const repo = path.join(base, "repo");
  mkdirSync(repo);
  expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
  const root = path.join(repo, "root");
  const cwdDir = path.join(base, "cwd");
  const configDir = path.join(base, "config");
  const home = path.join(base, "home");
  const bin = path.join(base, "bin");
  for (const dir of [root, cwdDir, configDir, home, bin]) mkdirSync(dir, { recursive: true });
  const node24Bin = process.env.PATH?.split(path.delimiter)
    .map((entry) => path.join(entry, "node"))
    .find(existsSync);
  if (!node24Bin) throw new Error("Node 24 must be first on PATH for the runInit host fixture");
  symlinkSync(node24Bin, path.join(bin, "node"));
  const gitBin = process.env.PATH?.split(path.delimiter)
    .map((entry) => path.join(entry, "git"))
    .find(existsSync);
  if (!gitBin) throw new Error("Git must be available for the runInit host fixture");
  symlinkSync(gitBin, path.join(bin, "git"));
  // The dev pointer below makes the post-apply doctor require bun; the doctor
  // looks for it on PATH and under its own (temp) HOME only.
  const bunBin = process.env.PATH?.split(path.delimiter)
    .map((entry) => path.join(entry, "bun"))
    .find(existsSync);
  if (!bunBin) throw new Error("Bun must be on PATH for the runInit host fixture");
  symlinkSync(bunBin, path.join(bin, "bun"));
  writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const prevRoot = process.env.WORKIT_WORKSPACE_ROOT;
  const prevCfg = process.env.WORKIT_CONFIG;
  const prevDev = process.env.WORKIT_DEV;
  // Isolated HOME: the OpenCode registration must never touch the real
  // ~/.config/opencode on any machine (dev pointer keeps adapter resolution
  // inside the repository, so the install succeeds hermetically).
  const prevHome = process.env.HOME;
  const prevPath = process.env.PATH;
  const prevCwd = process.cwd();
  const prevExit = process.exit;
  const prevLog = console.log;
  const prevStdin = process.stdin;
  const prevWrite = process.stdout.write;
  const prevStdoutIsTTY = (process.stdout as { isTTY?: boolean }).isTTY;
  const prevStdoutColumns = (process.stdout as { columns?: number }).columns;
  const prevStdoutRows = (process.stdout as { rows?: number }).rows;
  const chunks: string[] = [];
  let exitCode: number | undefined;
  try {
    process.env.WORKIT_WORKSPACE_ROOT = root;
    process.env.WORKIT_CONFIG = configDir;
    process.env.WORKIT_DEV = REPO_ROOT;
    process.env.HOME = home;
    process.env.PATH = bin;
    writeFileSync(path.join(configDir, "config.json"), JSON.stringify(config()), "utf8");
    process.chdir(cwdDir);

    const fakeStdin = new PassThrough() as PassThrough & {
      isTTY: boolean;
      ref(): void;
      unref(): void;
      setRawMode(enabled: boolean): void;
    };
    fakeStdin.isTTY = true;
    fakeStdin.ref = () => {};
    fakeStdin.unref = () => {};
    fakeStdin.setRawMode = () => {};

    process.stdin = fakeStdin as unknown as typeof process.stdin;
    (process.stdout as { isTTY: boolean }).isTTY = true;
    (process.stdout as { columns: number }).columns = 120;
    (process.stdout as { rows: number }).rows = 40;
    // Patch .write on the real stream object: ink's getOptions treats a
    // stream as the render target ONLY when it is an instanceof Stream, so a
    // duck-typed replacement object silently leaves ink with an undefined
    // stdout and nothing ever paints (CI-only failure class).
    process.stdout.write = ((chunk: unknown, cb?: () => void) => {
      chunks.push(String(chunk));
      cb?.();
      return true;
    }) as typeof process.stdout.write;
    console.log = (...args: unknown[]) => {
      chunks.push(`${args.map(String).join(" ")}\n`);
    };
    process.exit = (code?: number) => {
      throw new ExitSentinel(code);
    };

    const ENTER = "\r";
    const DOWN = "\u001b[B";
    const { runInit } = await import("@/packages/workit-cli/src/index");
    const flush = async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise((resolve) => setImmediate(resolve));
    };
    const running = runInit({
      detection: { ...emptyDetection(), opencode: { detected: true, configured: false } },
    });
    running.catch(() => {});
    await flush();
    // Choose each step (DOWN, ENTER), then continue through setup with the env
    // root set (no basePath prompt appears) and accept project setup.
    for (const key of [DOWN, ENTER, ENTER, ...Array(7).fill(ENTER), "y", "y"] as string[]) {
      process.stdin.push(key);
      await flush();
    }
    try {
      await running;
    } catch (err) {
      if (!(err instanceof ExitSentinel)) throw err;
      exitCode = err.code;
    }
    expect(exitCode, chunks.join("")).toBe(0);
    const joined = chunks.join("");
    expect(joined).toContain(path.join(repo, ".gitignore"));
    expect(existsSync(path.join(repo, ".gitignore"))).toBe(true);
    expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
    expect(existsSync(path.join(cwdDir, ".gitignore"))).toBe(false);
  } finally {
    cleanupLiveInkInstances();
    if (prevRoot === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prevRoot;
    if (prevCfg === undefined) delete process.env.WORKIT_CONFIG;
    else process.env.WORKIT_CONFIG = prevCfg;
    if (prevDev === undefined) delete process.env.WORKIT_DEV;
    else process.env.WORKIT_DEV = prevDev;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    process.chdir(prevCwd);
    process.exit = prevExit;
    console.log = prevLog;
    process.stdin = prevStdin;
    process.stdout.write = prevWrite;
    (process.stdout as { isTTY?: boolean }).isTTY = prevStdoutIsTTY;
    (process.stdout as { columns?: number }).columns = prevStdoutColumns;
    (process.stdout as { rows?: number }).rows = prevStdoutRows;
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

test("platform options show all hosts and detection state without external-install guidance", () => {
  const detection: Record<HostId, HostDetection> = {
    ...emptyDetection(),
    opencode: { detected: true, configured: true },
    codex: { detected: true, configured: false },
  };
  expect(platformOptions(detection)).toEqual([
    { label: "OpenCode · already configured", value: "opencode" },
    { label: "Codex · detected", value: "codex" },
    { label: "Claude Code · unavailable", value: "claude-code" },
  ]);
  expect(platformOptions(emptyDetection())).toEqual([
    { label: "OpenCode · unavailable", value: "opencode" },
    { label: "Codex · unavailable", value: "codex" },
    { label: "Claude Code · unavailable", value: "claude-code" },
  ]);
  expect(externalHostGuidance(detection)).toEqual([]);
  expect(externalHostGuidance(emptyDetection())).toEqual([]);
});

test("createInitialDraft seeds platforms from detection; empty by default", () => {
  expect(createInitialDraft(config(), { platforms: ["codex"] }).values.platforms).toEqual([
    "codex",
  ]);
  expect(createInitialDraft(config()).values.platforms).toEqual([]);
});

test("detected hosts across all platforms are preselected", () => {
  const detection: Record<HostId, HostDetection> = {
    ...emptyDetection(),
    opencode: { detected: true, configured: false },
    codex: { detected: true, configured: false },
  };
  expect(externalHostGuidance(detection)).toEqual([]);
  detection.codex.configured = true;
  detection.opencode.configured = true;
  expect(externalHostGuidance(detection).every((line) => line.includes("already configured"))).toBe(
    true,
  );
  expect(preselectedPlatforms(detection)).toEqual(["opencode", "codex"]);
});

// #819: the wizard's workspaces.json write settles the account's seal. At the
// user's terminal it reseals when the seal matched before; headless, a change
// that is not only a lowering leaves the seal and the row says how to seal.
test("Given a matching seal, When the wizard writes workspaces.json, Then it reseals at a terminal and leaves it (with the command) headless", () => {
  for (const terminal of [true, false]) {
    const home = useConfigHome("wk-wizard-seal-", { seal: "manual" });
    try {
      const dir = home.configDir;
      const file = path.join(dir, "workspaces.json");
      writeFileSync(file, JSON.stringify({ workspaces: [wsEntry("work", "/work/**")] }));
      sealConfig(dir);
      const preview = buildSetupPreview(
        values({ workspaces: [wsEntry("work", "/work/**"), wsEntry("home", "/home/**")] }),
        { dir, env: {} },
      );
      const result = applySetupPreview(preview, {
        configDir: dir,
        home: home.home,
        cwd: dir,
        env: {},
        terminal,
      });
      const row = result.entries.find((entry) => entry.file === file);
      expect(row?.status, String(terminal)).toBe("Configured");
      expect(checkSeal(dir).state, String(terminal)).toBe(terminal ? "valid" : "broken");
      if (terminal) expect(row?.detail).toBeUndefined();
      else expect(row?.detail).toContain("workit workspace seal");
    } finally {
      home.restore();
    }
  }
});

// ---------------------------------------------------------------------------
// Issue #1385: inferred default workspace root + one-key newcomer setup
// ---------------------------------------------------------------------------

test("Given a git repo, a repo parent, a common home folder, or a fresh HOME, When inferWorkspaceRoot runs, Then it picks the expected root", () => {
  const dir = realpathSync(tempDir());
  try {
    const home = path.join(dir, "home");
    mkdirSync(home, { recursive: true });

    // 1. Explicit WORKIT_WORKSPACE_ROOT wins over everything.
    expect(
      inferWorkspaceRoot({
        cwd: home,
        home,
        env: { HOME: home, WORKIT_WORKSPACE_ROOT: "/explicit/root" },
      }),
    ).toBe("/explicit/root");

    // 2. Fresh empty HOME falls back to cwd (home).
    expect(inferWorkspaceRoot({ cwd: home, home, env: { HOME: home } })).toBe(home);

    // 3. Common project directory under HOME (preferring one that holds a git repo).
    const emptyProjects = path.join(home, "projects");
    const codeDir = path.join(home, "Code");
    const repoInCode = path.join(codeDir, "app");
    mkdirSync(emptyProjects, { recursive: true });
    mkdirSync(path.join(repoInCode, ".git"), { recursive: true });
    expect(inferWorkspaceRoot({ cwd: home, home, env: { HOME: home } })).toBe(codeDir);

    // Without repos in either, priority order picks projects over Code.
    rmSync(path.join(repoInCode, ".git"), { recursive: true, force: true });
    expect(inferWorkspaceRoot({ cwd: home, home, env: { HOME: home } })).toBe(emptyProjects);

    // 4. Inside a git repo (including a nested subdir) returns the repo's parent directory.
    const nested = path.join(repoInCode, "packages", "web");
    mkdirSync(path.join(repoInCode, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    expect(inferWorkspaceRoot({ cwd: repoInCode, home, env: { HOME: home } })).toBe(codeDir);
    expect(inferWorkspaceRoot({ cwd: nested, home, env: { HOME: home } })).toBe(codeDir);

    // 5. A folder directly holding git repos returns itself.
    expect(inferWorkspaceRoot({ cwd: codeDir, home, env: { HOME: home } })).toBe(codeDir);

    // 6. A custom non-home directory with no repos returns itself rather than leaking HOME.
    const customDir = path.join(dir, "custom");
    mkdirSync(customDir, { recursive: true });
    expect(inferWorkspaceRoot({ cwd: customDir, home, env: { HOME: home } })).toBe(customDir);

    // 7. A dotfiles repo (~/.git) never climbs above HOME to /Users or /home.
    const dotHome = path.join(dir, "dot-home");
    const dotProjects = path.join(dotHome, "projects");
    const dotSubdir = path.join(dotHome, "notes");
    mkdirSync(path.join(dotHome, ".git"), { recursive: true });
    mkdirSync(dotProjects, { recursive: true });
    mkdirSync(dotSubdir, { recursive: true });
    expect(inferWorkspaceRoot({ cwd: dotHome, home: dotHome, env: { HOME: dotHome } })).toBe(
      dotProjects,
    );
    expect(inferWorkspaceRoot({ cwd: dotSubdir, home: dotHome, env: { HOME: dotHome } })).toBe(
      dotSubdir,
    );
    // Without common project dirs, ~/.git falls back to HOME itself (never its parent dir).
    rmSync(dotProjects, { recursive: true, force: true });
    expect(inferWorkspaceRoot({ cwd: dotHome, home: dotHome, env: { HOME: dotHome } })).toBe(
      dotHome,
    );

    // 8. Symlinks pointing to directories are followed in common dirs and repo-child detection.
    const symHome = path.join(dir, "sym-home");
    const realProjects = path.join(dir, "external-projects");
    const realRepo = path.join(dir, "external-repo");
    mkdirSync(symHome, { recursive: true });
    mkdirSync(realProjects, { recursive: true });
    mkdirSync(path.join(realRepo, ".git"), { recursive: true });
    symlinkSync(realRepo, path.join(realProjects, "linked-repo"));
    symlinkSync(realProjects, path.join(symHome, "projects"));
    expect(inferWorkspaceRoot({ cwd: symHome, home: symHome, env: { HOME: symHome } })).toBe(
      path.join(symHome, "projects"),
    );
    expect(inferWorkspaceRoot({ cwd: realProjects, home: symHome, env: { HOME: symHome } })).toBe(
      realProjects,
    );
  } finally {
    clean(dir);
  }
});

test("Given a fresh HOME, When a newcomer presses one key (Enter) at the first screen and confirms, Then setup completes cleanly and workit doctor reports no failures", async () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-newcomer-")));
  const home = path.join(base, "home");
  const configDir = path.join(home, ".config", "workit");
  const bin = path.join(base, "bin");
  const stateDir = path.join(base, "state");
  for (const dir of [home, bin, stateDir]) mkdirSync(dir, { recursive: true });
  const nodeBin = process.env.PATH?.split(path.delimiter)
    .map((entry) => path.join(entry, "node"))
    .find(existsSync);
  const gitBin = process.env.PATH?.split(path.delimiter)
    .map((entry) => path.join(entry, "git"))
    .find(existsSync);
  const bunBin = process.env.PATH?.split(path.delimiter)
    .map((entry) => path.join(entry, "bun"))
    .find(existsSync);
  if (!nodeBin || !gitBin || !bunBin)
    throw new Error("node, git, and bun must be on PATH for newcomer fixture");
  symlinkSync(nodeBin, path.join(bin, "node"));
  symlinkSync(gitBin, path.join(bin, "git"));
  symlinkSync(bunBin, path.join(bin, "bun"));
  writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const prevRoot = process.env.WORKIT_WORKSPACE_ROOT;
  const prevCfg = process.env.WORKIT_CONFIG;
  const prevDev = process.env.WORKIT_DEV;
  const prevHome = process.env.HOME;
  const prevPath = process.env.PATH;
  const prevState = process.env.WORKIT_STATE_DIR;
  const prevCwd = process.cwd();
  const prevExit = process.exit;
  const prevLog = console.log;
  const prevStdin = process.stdin;
  const prevWrite = process.stdout.write;
  const prevStdoutIsTTY = (process.stdout as { isTTY?: boolean }).isTTY;
  const prevStdoutColumns = (process.stdout as { columns?: number }).columns;
  const prevStdoutRows = (process.stdout as { rows?: number }).rows;
  const chunks: string[] = [];
  let exitCode: number | undefined;

  try {
    delete process.env.WORKIT_WORKSPACE_ROOT;
    process.env.WORKIT_CONFIG = configDir;
    process.env.WORKIT_DEV = REPO_ROOT;
    process.env.WORKIT_STATE_DIR = stateDir;
    process.env.HOME = home;
    process.env.PATH = bin;
    process.chdir(home);

    const fakeStdin = new PassThrough() as PassThrough & {
      isTTY: boolean;
      ref(): void;
      unref(): void;
      setRawMode(enabled: boolean): void;
    };
    fakeStdin.isTTY = true;
    fakeStdin.ref = () => {};
    fakeStdin.unref = () => {};
    fakeStdin.setRawMode = () => {};

    process.stdin = fakeStdin as unknown as typeof process.stdin;
    (process.stdout as { isTTY: boolean }).isTTY = true;
    (process.stdout as { columns: number }).columns = 120;
    (process.stdout as { rows: number }).rows = 40;
    process.stdout.write = ((chunk: unknown, cb?: () => void) => {
      chunks.push(String(chunk));
      cb?.();
      return true;
    }) as typeof process.stdout.write;
    console.log = (...args: unknown[]) => {
      chunks.push(`${args.map(String).join(" ")}\n`);
    };
    process.exit = (code?: number) => {
      throw new ExitSentinel(code);
    };

    const { runInit } = await import("@/packages/workit-cli/src/index");
    const flush = async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      await new Promise((resolve) => setImmediate(resolve));
    };
    const running = runInit({
      withCli: false,
      detection: { ...emptyDetection(), opencode: { detected: true, configured: false } },
    });
    running.catch(() => {});
    await flush();

    // One key at the first screen (Enter = "Set up with the defaults") -> Review, then "y" to confirm.
    process.stdin.push("\r");
    await flush();
    process.stdin.push("y");
    await flush();

    try {
      await running;
    } catch (err) {
      if (!(err instanceof ExitSentinel)) throw err;
      exitCode = err.code;
    }

    expect(exitCode, chunks.join("")).toBe(0);
    expect(existsSync(path.join(configDir, "config.json"))).toBe(true);
    expect(existsSync(path.join(home, ".config", "opencode", "opencode.json"))).toBe(true);

    // Run doctor against the freshly set up HOME — zero failures.
    const report = runDoctor({
      host: "opencode",
      home,
      configDir,
      cwd: home,
      dev: REPO_ROOT,
      env: {
        HOME: home,
        PATH: bin,
        WORKIT_CONFIG: configDir,
        WORKIT_DEV: REPO_ROOT,
        WORKIT_STATE_DIR: stateDir,
        WORKIT_NO_YTRACK: "1",
        WORKIT_NO_PRESSURE_GATE: "1",
      },
    });
    expect(report.summary.failed, JSON.stringify(report.checks, null, 2)).toBe(0);
    expect(report.ok, JSON.stringify(report.checks, null, 2)).toBe(true);
  } finally {
    cleanupLiveInkInstances();
    if (prevRoot === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prevRoot;
    if (prevCfg === undefined) delete process.env.WORKIT_CONFIG;
    else process.env.WORKIT_CONFIG = prevCfg;
    if (prevDev === undefined) delete process.env.WORKIT_DEV;
    else process.env.WORKIT_DEV = prevDev;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevState === undefined) delete process.env.WORKIT_STATE_DIR;
    else process.env.WORKIT_STATE_DIR = prevState;
    process.chdir(prevCwd);
    process.exit = prevExit;
    console.log = prevLog;
    process.stdin = prevStdin;
    process.stdout.write = prevWrite;
    (process.stdout as { isTTY?: boolean }).isTTY = prevStdoutIsTTY;
    (process.stdout as { columns?: number }).columns = prevStdoutColumns;
    (process.stdout as { rows?: number }).rows = prevStdoutRows;
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

test("Given Change a step from Review, When earlier answers are modified and applied, Then the changed values are written to disk", () => {
  const base = realpathSync(tempDir());
  const home = path.join(base, "home");
  const configDir = path.join(base, "config");
  const rootA = path.join(base, "root-a");
  const rootB = path.join(base, "root-b");
  for (const dir of [home, configDir, rootA, rootB]) mkdirSync(dir, { recursive: true });
  const prevRoot = process.env.WORKIT_WORKSPACE_ROOT;
  const prevCfg = process.env.WORKIT_CONFIG;
  delete process.env.WORKIT_WORKSPACE_ROOT;
  process.env.WORKIT_CONFIG = configDir;
  try {
    let d = createInitialDraft(config(), {
      platforms: ["opencode"],
      cwd: rootA,
      home,
      env: { HOME: home },
    });
    expect(d.screen).toBe("start");
    expect(d.values.basePath).toBe(rootA);

    // Jump straight to summary via defaults, then open Change a step.
    d = reducer(d, { type: "chooseMode", mode: "defaults" });
    expect(d.screen).toBe("summary");

    // Change locale -> returns to summary.
    d = reducer(d, { type: "openChangeStep" });
    expect(d.screen).toBe("changeStep");
    d = reducer(d, { type: "jumpToStep", screen: "locale" });
    expect(d.screen).toBe("locale");
    d = reducer(d, { type: "set", field: "locale", value: "es-CL" });
    d = reducer(d, { type: "next" });
    expect(d.screen).toBe("summary");

    // Change branchPreset -> returns to summary.
    d = reducer(d, { type: "openChangeStep" });
    d = reducer(d, { type: "jumpToStep", screen: "branchPreset" });
    d = reducer(d, { type: "set", field: "branchPreset", value: "github-flow" });
    d = reducer(d, { type: "next" });
    expect(d.screen).toBe("summary");

    // Change vcsProvider -> returns to summary.
    d = reducer(d, { type: "openChangeStep" });
    d = reducer(d, { type: "jumpToStep", screen: "vcs" });
    d = reducer(d, { type: "set", field: "vcsProvider", value: "github" });
    d = reducer(d, { type: "next" });
    expect(d.screen).toBe("summary");

    // Change basePath -> returns to summary.
    d = reducer(d, { type: "openChangeStep" });
    d = reducer(d, { type: "jumpToStep", screen: "basePath" });
    d = reducer(d, { type: "set", field: "basePath", value: rootB });
    d = reducer(d, { type: "next" });
    expect(d.screen).toBe("summary");

    // Apply and verify the changed values are written to disk.
    d = reducer(d, { type: "apply" });
    expect(d.screen).toBe("exit");
    expect(d.cancelled).toBe(false);

    const preview = buildSetupPreview(
      { ...d.values, platforms: [] },
      { dir: configDir, cwd: resolveBasePath(d.values, {}), env: {} },
    );
    expect(preview.ok).toBe(true);
    const result = applySetupPreview(preview, {
      configDir,
      home,
      cwd: resolveBasePath(d.values, {}),
      env: {},
    });
    expect(result.ok).toBe(true);

    const writtenConfig = JSON.parse(readFileSync(path.join(configDir, "config.json"), "utf8"));
    expect(writtenConfig.locale).toBe("es-CL");
    expect(writtenConfig.branchPolicy.preset).toBe("github-flow");
    const writtenVcs = JSON.parse(readFileSync(path.join(configDir, "vcs.json"), "utf8"));
    expect(writtenVcs.provider).toBe("github");
  } finally {
    if (prevRoot === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prevRoot;
    if (prevCfg === undefined) delete process.env.WORKIT_CONFIG;
    else process.env.WORKIT_CONFIG = prevCfg;
    clean(base);
  }
});

test("Given Change a step from Review, When backing out after invalid or partial edits, Then the snapshot restores cleanly without bypassing validation", () => {
  const base = realpathSync(tempDir());
  const home = path.join(base, "home");
  const rootA = path.join(base, "root-a");
  mkdirSync(home, { recursive: true });
  mkdirSync(rootA, { recursive: true });
  const prevRoot = process.env.WORKIT_WORKSPACE_ROOT;
  delete process.env.WORKIT_WORKSPACE_ROOT;
  try {
    let d = createInitialDraft(config(), {
      platforms: ["opencode"],
      cwd: rootA,
      home,
      env: { HOME: home },
    });
    d = reducer(d, { type: "chooseMode", mode: "defaults" });
    expect(d.screen).toBe("summary");

    // 1. localeOther: invalid custom locale, Esc -> locale, b -> changeStep reverts locale & errors.
    d = reducer(d, { type: "openChangeStep" });
    d = reducer(d, { type: "jumpToStep", screen: "locale" });
    d = reducer(d, { type: "pickOther" });
    expect(d.screen).toBe("localeOther");
    d = reducer(d, { type: "set", field: "locale", value: "en_US" });
    expect(d.errors.locale).toBeDefined();
    d = reducer(d, { type: "back" }); // localeOther -> locale
    expect(d.screen).toBe("locale");
    d = reducer(d, { type: "back" }); // locale -> changeStep (restores snapshot)
    expect(d.screen).toBe("changeStep");
    expect(d.values.locale).toBe("en");
    expect(d.errors).toEqual({});

    // 2. youtrack: invalid URL, Esc -> issueTracker, b -> changeStep reverts baseUrl & tracker.
    d = reducer(d, { type: "jumpToStep", screen: "issueTracker" });
    d = reducer(d, { type: "set", field: "issueTracker", value: "youtrack" });
    d = reducer(d, { type: "next" }); // -> youtrack
    expect(d.screen).toBe("youtrack");
    d = reducer(d, { type: "set", field: "baseUrl", value: "http://insecure.example" });
    expect(d.errors.baseUrl).toBeDefined();
    d = reducer(d, { type: "back" }); // youtrack -> issueTracker
    expect(d.screen).toBe("issueTracker");
    d = reducer(d, { type: "back" }); // issueTracker -> changeStep (restores snapshot)
    expect(d.screen).toBe("changeStep");
    expect(d.values.baseUrl).toBe("");
    expect(d.errors).toEqual({});

    // 3. basePath: invalid path, Esc -> changeStep reverts basePath & errors.
    d = reducer(d, { type: "jumpToStep", screen: "basePath" });
    d = reducer(d, { type: "set", field: "basePath", value: "relative/not-valid" });
    expect(d.errors.basePath).toBeDefined();
    d = reducer(d, { type: "back" }); // basePath -> changeStep (restores snapshot)
    expect(d.screen).toBe("changeStep");
    expect(d.values.basePath).toBe(rootA);
    expect(d.errors).toEqual({});

    // 4. branchAllowed: switch to custom, clear allowed patterns, Esc -> branchPreset, b -> changeStep reverts preset & allowed.
    d = reducer(d, { type: "jumpToStep", screen: "branchPreset" });
    d = reducer(d, { type: "set", field: "branchPreset", value: "custom" });
    d = reducer(d, { type: "next" }); // -> branchAllowed
    expect(d.screen).toBe("branchAllowed");
    d = reducer(d, { type: "set", field: "branchAllowed", value: "" });
    expect(d.errors.branchAllowed).toBeDefined();
    d = reducer(d, { type: "back" }); // branchAllowed -> branchPreset
    expect(d.screen).toBe("branchPreset");
    d = reducer(d, { type: "back" }); // branchPreset -> changeStep (restores snapshot)
    expect(d.screen).toBe("changeStep");
    expect(d.values.branchPreset).toBe("gitflow");
    expect(d.values.branchAllowed).toContain("feature/*");
    expect(d.errors).toEqual({});

    // 5. platforms: clear all platforms, b -> changeStep reverts platforms.
    d = reducer(d, { type: "jumpToStep", screen: "platforms" });
    d = reducer(d, { type: "set", field: "platforms", value: [] });
    d = reducer(d, { type: "back" }); // platforms -> changeStep (restores snapshot)
    expect(d.screen).toBe("changeStep");
    expect(d.values.platforms).toEqual(["opencode"]);
    expect(d.errors).toEqual({});
  } finally {
    if (prevRoot === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prevRoot;
    clean(base);
  }
});
