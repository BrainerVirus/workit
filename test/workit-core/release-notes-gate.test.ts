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
import { releaseNotesDecision } from "@/packages/workit-core/src/git/release";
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
      '+ gated.releaseTracks: {"stable":{"releaseNotes":"auto"}} (not sealed before)',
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
