// #1030: lowering releaseNotes from review, the user's one configured release
// gate, is the user's like a grant raise: `workspace set` and `workspace rm`
// refuse it in an agent or headless shell and ask y/N at the user's terminal,
// where a yes writes and reseals. Raising or keeping it stays open to agents.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSeal, SEAL_FILE, sealDocument } from "@/packages/workit-core/src/core/grant-seal";
import { workspaceReleaseNotes } from "@/packages/workit-core/src/core/workspaces";
import type { Io } from "@/packages/workit-cli/src/output";
import type { GrantDeps } from "@/packages/workit-cli/src/verbs/grant";
import { runWorkspace } from "@/packages/workit-cli/src/verbs/workspace";
import { sealConfig, useConfigHome, type ConfigHome } from "../shared/grant-home";

let configHome: ConfigHome;
let root = "";
beforeAll(() => {
  configHome = useConfigHome("wk-workspace-release-notes-", { seal: "manual" });
});
afterAll(() => configHome.restore());

const file = () => path.join(configHome.configDir, "workspaces.json");
const sealFile = () => path.join(configHome.configDir, SEAL_FILE);
const doc = () => JSON.parse(readFileSync(file(), "utf8"));
const byName = (name: string) =>
  doc().workspaces.find((entry: { name: string }) => entry.name === name);

type Entry = Record<string, unknown>;
const TRACK = { productionBranch: "main", integrationBranch: "develop" };
const WORK = (): Entry => ({
  name: "work",
  glob: `${root}/work/**`,
  vcs: { provider: "github", account: "me" },
  releaseNotes: "off",
});
const APP = (extra: Entry = {}): Entry => ({
  name: "app",
  glob: `${root}/work/app/**`,
  vcs: { provider: "github", account: "me" },
  releaseNotes: "review",
  releaseTracks: { stable: { ...TRACK, releaseNotes: "review" } },
  ...extra,
});
/** Write `entries` and seal them as the user's terminal would. */
const seed = (entries: Entry[]) => {
  writeFileSync(file(), `${JSON.stringify({ workspaces: entries }, null, 2)}\n`);
  sealConfig(configHome.configDir);
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-workspace-rn-root-"))).replaceAll(
    "\\",
    "/",
  );
  mkdirSync(path.join(root, "work", "app"), { recursive: true });
  seed([WORK(), APP()]);
});
afterEach(() => {
  for (const name of [file(), `${file()}.bak`, sealFile()]) rmSync(name, { force: true });
  rmSync(root, { recursive: true, force: true });
});

const headless: GrantDeps = {
  interactive: () => false,
  ask: async () => {
    throw new Error("a headless call must never prompt");
  },
  confirm: async () => {
    throw new Error("a headless call must never prompt");
  },
};
const terminal = (answer: string, asked: string[] = []): GrantDeps => ({
  interactive: () => true,
  ask: async (question) => {
    asked.push(question);
    return answer;
  },
  confirm: async (question) => {
    asked.push(question);
    return answer === "y";
  },
});

const run = async (argv: string[], env: NodeJS.ProcessEnv, deps: GrantDeps) => {
  let stdout = "";
  const io: Io = {
    json: true,
    cwd: root,
    env,
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await runWorkspace(argv, io, deps);
  return { code, json: () => JSON.parse(stdout) };
};

/** Every agent shell marker, each at a terminal that would say yes, and a headless shell. */
const SHELLS: Array<[string, NodeJS.ProcessEnv, () => GrantDeps]> = [
  ["CLAUDECODE", { CLAUDECODE: "1" }, () => terminal("y")],
  ["CODEX_*", { CODEX_SANDBOX: "seatbelt" }, () => terminal("y")],
  ["OPENCODE", { OPENCODE: "1" }, () => terminal("y")],
  ["PI_CODING_AGENT", { PI_CODING_AGENT: "1" }, () => terminal("y")],
  ["CURSOR_AGENT", { CURSOR_AGENT: "1" }, () => terminal("y")],
  ["headless", {}, () => headless],
];

test.each(SHELLS)(
  "Given an agent or headless shell (%s), When workspace set lowers releaseNotes review to off, Then it is refused and nothing is written",
  async (_label, env, deps) => {
    const [before, seal] = [readFileSync(file(), "utf8"), readFileSync(sealFile(), "utf8")];
    const asked: string[] = [];
    const given = deps();
    const result = await run(["set", "app", "releaseNotes=off"], env, {
      ...given,
      confirm: async (question) => {
        asked.push(question);
        return given.confirm ? given.confirm(question) : false;
      },
    });
    expect(result.code).not.toBe(0);
    const envelope = result.json();
    expect(envelope.code).toBe("blocked");
    expect(envelope.error).toContain("grant_raise_refused");
    expect(envelope.error).toContain("release-notes gate");
    expect(envelope.unblock).toContain("workit workspace set app 'releaseNotes=off'");
    expect(asked).toEqual([]);
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(readFileSync(sealFile(), "utf8")).toBe(seal);
  },
);

test.each([
  [
    "a release track's releaseNotes",
    ["releaseTracks.stable.releaseNotes=off"],
    "app release track stable",
  ],
  ["an unset", ["releaseNotes=null"], "app"],
  [
    "a whole-object releaseTracks that drops it",
    [`releaseTracks={"stable":${JSON.stringify(TRACK)}}`, "releaseNotes=auto"],
    "app",
  ],
  [
    "a whole-object track that drops it under an auto workspace",
    [`releaseTracks.stable=${JSON.stringify(TRACK)}`, "releaseNotes=auto"],
    "app release track stable",
  ],
  [
    "releaseTracks=null under an auto workspace",
    ["releaseTracks=null", "releaseNotes=auto"],
    "app",
  ],
])(
  "Given an agent shell, When workspace set lowers the gate through %s, Then it is refused and nothing is written",
  async (_label, specs, named) => {
    const before = readFileSync(file(), "utf8");
    const result = await run(["set", "app", ...specs], { CLAUDECODE: "1" }, terminal("y"));
    expect(result.code).not.toBe(0);
    expect(result.json().error).toContain("grant_raise_refused");
    expect(result.json().error).toContain(named);
    expect(readFileSync(file(), "utf8")).toBe(before);
  },
);

test("Given an enclosing workspace with releaseNotes off, When an agent removes the nested review entry, Then it is refused and nothing is written", async () => {
  const before = readFileSync(file(), "utf8");
  for (const [env, deps] of [
    [{ CLAUDECODE: "1" }, terminal("y")],
    [{}, headless],
  ] as const) {
    const result = await run(["rm", "app"], env, deps);
    expect(result.code).not.toBe(0);
    expect(result.json().error).toContain("grant_raise_refused");
    expect(result.json().error).toContain("app (removed)");
    expect(result.json().unblock).toContain("workit workspace rm app");
  }
  expect(readFileSync(file(), "utf8")).toBe(before);
});

test("Given an enclosing workspace with releaseNotes review, When an agent sets it off, Then the nested entry that inherits it counts and it is refused", async () => {
  seed([
    { ...WORK(), releaseNotes: "review" },
    APP({ releaseNotes: undefined, releaseTracks: undefined }),
  ]);
  const result = await run(["set", "work", "releaseNotes=off"], { OPENCODE: "1" }, headless);
  expect(result.code).not.toBe(0);
  expect(result.json().error).toContain("work, app");
});

test("Given the user at their terminal, When they lower releaseNotes, Then they are asked y/N: no writes nothing, yes writes and reseals", async () => {
  const before = readFileSync(file(), "utf8");
  const asked: string[] = [];
  const declined = await run(["set", "app", "releaseNotes=off"], {}, terminal("n", asked));
  expect(declined.code).not.toBe(0);
  expect(declined.json().error).toContain("not confirmed");
  expect(asked.join("\n")).toContain("release-notes gate");
  expect(readFileSync(file(), "utf8")).toBe(before);
  const accepted = await run(["set", "app", "releaseNotes=off"], {}, terminal("y"));
  expect(accepted.code).toBe(0);
  expect(accepted.json().data.seal).toBe("resealed");
  expect(byName("app").releaseNotes).toBe("off");
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 2 });
  expect(workspaceReleaseNotes(`${root}/work/app`).mode).toBe("off");
  // The track still gates on its own.
  expect(workspaceReleaseNotes(`${root}/work/app`, "stable").mode).toBe("review");
});

test("Given an agent shell, When it raises releaseNotes (off to review) or moves between the ungated modes, Then it is written and the seal follows", async () => {
  const raised = await run(["set", "work", "releaseNotes=review"], { CLAUDECODE: "1" }, headless);
  expect(raised.code).toBe(0);
  expect(byName("work").releaseNotes).toBe("review");
  expect(raised.json().data.seal).toBe("resealed");
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 2 });
  seed([{ ...WORK(), releaseNotes: "auto" }, APP()]);
  const ungated = await run(["set", "work", "releaseNotes=off"], { CLAUDECODE: "1" }, headless);
  expect(ungated.code).toBe(0);
  expect(byName("work").releaseNotes).toBe("off");
});

test("Given a matching version-1 seal, When the user runs workspace seal, Then it shows the release-notes fields it now covers and seals at version 2 on yes", async () => {
  writeFileSync(sealFile(), JSON.stringify(sealDocument(doc().workspaces, new Date(), 1)));
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 1 });
  const asked: string[] = [];
  let shown = "";
  const io: Io = {
    json: true,
    cwd: root,
    env: {},
    stdout: () => {},
    stderr: (text) => void (shown += text),
  };
  expect(await runWorkspace(["seal"], io, terminal("y", asked))).toBe(0);
  expect(shown).toContain('+ work.releaseNotes: "off" (not sealed before)');
  expect(shown).toContain('+ app.releaseNotes: "review" (not sealed before)');
  expect(asked).toEqual(["Seal again?"]);
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 2 });
});

// #1030 B1: review is judged per resolved line, not per track name, so
// remapping which line a tag resolves to is the user's too.
const NS = (tagNamespace: string, releaseNotes?: string): Entry => ({
  ...TRACK,
  tagNamespace,
  ...(releaseNotes ? { releaseNotes } : {}),
});
const LINES = (tracks: Entry): Entry => APP({ releaseNotes: undefined, releaseTracks: tracks });

test.each([
  [
    "swapping tagNamespace between a review and an off track",
    { nun: NS("nun/", "review"), beta: NS("beta/", "off") },
    ["releaseTracks.nun.tagNamespace=old/", "releaseTracks.beta.tagNamespace=nun/"],
  ],
  [
    "moving the review namespace away and giving it to a release package",
    { nun: NS("nun/", "review") },
    ["releaseTracks.nun.tagNamespace=old/", `releasePackages={"nun":{"tagNamespace":"nun/v"}}`],
  ],
  [
    "a whole-object releaseTracks keeping the review track under a new namespace and adding one that owns the old",
    { nun: NS("nun/", "review") },
    [`releaseTracks=${JSON.stringify({ nun: NS("old/", "review"), other: NS("nun/") })}`],
  ],
  [
    "swapping the branches of a review and an off track",
    {
      nun: NS("nun/", "review"),
      beta: { productionBranch: "beta", integrationBranch: "next", releaseNotes: "off" },
    },
    ["releaseTracks.beta.productionBranch=main", "releaseTracks.nun.productionBranch=zz"],
  ],
  ["changing the workspace tag prefix", { nun: NS("nun/", "review") }, ["releaseTagPrefix=nun/v"]],
])(
  "Given a review release line, When an agent remaps its tags by %s, Then it is refused and nothing is written",
  async (_label, tracks, specs) => {
    seed([WORK(), LINES(tracks)]);
    const [before, seal] = [readFileSync(file(), "utf8"), readFileSync(sealFile(), "utf8")];
    for (const [env, deps] of [
      [{ CLAUDECODE: "1" }, terminal("y")],
      [{}, headless],
    ] as const) {
      const result = await run(["set", "app", ...specs], env, deps);
      expect(result.code).not.toBe(0);
      expect(result.json().error).toContain("grant_raise_refused");
      expect(result.json().error).toContain("app release lines");
    }
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(readFileSync(sealFile(), "utf8")).toBe(seal);
  },
);

test("Given no review line anywhere, When an agent changes a track's tagNamespace or adds a release package, Then it is written and the seal follows", async () => {
  seed([WORK(), LINES({ nun: NS("nun/", "auto"), beta: NS("beta/", "off") })]);
  const moved = await run(
    ["set", "app", "releaseTracks.nun.tagNamespace=old/", `releasePackages={"kit":{}}`],
    { CLAUDECODE: "1" },
    headless,
  );
  expect(moved.code).toBe(0);
  expect(byName("app").releaseTracks.nun.tagNamespace).toBe("old/");
  expect(moved.json().data.seal).toBe("resealed");
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 2 });
});

test("Given a review release line, When an agent raises another track to review or changes a non-mapping track key, Then it is written", async () => {
  seed([WORK(), LINES({ nun: NS("nun/", "review"), beta: NS("beta/", "off") })]);
  const raised = await run(
    ["set", "app", "releaseTracks.beta.releaseNotes=review"],
    { CLAUDECODE: "1" },
    headless,
  );
  expect(raised.code).toBe(0);
  const checks = await run(
    ["set", "app", `releaseTracks.nun.requiredChecks=["ci"]`],
    { CLAUDECODE: "1" },
    headless,
  );
  expect(checks.code).toBe(0);
  expect(byName("app").releaseTracks.nun.requiredChecks).toEqual(["ci"]);
});

test("Given an enclosing review workspace, When an agent adds a nested entry whose --from parent brings another release tag prefix, Then it is refused", async () => {
  seed([
    { ...WORK(), releaseNotes: "review" },
    {
      name: "lax",
      glob: `${root}/lax/**`,
      vcs: { provider: "github", account: "me" },
      branchPolicy: { preset: "gitflow", releaseTagPrefix: "rel-" },
    },
  ]);
  const before = readFileSync(file(), "utf8");
  const result = await run(
    ["add", "sub", "--glob", `${root}/work/sub/**`, "--from", "lax"],
    { CLAUDECODE: "1" },
    headless,
  );
  expect(result.code).not.toBe(0);
  expect(result.json().error).toContain("sub (new) release lines");
  expect(readFileSync(file(), "utf8")).toBe(before);
  // Without a release-line key it inherits the review and is free.
  const plain = await run(
    ["add", "kit", "--glob", `${root}/work/kit/**`],
    { CLAUDECODE: "1" },
    headless,
  );
  expect(plain.code).toBe(0);
});

test("Given profiles with different tag prefixes, When an agent switches defaultProfile, Then it is refused where a line is review and written (resealed) where none is", async () => {
  const profiles = {
    a: { branchPolicy: { preset: "github-flow", releaseTagPrefix: "v" } },
    b: { branchPolicy: { preset: "github-flow", releaseTagPrefix: "nun/v" } },
  };
  seed([WORK(), { ...LINES({ nun: NS("nun/", "review") }), profiles, defaultProfile: "a" }]);
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 2 });
  const [before, seal] = [readFileSync(file(), "utf8"), readFileSync(sealFile(), "utf8")];
  const refused = await run(["set", "app", "defaultProfile=b"], { CLAUDECODE: "1" }, headless);
  expect(refused.code).not.toBe(0);
  expect(refused.json().error).toContain("app release lines");
  expect(readFileSync(file(), "utf8")).toBe(before);
  expect(readFileSync(sealFile(), "utf8")).toBe(seal);
  // With no review line the switch is the agent's, and the seal follows.
  seed([WORK(), { ...LINES({ nun: NS("nun/", "auto") }), profiles, defaultProfile: "a" }]);
  const free = await run(["set", "app", "defaultProfile=b"], { CLAUDECODE: "1" }, headless);
  expect(free.code).toBe(0);
  expect(byName("app").defaultProfile).toBe("b");
  expect(free.json().data.seal).toBe("resealed");
  expect(checkSeal(configHome.configDir)).toEqual({ state: "valid", version: 2 });
});
