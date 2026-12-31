import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { RELEASE_PACKAGES, TAG_PREFIX } from "@/packages/workit-core/scripts/analyze-release-scope";
import { PROGRAM_TARGETS } from "@/packages/workit-core/src/core/program-bin.mjs";
import { REPO_ROOT } from "@/test/shared/helpers/packages";

// Task 24 release-orchestration gate (AR-01/AR-02, CA-33/CA-44): the real
// release job must build every adapter and pass the pack-only candidate gate
// BEFORE semantic-release can publish. A clean checkout carries no generated
// dist/ into CI, and no dependency/protocol check may run only after a package
// could already have been published.

const read = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), "utf8");
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- caller-typed JSON fixture reader
const json = <T>(rel: string) => JSON.parse(read(rel)) as T;

const ADAPTERS = [
  "workit-mcp",
  "workit-opencode",
  "workit-codex",
  "workit-antigravity",
  "workit-cli",
  "workit-claude-code",
] as const;

test(
  "a clean checkout tracks no generated adapter dist/ files (CA-33)",
  () => {
    const tracked = spawnSync("git", ["ls-files", ...ADAPTERS.map((a) => `packages/${a}/dist`)], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(tracked.status).toBe(0);
    expect(tracked.stdout.trim(), tracked.stderr).toBe("");
  },
  { timeout: 60_000 },
);

test(
  "root scripts build the three adapters and run the pack-only gate (AR-02)",
  () => {
    const scripts = json<{ scripts: Record<string, string> }>("package.json").scripts;
    expect(scripts.build).toBeTruthy();
    for (const adapter of ADAPTERS) {
      expect(scripts.build).toContain(`packages/${adapter}/scripts/build.ts`);
    }
    expect(scripts["verify:release-candidate"]).toBeTruthy();
    expect(scripts["verify:release-candidate"]).toContain("scripts/verify-release-candidate.ts");

    // The gate script itself is pack-only: it runs the candidate pack and never
    // invokes a publication command (RL-08/CA-30).
    const gate = read("scripts/verify-release-candidate.ts")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(gate).toContain("packReleaseCandidate");
    expect(gate).not.toMatch(
      /\b(?:npm|npx|bun)\s+(?:publish|login|adduser)\b|\bgit\s+(?:push|tag)\b/,
    );
  },
  { timeout: 60_000 },
);

test(
  "release job order is install → build → candidate gate → semantic-release, and Release is last (AR-01/CA-33)",
  () => {
    const wf = Bun.YAML.parse(read(".github/workflows/release.yml")) as {
      jobs: {
        release: {
          steps: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
        };
      };
    };
    const steps = wf.jobs.release.steps.map((s) => s.name ?? s.run ?? "");
    const order = ["Install dependencies", "Build adapters", "Verify release candidate", "Release"];
    const idx = order.map((name) => steps.indexOf(name));
    expect(idx[0], steps.join(" | ")).toBeGreaterThanOrEqual(0);
    for (let i = 1; i < idx.length; i++) {
      expect(idx[i], steps.join(" | ")).toBeGreaterThan(idx[i - 1]);
    }
    // No dependency/protocol check may appear only after a package could
    // already have been published (AR-01), and nothing follows the release.
    expect(idx[3], steps.join(" | ")).toBe(steps.length - 1);
    expect(wf.jobs.release.steps[idx[1]].run).toContain("bun run build");
    expect(wf.jobs.release.steps[idx[2]].run).toContain("bun run verify:release-candidate");
    // `npm version` must not reinstall the workspace: on a major bump it would
    // install the previous release under packages/*/node_modules and the
    // prepare-time build would bundle it (8.0.0).
    expect(wf.jobs.release.steps[idx[3]].env?.NPM_CONFIG_WORKSPACES_UPDATE).toBe("false");
  },
  { timeout: 60_000 },
);

// AR-15 after W2.34: the released version lives in the release job's own
// checkout, never in a commit back to main. Before, every release opened and
// auto-merged a `chore(release): sync manifests` PR; strict branch protection
// then left every open PR BEHIND (one rebase and ~25 min of CI per PR per
// release). test/workit-core/release-versions.test.ts proves the published
// manifests still carry the tag's version.
test(
  "a release writes nothing back to main: no sync commit, branch or PR (AR-15)",
  () => {
    const release = read(".github/workflows/release.yml");
    const wf = Bun.YAML.parse(release) as {
      on: { workflow_call: { secrets?: Record<string, unknown> } | null };
      jobs: { release: { steps: Array<{ run?: string }> } };
    };
    const runs = wf.jobs.release.steps.map((s) => s.run ?? "").join("\n");
    expect(runs).not.toMatch(/\bgit\s+(?:commit|push|checkout\s+-b)\b|\bgh\s+pr\b/);
    expect(release).not.toContain("sync-release-manifests");
    expect(release).not.toContain("manifest-sync");
    // The PAT existed only to open the sync PR with CI-triggering events, and
    // npm auth is trusted publishing: the release takes no secret at all.
    expect(wf.on.workflow_call?.secrets ?? {}).toEqual({});
    expect(read(".github/workflows/ci.yml")).not.toContain("RELEASE_SYNC_TOKEN");
    expect(
      existsSync(path.join(REPO_ROOT, ".github/workflows/cleanup-manifest-sync-branch.yml")),
    ).toBe(false);

    // Who sets the version: one @semantic-release/npm bumper per published
    // package (never publishing, never committing), no @semantic-release/git.
    const cfg = require(path.resolve(REPO_ROOT, "release.config.cjs")) as { plugins: unknown[] };
    const names = cfg.plugins.map((p) => (Array.isArray(p) ? String(p[0]) : String(p)));
    expect(names).not.toContain("@semantic-release/git");
    const bumped = cfg.plugins
      .filter((p) => Array.isArray(p) && p[0] === "@semantic-release/npm")
      .map((p) => (p as [string, { pkgRoot: string }])[1].pkgRoot);
    expect(bumped.toSorted()).toEqual(RELEASE_PACKAGES.map((pkg) => `packages/${pkg}`).toSorted());

    // The publish entry point checks every manifest against the tag on HEAD
    // before it publishes anything.
    const publish = read("packages/workit-core/scripts/publish-changed-packages.ts");
    const main = publish.slice(publish.indexOf("if (import.meta.main)"));
    expect(main.indexOf("releaseVersionProblems(")).toBeGreaterThan(0);
    expect(main.indexOf("releaseVersionProblems(")).toBeLessThan(main.indexOf("publishChanged("));
  },
  { timeout: 60_000 },
);

// npm trusted publishing (2026-11-07: the NPMJS token was rejected with a 404
// on PUT and npm drops bypass-2FA tokens for direct publish). npm
// authenticates the publish through the job's OIDC token; npmjs.com trusts the
// CALLING workflow (ci.yml), so both it and release.yml grant id-token.
test(
  "releases publish through npm trusted publishing: OIDC, no npm token, npm >= 11.21",
  () => {
    type Job = {
      permissions?: Record<string, string>;
      secrets?: unknown;
      steps?: Array<{ name?: string; run?: string; with?: Record<string, unknown> }>;
    };
    const releaseText = read(".github/workflows/release.yml");
    const release = Bun.YAML.parse(releaseText) as { jobs: { release: Job } };
    const ci = Bun.YAML.parse(read(".github/workflows/ci.yml")) as { jobs: { release: Job } };

    // No step, env or input carries an npm token into the publish path.
    const code = releaseText
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(code).not.toMatch(/NPMJS|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/);
    expect(ci.jobs.release.secrets).toBeUndefined();
    expect(read(".github/workflows/ci.yml")).not.toContain("secrets.NPMJS");

    expect(release.jobs.release.permissions?.["id-token"]).toBe("write");
    expect(ci.jobs.release.permissions?.["id-token"]).toBe("write");

    // setup-node's registry-url writes an `_authToken=${NODE_AUTH_TOKEN}` line
    // that would stand in for OIDC.
    const steps = release.jobs.release.steps ?? [];
    for (const step of steps) expect(step.with?.["registry-url"]).toBeUndefined();

    // Node 24.20.0 bundles npm 11.19.0; OIDC dist-tag needs 11.21.0. The npm
    // upgrade and the printed version check both run before the release.
    const names = steps.map((s) => s.name ?? "");
    const install = names.indexOf("Install npm with trusted publishing");
    const check = names.indexOf("Check npm version");
    expect(install, names.join(" | ")).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(install);
    expect(check).toBeLessThan(names.indexOf("Release"));
    const pinned = /npm@(\d+)\.(\d+)\.(\d+)/.exec(steps[install].run ?? "");
    expect(pinned).not.toBeNull();
    const [major, minor] = [Number(pinned?.[1]), Number(pinned?.[2])];
    expect(major > 11 || (major === 11 && minor >= 21)).toBe(true);
    expect(steps[check].run).toContain("npm --version");
    expect(steps[check].run).toContain("11.21.0");
  },
  { timeout: 60_000 },
);

// Trusted publishing (and provenance) checks that each package's
// repository.url names the repo the workflow runs in.
test("every released package names this repo and its directory as repository", () => {
  for (const pkg of RELEASE_PACKAGES) {
    const manifest = json<{ repository?: unknown }>(`packages/${pkg}/package.json`);
    expect(manifest.repository, pkg).toEqual({
      type: "git",
      url: "git+https://github.com/BrainerVirus/workit.git",
      directory: `packages/${pkg}`,
    });
  }
});

test(
  "rewrite runs before npm package verification and after version assignment (AR-02)",
  () => {
    const config = read("release.config.cjs");
    const npmFirst = config.indexOf("@semantic-release/npm");
    const npmLast = config.lastIndexOf("@semantic-release/npm");
    const verify = config.indexOf("verifyConditionsCmd");
    // The rewrite's own prepareCmd (`workit changelog release` has one too, earlier).
    const prepare = config.search(
      /prepareCmd:\s*"bun packages\/workit-core\/scripts\/rewrite-workspace-deps\.ts/,
    );
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(prepare).toBeGreaterThanOrEqual(0);
    // verify-time rewrite is listed BEFORE the first npm plugin, so package
    // verification never sees a workspace:* manifest.
    expect(verify).toBeLessThan(npmFirst);
    // prepare-time rewrite is listed AFTER the last npm plugin, so it runs after
    // the semantic-release version bumps and rewrites to the released version.
    expect(prepare).toBeGreaterThan(npmLast);
    expect(config.match(/rewrite-workspace-deps\.ts/g) ?? []).toHaveLength(2);
    // Bundles embed the package version, so they are rebuilt AFTER the bump;
    // otherwise `workit --version` and npx hints report the previous release.
    // ...and the rebuilt bundles must inline the tagged workspace sources.
    expect(config).toMatch(
      /prepareCmd:\s*"[^"]*rewrite-workspace-deps\.ts && bun packages\/workit-core\/scripts\/verify-bundle-sources\.ts --installs-only && bun run build && bun packages\/workit-core\/scripts\/verify-bundle-sources\.ts"/,
    );

    // CA-08 selective-publish pins are STRUCTURAL: load the pure-object config
    // instead of matching raw bytes, so a comment reflow can't break them.
    const cfg = require(path.resolve(REPO_ROOT, "release.config.cjs")) as {
      plugins: unknown[];
      tagFormat?: string;
    };
    const opts = (p: unknown): Record<string, unknown> =>
      Array.isArray(p) && p.length > 1 && typeof p[1] === "object" && p[1] !== null
        ? (p[1] as Record<string, unknown>)
        : {};
    const nameOf = (p: unknown): string =>
      typeof p === "string" ? p : Array.isArray(p) ? String(p[0]) : "";
    const isNpm = (p: unknown) => nameOf(p) === "@semantic-release/npm";

    // analyze gate runs first: the leading plugin is the exec entry carrying
    // analyzeCommitsCmd (AR-16). @semantic-release/exec v7 renamed analyzeCmd →
    // analyzeCommitsCmd; a stale key is silently ignored by the plugin, so the
    // pins below also reject any option name the installed plugin does not know.
    expect(nameOf(cfg.plugins[0])).toBe("@semantic-release/exec");
    expect(opts(cfg.plugins[0]).analyzeCommitsCmd).toBe(
      "bun packages/workit-core/scripts/analyze-release-scope.ts",
    );
    const execKeys = new Set([
      "cmd",
      "verifyConditionsCmd",
      "analyzeCommitsCmd",
      "verifyReleaseCmd",
      "generateNotesCmd",
      "prepareCmd",
      "addChannelCmd",
      "publishCmd",
      "successCmd",
      "failCmd",
    ]);
    for (const p of cfg.plugins) {
      if (nameOf(p) !== "@semantic-release/exec") continue;
      for (const key of Object.keys(opts(p))) expect(execKeys.has(key)).toBe(true);
    }
    // bumpers only: one @semantic-release/npm entry per release package, none publishing.
    const npmEntries = cfg.plugins.filter(isNpm);
    expect(npmEntries).toHaveLength(7);
    for (const entry of npmEntries) expect(opts(entry).npmPublish).toBe(false);
    // selective publish lands after the bumpers (AR-16). The GitHub release
    // plugin is listed before it: a partial npm failure must still leave a
    // GitHub release with notes (v8.41.0 had a tag and packages but none).
    const lastNpmIdx = cfg.plugins.reduce<number>((acc, p, i) => (isNpm(p) ? i : acc), -1);
    const publishIdx = cfg.plugins.findIndex((p) => typeof opts(p).publishCmd === "string");
    // The publisher must diff against the PREVIOUS tag: semantic-release creates
    // the new release tag before publish plugins run, so latestTag() inside the
    // script would see the release being cut and skip every package.
    expect(opts(cfg.plugins[publishIdx]).publishCmd).toContain("${lastRelease.gitTag}");
    // Releases are tagged workit-dev-v<version>: the 14.x v* tags
    // never seed a version, so the first @workit-dev release is 1.0.0, and
    // the scripts read the same prefix.
    expect(cfg.tagFormat).toBe(`${TAG_PREFIX}\${version}`);
    const githubIdx = cfg.plugins.findIndex((p) => nameOf(p) === "@semantic-release/github");
    expect(publishIdx).toBeGreaterThan(lastNpmIdx);
    expect(githubIdx).toBeGreaterThan(lastNpmIdx);
    expect(githubIdx).toBeLessThan(publishIdx);
    expect(cfg.plugins.filter((p) => nameOf(p) === "@semantic-release/github")).toHaveLength(1);
    // The notes the GitHub release and every ${nextRelease.notes} consumer get
    // pass through clean-release-notes, which keeps the body under GitHub's
    // 125000-character limit (1.0.0's 809-commit body was rejected).
    const notesIdx = cfg.plugins.findIndex(
      (p) => nameOf(p) === "@semantic-release/release-notes-generator",
    );
    expect(notesIdx).toBeGreaterThan(-1);
    expect(notesIdx).toBeLessThan(githubIdx);
    // semantic-release joins generateNotes outputs in plugin order: the
    // CHANGELOG.md block must come before the PR-title list. Both changelog
    // steps run `workit changelog release` from this checkout's source (never
    // npm), on the workit-dev-v tags; prepare writes, generateNotes only prints.
    const changelogIdx = cfg.plugins.findIndex((p) =>
      String(opts(p).generateNotesCmd ?? "").includes("changelog release"),
    );
    expect(changelogIdx).toBeGreaterThan(-1);
    expect(changelogIdx).toBeLessThan(notesIdx);
    const fromSource = `bun packages/workit-cli/src/main.ts changelog release \${nextRelease.version}`;
    expect(opts(cfg.plugins[changelogIdx]).generateNotesCmd).toBe(
      `${fromSource} --no-write --notes-out - --notes-format github --tag-prefix ${TAG_PREFIX}`,
    );
    expect(opts(cfg.plugins[changelogIdx]).prepareCmd).toBe(
      `${fromSource} --tag-prefix ${TAG_PREFIX}`,
    );
    const writerOpts = opts(cfg.plugins[notesIdx]).writerOpts as Record<string, unknown>;
    expect(writerOpts.finalizeContext).toBe(
      require(path.resolve(REPO_ROOT, "scripts/clean-release-notes.cjs")),
    );
  },
  { timeout: 60_000 },
);

// #1133: the Monday release train runs a separate, non-blocking, read-only
// verdict-audit job alongside (never inside or blocking) the release job.
test("weekly verdict audit job is separate from release, non-blocking, and read-only (#1133)", () => {
  type CiJob = {
    needs?: string | string[];
    if?: string;
    "continue-on-error"?: boolean;
    permissions?: Record<string, string>;
    steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
  };
  const ci = Bun.YAML.parse(read(".github/workflows/ci.yml")) as {
    on: { schedule?: Array<{ cron: string }> };
    jobs: Record<string, CiJob>;
  };
  const releaseNeeds = Array.isArray(ci.jobs.release.needs)
    ? ci.jobs.release.needs
    : ci.jobs.release.needs
      ? [ci.jobs.release.needs]
      : [];
  const audit = ci.jobs["verdict-audit"];
  expect(audit).toBeDefined();
  expect(releaseNeeds).not.toContain("verdict-audit");
  expect(audit.needs).toBeUndefined();
  expect(audit["continue-on-error"]).toBe(true);
  expect(audit.permissions).toEqual({
    contents: "read",
    "pull-requests": "read",
    statuses: "read",
  });
  for (const level of Object.values(audit.permissions ?? {})) expect(level).toBe("read");
  expect(audit.if).toContain("schedule");
  expect(audit.if).toContain("refs/heads/main");
  const script = (audit.steps ?? []).map((s) => s.run ?? "").join("\n");
  expect(script).toContain("stats --audit");
  expect(script).toContain("GITHUB_STEP_SUMMARY");
});

test("release.yml builds all six native targets and wk-wasm in a read-only job before release (#1254)", () => {
  type ReleaseJob = {
    needs?: string | string[];
    permissions?: Record<string, string>;
    strategy?: {
      matrix?: {
        include?: Array<{ name: string; runner: string; target: string }>;
      };
    };
    env?: Record<string, string>;
    steps?: Array<{
      name?: string;
      uses?: string;
      run?: string;
      with?: Record<string, unknown>;
      env?: Record<string, string>;
    }>;
  };
  const wf = Bun.YAML.parse(read(".github/workflows/release.yml")) as {
    jobs: { version?: ReleaseJob; native?: ReleaseJob; release: ReleaseJob };
  };
  const versionJob = wf.jobs.version;
  expect(versionJob).toBeDefined();
  expect(versionJob?.permissions).toEqual({ contents: "read" });
  expect(versionJob?.permissions?.["id-token"]).toBeUndefined();
  expect(
    (versionJob?.steps ?? []).some((s) =>
      (s.run ?? "").includes("analyze-release-scope.ts --next-version"),
    ),
  ).toBe(true);

  const native = wf.jobs.native;
  expect(native).toBeDefined();
  expect(native?.permissions).toEqual({ contents: "read" });
  expect(native?.permissions?.["id-token"]).toBeUndefined();
  const nativeNeeds = Array.isArray(native?.needs)
    ? native.needs
    : native?.needs
      ? [native.needs]
      : [];
  expect(nativeNeeds).toContain("version");

  const include = native?.strategy?.matrix?.include ?? [];
  expect(include.map((m) => m.name)).toEqual([
    "linux-x64",
    "linux-arm64",
    "darwin-arm64",
    "darwin-x64",
    "win32-x64",
    "win32-arm64",
  ]);
  expect(include.find((m) => m.name === "linux-x64")?.target).toBe("x86_64-unknown-linux-musl");
  expect(include.find((m) => m.name === "linux-arm64")?.target).toBe("aarch64-unknown-linux-musl");
  expect(native?.env?.CC_x86_64_unknown_linux_musl).toBe("musl-gcc");
  expect(native?.env?.CC_aarch64_unknown_linux_musl).toBe("musl-gcc");

  const nativeSteps = native?.steps ?? [];
  const buildStep = nativeSteps.find((s) => s.name === "Build the release binary");
  expect(buildStep?.env?.WORKIT_NATIVE_VERSION).toBe("${{ needs.version.outputs.version }}");
  expect(nativeSteps.some((s) => s.with?.name === "native-${{ matrix.name }}")).toBe(true);
  expect(nativeSteps.some((s) => s.with?.name === "native-wk-wasm")).toBe(true);
  expect(nativeSteps.some((s) => (s.run ?? "").includes("wasm32-unknown-unknown"))).toBe(true);

  const releaseNeeds = Array.isArray(wf.jobs.release.needs)
    ? wf.jobs.release.needs
    : wf.jobs.release.needs
      ? [wf.jobs.release.needs]
      : [];
  expect(releaseNeeds).toContain("native");

  const releaseSteps = wf.jobs.release.steps ?? [];
  const download = releaseSteps.find((s) =>
    (s.uses ?? "").startsWith("actions/download-artifact@"),
  );
  expect(download).toBeDefined();
  expect(download?.with?.pattern).toBe("native-*");
  expect(download?.with?.path).toBe(".native-release");

  for (const stepName of ["Build adapters", "Verify release candidate", "Release"]) {
    const step = releaseSteps.find((s) => s.name === stepName);
    expect(step?.env?.WORKIT_NATIVE_RELEASE_DIR, stepName).toBe(
      "${{ github.workspace }}/.native-release",
    );
    expect(step?.env?.WORKIT_WASM_SOURCE, stepName).toBe(
      "${{ github.workspace }}/.native-release/native-wk-wasm/wk_wasm.wasm",
    );
  }
});

test("ci.yml release job guards direct needs with always() so skipped PR-only *-affected ancestors do not skip releases", () => {
  const wf = Bun.YAML.parse(read(".github/workflows/ci.yml")) as {
    jobs: { release: { needs: string[]; if: string } };
  };
  const { needs, if: expr } = wf.jobs.release;
  expect(needs).toEqual(["fast", "test", "portability", "windows", "install", "program"]);
  expect(expr).toContain("always()");
  expect(expr).toContain("!cancelled()");
  // The program's result decides only while a system is on (the test at the end).
  for (const gate of needs.filter((one) => one !== "program")) {
    expect(expr).toContain(`needs.${gate}.result == 'success'`);
  }
  expect(expr).toContain(
    "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
  );
  expect(expr).toContain("github.ref == 'refs/heads/main'");
});

test("a release waits for the compiled program, and stops at a red one only when a system is on (#1539)", () => {
  type Job = {
    if: string;
    needs: string[];
    outputs: Record<string, string>;
    steps: Array<{ id?: string; run?: string }>;
  };
  const { jobs } = Bun.YAML.parse(read(".github/workflows/ci.yml")) as {
    jobs: { release: Job; fast: Job };
  };
  const released = (program: string, programs: string): boolean => {
    const needs = Object.fromEntries(
      jobs.release.needs.map((name) => [name, { result: "success", outputs: { programs } }]),
    );
    needs.program.result = program;
    const github = { event_name: "schedule", ref: "refs/heads/main" };
    // What GitHub reads here is JavaScript too.
    const said = jobs.release.if.replace(/^\s*\$\{\{|\}\}\s*$/g, "");
    return runInNewContext(said, {
      needs,
      github,
      always: () => true,
      cancelled: () => false,
    }) as boolean;
  };
  for (const result of ["failure", "cancelled", "skipped"]) {
    expect(released(result, "[]"), result).toBe(true);
    expect(released(result, '["linux-x64"]'), result).toBe(false);
    // The switch could not be read: as if it were on.
    expect(released(result, ""), result).toBe(false);
  }
  expect(released("success", '["linux-x64"]')).toBe(true);

  // The switch itself, read by the job that a release needs in any case.
  expect(jobs.fast.outputs.programs).toBe("${{ steps.switch.outputs.programs }}");
  const step = jobs.fast.steps.find((one) => one.id === "switch");
  const out = path.join(mkdtempSync(path.join(os.tmpdir(), "wk-switch-")), "out");
  const run = spawnSync("bash", ["-c", step?.run ?? "exit 9"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, GITHUB_OUTPUT: out },
  });
  expect(run.status, run.stderr).toBe(0);
  expect(readFileSync(out, "utf8").trim()).toBe(`programs=${JSON.stringify(PROGRAM_TARGETS)}`);
  rmSync(path.dirname(out), { recursive: true, force: true });
});

test("the compiled program is proven on the released commit; PRs and main prove it under one filter (#1539)", () => {
  type On = Record<string, { paths?: string[] } | null>;
  const ci = Bun.YAML.parse(read(".github/workflows/ci.yml")) as {
    jobs: { program: { uses: string; if: string; with?: unknown }; release: { if: string } };
  };
  const program = Bun.YAML.parse(read(".github/workflows/program.yml")) as {
    on: On;
    concurrency: Record<string, string>;
    jobs: { program: { steps: Array<{ uses?: string; with?: Record<string, unknown> }> } };
  };
  // It runs whenever the release may, so it is never the reason one is skipped.
  expect(ci.jobs.program.uses).toBe("./.github/workflows/program.yml");
  expect(ci.jobs.release.if.replace(/\s+/g, " ")).toContain(ci.jobs.program.if);
  // The caller's commit: nothing checks out another one.
  const checkout = program.jobs.program.steps.find((step) => step.uses?.includes("checkout"));
  expect(checkout).toBeDefined();
  expect(checkout?.with?.ref).toBeUndefined();
  // A push to main must not cancel the run a release waits for.
  expect(program.concurrency["cancel-in-progress"]).toBe(
    "${{ github.event_name == 'pull_request' }}",
  );
  expect(program.concurrency.group).toContain("github.run_id");

  expect(Object.keys(program.on)).toEqual([
    "pull_request",
    "push",
    "workflow_call",
    "workflow_dispatch",
  ]);
  const paths = program.on.pull_request?.paths ?? [];
  expect(program.on.push?.paths).toEqual(paths);
  for (const own of ["packages/workit-core/**", "bun.lock", ".github/workflows/program.yml"])
    expect(paths).toContain(own);
});
