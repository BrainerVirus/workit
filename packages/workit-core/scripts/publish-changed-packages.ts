#!/usr/bin/env bun
// AR-16: selective publishing. Publishes only packages whose payload changed
// since the release the registry serves for them; logs an exact skip line per
// unchanged package so release logs answer "what shipped?" without leaving the
// terminal.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import { resolve } from "node:path";
import {
  isPlatformPackage,
  platformExe,
  platformPackages,
  stageNativePackage,
} from "../../../crates/workit-native/scripts/pack-native-package.mjs";
import {
  latestTag,
  lockChangedPackages,
  npmName,
  payloadPaths,
  RELEASE_PACKAGES,
  RELEASE_TAG,
  TAG_GLOB,
  TAG_PREFIX,
} from "./analyze-release-scope";
import { PROGRAM_TARGETS } from "../src/core/program-bin.mjs";

const git = (root: string, args: string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

export function changedPackages(root: string, fromTag: string): string[] {
  // Committed state only: <tag>..HEAD, never the working tree — unreviewed
  // local edits must not decide what ships.
  // Plus packages whose inlined third-party deps resolve differently in the
  // lockfile (BUNDLED_DEPS); a dev-tooling-only lockfile bump changes none.
  const relocked = new Set<string>(lockChangedPackages(root, fromTag, "HEAD"));
  const changed = new Set<string>(
    RELEASE_PACKAGES.filter((pkg) => {
      if (relocked.has(pkg)) return true;
      // Own directory plus any sources bundled into its dist/ (BUNDLED_SOURCES).
      const out = git(root, [
        "diff",
        "--name-only",
        `${fromTag}..HEAD`,
        "--",
        ...payloadPaths(pkg),
      ]);
      return out !== "";
    }),
  );
  // A published package depends on its internal dependencies at ^<released
  // version> (rewrite-workspace-deps), so each must ship that version too or
  // the package cannot install (#386: workit-cli 8.21.1 required an
  // unpublished workit-cursor 8.21.1).
  const queue = [...changed];
  for (let pkg = queue.pop(); pkg !== undefined; pkg = queue.pop())
    for (const dep of internalDependencies(root, pkg))
      if (!changed.has(dep)) {
        changed.add(dep);
        queue.push(dep);
      }
  return RELEASE_PACKAGES.filter((pkg) => changed.has(pkg));
}

type DependencyGroups = Partial<
  Record<
    "dependencies" | "peerDependencies" | "optionalDependencies" | "devDependencies",
    Record<string, string>
  >
>;

/** The groups npm installs with a published package (devDependencies never). */
const INSTALLED_GROUPS = ["dependencies", "peerDependencies", "optionalDependencies"] as const;

/** The release packages `pkg` declares as install-time dependencies at HEAD. */
const internalDependencies = (root: string, pkg: string): string[] => {
  const manifest = JSON.parse(
    git(root, ["show", `HEAD:packages/${pkg}/package.json`]),
  ) as DependencyGroups;
  return RELEASE_PACKAGES.filter((other) =>
    INSTALLED_GROUPS.some((group) => manifest[group]?.[npmName(other)] !== undefined),
  );
};

/** The user entry point: published last, after every host package is visible. */
const CLI = "workit-cli";

/** The packages whose code the compiled program holds (packages/workit-cli/src/program.ts). */
const PROGRAM_FAMILY = [CLI, "workit-claude-code", "workit-codex", "workit-antigravity"] as const;

/**
 * The order packages reach the registry (W2.38): each one after every release
 * package it installs, and workit-cli last. `npx @workit-dev/cli@latest
 * upgrade` is the user entry point and installs the host packages @latest, so
 * a CLI published before them failed with ETARGET (v13.0.0: workit-cli landed
 * 1m40s before the workit-cursor it requires). Throws on a dependency cycle.
 */
export function publishOrder(root: string): string[] {
  const order: string[] = [];
  const visiting = new Set<string>();
  const visit = (pkg: string, path: string[]) => {
    if (order.includes(pkg)) return;
    if (visiting.has(pkg))
      throw new Error(`release dependency cycle: ${[...path, pkg].join(" -> ")}`);
    visiting.add(pkg);
    for (const dep of internalDependencies(root, pkg)) visit(dep, [...path, pkg]);
    visiting.delete(pkg);
    order.push(pkg);
  };
  for (const pkg of RELEASE_PACKAGES) if (pkg !== CLI) visit(pkg, []);
  visit(CLI, []);
  return order;
}

const HOST_PLUGIN_MANIFESTS = [
  "packages/workit-codex/.codex-plugin/plugin.json",
  "packages/workit-claude-code/.claude-plugin/plugin.json",
  "packages/workit-antigravity/plugin.json",
] as const;

/**
 * The release tag semantic-release created on HEAD before its publish step,
 * or null. With several (never expected), the highest by version order.
 */
export function releaseTagAtHead(root: string): string | null {
  return (
    git(root, ["tag", "--points-at", "HEAD", "--list", TAG_GLOB, "--sort=-v:refname"])
      .split("\n")
      .map((line) => line.trim())
      .find((line) => RELEASE_TAG.test(line)) ?? null
  );
}

type PlatformPackage = ReturnType<typeof platformPackages>[number];

const isRegularFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

function resolveNativeReleaseBinaries(
  nativeReleaseDir: string,
  packages: readonly PlatformPackage[],
): Array<PlatformPackage & { binary: string }> {
  const dir = resolve(nativeReleaseDir);
  const resolved: Array<PlatformPackage & { binary: string }> = [];
  const missing: string[] = [];
  for (const one of packages) {
    const binary = resolve(dir, `${one.kind}-${one.target}`, platformExe(one.kind, one.target));
    if (isRegularFile(binary)) resolved.push({ ...one, binary });
    else missing.push(`${one.target} (${binary})`);
  }
  if (missing.length > 0) {
    throw new Error(
      `WORKIT_NATIVE_RELEASE_DIR is missing ${missing.length} native binary artifact(s): ${missing.join(", ")}`,
    );
  }
  return resolved;
}

/**
 * Every place a published package carries the release version must say
 * `tag` (AR-15, W2.34): each release package.json, each host plugin.json and
 * each internal dependency range (`^<version>`, never `workspace:*`;
 * a platform package in `optionalDependencies` requires exact `<version>`).
 * The working tree is read on purpose: the release job writes these values in
 * its own checkout and never commits them, so main keeps its last-synced
 * version.
 */
export function releaseVersionProblems(
  root: string,
  tag: string,
  opts: { nativeReleaseDir?: string; programTargets?: readonly string[] } = {},
): string[] {
  const match = RELEASE_TAG.exec(tag);
  if (!match) return [`${tag} is not a ${TAG_PREFIX}<semver> release tag`];
  const version = match[1];
  const problems: string[] = [];
  const read = (rel: string) => JSON.parse(readFileSync(resolve(root, rel), "utf8"));
  for (const pkg of RELEASE_PACKAGES) {
    const rel = `packages/${pkg}/package.json`;
    const manifest = read(rel) as DependencyGroups & { version?: string };
    if (manifest.version !== version)
      problems.push(`${rel} version ${manifest.version} != ${version}`);
    for (const group of [...INSTALLED_GROUPS, "devDependencies"] as const)
      for (const [name, range] of Object.entries(manifest[group] ?? {})) {
        if (!name.startsWith("@workit-dev/")) continue;
        const expected =
          group === "optionalDependencies" && isPlatformPackage(name) ? version : `^${version}`;
        if (range !== expected)
          problems.push(`${rel} ${group}.${name} is ${range}, not ${expected}`);
      }
    if (opts.nativeReleaseDir?.trim() && pkg === CLI) {
      for (const { name } of platformPackages(opts.programTargets ?? PROGRAM_TARGETS)) {
        if (manifest.optionalDependencies?.[name] === undefined) {
          problems.push(`${rel} missing optionalDependencies.${name} (${version})`);
        }
      }
    }
  }
  for (const rel of HOST_PLUGIN_MANIFESTS) {
    const plugin = read(rel) as { version?: string };
    if (plugin.version !== version) problems.push(`${rel} version ${plugin.version} != ${version}`);
  }
  return problems;
}

type Run = (cmd: string, args: string[], o: { cwd: string }) => unknown;

/** The pause before each publish retry: sigstore's 409 outlasted a single 10 s retry on 2.29.5. */
const RETRY_PAUSES_MS = [10_000, 30_000, 90_000];
/** Bounds on one npm call: a lookup, and a publish (which signs provenance). */
const VIEW_TIMEOUT_MS = 120_000;
// Generous: no measured provenance publish duration exists; a timeout only fails the step (onRegistry rechecks).
const PUBLISH_TIMEOUT_MS = 30 * 60_000;
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// npm view prints the version only when that exact version is on the registry.
const onRegistry = (run: Run, cwd: string, spec: string, version: string): boolean => {
  try {
    return String(run("npm", ["view", spec, "version"], { cwd }) ?? "").trim() === version;
  } catch {
    return false;
  }
};

/** The version a registry placeholder holds: reserved the name, never a release. */
const PLACEHOLDER_VERSION = "0.0.1";

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

function registryPackageBaseTag(root: string, fullNpmName: string, run: Run): string | null {
  let version: string;
  try {
    version = String(run("npm", ["view", fullNpmName, "version"], { cwd: root }) ?? "").trim();
  } catch {
    return null;
  }
  if (!SEMVER.test(version) || version === PLACEHOLDER_VERSION) return null;
  const tag = `${TAG_PREFIX}${version}`;
  return git(root, ["tag", "--list", tag]) === tag ? tag : null;
}

/**
 * The release tag to diff `pkg` from: the tag of the version the registry
 * serves as `latest`. Null means ship it: the name is not on the registry, it
 * holds only the placeholder, the lookup failed, or no local tag matches that
 * version (it was published from elsewhere). A release whose publish failed
 * part-way therefore ships the missed packages next time, whatever changed.
 */
export function registryBaseTag(root: string, pkg: string, run: Run): string | null {
  return registryPackageBaseTag(root, npmName(pkg), run);
}

/**
 * Publishes one package. Each failed `npm publish` is checked against the
 * registry first (a publish can land and still report an error), then retried
 * in a fresh process after a growing pause: v8.41.0 lost workit-core, and
 * 2.29.5 codex and claude-code (twice, 10 s apart), to a transient sigstore
 * `TLOG_CREATE_ENTRY_ERROR` (409, "an equivalent entry already exists"). npm's
 * stderr is not captured, so any failure is retried, not only that one.
 * Returns how it ended up on the registry; throws the last error otherwise.
 */
function publishOne(run: Run, cwd: string, pause: (ms: number) => void): "published" | "present" {
  const manifest = JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8")) as {
    name: string;
    version: string;
  };
  const spec = `${manifest.name}@${manifest.version}`;
  const publish = () => run("npm", ["publish", "--access", "public"], { cwd });
  for (let attempt = 0; ; attempt++) {
    try {
      publish();
      return "published";
    } catch (error) {
      console.log(`publish of ${spec} failed: ${message(error)}; checking the registry`);
      if (onRegistry(run, cwd, spec, manifest.version)) return "present";
      const wait = RETRY_PAUSES_MS[attempt];
      if (wait === undefined) throw error;
      console.log(`${spec} is not on the registry; retrying the publish in ${wait / 1000} s`);
      pause(wait);
    }
  }
}

/** How long the CLI publish waits for the packages before it to be visible (decider ruling 12; measured lag 7m10s). */
const VISIBILITY_TIMEOUT_MS = 15 * 60_000;
const VISIBILITY_INTERVAL_MS = 15_000;

type VisibilityTarget = { label: string; name: string; version: string };

/**
 * Waits until `npm view <name>@<version> version` answers for every package
 * in `targets`, polling every `intervalMs` for at most `timeoutMs`. Returns the
 * labels still missing. A finished `npm publish` is not a visible package: npm
 * prints "Your package is being processed" and served v1.9.1's OpenCode
 * package 7 minutes after it and 4 after the CLI (#792 item 57), so an
 * upgrade in that window installed the CLI with the previous host package.
 */
function waitUntilVisible(
  run: Run,
  root: string,
  targets: readonly VisibilityTarget[],
  pause: (ms: number) => void,
  bound: { timeoutMs?: number; intervalMs?: number } = {},
): string[] {
  const timeoutMs = bound.timeoutMs ?? VISIBILITY_TIMEOUT_MS;
  const intervalMs = bound.intervalMs ?? VISIBILITY_INTERVAL_MS;
  const specOf = (target: VisibilityTarget) => `${target.name}@${target.version}`;
  let missing = [...targets];
  const polls = 1 + Math.floor(timeoutMs / intervalMs);
  for (let poll = 1; missing.length > 0 && poll <= polls; poll++) {
    if (poll > 1) pause(intervalMs);
    missing = missing.filter((target) => !onRegistry(run, root, specOf(target), target.version));
    if (missing.length > 0 && poll === 1)
      console.log(
        `waiting up to ${timeoutMs / 60_000} min for the registry to serve ${missing.map(specOf).join(", ")} before the CLI`,
      );
  }
  return missing.map((target) => target.label);
}

/**
 * The packages a release ships and the tag each one was diffed from (null:
 * shipped without a diff). Everything ships on a first-ever release (no
 * previous tag) or with `all`; otherwise a package ships when its payload
 * changed since its base, plus the internal dependencies of every package
 * that ships (changedPackages).
 */
function selectPackages(
  root: string,
  opts: { tag: string | null; all: boolean; registryBaseline: boolean; run: Run },
): { changed: Set<string>; baseOf: Map<string, string | null> } {
  const baseOf = new Map<string, string | null>();
  if (opts.all || opts.tag === null) {
    for (const pkg of RELEASE_PACKAGES) baseOf.set(pkg, null);
    return { changed: new Set(RELEASE_PACKAGES), baseOf };
  }
  for (const pkg of RELEASE_PACKAGES)
    baseOf.set(pkg, opts.registryBaseline ? registryBaseTag(root, pkg, opts.run) : opts.tag);
  const changed = new Set<string>();
  const byBase = new Map<string, string[]>();
  for (const [pkg, base] of baseOf) {
    if (base === null) changed.add(pkg);
    else byBase.set(base, [...(byBase.get(base) ?? []), pkg]);
  }
  for (const [base, pkgs] of byBase)
    for (const pkg of changedPackages(root, base)) if (pkgs.includes(pkg)) changed.add(pkg);
  // A package shipped for its own reason still pulls its dependencies along.
  const queue = [...changed];
  for (let pkg = queue.pop(); pkg !== undefined; pkg = queue.pop())
    for (const dep of internalDependencies(root, pkg))
      if (!changed.has(dep)) {
        changed.add(dep);
        queue.push(dep);
      }
  return { changed, baseOf };
}

export function publishChanged(opts: {
  root: string;
  dryRun?: boolean;
  /**
   * Base tag to diff against. Empty string means first-ever release (ship
   * all). Default: latestTag(root). semantic-release creates the NEW release
   * tag before publish plugins run, so production passes the PREVIOUS tag via
   * `${lastRelease.gitTag}` — diffing against latestTag() there is always
   * empty and would skip every package.
   */
  fromTag?: string;
  /**
   * Diff each package from the release the registry serves for it
   * (registryBaseTag) instead of from `fromTag`. The release job sets it.
   */
  registryBaseline?: boolean;
  /** Ship every package whatever changed (PUBLISH_ALL=1 or `--all`). */
  all?: boolean;
  /** Directory holding the `native-<target>/<exe>` and `program-<target>/<exe>` artifacts. */
  nativeReleaseDir?: string;
  /** The systems that get the compiled program. Default: its switch. */
  programTargets?: readonly string[];
  run?: Run;
  /** Wait before each publish retry and between visibility polls. Default: a blocking sleep. */
  pause?: (ms: number) => void;
  /** The bound on the wait for the packages before the CLI to be visible (default 15 min at 15 s). */
  visibility?: { timeoutMs?: number; intervalMs?: number };
}): { published: string[]; skipped: string[]; tag: string | null } {
  const { root, dryRun = false } = opts;
  const nativeReleaseDir = opts.nativeReleaseDir?.trim() || "";
  // Validate every native binary BEFORE staging or publishing anything so a
  // missing platform artifact fails fast with zero packages published.
  const nativeBinaries = nativeReleaseDir
    ? resolveNativeReleaseBinaries(
        nativeReleaseDir,
        platformPackages(opts.programTargets ?? PROGRAM_TARGETS),
      )
    : [];
  // stdout is captured so `npm view` can be read; stderr (npm's progress and
  // errors) stays on the release log.
  const run =
    opts.run ??
    ((cmd: string, args: string[], o: { cwd: string }) => {
      const out = execFileSync(cmd, args, {
        cwd: o.cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
        // A hung npm (a dead registry, fetch retries) fails instead of blocking the release.
        timeout: args[0] === "view" ? VIEW_TIMEOUT_MS : PUBLISH_TIMEOUT_MS,
      });
      if (args[0] !== "view") process.stdout.write(out);
      return out;
    });
  const pause = opts.pause ?? ((ms: number) => Bun.sleepSync(ms));
  const tag =
    opts.fromTag !== undefined ? (opts.fromTag === "" ? null : opts.fromTag) : latestTag(root);
  const { changed, baseOf } = selectPackages(root, {
    tag,
    all: opts.all === true,
    registryBaseline: opts.registryBaseline === true,
    run,
  });
  // When WORKIT_NATIVE_RELEASE_DIR is set and registryBaseline is enabled,
  // check every platform package against the registry: if any is
  // absent, holds the 0.0.1 placeholder, or lags behind the CLI's published
  // release tag, force `workit-cli` into `changed` so the initial native
  // launch or partial-failure recovery ships the CLI and all six native
  // packages together.
  if (nativeBinaries.length > 0 && opts.registryBaseline === true && !changed.has(CLI)) {
    const cliBase = baseOf.get(CLI) ?? null;
    const needsNativeRecovery = nativeBinaries.some(({ name }) => {
      const nativeBase = registryPackageBaseTag(root, name, run);
      return nativeBase === null || (cliBase !== null && nativeBase !== cliBase);
    });
    if (needsNativeRecovery) {
      changed.add(CLI);
      const queue = [CLI];
      for (let pkg = queue.pop(); pkg !== undefined; pkg = queue.pop())
        for (const dep of internalDependencies(root, pkg))
          if (!changed.has(dep)) {
            changed.add(dep);
            queue.push(dep);
          }
    }
  }
  // The program holds the code of the plugins that start it and serves no other version of them, so
  // these go out together: else their hooks would be back on Node, or refuse every call without one.
  if ((opts.programTargets ?? PROGRAM_TARGETS).length > 0)
    if (PROGRAM_FAMILY.some((pkg) => changed.has(pkg)))
      for (const pkg of PROGRAM_FAMILY) {
        changed.add(pkg);
        for (const dep of internalDependencies(root, pkg)) changed.add(dep);
      }
  const published: string[] = [];
  const visibilityTargets: VisibilityTarget[] = [];
  const skipped: string[] = [];
  const failed: Array<{ pkg: string; error: string }> = [];
  let nativeStageRoot: string | null = null;
  try {
    // Gate `@workit-dev/native-*` publishing on `changed.has(CLI)`: non-CLI
    // releases never publish orphan native packages, while every CLI release
    // publishes all six `@workit-dev/native-<target>@<version>` packages
    // BEFORE `@workit-dev/cli` (and ahead of workspace packages so npm gets
    // extra indexing time before the CLI visibility wait).
    if (nativeBinaries.length > 0 && !changed.has(CLI)) {
      const since = baseOf.get(CLI) ?? tag;
      for (const { name: nativeName } of nativeBinaries) {
        skipped.push(nativeName);
        console.log(`skip ${nativeName} (workit-cli unchanged since ${since})`);
      }
    } else if (nativeBinaries.length > 0) {
      const coreManifest = JSON.parse(
        readFileSync(resolve(root, "packages", "workit-core", "package.json"), "utf8"),
      ) as { version?: string };
      if (!coreManifest.version || typeof coreManifest.version !== "string") {
        throw new Error(
          `workit-core version missing in ${resolve(root, "packages", "workit-core", "package.json")}`,
        );
      }
      const releaseVersion = coreManifest.version;
      nativeStageRoot = mkdtempSync(resolve(os.tmpdir(), "workit-native-publish-"));
      const stagedPackages = nativeBinaries.map(({ kind, target, binary }) =>
        stageNativePackage({
          kind,
          target,
          binary,
          version: releaseVersion,
          outDir: nativeStageRoot as string,
        }),
      );
      for (const staged of stagedPackages) {
        let outcome: "published" | "present" = "published";
        try {
          if (!dryRun) outcome = publishOne(run, staged.stageDir, pause);
        } catch (e) {
          const error = message(e);
          failed.push({ pkg: staged.name, error });
          console.log(`publish failed ${staged.name}: ${error}`);
          continue;
        }
        published.push(staged.name);
        visibilityTargets.push({
          label: staged.name,
          name: staged.name,
          version: staged.manifest.version,
        });
        console.log(
          outcome === "present"
            ? `published ${staged.name} @ ${staged.stageDir} (already on the registry)`
            : `published ${staged.name} @ ${staged.stageDir}`,
        );
      }
    }
    // Every changed package is attempted even after a failure: one package that
    // cannot publish (e.g. a new npm name with no trusted publisher yet) must
    // not leave the others unreleased. Failures throw at the end.
    // The exception is a package that installs a failed one: its ^<version>
    // range would not resolve (ETARGET), so it is held back as failed too.
    for (const pkg of publishOrder(root)) {
      if (!changed.has(pkg)) {
        skipped.push(pkg);
        console.log(`skip ${pkg} (no payload change since ${baseOf.get(pkg) ?? tag})`);
        continue;
      }
      // The CLI installs every host package @latest (and optional native packages
      // at exact version): any failure before it holds it back.
      const blockedBy =
        pkg === CLI
          ? failed.map((f) => f.pkg)
          : internalDependencies(root, pkg).filter((dep) => failed.some((f) => f.pkg === dep));
      if (blockedBy.length > 0) {
        const hasNative = blockedBy.some(isPlatformPackage);
        const allNative = hasNative && blockedBy.every(isPlatformPackage);
        const blockerKind =
          pkg !== CLI
            ? "its dependency"
            : allNative
              ? "the native package"
              : hasNative
                ? "the dependency"
                : "the host package";
        const error = `not published: ${blockerKind} ${blockedBy.join(", ")} failed to publish`;
        failed.push({ pkg, error });
        console.log(`publish failed ${pkg}: ${error}`);
        continue;
      }
      if (pkg === CLI && !dryRun) {
        const missing = waitUntilVisible(run, root, visibilityTargets, pause, opts.visibility);
        if (missing.length > 0)
          console.log(
            `::warning::the registry does not serve ${missing.join(", ")} yet; publishing the CLI anyway, so an upgrade before they appear installs their previous release`,
          );
      }
      const cwd = resolve(root, "packages", pkg);
      let outcome: "published" | "present" = "published";
      try {
        if (!dryRun) outcome = publishOne(run, cwd, pause);
      } catch (e) {
        const error = message(e);
        failed.push({ pkg, error });
        console.log(`publish failed ${pkg}: ${error}`);
        continue;
      }
      published.push(pkg);
      const manifestVersion = (
        JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8")) as { version: string }
      ).version;
      visibilityTargets.push({ label: pkg, name: npmName(pkg), version: manifestVersion });
      console.log(
        outcome === "present"
          ? `published ${pkg} @ ${cwd} (already on the registry)`
          : `published ${pkg} @ ${cwd}`,
      );
    }
  } finally {
    if (nativeStageRoot) rmSync(nativeStageRoot, { recursive: true, force: true });
  }
  if (failed.length > 0) {
    const summary = `publish failed for ${failed.length} package(s): ${failed.map((f) => f.pkg).join(", ")}; published: ${published.join(", ") || "none"}. Trusted publishing cannot create a package: publish a new @workit-dev name once by hand, then add its trusted publisher (docs/agents/release.md).`;
    console.log(summary);
    throw new Error(summary);
  }
  return { published, skipped, tag };
}

/**
 * The release job's options from argv and env. @semantic-release/exec spawns
 * this Cmd as a shell string whose only optional positional arg is rendered
 * from ${lastRelease.gitTag}: present when a previous release exists, absent
 * (rendered empty) on a first-ever release, which therefore ships every
 * package. It never falls back to latestTag(): semantic-release has already
 * tagged HEAD with the release being cut, so that diff is always empty.
 * `--all` or PUBLISH_ALL=1 ships every package; PUBLISH_DRY_RUN=1 publishes
 * nothing. Each package is diffed from the release the registry serves for it.
 */
export function cliOptions(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): {
  fromTag: string;
  all: boolean;
  dryRun: boolean;
  registryBaseline: true;
  nativeReleaseDir?: string;
} {
  const nativeReleaseDir = env.WORKIT_NATIVE_RELEASE_DIR?.trim();
  return {
    fromTag: argv.find((arg) => !arg.startsWith("--")) ?? "",
    all: argv.includes("--all") || env.PUBLISH_ALL === "1",
    dryRun: env.PUBLISH_DRY_RUN === "1",
    registryBaseline: true,
    ...(nativeReleaseDir ? { nativeReleaseDir } : {}),
  };
}

// The repo root is always the spawn cwd (release.config.cjs paths are
// repo-root-relative), so the CLI takes no root argument.
// Before anything reaches the registry, the version guard proves the tag
// semantic-release just created on HEAD and every published manifest agree;
// a mismatch fails the job with nothing published.
if (import.meta.main) {
  const root = process.cwd();
  const options = cliOptions(process.argv.slice(2), process.env);
  const releaseTag = releaseTagAtHead(root);
  if (releaseTag === null) {
    if (!options.dryRun)
      throw new Error(
        `no ${TAG_GLOB} release tag on HEAD: publishing runs after semantic-release tags it`,
      );
    console.log(`dry run: no ${TAG_GLOB} release tag on HEAD, version check skipped`);
  } else {
    const problems = releaseVersionProblems(root, releaseTag, {
      nativeReleaseDir: options.nativeReleaseDir,
    });
    if (problems.length > 0)
      throw new Error(`release ${releaseTag} manifests disagree:\n  ${problems.join("\n  ")}`);
    console.log(`every published manifest carries ${releaseTag}`);
  }
  publishChanged({ root, ...options });
}
