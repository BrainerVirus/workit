// #1261: review tiers read from the changed code, path risk refinement,
// docs/assets-only check exemption, tiered reviewer/verifier config,
// implementer tier floor, and delta recheck scope.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { recheckDelta } from "@/packages/workit-core/src/core/policy/carry";
import { verdictEvidence } from "@/packages/workit-core/src/core/policy/check-evidence";
import {
  branchLane,
  computeJudgeTier,
  computeLane,
  escalateJudgeTier,
  implementerTierFloor,
  isRiskPath,
  type ChangedFile,
} from "@/packages/workit-core/src/core/policy/lane";
import { computeReviewPlan, planReview } from "@/packages/workit-core/src/core/policy/review-plan";
import {
  resolveRoleModel,
  roleForAgentType,
  roleModelIssues,
} from "@/packages/workit-core/src/core/role-models";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

let configHome: ConfigHome;
let configCwd: string;
beforeAll(() => {
  configHome = useConfigHome("wk-review-tiers-cfg-");
  configCwd = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-review-tiers-cwd-")));
  roots.push(configCwd);
});
afterAll(() => configHome.restore());
afterEach(() => {
  rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true });
});

const withModelsConfig = (models: unknown, run: () => void): void => {
  writeFileSync(path.join(configHome.configDir, "workspaces.json"), JSON.stringify({ models }));
  try {
    run();
  } finally {
    rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true });
  }
};

const git = (cwd: string, ...args: string[]): string => {
  const run = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

const write = (root: string, rel: string, content: string | Buffer): void => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), content);
};

const repoWith = (base: Record<string, string | Buffer>): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-review-tiers-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  for (const [rel, content] of Object.entries(base)) write(root, rel, content);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "switch", "-q", "-c", "feature/x");
  return root;
};

const commitAll = (root: string, message = "change"): string => {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
};

const file = (name: string, lines = 5, extra: Partial<ChangedFile> = {}): ChangedFile => ({
  path: name,
  added: lines,
  deleted: 0,
  ...extra,
});

// ---------------------------------------------------------------------------
// Path risk refinement (#1261 Done-When #3)

test("Given a custom React hook or a release/policy UI page with no other signal, Then it does not cost the full review", () => {
  for (const uiPath of [
    "src/hooks/usePagination.ts",
    "src/hooks/useReleaseNotes.tsx",
    "src/hooks/use-policy.ts",
    "src/pages/release/ReleasePage.tsx",
    "src/pages/releases/index.ts",
    "src/components/PolicyBanner.tsx",
    "src/components/ReleaseHeader.jsx",
    "src/views/GateSummary.vue",
  ]) {
    expect(isRiskPath(uiPath), uiPath).toBe(false);
    const assessed = computeLane({ files: [file(uiPath, 10)] });
    expect(assessed.lane, uiPath).toBe("self");
    expect(computeJudgeTier({ lane: assessed }), uiPath).toBe("none");
  }
});

test("Given a UI component or React hook touching auth/security/secret/crypto/permission or .workit/risk-paths, Then it stays full and hard", () => {
  for (const risky of [
    "src/hooks/useAuth.ts",
    "src/hooks/use-permissions.ts",
    "src/components/AuthLoginForm.tsx",
    "src/pages/permissions/RoleEditor.tsx",
    "src/components/SecretInput.tsx",
    "src/components/CryptoSigner.tsx",
    "src/hooks/stop.ts",
    "src/hooks/user.ts",
    "packages/cli/src/verbs/release.ts",
    "packages/core/src/core/policy/derive.ts",
  ]) {
    expect(isRiskPath(risky), risky).toBe(true);
    const assessed = computeLane({ files: [file(risky, 5)] });
    expect(assessed.lane, risky).toBe("full");
    expect(computeJudgeTier({ lane: assessed }), risky).toBe("hard");
  }
  // Repo .workit/risk-paths overrides even UI release pages.
  expect(isRiskPath("src/pages/release/ReleasePage.tsx", ["src/pages/release/**"])).toBe(true);
});

test("Given a release UI page whose changed code introduces a login signal, Then the signal still lifts it to full and hard", () => {
  const root = repoWith({
    "src/pages/release/ReleasePage.tsx": "export const ReleasePage = () => <main>v1</main>;\n",
  });
  write(
    root,
    "src/pages/release/ReleasePage.tsx",
    'export function login() {\n  return fetch("/api/login");\n}\n',
  );
  const head = commitAll(root);
  const assessed = branchLane(root, { base: "main", head });
  expect(assessed.lane).toBe("full");
  expect(computeJudgeTier({ lane: assessed })).toBe("hard");
});

// ---------------------------------------------------------------------------
// Docs- or assets-only diff demands no unrelated checks (#1261 Done-When #4)

const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

test("Given a docs-only or assets-only diff in a repo with configured checks, Then no unrelated check is demanded", () => {
  const checksJson = JSON.stringify({
    checks: { test: "bun test", lint: "bun run lint", typecheck: "tsc --noEmit" },
  });
  const docsRepo = repoWith({
    ".workit/checks.json": checksJson,
    "README.md": "# Title\n",
  });
  write(docsRepo, "README.md", "# Title\n\nUpdated docs.\n");
  const docsHead = commitAll(docsRepo);
  expect(verdictEvidence(docsRepo, { head: docsHead, base: "main" })).toMatchObject({
    lane: "none",
    needed: [],
    satisfied: true,
  });
  expect(planReview(docsRepo, { branch: "feature/x", head: docsHead, base: "main" })).toMatchObject(
    {
      need: "none",
      tier: "none",
      checks: [],
    },
  );

  const assetRepo = repoWith({
    ".workit/checks.json": checksJson,
    "README.md": "# Title\n",
  });
  write(assetRepo, "docs/diagram.png", VALID_PNG);
  write(assetRepo, "README.md", "# Title\n\n![diagram](docs/diagram.png)\n");
  const assetHead = commitAll(assetRepo);
  expect(verdictEvidence(assetRepo, { head: assetHead, base: "main" })).toMatchObject({
    lane: "self",
    needed: [],
    satisfied: true,
  });
  expect(
    planReview(assetRepo, { branch: "feature/x", head: assetHead, base: "main" }),
  ).toMatchObject({
    need: "self",
    tier: "none",
    checks: [],
  });
});

// ---------------------------------------------------------------------------
// Judge tiers & implementer floor (#1261 Slice 3)

test("Given diff lanes, rechecks, escalations and lead TIER lines, When computeJudgeTier runs, Then tiers follow the table and lead only raises", () => {
  const focused = computeLane({ files: [file("src/app.ts", 150)] });
  const largeOnly = computeLane({ files: [file("src/app.ts", 520)] });
  const risky = computeLane({ files: [file("src/auth/login.ts", 5)] });
  const highRisk = computeLane({ files: [file("src/app.ts", 2)], riskTier: "high" });

  expect(computeJudgeTier({ lane: focused })).toBe("light");
  expect(computeJudgeTier({ lane: largeOnly })).toBe("standard");
  expect(computeJudgeTier({ lane: risky })).toBe("hard");
  expect(computeJudgeTier({ lane: highRisk, riskTier: "high" })).toBe("hard");

  // Recheck after failed keeps at least the failed round's tier.
  expect(computeJudgeTier({ lane: focused, failedTier: "standard" })).toBe("standard");
  // blocked --escalate steps one tier up (capped at hard).
  expect(computeJudgeTier({ lane: focused, escalatedFrom: "light" })).toBe("standard");
  expect(computeJudgeTier({ lane: largeOnly, escalatedFrom: "standard" })).toBe("hard");
  expect(escalateJudgeTier("hard")).toBe("hard");

  // Lead TIER: raises, never lowers.
  expect(computeJudgeTier({ lane: focused, leadTier: "hard" })).toBe("hard");
  expect(computeJudgeTier({ lane: risky, leadTier: "light" })).toBe("hard");
});

test("Given an implementer slice touching a risk path, When implementerTierFloor runs, Then mundane and standard rise to hard while non-risk slices stay put", () => {
  expect(implementerTierFloor(["src/auth/**"], "mundane")).toBe("hard");
  expect(implementerTierFloor(["src/hooks/stop.ts"], "standard")).toBe("hard");
  expect(implementerTierFloor(["src/billing/fee.ts"], "mundane", ["src/billing/**"])).toBe("hard");
  expect(implementerTierFloor(["src/pages/release/ReleasePage.tsx"], "mundane")).toBe("mundane");
  expect(implementerTierFloor(["src/app/format.ts"], "standard")).toBe("standard");
});

// ---------------------------------------------------------------------------
// Config compatibility for models.roles.reviewer / verifier

test("Given old flat/per-host and new tiered reviewer/verifier configs, Then both resolve cleanly, missing tiers fall up, and no smallest-class model judges by default", () => {
  // Built-in defaults: no haiku for verifier/reviewer.
  expect(
    resolveRoleModel(configCwd, { role: "verifier", tier: "light" }, "claude_code")?.model,
  ).toBe("sonnet");
  expect(
    resolveRoleModel(configCwd, { role: "verifier", tier: "standard" }, "claude_code")?.model,
  ).toBe("sonnet");
  expect(
    resolveRoleModel(configCwd, { role: "verifier", tier: "hard" }, "claude_code")?.model,
  ).toBe("opus");
  expect(
    resolveRoleModel(configCwd, { role: "reviewer", tier: "light" }, "claude_code")?.model,
  ).toBe("sonnet");

  // Old per-host config still works across all tiers.
  withModelsConfig({ roles: { verifier: { claude_code: "opus" } } }, () => {
    expect(
      resolveRoleModel(configCwd, { role: "verifier", tier: "light" }, "claude_code")?.model,
    ).toBe("opus");
    expect(roleModelIssues(configCwd)).toEqual([]);
  });

  // New tiered config falls back to the next higher tier when a tier is missing.
  withModelsConfig(
    {
      roles: {
        reviewer: {
          standard: { claude_code: "sonnet" },
          hard: { claude_code: { model: "opus", effort: "high" } },
        },
        verifier: {
          hard: "opus",
        },
      },
    },
    () => {
      // Missing light falls up to standard.
      expect(
        resolveRoleModel(configCwd, { role: "reviewer", tier: "light" }, "claude_code")?.model,
      ).toBe("sonnet");
      expect(
        resolveRoleModel(configCwd, { role: "reviewer", tier: "hard" }, "claude_code"),
      ).toMatchObject({ model: "opus", effort: "high" });
      // Missing light & standard fall up to hard.
      expect(
        resolveRoleModel(configCwd, { role: "verifier", tier: "light" }, "claude_code")?.model,
      ).toBe("opus");
      expect(roleModelIssues(configCwd)).toEqual([]);
    },
  );

  // Judge prompts can carry TIER: light|standard|hard.
  expect(roleForAgentType("workit:verifier", "TIER: hard")).toEqual({
    role: "verifier",
    tier: "hard",
  });
});

// ---------------------------------------------------------------------------
// Delta recheck scope (#1261 Done-When #5 & Slice 4)

test("Given a failed verdict at H1 and a fix commit at H2 changing only one file, When recheckDelta runs, Then scope names only that changed file, its direct caller and earlier findings", () => {
  const root = repoWith({
    "src/a.ts": "export const a = 1;\n",
    "src/tax.ts": "export const computeTax = (n: number) => n;\n",
    "src/c.ts": "export const c = 1;\n",
    "src/caller.ts":
      'import { computeTax } from "./tax";\nexport const total = () => computeTax(10);\n',
  });
  // Round 1 touches a, tax, c.
  write(root, "src/a.ts", "export const a = 2;\n");
  write(root, "src/tax.ts", "export const computeTax = (n: number) => n * 0;\n");
  write(root, "src/c.ts", "export const c = 2;\n");
  const failedHead = commitAll(root, "round 1");

  // Fix commit touches only src/tax.ts.
  write(root, "src/tax.ts", "export const computeTax = (n: number) => n * 1.1;\n");
  const fixHead = commitAll(root, "fix tax");

  const mainSha = git(root, "rev-parse", "main");
  const delta = recheckDelta(root, {
    since: failedHead,
    to: fixHead,
    fromBase: mainSha,
    toBase: mainSha,
    findings: [{ id: "f-1", claim: "computeTax always returned 0", source: "finding" }],
  });

  expect(delta).toEqual({
    kind: "delta",
    since: failedHead,
    files: ["src/tax.ts"],
    callers: ["src/caller.ts"],
    findings: [{ id: "f-1", claim: "computeTax always returned 0", source: "finding" }],
  });

  // Verify pure computeReviewPlan surfaces delta and refusal cleanly.
  const plan = computeReviewPlan({
    branch: "feature/x",
    head: fixHead,
    base: "main",
    lane: computeLane({ files: [file("src/tax.ts", 120)] }),
    verification: "proportional",
    history: {
      failedCount: 1,
      lastFailed: {
        id: "v-1",
        head: failedHead,
        base: "main",
        baseSha: mainSha,
        how: "tax failed",
        tier: "standard",
        at: new Date().toISOString(),
      },
      escalatedFrom: null,
      lastDeciderRulingId: null,
    },
    ci: "passing",
    delta,
    checks: ["test"],
    model: { model: "sonnet", effort: null, source: "built-in" },
  });
  expect(plan.tier).toBe("standard");
  expect(plan.round).toBe(2);
  expect(plan.scope).toEqual(delta);
  expect(plan.refuse).toBeUndefined();
});
