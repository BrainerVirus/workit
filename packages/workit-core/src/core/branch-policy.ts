import { spawnSync } from "node:child_process";
import { PRESETS, type BranchPreset } from "./config";
import type { IntegrationMode } from "./workspaces";

const PREFIXES = {
  feature: "feature/*",
  bugfix: "bugfix/*",
  release: "release/*",
  hotfix: "hotfix/*",
};

/**
 * Local branch names plus origin's remote-tracking ones (`origin/develop`
 * counts as `develop`; a fork or mirror remote's branches do not).
 */
export const branchNames = (workspaceRoot: string): Set<string> => {
  const r = spawnSync(
    "git",
    ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin"],
    { cwd: workspaceRoot, encoding: "utf8" },
  );
  if (r.status !== 0) return new Set();
  return new Set(
    (r.stdout ?? "")
      .split("\n")
      .filter(Boolean)
      .map((ref) =>
        ref.startsWith("refs/heads/")
          ? ref.slice("refs/heads/".length)
          : ref.slice("refs/remotes/origin/".length),
      ),
  );
};

/**
 * The git-flow production branch: main when it exists (locally or on
 * origin), else master, else main.
 */
export const productionBranchOf = (names: ReadonlySet<string>): string =>
  names.has("main") ? "main" : names.has("master") ? "master" : "main";

export const detectBranchPolicy = (workspaceRoot: string) => {
  const names = branchNames(workspaceRoot);
  const develop = names.has("develop");
  const main = names.has("main");
  const master = names.has("master");
  const root = main ? "main" : master ? "master" : null;

  if (develop) {
    return {
      preset: "gitflow" as BranchPreset,
      developBranch: "develop",
      integration: "merge" as IntegrationMode,
      protected: root ? [root, "develop"] : ["develop"],
      allowed: [...PRESETS.gitflow.allowed],
      prefixes: PREFIXES,
    };
  }
  if (root === "main") {
    return {
      preset: "github-flow" as BranchPreset,
      developBranch: null,
      integration: "pr" as IntegrationMode,
      protected: [root],
      allowed: ["*"],
      prefixes: PREFIXES,
    };
  }
  if (root === "master") {
    return {
      preset: "trunk-based" as BranchPreset,
      developBranch: null,
      integration: "pr" as IntegrationMode,
      protected: [root],
      allowed: ["*"],
      prefixes: PREFIXES,
    };
  }
  return {
    preset: "gitflow" as BranchPreset,
    developBranch: null,
    integration: "merge" as IntegrationMode,
    protected: [],
    allowed: [],
    prefixes: PREFIXES,
  };
};

/**
 * The preset this repository's branches imply (develop -> gitflow, main ->
 * github-flow, master -> trunk-based), or null when they imply none. Used
 * only when no branch policy is configured anywhere (core/config.ts).
 */
export const repoBranchPreset = (workspaceRoot: string): BranchPreset | null => {
  const detected = detectBranchPolicy(workspaceRoot);
  return detected.developBranch || detected.allowed.length ? detected.preset : null;
};

/** A release-shaped tag: an optional `v`, then major.minor.patch and any suffix (`2.0.0`, `v1.4.2-rc.1`). */
const RELEASE_SHAPED = /^(v?)(\d+)\.(\d+)\.(\d+)(?:[-+.][0-9A-Za-z._+-]*)?$/u;

/**
 * The release tag prefix the repository's own tags use, when nothing
 * configures one: the prefix (`v` or none) of its newest release-shaped tag
 * (`[v]X.Y.Z[suffix]`, compared by X.Y.Z; `v` wins a tie). A repo tagged
 * `1.14.4` and `2.0.0` gets `""`, one tagged `v1.0.0` gets `v`. Null when no
 * tag has that shape.
 */
export const detectedTagPrefix = (workspaceRoot: string): string | null => {
  const r = spawnSync("git", ["for-each-ref", "--format=%(refname)", "refs/tags"], {
    cwd: workspaceRoot,
    encoding: "utf8",
    timeout: 5_000,
    killSignal: "SIGKILL",
  });
  if (r.status !== 0) return null;
  let best: { prefix: string; version: number[] } | null = null;
  for (const ref of (r.stdout ?? "").split("\n")) {
    const match = RELEASE_SHAPED.exec(ref.trim().replace(/^refs\/tags\//u, ""));
    if (!match) continue;
    const [, prefix = "", ...parts] = match;
    const version = parts.slice(0, 3).map(Number);
    const order = best ? compareTriples(version, best.version) : 1;
    if (order > 0 || (order === 0 && prefix === "v")) best = { prefix, version };
  }
  return best ? best.prefix : null;
};

const compareTriples = (a: number[], b: number[]): number => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
};

/**
 * The release tag prefix (`v` in `v1.4.0`): the branch policy's
 * `releaseTagPrefix` when it names one, else git-flow's own
 * `gitflow.prefix.versiontag` (set but empty is a valid prefix: tags like
 * `1.4.0`), else the prefix the repository's tags use (detectedTagPrefix),
 * else `v`.
 */
export const releaseTagPrefixOf = (workspaceRoot: string, policyPrefix?: unknown): string => {
  if (typeof policyPrefix === "string") return policyPrefix.trim();
  const r = spawnSync("git", ["config", "--get", "gitflow.prefix.versiontag"], {
    cwd: workspaceRoot,
    encoding: "utf8",
  });
  if (r.status === 0) return (r.stdout ?? "").trim();
  return detectedTagPrefix(workspaceRoot) ?? "v";
};
