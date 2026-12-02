// #1030: releaseNotes review is the one configured human release gate. Seal
// version 2 covers it (the workspace's and each release track's), so a write
// no hook saw that lowers it does not take effect: release finish and notes
// read review until the user seals. A version-1 seal, taken before, still
// checks only its own fields, so an upgraded config keeps its grants and its
// releaseNotes with no user action.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  lowersOnly,
  resolveAutonomy,
  sealAfterWrite,
  sealBefore,
  sealStatus,
} from "@/packages/workit-core/src/autonomy";
import { checkSeal, SEAL_FILE } from "@/packages/workit-core/src/core/grant-seal";
import { sshSeam } from "@/packages/workit-core/src/core/remotes";
import {
  releaseNotesLowered,
  workspaceReleaseNotes,
} from "@/packages/workit-core/src/core/workspaces";
import { releasePushPreflight } from "@/packages/workit-core/src/git/ops";
import { releaseNotesDecision, releaseNotesForTag } from "@/packages/workit-core/src/git/release";
import { sealConfig, useConfigHome, type ConfigHome } from "../shared/grant-home";

let configHome: ConfigHome;
let root = "";
const savedSsh = sshSeam.read;
const savedName = process.env.WORKIT_WORKSPACE_NAME;
beforeAll(() => {
  delete process.env.WORKIT_WORKSPACE_NAME;
  sshSeam.read = () => ({ text: "", home: os.tmpdir() });
  configHome = useConfigHome("wk-release-gate-config-", { seal: "manual" });
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-release-gate-"))).replaceAll(
    "\\",
    "/",
  );
  for (const dir of ["gated/repo", "work/app", "other/repo"]) {
    mkdirSync(path.join(root, dir), { recursive: true });
    spawnSync("git", ["init", "-q", path.join(root, dir)]);
  }
});
afterAll(() => {
  sshSeam.read = savedSsh;
  if (savedName !== undefined) process.env.WORKIT_WORKSPACE_NAME = savedName;
  configHome.restore();
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => {
  for (const name of ["workspaces.json", SEAL_FILE])
    rmSync(path.join(configHome.configDir, name), { force: true });
});

type Entry = Record<string, unknown>;
const file = () => path.join(configHome.configDir, "workspaces.json");
const write = (workspaces: Entry[]) => writeFileSync(file(), JSON.stringify({ workspaces }));
const TRACK = { productionBranch: "main", integrationBranch: "develop" };
const gated = (extra: Entry = {}): Entry => ({
  name: "gated",
  glob: `${root}/gated/**`,
  vcs: { provider: "github", account: "me" },
  autonomy: { push: true, pr: true },
  releaseNotes: "review",
  ...extra,
});
const at = (dir: string) => `${root}/${dir}/repo`;
/** Seal `sealed` (the user's terminal), then write `current` as a write no hook saw would. */
const tamper = (sealed: Entry[], current: Entry[]) => {
  write(sealed);
  sealConfig(configHome.configDir);
  write(current);
};
/** What release finish and `git push --release` publish for 1.0.0 (no draft, nothing approved). */
const decision = (cwd: string, track: string | null = null) =>
  releaseNotesDecision(cwd, {
    version: "1.0.0",
    track,
    tag: "v1.0.0",
    tagPrefix: "v",
    production: "main",
    changelog: "",
  });

test("Given a sealed review, When workspaces.json is edited to releaseNotes off without a seal, Then release finish and notes still read review and the note names the seal command", () => {
  tamper([gated()], [gated({ releaseNotes: "off" })]);
  const setting = workspaceReleaseNotes(at("gated"));
  expect(setting.mode).toBe("review");
  expect(setting.issues.join("\n")).toContain("workit workspace seal");
  const result = decision(at("gated"));
  expect(result).toMatchObject({ publish: false, mode: "review" });
  if (!result.publish && result.mode === "review")
    expect(result.blocked).toContain("release_notes_unapproved");
  // Unset reads as auto: a lowering too.
  tamper([gated()], [gated({ releaseNotes: undefined })]);
  expect(workspaceReleaseNotes(at("gated")).mode).toBe("review");
});

test("Given a sealed review on a release track, When the track is edited to off or dropped, Then that track still reads review", () => {
  const sealed = gated({
    releaseNotes: "auto",
    releaseTracks: { stable: { ...TRACK, releaseNotes: "review" } },
  });
  tamper(
    [sealed],
    [gated({ releaseNotes: "auto", releaseTracks: { stable: { ...TRACK, releaseNotes: "off" } } })],
  );
  expect(workspaceReleaseNotes(at("gated"), "stable")).toMatchObject({
    mode: "review",
    tracks: { stable: "review" },
  });
  expect(decision(at("gated"), "stable")).toMatchObject({ publish: false, mode: "review" });
  // The workspace itself was never gated: it stays auto.
  expect(workspaceReleaseNotes(at("gated")).mode).toBe("auto");
  tamper([sealed], [gated({ releaseNotes: "auto", releaseTracks: { stable: TRACK } })]);
  expect(workspaceReleaseNotes(at("gated"), "stable").mode).toBe("review");
});

test("Given a sealed review on an enclosing workspace, When a nested entry is edited to off, Then folders under it still read review", () => {
  const work: Entry = { name: "work", glob: `${root}/work/**`, releaseNotes: "review" };
  const app: Entry = { name: "app", glob: `${root}/work/app/**` };
  tamper([work, app], [work, { ...app, releaseNotes: "off" }]);
  expect(workspaceReleaseNotes(`${root}/work/app`).mode).toBe("review");
});

test("Given a seal broken by another field, When releaseNotes is as sealed or raised, Then it applies as written (no spurious gate)", () => {
  tamper(
    [gated({ releaseNotes: "off" })],
    [gated({ releaseNotes: "off", autonomy: { push: true, pr: true, merge: true } })],
  );
  expect(checkSeal(configHome.configDir).state).toBe("broken");
  expect(workspaceReleaseNotes(at("gated"))).toMatchObject({ mode: "off", issues: [] });
  expect(decision(at("gated"))).toMatchObject({ publish: false, mode: "off" });
  tamper([gated({ releaseNotes: "off" })], [gated({ releaseNotes: "review" })]);
  expect(workspaceReleaseNotes(at("gated")).mode).toBe("review");
  // Outside every entry nothing is gated.
  expect(workspaceReleaseNotes(at("other")).mode).toBe("auto");
});

test("Given a matching seal, Then releaseNotes off applies as written", () => {
  write([gated({ releaseNotes: "off" })]);
  sealConfig(configHome.configDir);
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 2 });
  expect(workspaceReleaseNotes(at("gated"))).toMatchObject({ mode: "off", issues: [] });
});

/** JSON with sorted keys, as the seal hashes it (written out here, not imported). */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).toSorted(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );
/** The version-1 seal the earlier code wrote: no releaseNotes, no releaseTracks. */
const writeV1Seal = (projection: Entry[]) =>
  writeFileSync(
    path.join(configHome.configDir, SEAL_FILE),
    JSON.stringify({
      version: 1,
      sha256: createHash("sha256").update(canonical(projection)).digest("hex"),
      projection,
      sealedAt: "2026-11-01T00:00:00.000Z",
    }),
  );
const V1_ENTRIES = (): Entry[] => [
  gated({ releaseTracks: { stable: { ...TRACK, releaseNotes: "auto" } } }),
  {
    name: "work",
    glob: `${root}/work/**`,
    vcs: { provider: "github", account: "me" },
    autonomy: { merge: true },
    releaseNotes: "off",
  },
];
const V1_PROJECTION = (): Entry[] => [
  {
    name: "gated",
    glob: `${root}/gated/**`,
    vcs: { provider: "github", account: "me" },
    autonomy: { push: true, pr: true },
  },
  {
    name: "work",
    glob: `${root}/work/**`,
    vcs: { provider: "github", account: "me" },
    autonomy: { merge: true },
  },
];

test("Given a version-1 seal of a config that sets releaseNotes, When the upgraded code reads it with no user action, Then grants and releaseNotes are unchanged", () => {
  write(V1_ENTRIES());
  writeV1Seal(V1_PROJECTION());
  const sealBytes = readFileSync(path.join(configHome.configDir, SEAL_FILE), "utf8");
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 1 });
  const gatedAt = resolveAutonomy(at("gated"));
  expect(gatedAt.grants).toMatchObject({ push: true, pr: true });
  expect(gatedAt.note).toBeUndefined();
  expect(resolveAutonomy(`${root}/work/app`).grants.merge).toBe(true);
  expect(workspaceReleaseNotes(at("gated"))).toMatchObject({ mode: "review", issues: [] });
  expect(workspaceReleaseNotes(at("gated"), "stable").mode).toBe("auto");
  expect(workspaceReleaseNotes(`${root}/work/app`)).toMatchObject({ mode: "off", issues: [] });
  // Reading never rewrites the seal; `workspace seal` offers the release-notes fields.
  expect(readFileSync(path.join(configHome.configDir, SEAL_FILE), "utf8")).toBe(sealBytes);
  const status = sealStatus();
  expect(status).toMatchObject({ state: "valid", version: 1 });
  if (status.state !== "no_account")
    expect(status.diff).toEqual([
      '+ gated.releaseNotes: "review" (not sealed before)',
      '+ gated.releaseTracks: {"stable":{"integrationBranch":"develop","productionBranch":"main","releaseNotes":"auto"}} (not sealed before)',
      '+ work.releaseNotes: "off" (not sealed before)',
    ]);
});

test("Given a version-1 seal, When an agent's write only lowers a grant, Then it reseals at version 1; When the user's terminal writes, Then it seals at version 2", () => {
  write(V1_ENTRIES());
  writeV1Seal(V1_PROJECTION());
  const lowered = V1_ENTRIES();
  lowered[0] = { ...lowered[0], autonomy: { push: true, pr: false } };
  let before = sealBefore(configHome.configDir);
  write(lowered);
  expect(sealAfterWrite(before, false, lowered)).toBe("resealed");
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 1 });
  // A terminal write that moves no authority field still migrates the seal.
  const trailers = lowered.map((entry) => ({ ...entry, trailers: false }));
  before = sealBefore(configHome.configDir);
  write(trailers);
  expect(sealAfterWrite(before, true, trailers)).toBe("unchanged");
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 2 });
  // From now on a lowering no hook saw is caught.
  write(trailers.map((entry, index) => (index === 0 ? { ...entry, releaseNotes: "off" } : entry)));
  expect(workspaceReleaseNotes(at("gated")).mode).toBe("review");
});

test("Given a broken version-1 seal (no sealed releaseNotes to compare), Then releaseNotes reads review wherever a workspace covers the folder", () => {
  write(
    V1_ENTRIES().map((entry) => ({ ...entry, autonomy: { push: true, pr: true, merge: true } })),
  );
  writeV1Seal(V1_PROJECTION());
  expect(checkSeal(configHome.configDir)).toMatchObject({ state: "broken", version: 1 });
  expect(workspaceReleaseNotes(`${root}/work/app`).mode).toBe("review");
  expect(workspaceReleaseNotes(at("other")).mode).toBe("auto");
});

test("Given a version-2 seal, When an agent's write lowers releaseNotes, Then it is not a lowering the writer may reseal; raising it is", () => {
  const sealed = [gated()];
  expect(lowersOnly(sealed, [gated({ releaseNotes: "off" })])).toBe(false);
  expect(
    lowersOnly(sealed, [gated({ releaseTracks: { stable: { ...TRACK, releaseNotes: "auto" } } })]),
  ).toBe(false);
  expect(lowersOnly([gated({ releaseNotes: "off" })], [gated()])).toBe(true);
  // A version-1 seal never held releaseNotes: its lowering is judged on its own fields.
  expect(lowersOnly(sealed, [gated({ releaseNotes: "off" })], 1)).toBe(true);
  write(sealed);
  sealConfig(configHome.configDir);
  const before = sealBefore(configHome.configDir);
  const next = [gated({ releaseNotes: "off" })];
  write(next);
  expect(sealAfterWrite(before, false, next)).toBe("mismatch");
  expect(workspaceReleaseNotes(at("gated")).mode).toBe("review");
});

test("releaseNotesLowered names each entry and track whose review a change drops, removals and inherited gates included", () => {
  const work: Entry = { name: "work", glob: `${root}/work/**`, releaseNotes: "review" };
  const app: Entry = { name: "app", glob: `${root}/work/app/**` };
  const named = (list: Entry[]) => list as { name: string; glob: string }[];
  expect(
    releaseNotesLowered(named([work, app]), named([{ ...work, releaseNotes: "off" }, app])),
  ).toEqual(["work", "app"]);
  expect(releaseNotesLowered(named([work, app]), named([work]))).toEqual(["app (removed)"]);
  expect(
    releaseNotesLowered(named([work, app]), named([work, { ...app, releaseNotes: "auto" }])),
  ).toEqual(["app"]);
  const tracked = gated({ releaseTracks: { stable: TRACK } });
  expect(
    releaseNotesLowered(
      named([tracked]),
      named([gated({ releaseTracks: { stable: { ...TRACK, releaseNotes: "off" } } })]),
    ),
  ).toEqual(["gated release track stable"]);
  // Raising, keeping, or moving between the ungated modes is not listed.
  expect(releaseNotesLowered(named([gated({ releaseNotes: "off" })]), named([gated()]))).toEqual(
    [],
  );
  expect(
    releaseNotesLowered(
      named([gated({ releaseNotes: "auto" })]),
      named([gated({ releaseNotes: "off" })]),
    ),
  ).toEqual([]);
  expect(
    releaseNotesLowered(named([work, app]), named([work, { ...app, trailers: false }])),
  ).toEqual([]);
});

// #1030 B1: review is judged per resolved line. A direct edit that remaps
// which line a tag resolves to (and no seal) leaves the tag on review.
const NS = (tagNamespace: string, releaseNotes?: string): Entry => ({
  productionBranch: "main",
  integrationBranch: "main",
  tagNamespace,
  ...(releaseNotes ? { releaseNotes } : {}),
});
const lines = (extra: Entry): Entry =>
  gated({ releaseNotes: undefined, autonomy: { push: true, pr: true, release: true }, ...extra });
/** A repository under gated/ with one commit pushed to a bare origin and the tags given. */
const tagged = (name: string, tags: string[]): string => {
  const repo = path.join(root, "gated", name);
  const git = (cwd: string, ...args: string[]) =>
    spawnSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    );
  const bare = path.join(root, `${name}.git`);
  mkdirSync(repo, { recursive: true });
  git(root, "init", "-q", "--bare", bare);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(
    path.join(repo, "CHANGELOG.md"),
    "# Changelog\n\n## [2.0.0] - 2026-01-01\n\n- thing\n",
  );
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "chore: init");
  git(repo, "remote", "add", "origin", bare);
  git(repo, "push", "-q", "origin", "main");
  for (const tag of tags) git(repo, "tag", "-a", tag, "-m", "r");
  return repo;
};
/** What `workit git push --release <tag>` would publish as notes: the line the tag resolves to and the decision. */
const pushed = (repo: string, tag: string) => {
  const plan = releasePushPreflight(repo, [tag]);
  if (!plan.ok) throw new Error(plan.error);
  const ref = plan.data.refs.find((item) => item.kind === "tag");
  if (!ref || ref.kind !== "tag" || !ref.release) throw new Error(`${tag}: no release tag`);
  const decided = releaseNotesForTag(repo, {
    name: ref.name,
    production: ref.production ?? "main",
    ...ref.release,
  });
  return {
    track: ref.release.track,
    package: ref.release.package ?? null,
    mode: decided.mode,
    publish: decided.publish,
  };
};

test.each([
  [
    "swapping tagNamespace between a review and an off track",
    { nun: NS("nun/", "review"), beta: NS("beta/", "off") },
    { releaseTracks: { nun: NS("old/", "review"), beta: NS("nun/", "off") } },
    { track: "beta", package: null },
  ],
  [
    "moving the review namespace away and giving it to a release package",
    { nun: NS("nun/", "review") },
    {
      releaseTracks: { nun: NS("old/", "review") },
      releasePackages: { nun: { tagNamespace: "nun/v" } },
    },
    { track: null, package: "nun" },
  ],
  [
    "keeping the review track under a new namespace and adding one that owns the old",
    { nun: NS("nun/", "review") },
    { releaseTracks: { nun: NS("old/", "review"), other: NS("nun/") } },
    { track: "other", package: null },
  ],
])(
  "Given a version-2 seal with a review release line, When workspaces.json is edited by %s, Then nun/v2.0.0 moves line but still reads review",
  (_label, sealedTracks, edit, resolved) => {
    const repo = tagged(
      `remap-${Object.keys(edit).join("-")}-${Object.keys(edit.releaseTracks).join("-")}`,
      ["nun/v2.0.0"],
    );
    write([lines({ releaseTracks: sealedTracks })]);
    sealConfig(configHome.configDir);
    expect(pushed(repo, "nun/v2.0.0")).toMatchObject({
      track: "nun",
      mode: "review",
      publish: false,
    });
    write([lines(edit)]);
    expect(checkSeal(configHome.configDir)).toMatchObject({ state: "broken", version: 2 });
    expect(pushed(repo, "nun/v2.0.0")).toEqual({ ...resolved, mode: "review", publish: false });
    // The same file, sealed by the user, applies as written.
    sealConfig(configHome.configDir);
    const accepted = pushed(repo, "nun/v2.0.0");
    expect(accepted).toMatchObject(resolved);
    expect(accepted.mode).not.toBe("review");
  },
);

test("Given a version-2 seal of an off track, When a direct edit moves its namespace, Then it applies as written (no review to keep)", () => {
  tamper(
    [lines({ releaseTracks: { nun: NS("nun/", "off"), beta: NS("beta/", "auto") } })],
    [lines({ releaseTracks: { nun: NS("old/", "off"), beta: NS("nun/", "auto") } })],
  );
  expect(workspaceReleaseNotes(at("gated"), "beta")).toMatchObject({ mode: "auto", issues: [] });
});

test("Given WORKIT_WORKSPACE_NAME naming a laxer enclosing entry, When the folder's own entry has review, Then releaseNotes takes the stricter of the two", () => {
  const work: Entry = { name: "work", glob: `${root}/work/**`, releaseNotes: "off" };
  const app: Entry = {
    name: "app",
    glob: `${root}/work/app/**`,
    releaseNotes: "review",
    releaseTracks: { stable: { ...TRACK, releaseNotes: "review" } },
  };
  write([work, app]);
  sealConfig(configHome.configDir);
  process.env.WORKIT_WORKSPACE_NAME = "work";
  try {
    const named = workspaceReleaseNotes(`${root}/work/app`);
    expect(named).toMatchObject({ mode: "review", workspace: "work" });
    expect(named.issues.join("\n")).toContain("WORKIT_WORKSPACE_NAME names work");
    expect(workspaceReleaseNotes(`${root}/work/app`, "stable").mode).toBe("review");
    expect(decision(`${root}/work/app`)).toMatchObject({ publish: false, mode: "review" });
    // Naming the folder's own entry, or a stricter one, changes nothing.
    process.env.WORKIT_WORKSPACE_NAME = "app";
    expect(workspaceReleaseNotes(`${root}/work/app`)).toMatchObject({ mode: "review", issues: [] });
    write([
      { ...work, releaseNotes: "review" },
      { ...app, releaseNotes: "off", releaseTracks: undefined },
    ]);
    sealConfig(configHome.configDir);
    process.env.WORKIT_WORKSPACE_NAME = "work";
    expect(workspaceReleaseNotes(`${root}/work/app`)).toMatchObject({ mode: "review", issues: [] });
  } finally {
    delete process.env.WORKIT_WORKSPACE_NAME;
  }
});

test("releaseNotesLowered lists a release-line remap only where a line is review", () => {
  const named = (list: Entry[]) => list as { name: string; glob: string }[];
  const review = lines({ releaseTracks: { nun: NS("nun/", "review"), beta: NS("beta/", "off") } });
  const remapped = (extra: Entry) => named([{ ...review, ...extra }]);
  const remap = "gated release lines (a tag or branch may move off a review line)";
  expect(
    releaseNotesLowered(
      named([review]),
      remapped({ releaseTracks: { nun: NS("old/", "review"), beta: NS("nun/", "off") } }),
    ),
  ).toEqual([remap]);
  expect(releaseNotesLowered(named([review]), remapped({ releasePackages: { kit: {} } }))).toEqual([
    remap,
  ]);
  expect(releaseNotesLowered(named([review]), remapped({ releaseTagPrefix: "" }))).toEqual([remap]);
  // A key outside the mapping, or raising, is free.
  expect(
    releaseNotesLowered(
      named([review]),
      remapped({
        releaseTracks: {
          nun: { ...NS("nun/", "review"), requiredChecks: ["ci"] },
          beta: NS("beta/", "review"),
        },
      }),
    ),
  ).toEqual([]);
  // With no review line, remapping is free.
  const lax = lines({ releaseTracks: { nun: NS("nun/", "auto"), beta: NS("beta/", "off") } });
  expect(
    releaseNotesLowered(
      named([lax]),
      named([{ ...lax, releaseTracks: { nun: NS("beta/", "auto"), beta: NS("nun/", "off") } }]),
    ),
  ).toEqual([]);
});

/** Set `key` in the repository's own git config, as `git config` there would. */
const gitConfig = (repo: string, key: string, value: string) =>
  spawnSync("git", ["-C", repo, "config", key, value], { encoding: "utf8" });

test.each([
  ["a version-2 seal", true],
  ["no seal", false],
])(
  "Given a review track nun/ and %s, When git config gitflow.prefix.versiontag is nun/v, Then nun/v2.0.0 resolves to the workspace line and still reads review while other tags keep their line's mode",
  (_label, sealed) => {
    const repo = tagged(`versiontag-${sealed ? "sealed" : "unsealed"}`, [
      "nun/v2.0.0",
      "beta/v2.0.0",
      "v2.0.0",
    ]);
    write([lines({ releaseTracks: { nun: NS("nun/", "review"), beta: NS("beta/", "off") } })]);
    if (sealed) sealConfig(configHome.configDir);
    expect(pushed(repo, "nun/v2.0.0")).toMatchObject({ track: "nun", mode: "review" });
    // Not under a review namespace: each tag keeps its line's mode.
    expect(pushed(repo, "v2.0.0")).toMatchObject({ track: null, mode: "auto", publish: true });
    expect(pushed(repo, "beta/v2.0.0")).toMatchObject({ track: "beta", mode: "off" });
    gitConfig(repo, "gitflow.prefix.versiontag", "nun/v");
    expect(checkSeal(configHome.configDir).state).toBe(sealed ? "valid" : "none");
    expect(pushed(repo, "nun/v2.0.0")).toEqual({
      track: null,
      package: null,
      mode: "review",
      publish: false,
    });
    expect(workspaceReleaseNotes(repo, null, { tag: "nun/v2.0.0" }).issues.join("\n")).toContain(
      "tag nun/v2.0.0 is under the tag namespace of release track nun",
    );
  },
);

test("Given nested namespaces app/ (auto) and app/lts/ (review), When gitflow.prefix.versiontag is lts/v, Then app/lts/v2.0.0 resolves to app but reads review; the reverse nesting keeps the more specific auto track free", () => {
  const repo = tagged("versiontag-nested", ["app/lts/v2.0.0", "app/v2.0.0"]);
  write([lines({ releaseTracks: { lts: NS("app/lts/", "review"), app: NS("app/", "auto") } })]);
  sealConfig(configHome.configDir);
  expect(pushed(repo, "app/lts/v2.0.0")).toMatchObject({ track: "lts", mode: "review" });
  expect(pushed(repo, "app/v2.0.0")).toMatchObject({ track: "app", mode: "auto", publish: true });
  gitConfig(repo, "gitflow.prefix.versiontag", "lts/v");
  expect(pushed(repo, "app/lts/v2.0.0")).toMatchObject({
    track: "app",
    mode: "review",
    publish: false,
  });
  spawnSync("git", ["-C", repo, "config", "--unset", "gitflow.prefix.versiontag"]);
  // A review app/ with an auto app/lts/ inside it: the more specific track the config maps wins.
  write([lines({ releaseTracks: { lts: NS("app/lts/", "auto"), app: NS("app/", "review") } })]);
  sealConfig(configHome.configDir);
  expect(pushed(repo, "app/lts/v2.0.0")).toMatchObject({
    track: "lts",
    mode: "auto",
    publish: true,
  });
  expect(pushed(repo, "app/v2.0.0")).toMatchObject({ track: "app", mode: "review" });
});

test("Given profiles with different tag prefixes and a review track, When WORKIT_PROFILE selects the one that captures its tags, Then the tag reads review; and defaultProfile is a sealed line-mapping key", () => {
  const repo = tagged("profile-switch", ["nun/v2.0.0"]);
  const profiles = {
    a: { branchPolicy: { preset: "github-flow", releaseTagPrefix: "v" } },
    b: { branchPolicy: { preset: "github-flow", releaseTagPrefix: "nun/v" } },
  };
  const entry = lines({
    releaseTracks: { nun: NS("nun/", "review") },
    profiles,
    defaultProfile: "a",
  });
  write([entry]);
  sealConfig(configHome.configDir);
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 2 });
  expect(pushed(repo, "nun/v2.0.0")).toMatchObject({ track: "nun", mode: "review" });
  const saved = process.env.WORKIT_PROFILE;
  process.env.WORKIT_PROFILE = "b";
  try {
    expect(pushed(repo, "nun/v2.0.0")).toEqual({
      track: null,
      package: null,
      mode: "review",
      publish: false,
    });
  } finally {
    if (saved === undefined) delete process.env.WORKIT_PROFILE;
    else process.env.WORKIT_PROFILE = saved;
  }
  const switched: Entry[] = [{ ...entry, defaultProfile: "b" }];
  const named = (list: Entry[]) => list as { name: string; glob: string }[];
  expect(releaseNotesLowered(named([entry]), named(switched))).toEqual([
    "gated release lines (a tag or branch may move off a review line)",
  ]);
  expect(lowersOnly([entry], switched, 2)).toBe(false);
  // A direct edit of defaultProfile breaks the version-2 seal, and the tag still reads review.
  write(switched);
  expect(checkSeal(configHome.configDir)).toMatchObject({ state: "broken", version: 2 });
  expect(pushed(repo, "nun/v2.0.0")).toMatchObject({ track: null, mode: "review" });
});

test("Given sealed tracks app/ (off) and app/lts/ (review), When a direct edit adds only releaseTagPrefix lts/v, Then the off track reads review and app/lts/v2.0.0 stays review", () => {
  const repo = tagged("prefix-into-nested", ["app/lts/v2.0.0"]);
  const tracks = { lts: NS("app/lts/", "review"), app: NS("app/", "off") };
  tamper(
    [lines({ releaseTracks: tracks })],
    [lines({ releaseTracks: tracks, releaseTagPrefix: "lts/v" })],
  );
  expect(checkSeal(configHome.configDir)).toMatchObject({ state: "broken", version: 2 });
  // The track's own keys match the seal, yet the new prefix moves review tags onto it.
  expect(workspaceReleaseNotes(repo, "app").mode).toBe("review");
  expect(pushed(repo, "app/lts/v2.0.0")).toMatchObject({
    track: "app",
    mode: "review",
    publish: false,
  });
  // A prefix that moves no tag under a review namespace leaves the off track off.
  write([lines({ releaseTracks: tracks, releaseTagPrefix: "rel-" })]);
  expect(workspaceReleaseNotes(repo, "app").mode).toBe("off");
});

test("Given WORKIT_WORKSPACE_NAME naming an enclosing entry whose tag prefix captures a review track's tags, Then the tag reads review", () => {
  const repo = tagged("named-prefix", ["nun/v2.0.0"]);
  const outer: Entry = {
    name: "outer",
    glob: `${root}/**`,
    vcs: { provider: "github", account: "me" },
    autonomy: { push: true, pr: true, release: true },
    releaseTagPrefix: "nun/v",
    releaseNotes: "auto",
  };
  write([outer, lines({ releaseTracks: { nun: NS("nun/", "review") } })]);
  sealConfig(configHome.configDir);
  process.env.WORKIT_WORKSPACE_NAME = "outer";
  try {
    expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 2 });
    expect(pushed(repo, "nun/v2.0.0")).toEqual({
      track: null,
      package: null,
      mode: "review",
      publish: false,
    });
  } finally {
    delete process.env.WORKIT_WORKSPACE_NAME;
  }
});

test("Given a review track with no tag namespace and an auto workspace line, When a tag ties the two lines, Then it takes the stricter mode (review); a namespaced off track keeps its tags off", () => {
  const repo = tagged("tie", ["v2.0.0", "beta/v2.0.0"]);
  write([
    lines({
      releaseNotes: "auto",
      releaseTracks: {
        lts: { productionBranch: "main", integrationBranch: "main", releaseNotes: "review" },
        beta: NS("beta/", "off"),
      },
    }),
  ]);
  sealConfig(configHome.configDir);
  // Both lines read v2.0.0; the workspace line wins the tie, the gate does not.
  expect(pushed(repo, "v2.0.0")).toEqual({
    track: null,
    package: null,
    mode: "review",
    publish: false,
  });
  expect(workspaceReleaseNotes(repo, null, { tag: "v2.0.0" }).issues.join("\n")).toContain(
    "release track lts, which is review",
  );
  expect(pushed(repo, "beta/v2.0.0")).toMatchObject({ track: "beta", mode: "off" });
  // The same track at auto: the workspace line's tag stays auto.
  write([
    lines({
      releaseNotes: "auto",
      releaseTracks: { lts: { productionBranch: "main", integrationBranch: "main" } },
    }),
  ]);
  sealConfig(configHome.configDir);
  expect(pushed(repo, "v2.0.0")).toMatchObject({ track: null, mode: "auto", publish: true });
});
