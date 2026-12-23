import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  statSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applySetupPreview,
  buildSetupPreview,
  type SetupPreviewInput,
  type SetupResult,
} from "@/packages/workit-cli/src/admin/setup";
import { isolatedEnv } from "@/test/shared/helpers/packages";

// Task 14 apply/verify (WZ-09, WZ-10, WZ-13-WZ-15; CA-08, CA-13, CA-14, CA-31):
// applySetupPreview applies ONLY the reviewed mutations with package-native
// registration/assets, reports every platform/file independently, preserves
// unrelated user config byte-for-byte, never clobbers credentials, and verifies
// the result with the shared offline doctor. Partial platform failures propagate
// to a nonzero exitCode.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Apply runs the offline doctor after each host write (git/node probes);
// single tests measured past bun's 5 s default on a loaded machine.
setDefaultTimeout(process.platform === "win32" ? 60_000 : 20_000);

const tempDir = (prefix: string) => mkdtempSync(path.join(os.tmpdir(), prefix));
const clean = (dir: string) => rmSync(dir, { recursive: true, force: true });

const values = (over: Partial<SetupPreviewInput> = {}): SetupPreviewInput => ({
  platforms: ["opencode"],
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

// No real ytrack: one on the developer's PATH would write its own state under the temp home.
const envFor = (home: string, configDir: string) =>
  isolatedEnv(home, { WORKIT_CONFIG: configDir, WORKIT_NO_YTRACK: "1" });

const wsEntry = (name: string, glob: string) => ({
  name,
  glob,
  vcs: { provider: "gitlab" as const, defaultTargetBranch: "main" },
});

const opts = (
  home: string,
  configDir: string,
  over: { dev?: string; cwd?: string; env?: Record<string, string> } = {},
) => ({
  home,
  configDir,
  dev: over.dev ?? repoRoot,
  cwd: over.cwd ?? configDir,
  env: over.env ?? envFor(home, configDir),
});

const apply = (dir: string, home: string, over: Partial<SetupPreviewInput> = {}): SetupResult =>
  applySetupPreview(
    buildSetupPreview(values(over), { dir, cwd: dir, env: {}, home }),
    opts(home, dir),
  );

const statusOf = (result: SetupResult, file: string): string | undefined =>
  result.entries.find((e) => e.file === file)?.status;

const suffixStatus = (result: SetupResult, suffix: string): string[] =>
  result.entries.filter((e) => e.file.endsWith(suffix)).map((e) => e.status);

test("selected OpenCode applies, registers package-native assets, doctor verifies (WZ-13/CA-31)", () => {
  const home = tempDir("workit-install-home-");
  const dir = tempDir("workit-install-cfg-");
  try {
    const result = apply(dir, home, { platforms: ["opencode"] });
    expect(result.ok, JSON.stringify(result.entries)).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.entries.some((e) => e.status === "Failed")).toBe(false);
    expect(statusOf(result, path.join(dir, "config.json"))).toBe("Installed");

    const opencodeCfg = path.join(home, ".config", "opencode", "opencode.json");
    expect(statusOf(result, opencodeCfg)).toBe("Installed");
    const cfg = JSON.parse(readFileSync(opencodeCfg, "utf8"));
    expect(cfg.plugins).toContain(`file://${repoRoot}/packages/workit-opencode/src/plugin.ts`);

    // doctor verified the just-written registration (offline, installer-scoped)
    expect(result.doctor.length).toBe(1);
    for (const report of result.doctor) {
      expect(report.exitCode, `${report.host}: ${JSON.stringify(report.checks)}`).toBe(0);
    }
  } finally {
    clean(home);
    clean(dir);
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given a read-only opencode.json, When setup applies, Then its row fails saying so and the file keeps its bytes and mode",
  () => {
    const home = tempDir("workit-install-home-");
    const dir = tempDir("workit-install-cfg-");
    const opencodeCfg = path.join(home, ".config", "opencode", "opencode.json");
    try {
      mkdirSync(path.dirname(opencodeCfg), { recursive: true });
      writeFileSync(opencodeCfg, '{"model":"m"}');
      chmodSync(opencodeCfg, 0o400);
      const row = apply(dir, home).entries.find((e) => e.file === opencodeCfg);
      expect(row?.status).toBe("Failed");
      expect(row?.detail).toContain("is read-only");
      expect(readFileSync(opencodeCfg, "utf8")).toBe('{"model":"m"}');
      expect(statSync(opencodeCfg).mode & 0o777).toBe(0o400);
    } finally {
      clean(home);
      clean(dir);
    }
  },
);

test("selected OpenCode configures idempotently; second apply changes nothing (WZ-14)", () => {
  const home = tempDir("workit-install-home-");
  const dir = tempDir("workit-install-cfg-");
  try {
    const first = apply(dir, home, { platforms: ["opencode"] });
    expect(first.ok, JSON.stringify(first.entries)).toBe(true);
    expect(first.exitCode).toBe(0);

    const files = [
      path.join(dir, "config.json"),
      path.join(home, ".config", "opencode", "opencode.json"),
    ];
    const before: Record<string, string> = Object.fromEntries(
      files.map((f) => [f, readFileSync(f, "utf8")]),
    );

    const second = apply(dir, home, { platforms: ["opencode"] });
    expect(second.ok, JSON.stringify(second.entries)).toBe(true);
    expect(second.entries.some((e) => e.status === "Failed")).toBe(false);
    for (const file of files) {
      expect(statusOf(second, file)).toBe("Skipped");
      expect(readFileSync(file, "utf8")).toBe(before[file]); // byte-for-byte
    }
  } finally {
    clean(home);
    clean(dir);
  }
});

test("unrelated config is preserved byte-for-byte; credentials never clobbered (CA-13/WZ-05)", () => {
  const home = tempDir("workit-install-home-");
  const dir = tempDir("workit-install-cfg-");
  try {
    mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
    const opencodeCfg = path.join(home, ".config", "opencode", "opencode.json");
    writeFileSync(opencodeCfg, JSON.stringify({ model: "gpt-5", theme: "dark", custom: { a: 1 } }));
    const unrelated = path.join(home, ".config", "opencode", "keys.json");
    writeFileSync(unrelated, '{"apiKey":"should-not-change"}\n');

    const result = apply(dir, home, { platforms: ["opencode"] });
    expect(result.ok, JSON.stringify(result.entries)).toBe(true);

    // unrelated keys round-trip JSON-identical; only the plugin pin was added
    const cfg = JSON.parse(readFileSync(opencodeCfg, "utf8"));
    expect(cfg.model).toBe("gpt-5");
    expect(cfg.theme).toBe("dark");
    expect(cfg.custom).toEqual({ a: 1 });
    expect(cfg.plugins).toBeDefined();
    // a file the apply never touches stays byte-identical
    expect(readFileSync(unrelated, "utf8")).toBe('{"apiKey":"should-not-change"}\n');
  } finally {
    clean(home);
    clean(dir);
  }
});

test("file-vs-ignore: existing files merged/skipped, new files created (WZ-05/CA-13)", () => {
  const home = tempDir("workit-install-home-");
  const dir = tempDir("workit-install-cfg-");
  try {
    // existing youtrack.json with unrelated keys + a real token (must survive)
    const ytJson = path.join(dir, "youtrack.json");
    const ytToken = path.join(dir, "youtrack.token");
    writeFileSync(
      ytJson,
      JSON.stringify({
        baseUrl: "https://org.youtrack.cloud",
        meetingIssue: "ORG-1",
        customKey: "kept",
      }),
    );
    writeFileSync(ytToken, "perm_supersecret\n", { mode: 0o600 });

    const result = apply(dir, home, {
      platforms: ["opencode"],
      baseUrl: "https://new.example.com",
      vcsProvider: "gitlab",
    });
    expect(result.ok, JSON.stringify(result.entries)).toBe(true);

    // existing youtrack.json merged — unrelated keys preserved, baseUrl updated
    expect(statusOf(result, ytJson)).toBe("Configured");
    const merged = JSON.parse(readFileSync(ytJson, "utf8"));
    expect(merged.meetingIssue).toBe("ORG-1");
    expect(merged.customKey).toBe("kept");
    expect(merged.baseUrl).toBe("https://new.example.com");

    // existing token byte-for-byte preserved and reported Skipped
    expect(statusOf(result, ytToken)).toBe("Skipped");
    expect(readFileSync(ytToken, "utf8")).toBe("perm_supersecret\n");

    // VCS authentication uses glab; no new provider token file is created.
    const glToken = path.join(dir, "gitlab.token");
    expect(statusOf(result, glToken)).toBeUndefined();
    expect(existsSync(glToken)).toBe(false);
  } finally {
    clean(home);
    clean(dir);
  }
});

test("packaged hygiene assets are applied without overwriting existing files (CA-08)", () => {
  const home = tempDir("workit-install-home-");
  const dir = tempDir("workit-install-cfg-");
  const project = realpathSync(tempDir("workit-install-project-"));
  expect(spawnSync("git", ["init", "-q"], { cwd: project }).status).toBe(0);
  try {
    writeFileSync(path.join(project, ".gitignore"), "# existing\n", "utf8");
    const result = applySetupPreview(
      buildSetupPreview(values({ platforms: [], applyProject: true }), {
        dir,
        cwd: project,
        env: {},
      }),
      opts(home, dir, { cwd: project }),
    );
    expect(result.ok, JSON.stringify(result.entries)).toBe(true);
    expect(existsSync(path.join(project, "CHANGELOG.md"))).toBe(true);
    expect(readFileSync(path.join(project, "CHANGELOG.md"), "utf8")).toContain("# Changelog");
    const gitignore = readFileSync(path.join(project, ".gitignore"), "utf8");
    expect(gitignore).toContain("# existing");
    expect(gitignore).toContain("docs/*/sdd/");
    expect(suffixStatus(result, "CHANGELOG.md")).toContain("Installed");
    expect(statusOf(result, path.join(project, ".gitignore"))).toBe("Configured");
  } finally {
    clean(home);
    clean(dir);
    clean(project);
  }
});

test("corrupted platform config is preserved, not overwritten (CA-14)", () => {
  const home = tempDir("workit-install-home-");
  const dir = tempDir("workit-install-cfg-");
  try {
    const opencodeCfg = path.join(home, ".config", "opencode", "opencode.json");
    mkdirSync(path.dirname(opencodeCfg), { recursive: true });
    writeFileSync(opencodeCfg, "{ not valid json");

    const result = apply(dir, home, { platforms: ["opencode"] });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(statusOf(result, opencodeCfg)).toBe("Failed");
    expect(readFileSync(opencodeCfg, "utf8")).toBe("{ not valid json");
  } finally {
    clean(home);
    clean(dir);
  }
});

test("blocked preview → exitCode 1, Failed entries, nothing written (WZ-06/CA-22)", () => {
  const home = tempDir("workit-install-home-");
  const dir = tempDir("workit-install-cfg-");
  try {
    writeFileSync(path.join(dir, "youtrack.json"), "{ not json");
    const preview = buildSetupPreview(values(), { dir, cwd: dir, env: {} });
    expect(preview.ok).toBe(false);
    const result = applySetupPreview(preview, opts(home, dir));
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.entries.length).toBeGreaterThan(0);
    expect(result.entries.every((e) => e.status === "Failed")).toBe(true);
    expect(existsSync(path.join(home, ".config", "opencode", "opencode.json"))).toBe(false);
  } finally {
    clean(home);
    clean(dir);
  }
});

test("unreadable platform config is Failed with the path, never rewritten (EACCES)", () => {
  // root bypasses file permissions and win32 chmod is not advisory — skip both.
  if (
    process.platform === "win32" ||
    (typeof process.getuid === "function" && process.getuid() === 0)
  ) {
    return;
  }
  const home = tempDir("workit-install-eacces-");
  const dir = tempDir("workit-install-eacces-cfg-");
  const opencodeCfg = path.join(home, ".config", "opencode", "opencode.json");
  const original = JSON.stringify({ model: "gpt-5" });
  try {
    mkdirSync(path.dirname(opencodeCfg), { recursive: true });
    writeFileSync(opencodeCfg, original, "utf8");
    chmodSync(opencodeCfg, 0o000);

    const result = apply(dir, home, { platforms: ["opencode"] });
    expect(result.ok, JSON.stringify(result.entries)).toBe(false);
    expect(result.exitCode).toBe(1);
    const entry = result.entries.find((e) => e.file === opencodeCfg);
    expect(entry?.status).toBe("Failed");
    // macOS's temp dir is a symlink, and the write goes to the real file.
    expect(entry?.detail).toContain(realpathSync(opencodeCfg));
    // no write attempt: the original bytes are untouched once perms are restored
    chmodSync(opencodeCfg, 0o644);
    expect(readFileSync(opencodeCfg, "utf8")).toBe(original);
  } finally {
    try {
      chmodSync(opencodeCfg, 0o644);
    } catch {
      /* file may already be gone */
    }
    clean(home);
    clean(dir);
  }
});

// ---------------------------------------------------------------------------
// Task 28 (AR-09/AR-10, CA-39): preview/apply parity and custom credential
// paths. Every file Apply changes must have been previewed as a mutation, and
// existing configured token paths + bytes stay authoritative.
// ---------------------------------------------------------------------------

const treeFiles = (root: string): Map<string, string> => {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else out.set(p, readFileSync(p, "utf8"));
    }
  };
  walk(root);
  return out;
};

const collectTree = (...roots: string[]): Map<string, string> => {
  const map = new Map<string, string>();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const [p, content] of treeFiles(root)) map.set(p, content);
  }
  return map;
};

test("preview/apply parity: every Apply write was previewed, exactly (AR-09/CA-39)", () => {
  const home = tempDir("workit-parity-home-");
  const dir = realpathSync(tempDir("workit-parity-cfg-"));
  expect(spawnSync("git", ["init", "-q"], { cwd: dir }).status).toBe(0);
  try {
    const preview = buildSetupPreview(
      values({
        platforms: ["opencode"],
        baseUrl: "https://yt.example.com",
        vcsProvider: "gitlab",
        workspaces: [wsEntry("work", "/work/**")],
        applyProject: true,
      }),
      { dir, cwd: dir, env: {}, home },
    );
    expect(preview.ok, JSON.stringify(preview.blocked)).toBe(true);

    // content classes: the preview covers every write class Apply performs
    const types = new Set(preview.mutations.map((m) => m.type));
    for (const t of [
      "create-file",
      "merge-json",
      "update-workspaces",
      "append-gitignore",
      "register-platform",
    ]) {
      expect(types.has(t as never), `preview must plan a ${t} write`).toBe(true);
    }

    const before = collectTree(home, dir);
    const result = applySetupPreview(preview, opts(home, dir));
    expect(result.ok, JSON.stringify(result.entries)).toBe(true);
    const after = collectTree(home, dir);

    const changed = [...after.entries()].filter(([p, c]) => {
      const prev = before.get(p);
      return prev === undefined || prev !== c;
    });
    // nothing was deleted by Apply
    for (const p of before.keys()) {
      expect(existsSync(p), `Apply deleted ${p}`).toBe(true);
    }

    // every changed path was previewed, and every previewed mutation changed
    // its path: exact equality in both directions
    const previewedPaths = new Set(preview.mutations.map((m) => m.path));
    const changedPaths = new Set(changed.map(([p]) => p));
    expect([...changedPaths].filter((p) => !previewedPaths.has(p))).toEqual([]);
    expect(changedPaths).toEqual(previewedPaths);
  } finally {
    clean(home);
    clean(dir);
  }
});

test("custom credential paths and canary bytes survive Apply (AR-10)", () => {
  const home = tempDir("workit-token-home-");
  const dir = tempDir("workit-token-cfg-");
  try {
    const ytJson = path.join(dir, "youtrack.json");
    const vcsJson = path.join(dir, "vcs.json");
    const customYt = path.join(dir, "secrets", "yt.token");
    const customGl = path.join(dir, "secrets", "gl.token");
    const customGh = path.join(dir, "secrets", "gh.token");
    mkdirSync(path.join(dir, "secrets"), { recursive: true });
    writeFileSync(
      ytJson,
      JSON.stringify({
        baseUrl: "https://org.example.com",
        tokenFile: customYt,
        meetingIssue: "ORG-1",
      }),
      "utf8",
    );
    writeFileSync(customYt, "canary-yt-123\n", { mode: 0o600 });
    writeFileSync(
      vcsJson,
      JSON.stringify({
        provider: "gitlab",
        gitlab: { host: "gitlab.example.com", tokenFile: customGl },
        github: { tokenFile: customGh },
      }),
      "utf8",
    );
    writeFileSync(customGl, "canary-gl-123\n", { mode: 0o600 });
    writeFileSync(customGh, "canary-gh-123\n", { mode: 0o600 });

    const result = apply(dir, home, {
      platforms: ["opencode"],
      baseUrl: "https://new.example.com",
      vcsProvider: "gitlab",
    });
    expect(result.ok, JSON.stringify(result.entries)).toBe(true);

    // configs still point at the custom paths; unrelated keys preserved
    const yt = JSON.parse(readFileSync(ytJson, "utf8")) as Record<string, unknown>;
    expect(yt.tokenFile).toBe(customYt);
    expect(yt.meetingIssue).toBe("ORG-1");
    expect(yt.baseUrl).toBe("https://new.example.com");
    const vcs = JSON.parse(readFileSync(vcsJson, "utf8")) as {
      gitlab: { tokenFile: string };
      github: { tokenFile: string };
    };
    expect(vcs.gitlab.tokenFile).toBe(customGl);
    expect(vcs.github.tokenFile).toBe(customGh);

    // canary bytes stay intact; only the YouTrack token is an active credential.
    for (const [p, bytes] of [
      [customYt, "canary-yt-123\n"],
      [customGl, "canary-gl-123\n"],
    ] as const) {
      expect(readFileSync(p, "utf8")).toBe(bytes);
      expect(result.entries.some((e) => e.file === p && e.status === "Skipped")).toBe(
        p === customYt,
      );
    }
    // no default token files were created next to the configs
    for (const def of [path.join(dir, "youtrack.token"), path.join(dir, "gitlab.token")]) {
      expect(existsSync(def)).toBe(false);
    }
  } finally {
    clean(home);
    clean(dir);
  }
});

test("apply fails fast when apply options differ from preview options (AR-13)", () => {
  const homeA = tempDir("workit-contract-a-");
  const homeB = tempDir("workit-contract-b-");
  const dir = tempDir("workit-contract-cfg-");
  try {
    const preview = buildSetupPreview(values({ platforms: ["opencode"] }), {
      dir,
      cwd: dir,
      env: {},
      home: homeA,
    });
    expect(preview.ok, JSON.stringify(preview.blocked)).toBe(true);
    const platformMutations = preview.mutations.filter((m) => m.type === "register-platform");
    expect(platformMutations.length).toBe(1);
    for (const m of platformMutations) {
      expect(m.path.startsWith(homeA)).toBe(true);
    }

    // Apply with DIFFERENT options (a different home): the reviewed mutation
    // paths are homeA paths, the apply-time resolution points at homeB. Apply
    // must refuse the write (Failed) — it must never write an unreviewed path.
    const result = applySetupPreview(preview, opts(homeB, dir));
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    for (const m of platformMutations) {
      const entry = result.entries.find((e) => e.file === m.path);
      expect(entry?.status, `mutation ${m.type}:${m.path}`).toBe("Failed");
    }
    for (const root of [homeA, homeB]) {
      expect(existsSync(path.join(root, ".config", "opencode", "opencode.json"))).toBe(false);
    }
  } finally {
    clean(homeA);
    clean(homeB);
    clean(dir);
  }
});
