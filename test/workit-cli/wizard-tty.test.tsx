import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import {
  Wizard as WorkitWizard,
  SelectList,
  SCREEN_PLACEHOLDERS,
} from "../../packages/workit-cli/src/steps";
import { renderInk, UNWRAPPED } from "../shared/helpers/ink-tty";
import { REPO_ROOT } from "../shared/helpers/packages";
import {
  createInitialDraft,
  reducer,
  type BranchPolicyProposal,
  type WizardAction,
  type WizardDraft,
  type WizardScreen,
} from "../../packages/workit-cli/src/wizard-state";
import type { BranchPreset, ToolkitConfig } from "../../packages/workit-core/src/core/config";
import { emptyDetection } from "../../packages/workit-cli/src/admin/detect-hosts";
import { SearchSelect, LOCALE_LANGUAGE_MAP } from "../../packages/workit-cli/src/search-select";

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

const ENTER = "\r";
// Ink defers a lone \x1b for 20ms to disambiguate escape sequences (a wall-clock
// timer). Two ESCs in one chunk parse as an escape keypress synchronously, so a
// triple-ESC simulates pressing Escape deterministically without a sleep.
const ESC = "\x1b\x1b\x1b";
const DOWN = "\u001b[B";
const UP = "\u001b[A";
const SPACE = " ";
const BACKSPACE = "\x7f";

const noop = () => {};

const testHostDetection = {
  ...emptyDetection(),
  opencode: { detected: true, configured: false },
};
const Wizard = (props: React.ComponentProps<typeof WorkitWizard>) => (
  <WorkitWizard {...props} detection={props.detection ?? testHostDetection} />
);

// CA-06 (Task 5): the branchPolicy screen appears only when the resolution root
// is a git repo. This suite drives the non-git flow (workspaces ↔ project
// directly), but it runs in the repo root (a git repo), so pin
// WORKIT_WORKSPACE_ROOT to a guaranteed non-git path for the tests that walk
// past the workspaces step.
async function withNonGitRoot(run: () => void | Promise<void>): Promise<void> {
  const prev = process.env.WORKIT_WORKSPACE_ROOT;
  process.env.WORKIT_WORKSPACE_ROOT = path.join(os.tmpdir(), `wiz-nongit-${process.pid}`);
  try {
    await run();
  } finally {
    if (prev === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prev;
    delete process.env.WORKIT_CONFIG;
  }
}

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

function withSeedConfig(config: ToolkitConfig): () => void {
  const base = mkdtempSync(path.join(os.tmpdir(), "workit-wiz-"));
  const configPath = path.join(base, "config");
  const previous = process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG = configPath;
  mkdirSync(configPath, { recursive: true });
  writeFileSync(path.join(configPath, "config.json"), JSON.stringify(config, null, 2), "utf8");
  return () => {
    if (previous === undefined) delete process.env.WORKIT_CONFIG;
    else process.env.WORKIT_CONFIG = previous;
    rmSync(base, { recursive: true, force: true });
  };
}

function draft(preset: BranchPreset): WizardDraft {
  return reducer(
    createInitialDraft({
      locale: "en",
      localeOptions: ["en", "es-CL"],
      branchPolicy: { preset, allowed: [], protected: [] },
      commitPolicy: { preset: "conventional" },
    }),
    { type: "chooseMode", mode: "custom" },
  );
}

function at(preset: BranchPreset, screen: WizardScreen): WizardDraft {
  // Teleporting the screen skips the selects that would commit values, so
  // commit them explicitly — gated screens key on values, not the screen.
  const d = draft(preset);
  const committed = reducer(d, {
    type: "set",
    field: "branchPreset",
    value: preset,
  });
  return { ...committed, screen };
}

// ---------------------------------------------------------------------------
// Reducer transitions (pure, deterministic)
// ---------------------------------------------------------------------------

test("next advances through the sequential screens", async () => {
  await withNonGitRoot(() => {
    let d = reducer(draft("gitflow"), {
      type: "set",
      field: "platforms",
      value: ["opencode"],
    });
    // Note: withNonGitRoot pins WORKIT_WORKSPACE_ROOT, so the basePath
    // screen is skipped in both directions here (see the D-06 tests).
    const sequence: WizardScreen[] = [
      "locale",
      "branchPreset",
      "issueTracker",
      "youtrack",
      "vcs",
      "workspaces",
      "project",
      "summary",
    ];
    for (const expected of sequence) {
      d = reducer(d, { type: "next" });
      expect(d.screen).toBe(expected);
    }
    // summary has no next
    expect(reducer(d, { type: "next" }).screen).toBe("summary");
  });
});

test("next skips the custom branch screens when the preset is not custom", () => {
  const d = at("gitflow", "branchPreset");
  expect(reducer(d, { type: "next" }).screen).toBe("issueTracker");
});

test("next visits the custom branch screens when the preset is custom", () => {
  let d = at("custom", "branchPreset");
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("branchAllowed");
  d = reducer(d, { type: "set", field: "branchAllowed", value: "feature/*" });
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("branchProtected");
  d = reducer(d, { type: "set", field: "branchProtected", value: "main" });
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("issueTracker");
});

test("back reverses through screens and skips custom branch screens when not custom", async () => {
  await withNonGitRoot(() => {
    let d = at("custom", "youtrack");
    expect(reducer(d, { type: "back" }).screen).toBe("issueTracker"); // never skipped itself
    d = reducer(d, { type: "back" }); // -> issueTracker
    d = reducer(d, { type: "back" });
    expect(d.screen).toBe("branchProtected"); // custom preset visits every screen
    d = reducer(d, { type: "back" });
    expect(d.screen).toBe("branchAllowed");
    d = reducer(d, { type: "back" });
    expect(d.screen).toBe("branchPreset");
    // Non-custom preset skips both custom screens in one hop.
    d = at("gitflow", "youtrack");
    d = reducer(d, { type: "back" });
    d = reducer(d, { type: "back" });
    expect(d.screen).toBe("branchPreset");
    d = at("gitflow", "summary");
    d = reducer(d, { type: "back" });
    d = reducer(d, { type: "back" });
    expect(d.screen).toBe("workspaces");
  });
});

test("back from a custom-value screen returns to its parent select screen", () => {
  let d = at("gitflow", "localeOther");
  expect(reducer(d, { type: "back" }).screen).toBe("locale");
});

test("pickOther opens the custom-value screen for locale", () => {
  let d = at("gitflow", "locale");
  expect(reducer(d, { type: "pickOther" }).screen).toBe("localeOther");
  d = at("gitflow", "vcs");
  expect(reducer(d, { type: "pickOther" }).screen).toBe("vcs");
});

test("next refuses to leave a screen whose value is invalid", () => {
  let d = at("custom", "branchAllowed");
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("branchAllowed");
  expect(d.errors.branchAllowed).toContain("required");
  d = reducer(d, { type: "set", field: "branchAllowed", value: "feature/*" });
  expect(d.errors.branchAllowed).toBeUndefined();
  expect(reducer(d, { type: "next" }).screen).toBe("branchProtected");
});

test("platforms requires at least one selection before advancing", () => {
  const d = reducer(draft("gitflow"), { type: "next" });
  expect(d.screen).toBe("platforms");
  expect(d.errors.platforms).toContain("at least one");
});

test("cancel and apply both terminate on the exit screen with the right flag", () => {
  const cancelled = reducer(draft("gitflow"), { type: "cancel" });
  expect(cancelled.screen).toBe("exit");
  expect(cancelled.cancelled).toBe(true);
  const applied = reducer(at("gitflow", "summary"), { type: "apply" });
  expect(applied.screen).toBe("exit");
  expect(applied.cancelled).toBe(false);
});

test("empty locale cannot be committed from the select screen", () => {
  let d = {
    ...at("gitflow", "locale"),
    values: { ...at("gitflow", "locale").values, locale: "" },
  };
  d = reducer(d, { type: "next" });
  expect(d.screen).toBe("locale");
  expect(d.errors.locale).toContain("locale is required");
});

// ---------------------------------------------------------------------------
// Reducer idempotency (D-02): unchanged values return the same draft object so
// the wizard's useReducer bails out instead of re-rendering the control and
// re-firing its onChange (the "Maximum update depth exceeded" feedback loop).
// ---------------------------------------------------------------------------

test("unchanged set values return the same draft object", () => {
  // A settled draft: valid non-empty text values so validation produces no
  // message and an unchanged dispatch is a true no-op.
  let settled = draft("custom");
  settled = reducer(settled, { type: "set", field: "locale", value: "es-CL" });
  settled = reducer(settled, {
    type: "set",
    field: "branchAllowed",
    value: "feature/*",
  });
  settled = reducer(settled, {
    type: "set",
    field: "branchProtected",
    value: "main",
  });
  settled = reducer(settled, {
    type: "set",
    field: "baseUrl",
    value: "https://yt.example.com",
  });
  settled = reducer(settled, {
    type: "set",
    field: "vcsProvider",
    value: "github",
  });
  settled = reducer(settled, {
    type: "set",
    field: "applyProject",
    value: true,
  });
  settled = reducer(settled, {
    type: "set",
    field: "platforms",
    value: ["opencode"],
  });

  const wsName = reducer(reducer(draft("gitflow"), { type: "workspaceAdd" }), {
    type: "workspaceDraftName",
    value: "work",
  });
  const wsGlob = reducer(wsName, {
    type: "workspaceDraftGlob",
    value: "/work/**",
  });

  const proposal: BranchPolicyProposal = {
    preset: "gitflow",
    developBranch: "develop",
    integration: "pr",
    protected: ["main"],
    allowed: ["feature/*"],
    prefixes: {
      feature: "feature/",
      bugfix: "bugfix/",
      release: "release/",
      hotfix: "hotfix/",
    },
  };
  const withPolicy = reducer(settled, {
    type: "set",
    field: "branchPolicy",
    value: proposal,
  });

  const cases: { name: string; state: WizardDraft; action: WizardAction }[] = [
    {
      name: "platforms",
      state: settled,
      action: { type: "set", field: "platforms", value: ["opencode"] },
    },
    {
      name: "locale",
      state: settled,
      action: { type: "set", field: "locale", value: "es-CL" },
    },
    {
      name: "branchPreset",
      state: settled,
      action: { type: "set", field: "branchPreset", value: "custom" },
    },
    {
      name: "branchAllowed",
      state: settled,
      action: { type: "set", field: "branchAllowed", value: "feature/*" },
    },
    {
      name: "branchProtected",
      state: settled,
      action: { type: "set", field: "branchProtected", value: "main" },
    },
    {
      name: "baseUrl",
      state: settled,
      action: {
        type: "set",
        field: "baseUrl",
        value: "https://yt.example.com",
      },
    },
    {
      name: "vcsProvider",
      state: settled,
      action: { type: "set", field: "vcsProvider", value: "github" },
    },
    {
      name: "issueTracker",
      state: settled,
      action: { type: "set", field: "issueTracker", value: "youtrack" },
    },
    {
      name: "applyProject",
      state: settled,
      action: { type: "set", field: "applyProject", value: true },
    },
    {
      name: "workspaceDraftName",
      state: wsName,
      action: { type: "workspaceDraftName", value: "work" },
    },
    {
      name: "workspaceDraftGlob",
      state: wsGlob,
      action: { type: "workspaceDraftGlob", value: "/work/**" },
    },
    {
      name: "branchPolicyIntegration",
      state: withPolicy,
      action: { type: "set", field: "branchPolicyIntegration", value: "pr" },
    },
    {
      name: "branchPolicyDevelop",
      state: withPolicy,
      action: { type: "set", field: "branchPolicyDevelop", value: "develop" },
    },
  ];

  for (const { name, state, action } of cases) {
    expect(reducer(state, action), name).toBe(state);
  }
});

test("changed set values return a new draft with the expected value", () => {
  const base = draft("gitflow");

  const locale = reducer(base, {
    type: "set",
    field: "locale",
    value: "es-CL",
  });
  expect(locale).not.toBe(base);
  expect(locale.values.locale).toBe("es-CL");

  const platforms = reducer(base, {
    type: "set",
    field: "platforms",
    value: ["opencode"],
  });
  expect(platforms).not.toBe(base);
  expect(platforms.values.platforms).toEqual(["opencode"]);

  const preset = reducer(base, {
    type: "set",
    field: "branchPreset",
    value: "custom",
  });
  expect(preset).not.toBe(base);
  expect(preset.values.branchPreset).toBe("custom");

  const vcs = reducer(base, {
    type: "set",
    field: "vcsProvider",
    value: "github",
  });
  expect(vcs).not.toBe(base);
  expect(vcs.values.vcsProvider).toBe("github");

  const apply = reducer(base, {
    type: "set",
    field: "applyProject",
    value: true,
  });
  expect(apply).not.toBe(base);
  expect(apply.values.applyProject).toBe(true);

  const allowed = reducer(base, {
    type: "set",
    field: "branchAllowed",
    value: "feature/*",
  });
  expect(allowed).not.toBe(base);
  expect(allowed.values.branchAllowed).toBe("feature/*");
});

test("idle platform screen settles after a toggle (no update-depth loop)", async () => {
  const cleanup = withSeedConfig(seedConfig);
  const originalError = console.error;
  const errors: string[] = [];
  const commits: number[] = [];
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  let tty: Awaited<ReturnType<typeof renderInk>> | undefined;
  try {
    tty = await renderInk(
      <React.Profiler id="wizard" onRender={() => commits.push(1)}>
        <Wizard onExit={noop} />
      </React.Profiler>,
    );
    await tty.keys(DOWN, ENTER); // Choose each step -> platforms
    await tty.key(SPACE); // toggle the first platform; deliberately no ENTER
    for (let i = 0; i < 25; i++) await new Promise((resolve) => setImmediate(resolve));
    const settledCommits = commits.length;
    const settledErrors = errors.length;
    for (let i = 0; i < 25; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(commits.length).toBe(settledCommits);
    expect(errors.length).toBe(settledErrors);
    expect(errors.join("\n")).not.toContain("Maximum update depth exceeded");
  } finally {
    console.error = originalError;
    tty?.unmount();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Deterministic TTY tests
// ---------------------------------------------------------------------------

test("exactly one input control is mounted on every screen", async () => {
  await withNonGitRoot(async () => {
    const cleanup = withSeedConfig(seedConfig);
    try {
      const tty = await renderInk(<Wizard onExit={noop} />);
      // Ink tab-navigation listener + wizard nav handler + the screen control
      expect(tty.inputListenerCount()).toBe(3); // start
      await tty.keys(DOWN, ENTER); // start (Choose each step) -> platforms
      expect(tty.inputListenerCount()).toBe(3);
      await tty.keys(ENTER); // platforms -> locale
      // SearchSelect owns its input handling; its display-only TextInput is
      // disabled and never subscribes, so the invariant holds unchanged
      expect(tty.inputListenerCount()).toBe(3);
      await tty.keys(ENTER); // locale -> branchPreset
      expect(tty.inputListenerCount()).toBe(3);
      await tty.keys(DOWN, ENTER); // github-flow -> issueTracker
      await tty.keys(ENTER); // YouTrack -> youtrack
      await tty.keys(ENTER); // youtrack -> vcs
      expect(tty.inputListenerCount()).toBe(3);
      await tty.keys(ENTER); // vcs -> workspaces
      // the workspaces screen renders real controls (WZ-12), not a placeholder
      expect(tty.lastFrame()).toContain("Add workspace");
      expect(tty.inputListenerCount()).toBe(3);
      await tty.keys(ENTER); // workspaces (Done highlighted) -> project
      await tty.keys("y"); // project -> summary
      expect(tty.inputListenerCount()).toBe(3);
      tty.unmount();
    } finally {
      cleanup();
    }
  });
});

test("locale goes straight to the branch policy (no timezone step); revisiting shows the current value", async () => {
  const cleanup = withSeedConfig(seedConfig);
  try {
    const tty = await renderInk(<Wizard onExit={noop} />);
    await tty.keys(DOWN, ENTER, ENTER); // Choose each step -> platforms -> locale
    const localeFrame = tty.lastFrame();
    expect(localeFrame).toContain("Locale");
    expect(localeFrame).not.toContain("Timezone");

    await tty.keys("mx", ENTER); // search narrows to Español (México) -> commits es-MX
    const presetFrame = tty.lastFrame();
    expect(presetFrame).toContain("Branch policy");
    expect(presetFrame).not.toContain("Timezone");

    await tty.key("b"); // back -> locale
    const backFrame = tty.lastFrame();
    expect(backFrame).toContain("es-MX");
    tty.unmount();
  } finally {
    cleanup();
  }
});

test("a custom Other value is validated before advancing", async () => {
  const cleanup = withSeedConfig(seedConfig);
  try {
    const tty = await renderInk(<Wizard onExit={noop} />);
    await tty.keys(DOWN, ENTER, ENTER); // -> locale
    await tty.keys("other", ENTER); // query isolates Other… -> custom text screen
    expect(tty.lastFrame()).toContain(SCREEN_PLACEHOLDERS.localeOther); // CA-09 wiring
    await tty.keys("en_US", ENTER); // invalid BCP-47
    const invalid = tty.lastFrame();
    expect(invalid).toContain("invalid locale");
    expect(invalid).toContain("custom");
    for (let i = 0; i < "en_US".length; i++) await tty.key(BACKSPACE);
    await tty.keys("es-MX", ENTER);
    expect(tty.lastFrame()).toContain("Branch policy");
    tty.unmount();
  } finally {
    cleanup();
  }
});

test("branch policy screen shows the resolved policy, not the raw preset", async () => {
  const cleanup = withSeedConfig(seedConfig);
  try {
    const tty = await renderInk(<Wizard onExit={noop} />);
    await tty.keys(DOWN, ENTER, ENTER, ENTER); // -> branchPreset
    const gitflow = tty.lastFrame();
    expect(gitflow).toContain("feature/*");
    expect(gitflow).toContain("main");
    await tty.keys(DOWN); // highlight github-flow
    const githubFlow = tty.lastFrame();
    expect(githubFlow).toContain("*");
    expect(githubFlow).not.toContain("feature/*");
    tty.unmount();
  } finally {
    cleanup();
  }
});

test("custom branch policy requires nonempty allowed and protected patterns", async () => {
  const cleanup = withSeedConfig({
    ...seedConfig,
    branchPolicy: { preset: "custom", allowed: [], protected: [] },
  });
  try {
    const tty = await renderInk(<Wizard onExit={noop} />);
    await tty.keys(DOWN, ENTER, ENTER, ENTER); // -> branchPreset (custom)
    await tty.keys(ENTER); // -> branchAllowed
    expect(tty.lastFrame()).toContain("Allowed branch patterns");
    expect(tty.lastFrame()).toContain(SCREEN_PLACEHOLDERS.branchAllowed); // CA-09 wiring
    await tty.keys(ENTER); // empty -> validation error
    expect(tty.lastFrame()).toContain("at least one allowed branch pattern");
    await tty.keys("feature/*", ENTER); // -> branchProtected
    expect(tty.lastFrame()).toContain("Protected branch names");
    expect(tty.lastFrame()).toContain(SCREEN_PLACEHOLDERS.branchProtected); // CA-09 wiring
    await tty.keys(ENTER); // empty -> validation error
    expect(tty.lastFrame()).toContain("at least one protected branch name");
    await tty.keys("main", ENTER); // -> issueTracker (select)
    expect(tty.lastFrame()).toContain("Issue tracker");
    await tty.keys(ENTER); // YouTrack -> youtrack
    expect(tty.lastFrame()).toContain("Base URL");
    tty.unmount();
  } finally {
    cleanup();
  }
});

test("Back preserves the draft values entered so far", async () => {
  await withNonGitRoot(async () => {
    const cleanup = withSeedConfig(seedConfig);
    try {
      const tty = await renderInk(<Wizard onExit={noop} />);
      await tty.keys(DOWN, ENTER, ENTER); // -> locale
      await tty.keys("mx", ENTER); // search narrows to Español (México) -> branchPreset
      await tty.keys(DOWN, ENTER); // github-flow -> issueTracker
      await tty.keys(ENTER); // YouTrack -> youtrack
      await tty.keys(ENTER); // -> vcs
      await tty.keys(DOWN, ENTER); // github -> workspaces
      await tty.keys("b"); // back -> vcs
      expect(tty.lastFrame()).toContain("GitHub");
      await tty.keys("b"); // back -> youtrack
      // A lone ESC leaves a pending byte that resolves ~20ms later as cancel,
      // so ESC followed by more keys races. burst() lands every byte in one
      // stdin chunk: the back fires and the trailing byte is swallowed with
      // no residue, making the chain deterministic.
      await tty.burst(ESC, "b"); // back from a text screen -> issueTracker
      expect(tty.lastFrame()).toContain("Issue tracker");
      await tty.keys("b"); // back -> branchPreset (custom screens skipped)
      expect(tty.lastFrame()).toContain("GitHub Flow");
      await tty.keys("b"); // back -> locale
      expect(tty.lastFrame()).toContain("es-MX");
      tty.unmount();
    } finally {
      cleanup();
    }
  });
});

test("Escape cancels without writing anything", async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), "workit-wiz-"));
  const configPath = path.join(base, "config");
  const prevCfg = process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG = configPath;
  try {
    const exitCalls: boolean[] = [];
    const tty = await renderInk(<Wizard onExit={(complete) => exitCalls.push(complete)} />);
    await tty.keys(DOWN, ENTER, ENTER); // -> locale
    await tty.keys("mx", ENTER); // -> branchPreset (searched pick)
    await tty.burst(ESC); // cancel (select screen): single chunk, no pending-byte race
    expect(exitCalls).toEqual([false]);
    expect(existsSync(configPath)).toBe(false);
    tty.unmount();
  } finally {
    if (prevCfg === undefined) delete process.env.WORKIT_CONFIG;
    else process.env.WORKIT_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  }
});

test("no competing Enter/provider race — one submit path per screen", async () => {
  await withNonGitRoot(async () => {
    const cleanup = withSeedConfig(seedConfig);
    try {
      const tty = await renderInk(<Wizard onExit={noop} />);
      // start Choose each step, platforms, locale, branchPreset walks to issueTracker
      // (custom screens skipped for the gitflow seed).
      await tty.keys(DOWN, ENTER, ENTER, ENTER, ENTER); // -> issueTracker
      expect(tty.lastFrame()).toContain("Issue tracker");
      await tty.keys(ENTER); // issueTracker (YouTrack) -> youtrack
      expect(tty.lastFrame()).toContain(SCREEN_PLACEHOLDERS.youtrack); // CA-09 wiring
      await tty.keys(ENTER); // -> vcs
      expect(tty.lastFrame()).toContain("Step 4");
      await tty.keys(DOWN, ENTER); // gitlab -> github, submit once
      expect(tty.lastFrame()).toContain("Workspaces");
      await tty.keys("b"); // back -> vcs
      expect(tty.lastFrame()).toContain("GitHub");
      await tty.keys(ENTER); // submit again -> workspaces
      expect(tty.lastFrame()).toContain("Workspaces");
      tty.unmount();
    } finally {
      cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// SelectList update mechanics (WZ-13): arrow keys must dispatch exactly one
// `set` per keypress — never from inside a setState updater, which React
// StrictMode double-invokes (double onChange) and which desyncs the highlight
// from the committed value.
// ---------------------------------------------------------------------------

const SPY_OPTIONS = [
  { label: "en", value: "en" },
  { label: "es-CL", value: "es-CL" },
  { label: "Other…", value: "other" },
];

// Host wiring identical to the locale screen: SelectList.onChange dispatches a
// real wizard `set` action through the real reducer; the wrapper records every
// dispatched action (outside any updater/reducer, so only genuine dispatches
// are counted).
function SpyHost({
  actions,
  selects,
}: {
  actions: { field: string; value: string }[];
  selects: string[];
}) {
  const [d, dispatch] = React.useReducer(reducer, undefined, () => at("gitflow", "locale"));
  return (
    <SelectList
      options={SPY_OPTIONS}
      value={d.values.locale === "" ? "other" : d.values.locale}
      onChange={(value) => {
        actions.push({ field: "locale", value });
        dispatch({ type: "set", field: "locale", value });
      }}
      onSelect={(value) => selects.push(value)}
    />
  );
}

test("one DOWN dispatches exactly one set for the moved-to option under StrictMode", async () => {
  const actions: { field: string; value: string }[] = [];
  const selects: string[] = [];
  const tty = await renderInk(
    <React.StrictMode>
      <SpyHost actions={actions} selects={selects} />
    </React.StrictMode>,
  );
  await tty.key(DOWN);
  expect(actions).toEqual([{ field: "locale", value: "es-CL" }]);
  expect(tty.lastFrame()).toContain("❯ es-CL");
  tty.unmount();
});

test("one UP dispatches exactly one set for the moved-to option under StrictMode", async () => {
  const actions: { field: string; value: string }[] = [];
  const selects: string[] = [];
  const tty = await renderInk(
    <React.StrictMode>
      <SpyHost actions={actions} selects={selects} />
    </React.StrictMode>,
  );
  await tty.keys(DOWN, DOWN); // en -> es-CL -> other
  actions.length = 0;
  selects.length = 0;
  await tty.key(UP);
  expect(actions).toEqual([{ field: "locale", value: "es-CL" }]);
  expect(tty.lastFrame()).toContain("❯ es-CL");
  tty.unmount();
});

test("boundary clamps: UP on the first option and DOWN on the last dispatch nothing", async () => {
  const actions: { field: string; value: string }[] = [];
  const selects: string[] = [];
  const tty = await renderInk(
    <React.StrictMode>
      <SpyHost actions={actions} selects={selects} />
    </React.StrictMode>,
  );
  await tty.key(UP); // already on the first option
  expect(actions).toEqual([]);
  expect(tty.lastFrame()).toContain("❯ en");
  await tty.keys(DOWN, DOWN); // to the last option
  actions.length = 0;
  await tty.key(DOWN); // already on the last option
  expect(actions).toEqual([]);
  expect(tty.lastFrame()).toContain("❯ Other…");
  tty.unmount();
});

test("two arrow keys in one stdin chunk advance TWO steps with distinct onChange values", async () => {
  const actions: { field: string; value: string }[] = [];
  const selects: string[] = [];
  const tty = await renderInk(
    <React.StrictMode>
      <SpyHost actions={actions} selects={selects} />
    </React.StrictMode>,
  );
  await tty.burst(DOWN, DOWN); // held-arrow burst: both presses must count
  expect(actions).toEqual([
    { field: "locale", value: "es-CL" },
    { field: "locale", value: "other" },
  ]);
  expect(tty.lastFrame()).toContain("❯ Other…");
  tty.unmount();
});

test("Given two detected hosts, When both are toggled off in one stdin chunk and Enter is pressed, Then the wizard continues with neither selected", async () => {
  const exits: Array<{ complete: boolean; values?: { platforms: string[] } }> = [];
  const tty = await renderInk(
    <Wizard
      onExit={(complete, values) => exits.push({ complete, values })}
      detection={{
        ...emptyDetection(),
        opencode: { detected: true, configured: false },
        codex: { detected: true, configured: false },
      }}
    />,
  );
  await tty.keys(DOWN, ENTER); // Choose each step -> platforms
  expect(tty.lastFrame()).toContain("[✓] OpenCode · detected");
  expect(tty.lastFrame()).toContain("[✓] Codex · detected");
  await tty.burst(DOWN, DOWN, SPACE, DOWN, SPACE);
  expect(tty.lastFrame()).toContain("[ ] OpenCode · detected");
  expect(tty.lastFrame()).toContain("[ ] Codex · detected");
  await tty.burst(ESC);
  expect(exits).toEqual([{ complete: false, values: expect.objectContaining({ platforms: [] }) }]);
  tty.unmount();
});

test("down,down,up then Enter submits exactly the highlighted option's value", async () => {
  const actions: { field: string; value: string }[] = [];
  const selects: string[] = [];
  const tty = await renderInk(
    <React.StrictMode>
      <SpyHost actions={actions} selects={selects} />
    </React.StrictMode>,
  );
  await tty.keys(DOWN, DOWN, UP, ENTER); // en -> es-CL -> other -> es-CL -> submit
  expect(selects).toEqual(["es-CL"]);
  expect(tty.lastFrame()).toContain("❯ es-CL");
  tty.unmount();
});

test("Ctrl+C cancels from a text screen instead of walking back (Task 12 advisory)", async () => {
  const cleanup = withSeedConfig(seedConfig);
  try {
    const exitCalls: boolean[] = [];
    // exitOnCtrlC disabled so Ink hands \x03 to the wizard's handler — this is
    // the exact latent path the advisory flagged (Ink intercepts it by default).
    const tty = await renderInk(<Wizard onExit={(complete) => exitCalls.push(complete)} />, {
      exitOnCtrlC: false,
    });
    await tty.keys(DOWN, ENTER, ENTER); // -> locale
    await tty.keys("other", ENTER); // -> Other (text screen)
    await tty.key("\x03"); // ctrl+c must cancel, never walk back
    expect(exitCalls).toEqual([false]);
    tty.unmount();
  } finally {
    cleanup();
  }
});

test("backspace-to-empty custom locale surfaces the block on the select screen", async () => {
  const cleanup = withSeedConfig(seedConfig);
  try {
    const tty = await renderInk(<Wizard onExit={noop} />);
    await tty.keys(DOWN, ENTER, ENTER); // -> locale
    await tty.keys("other", ENTER); // -> Other
    await tty.keys("en_US"); // invalid BCP-47 stored while editing
    for (let i = 0; i < "en_US".length; i++) await tty.key(BACKSPACE);
    // A single ESC at key() boundary lets Ink finish disambiguating it before
    // the parent select screen is inspected.
    await tty.key("\x1b"); // back -> locale select, value now ""
    // the parent select screen must surface the block (the empty current value
    // and the validation error) instead of letting Enter commit an empty locale
    const frame = tty.lastFrame();
    expect(frame).toContain("Current:");
    expect(frame).toContain("invalid locale");
    expect(frame).not.toContain("Timezone");
    tty.unmount();
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Locale SearchSelect (Task 3): query narrowing, navigation within the
// filtered set, and Other… routing into the existing validated custom flow.
// ---------------------------------------------------------------------------

test("locale selection preserves English and scrolls beyond the first five options", async () => {
  const selected: string[] = [];
  const tty = await renderInk(
    <SearchSelect
      options={LOCALE_LANGUAGE_MAP.map(({ label, locale }) => ({
        label,
        value: locale,
      }))}
      value="en"
      onSelect={(value) => selected.push(value)}
    />,
  );
  try {
    expect(tty.lastFrame()).toContain("❯ English");
    await tty.key(ENTER);
    expect(selected).toEqual(["en"]);
    await tty.keys(DOWN, ENTER);
    expect(selected).toEqual(["en", "en-US"]);
  } finally {
    tty.unmount();
  }
});

// #265: a workspace root outside any git repository (a folder of projects)
// gets no project files; y keeps the refusal visible, n drops it.
test("outside a git repository the project step refuses and plans no project files", async () => {
  await withNonGitRoot(async () => {
    const cleanup = withSeedConfig(seedConfig);
    const tty = await renderInk(<Wizard onExit={noop} />, { columns: UNWRAPPED });
    try {
      await tty.keys(DOWN, ENTER, ENTER, ENTER, DOWN, ENTER, ENTER, ENTER, ENTER, ENTER);
      expect(tty.lastFrame()).toContain("Step 6 — Project setup");
      expect(tty.lastFrame()).toContain("is not a git repository");
      expect(tty.lastFrame()).toContain("cd <repo>");
      expect(tty.lastFrame()).not.toContain("Apply gitignore + hygiene");
      // y carries the refusal to the summary (and Apply's Skipped row).
      await tty.key("y");
      expect(tty.lastFrame()).toContain("Project hygiene: skipped");
      expect(tty.lastFrame()).toContain("is not a git repository");
      expect(tty.lastFrame()).not.toContain(".gitignore");
      await tty.keys("b", "n");
      expect(tty.lastFrame()).toContain("Project hygiene: no");
      expect(tty.lastFrame()).not.toContain("CHANGELOG.md");
      expect(tty.lastFrame()).not.toContain(".gitignore");
    } finally {
      tty.unmount();
      cleanup();
    }
  });
});

test("typing narrows the locale picker's visible rows", async () => {
  const cleanup = withSeedConfig(seedConfig);
  try {
    const tty = await renderInk(<Wizard onExit={noop} />);
    await tty.keys(DOWN, ENTER, ENTER); // -> locale
    const full = tty.lastFrame();
    expect(full).toContain("❯ English");
    expect(full).toContain("Español (Argentina)");
    await tty.keys("chile");
    const narrowed = tty.lastFrame();
    expect(narrowed).toContain("chile"); // the live query
    expect(narrowed).toContain("Español (Chile)");
    expect(narrowed).not.toContain("Argentina");
    expect(narrowed).not.toContain("Timezone");
    tty.unmount();
  } finally {
    cleanup();
  }
});

test("arrows move within the filtered set and Enter commits the highlighted row", async () => {
  const cleanup = withSeedConfig(seedConfig);
  try {
    const tty = await renderInk(<Wizard onExit={noop} />);
    await tty.keys(DOWN, ENTER, ENTER); // -> locale
    await tty.keys("es"); // the five Español rows
    await tty.keys(DOWN, DOWN); // highlight Español (Chile)
    expect(tty.lastFrame()).toContain("❯ Español (Chile)");
    await tty.key(ENTER);
    expect(tty.lastFrame()).toContain("Branch policy");
    await tty.key("b"); // back -> the select screen shows the committed value
    expect(tty.lastFrame()).toContain("Current: es-CL");
    tty.unmount();
  } finally {
    cleanup();
  }
});

test("'Other…' routes to the existing validated custom-locale flow (CA-03)", async () => {
  const cleanup = withSeedConfig(seedConfig);
  try {
    const tty = await renderInk(<Wizard onExit={noop} />);
    await tty.keys(DOWN, ENTER, ENTER); // -> locale
    await tty.keys("other", ENTER); // query isolates Other… -> pickOther flow
    expect(tty.lastFrame()).toContain("custom");
    await tty.keys("es-419", ENTER); // 3-digit region subtag validates via LOCALE_RE
    expect(tty.lastFrame()).toContain("Branch policy");
    tty.unmount();
  } finally {
    cleanup();
  }
});

test("empty result renders 'No matches'; arrows clamp at both ends of a one-row set", async () => {
  const cleanup = withSeedConfig(seedConfig);
  try {
    const tty = await renderInk(<Wizard onExit={noop} />);
    await tty.keys(DOWN, ENTER, ENTER); // -> locale
    await tty.keys("qqzz");
    expect(tty.lastFrame()).toContain("No matches"); // empty-state copy
    for (let i = 0; i < 4; i++) await tty.key(BACKSPACE);
    await tty.keys("chile"); // narrows to exactly one row
    expect(tty.lastFrame()).toContain("❯ Español (Chile)");
    await tty.burst(DOWN, DOWN, DOWN); // clamped: highlight cannot leave the row
    expect(tty.lastFrame()).toContain("❯ Español (Chile)");
    await tty.burst(UP, UP, UP);
    expect(tty.lastFrame()).toContain("❯ Español (Chile)");
    tty.unmount();
  } finally {
    cleanup();
  }
});

test("'b' starts a search instead of walking back; once cleared it navigates back", async () => {
  const cleanup = withSeedConfig(seedConfig);
  try {
    const tty = await renderInk(<Wizard onExit={noop} />);
    await tty.keys(DOWN, ENTER, ENTER); // -> locale
    await tty.key("b"); // first search character must reach the query
    const searching = tty.lastFrame();
    expect(searching).toContain("Locale"); // still the picker…
    expect(searching).not.toContain("Platforms"); // …never walked back
    expect(searching).toContain("Português (Brasil)"); // 'b' filtered set
    expect(searching).not.toContain("Español (España)");
    await tty.key("b"); // live query keeps consuming 'b'
    expect(tty.lastFrame()).toContain("Locale");
    for (let i = 0; i < 2; i++) await tty.key(BACKSPACE); // clear the query
    expect(tty.lastFrame()).toContain("Español (España)"); // full list restored
    await tty.key("b"); // cleared search hands 'b' back to navigation
    expect(tty.lastFrame()).toContain("Step 1 — Platforms");
    tty.unmount();
  } finally {
    cleanup();
  }
});

test("the develop-branch editor carries its example placeholder (CA-09 wiring)", async () => {
  const cleanup = withSeedConfig(seedConfig);
  // The branchPolicy screen only mounts over a git repo; pin the resolution
  // root to this repo (and skip the basePath prompt) for the walk.
  const prev = process.env.WORKIT_WORKSPACE_ROOT;
  process.env.WORKIT_WORKSPACE_ROOT = REPO_ROOT;
  try {
    const tty = await renderInk(<Wizard onExit={noop} />);
    await tty.keys(DOWN, ENTER, ENTER); // -> locale
    await tty.keys(ENTER, ENTER, ENTER, ENTER, ENTER); // -> workspaces
    await tty.keys(ENTER); // Done -> branchPolicy (repo is git)
    expect(tty.lastFrame()).toContain("Step 5 — Branch policy");
    await tty.keys(DOWN, DOWN, ENTER); // Edit develop -> text editor screen
    const frame = tty.lastFrame();
    expect(frame).toContain("Develop branch");
    expect(frame).toContain(SCREEN_PLACEHOLDERS.branchPolicyDevelop);
    tty.unmount();
  } finally {
    if (prev === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prev;
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Apply preview (Task 13: WZ-08 preview is authoritative, WZ-06 malformed
// state blocks Apply, WZ-04 integrations are optional)
// ---------------------------------------------------------------------------

test("summary shows the authoritative preview and Apply completes with it", async () => {
  await withNonGitRoot(async () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "workit-wiz-"));
    const configPath = path.join(base, "config");
    const prevCfg = process.env.WORKIT_CONFIG;
    process.env.WORKIT_CONFIG = configPath;
    try {
      mkdirSync(configPath, { recursive: true });
      writeFileSync(path.join(configPath, "config.json"), JSON.stringify(seedConfig), "utf8");
      writeFileSync(
        path.join(configPath, "workspaces.json"),
        JSON.stringify({
          workspaces: [{ name: "work", glob: "/work/**", vcs: { provider: "gitlab" } }],
        }),
        "utf8",
      );
      const exitCalls: boolean[] = [];
      const tty = await renderInk(<Wizard onExit={(ok) => exitCalls.push(ok)} />);
      await tty.keys(DOWN, ENTER); // Choose each step -> platforms
      await tty.keys(ENTER); // -> locale
      await tty.keys(ENTER); // -> branchPreset
      await tty.keys(ENTER); // -> issueTracker
      await tty.keys(ENTER); // YouTrack -> youtrack
      await tty.keys("https://yt.example.com", ENTER); // -> vcs
      await tty.keys(ENTER); // -> workspaces
      // the workspaces screen is a real menu (not a placeholder): edit the seeded
      // entry so the preview carries a workspace rewrite (Task 15 parity — an
      // untouched draft claims no rewrite).
      expect(tty.lastFrame()).toContain("Edit work");
      await tty.keys(UP, UP, UP, UP, ENTER); // Edit work
      await tty.keys(ENTER); // keep the name
      for (let i = 0; i < "/work/**".length; i++) await tty.key(BACKSPACE);
      await tty.keys("/other/**", ENTER); // changed glob -> provider
      await tty.keys(ENTER); // provider -> save -> menu (Done highlighted)
      await tty.keys(ENTER); // Done -> project
      await tty.keys("y"); // -> summary

      const frame = tty.lastFrame();
      expect(frame).toContain("Will apply");
      expect(frame).toContain("config.json");
      expect(frame).toContain("youtrack.json");
      expect(frame).toContain("workspaces.json");
      expect(frame).toContain("https://yt.example.com");

      await tty.keys("y"); // apply
      expect(exitCalls).toEqual([true]);
      tty.unmount();
    } finally {
      if (prevCfg === undefined) delete process.env.WORKIT_CONFIG;
      else process.env.WORKIT_CONFIG = prevCfg;
      rmSync(base, { recursive: true, force: true });
    }
  });
});

test("malformed configuration blocks Apply in the TTY flow (WZ-06)", async () => {
  await withNonGitRoot(async () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "workit-wiz-"));
    const configPath = path.join(base, "config");
    const prevCfg = process.env.WORKIT_CONFIG;
    process.env.WORKIT_CONFIG = configPath;
    try {
      mkdirSync(configPath, { recursive: true });
      writeFileSync(path.join(configPath, "config.json"), JSON.stringify(seedConfig), "utf8");
      writeFileSync(path.join(configPath, "youtrack.json"), "{ not json", "utf8");
      const exitCalls: boolean[] = [];
      const tty = await renderInk(<Wizard onExit={(ok) => exitCalls.push(ok)} />);
      await tty.keys(DOWN, ENTER); // Choose each step -> platforms
      await tty.keys(ENTER); // -> locale
      await tty.keys(ENTER); // -> branchPreset
      await tty.keys(ENTER); // -> issueTracker
      await tty.keys(ENTER); // YouTrack -> youtrack
      await tty.keys(ENTER); // -> vcs
      await tty.keys(ENTER); // -> workspaces
      await tty.keys(ENTER); // -> project
      await tty.keys("y"); // -> summary

      const frame = tty.lastFrame();
      expect(frame).toContain("Apply blocked");
      expect(frame).toContain("youtrack.json");
      expect(frame).not.toContain("Will apply");

      await tty.keys("y"); // ignored: no confirm control, never completes
      expect(exitCalls).toEqual([]);
      tty.unmount();
    } finally {
      if (prevCfg === undefined) delete process.env.WORKIT_CONFIG;
      else process.env.WORKIT_CONFIG = prevCfg;
      rmSync(base, { recursive: true, force: true });
    }
  });
});

test("platforms screen preselects detected hosts and tags configured ones", async () => {
  const cleanup = withSeedConfig(seedConfig);
  try {
    const tty = await renderInk(
      <Wizard
        onExit={noop}
        detection={{
          ...emptyDetection(),
          opencode: { detected: true, configured: true },
          codex: { detected: true, configured: false },
        }}
      />,
    );
    await tty.keys(DOWN, ENTER); // Choose each step -> platforms
    const first = tty.lastFrame();
    expect(first).toContain("already configured");
    expect(first).toContain("OpenCode · already configured");
    expect(first).toContain("Codex · detected");
    expect(first).toContain("Claude Code · unavailable");
    expect(first).not.toContain("install separately");
    // The opencode preselection satisfies validation: ENTER advances with no toggle.
    await tty.keys(ENTER);
    expect(tty.lastFrame()).toContain("Locale");
    tty.unmount();
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Issue #1385: one-key defaults start screen + revisit/change any earlier step
// ---------------------------------------------------------------------------

test("Given the start screen, When Enter is pressed once, Then it jumps straight to the final Review confirmation", async () => {
  await withNonGitRoot(async () => {
    const cleanup = withSeedConfig(seedConfig);
    try {
      const exits: Array<{ complete: boolean; values?: WizardDraft["values"] }> = [];
      const tty = await renderInk(
        <Wizard onExit={(complete, values) => exits.push({ complete, values })} />,
        { columns: UNWRAPPED },
      );
      const start = tty.lastFrame();
      expect(start).toContain("Quick setup");
      expect(start).toContain("Hosts: OpenCode");
      expect(start).toContain("Workspace root:");
      expect(start).toContain("Config: locale en");
      expect(start).toContain("Autonomy & checks:");
      expect(start).toContain("❯ Set up with the defaults");
      expect(start).toContain("Choose each step");

      // One key (Enter) goes straight to Review.
      await tty.key(ENTER);
      const review = tty.lastFrame();
      expect(review).toContain("Review");
      expect(review).toContain("Will apply:");
      expect(review).toContain("c Change a step");

      // Back from Review in defaults mode returns to Quick setup.
      await tty.key("b");
      expect(tty.lastFrame()).toContain("Quick setup");

      // Enter again -> Review -> y confirms and completes.
      await tty.key(ENTER);
      await tty.key("y");
      expect(exits).toHaveLength(1);
      expect(exits[0].complete).toBe(true);
      expect(exits[0].values?.platforms).toEqual(["opencode"]);
      tty.unmount();
    } finally {
      cleanup();
    }
  });
});

test("Given Choose each step, When walking back from Review, Then every earlier screen including Workspace root can be revisited and changed", async () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "workit-revisit-")));
  const rootA = path.join(base, "root-a");
  const rootB = path.join(base, "root-b");
  const configPath = path.join(base, "config");
  mkdirSync(rootA, { recursive: true });
  mkdirSync(rootB, { recursive: true });
  mkdirSync(configPath, { recursive: true });
  writeFileSync(path.join(configPath, "config.json"), JSON.stringify(seedConfig), "utf8");
  const prevCwd = process.cwd();
  const prevCfg = process.env.WORKIT_CONFIG;
  const prevRoot = process.env.WORKIT_WORKSPACE_ROOT;
  delete process.env.WORKIT_WORKSPACE_ROOT;
  process.env.WORKIT_CONFIG = configPath;
  process.chdir(rootA);
  try {
    const exits: Array<{ complete: boolean; values?: WizardDraft["values"] }> = [];
    const tty = await renderInk(
      <Wizard onExit={(complete, values) => exits.push({ complete, values })} />,
      { columns: UNWRAPPED },
    );
    // Choose each step and walk forward accepting defaults through every screen.
    await tty.keys(DOWN, ENTER); // start -> platforms
    await tty.keys(ENTER); // platforms -> locale
    await tty.keys(ENTER); // locale -> branchPreset
    await tty.keys(ENTER); // branchPreset -> issueTracker
    await tty.keys(ENTER); // issueTracker -> youtrack
    await tty.keys(ENTER); // youtrack -> vcs
    await tty.keys(ENTER); // vcs -> basePath (pre-filled with rootA)
    expect(tty.lastFrame()).toContain("Step 5 — Workspace root");
    expect(tty.lastFrame()).toContain(rootA);
    await tty.keys(ENTER); // basePath -> workspaces
    await tty.keys(ENTER); // workspaces -> project
    await tty.keys("n"); // project -> summary
    expect(tty.lastFrame()).toContain("Review");

    // Walk back from Review to Workspace root and change it to rootB.
    await tty.keys("b"); // summary -> project
    expect(tty.lastFrame()).toContain("Step 6 — Project setup");
    await tty.keys("b"); // project -> workspaces
    expect(tty.lastFrame()).toContain("Step 5 — Workspaces");
    await tty.keys("b"); // workspaces -> basePath (no longer skipped!)
    expect(tty.lastFrame()).toContain("Step 5 — Workspace root");
    for (let i = 0; i < rootA.length; i++) await tty.key(BACKSPACE);
    await tty.keys(rootB, ENTER); // basePath -> workspaces
    expect(tty.lastFrame()).toContain(rootB);
    await tty.keys(ENTER); // workspaces -> project
    await tty.keys("n"); // project -> summary
    expect(tty.lastFrame()).toContain(`Sample checkout: ${rootB}`);

    // Use 'c' (Change a step) from Review to jump directly to Branch policy and VCS.
    await tty.key("c");
    expect(tty.lastFrame()).toContain("Change a step");
    expect(tty.lastFrame()).toContain("Workspace root");
    // Platforms(0), Locale(1), Branch policy(2)
    await tty.keys(DOWN, DOWN, ENTER); // -> branchPreset
    expect(tty.lastFrame()).toContain("Step 2 — Global config · Branch policy");
    await tty.keys(DOWN, ENTER); // github-flow -> returns straight to Review
    expect(tty.lastFrame()).toContain("Review");
    expect(tty.lastFrame()).toContain("Branch policy: github-flow");

    // Jump to VCS provider and switch from skip to github.
    await tty.key("c");
    // Platforms(0), Locale(1), Branch policy(2), Issue tracker(3), Version control(4)
    await tty.keys(DOWN, DOWN, DOWN, DOWN, ENTER);
    expect(tty.lastFrame()).toContain("Step 4 — Version control");
    await tty.keys(UP, ENTER); // skip -> github -> returns straight to Review
    expect(tty.lastFrame()).toContain("Review");
    expect(tty.lastFrame()).toContain("VCS provider: github");

    // Confirm and verify every changed answer lands in onExit values.
    await tty.key("y");
    expect(exits).toHaveLength(1);
    expect(exits[0].complete).toBe(true);
    expect(exits[0].values?.basePath).toBe(rootB);
    expect(exits[0].values?.branchPreset).toBe("github-flow");
    expect(exits[0].values?.vcsProvider).toBe("github");
    tty.unmount();
  } finally {
    process.chdir(prevCwd);
    if (prevCfg === undefined) delete process.env.WORKIT_CONFIG;
    else process.env.WORKIT_CONFIG = prevCfg;
    if (prevRoot === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prevRoot;
    rmSync(base, { recursive: true, force: true });
  }
}, 20_000);

test("Given StartScreen revisited via Back after edits, When rendered, Then it reflects live platforms, trackers, and project files", async () => {
  await withNonGitRoot(async () => {
    const cleanup = withSeedConfig(seedConfig);
    try {
      const tty = await renderInk(<Wizard onExit={noop} />, { columns: UNWRAPPED });
      // Enter Choose each step -> platforms, clear all (DOWN SPACE), then walk back to start.
      await tty.keys(DOWN, ENTER); // start -> platforms
      await tty.keys(DOWN, SPACE); // Clear all (opencode was detected, now none selected)
      await tty.key("b"); // back -> start
      const afterClear = tty.lastFrame();
      expect(afterClear).toContain("Hosts: none selected");
      expect(afterClear).not.toContain("Hosts: none detected");

      // Re-select OpenCode, switch tracker to GitHub Issues, VCS to github, project to yes, then return to start.
      await tty.key(ENTER); // start -> platforms (mode is custom)
      await tty.keys(SPACE, ENTER); // Select all available -> locale
      await tty.keys(ENTER); // locale -> branchPreset
      await tty.keys(ENTER); // branchPreset -> issueTracker
      await tty.keys(DOWN, ENTER); // GitHub Issues -> vcs
      await tty.keys(UP, ENTER); // github -> workspaces
      await tty.keys(ENTER); // workspaces -> project
      await tty.keys("y"); // project -> summary (applyProject: true)
      // Walk back via Choose each step? Let's use Change a step or walk back to start via b!
      // Faster: check Summary then walk back to start (project -> workspaces -> vcs -> issueTracker -> branchPreset -> locale(b searches so clear) -> platforms -> start)
      await tty.keys("b", "b", "b", "b", "b"); // summary -> project -> workspaces -> vcs -> issueTracker -> branchPreset
      await tty.key("b"); // branchPreset -> locale
      await tty.keys("b", BACKSPACE, "b"); // clear search -> platforms
      await tty.key("b"); // platforms -> start
      const revisited = tty.lastFrame();
      expect(revisited).toContain("Hosts: OpenCode");
      expect(revisited).toContain("GitHub Issues");
      expect(revisited).toContain("VCS github");
      expect(revisited).toContain("project files on");
      expect(revisited).not.toContain("trackers skipped");
      tty.unmount();
    } finally {
      cleanup();
    }
  });
});

test("Given a missing host CLI in Review, When SummaryScreen renders, Then it shows Apply blocked without blaming malformed configuration", async () => {
  await withNonGitRoot(async () => {
    const cleanup = withSeedConfig(seedConfig);
    const prevPath = process.env.PATH;
    const prevHome = process.env.HOME;
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), "workit-emptybin-"));
    process.env.PATH = emptyDir;
    process.env.HOME = emptyDir;
    try {
      const tty = await renderInk(
        <Wizard
          onExit={noop}
          detection={{ ...emptyDetection(), codex: { detected: true, configured: false } }}
        />,
        { columns: UNWRAPPED },
      );
      await tty.key(ENTER); // Set up with the defaults -> summary (codex selected, CLI missing)
      const frame = tty.lastFrame();
      expect(frame).toContain("Apply blocked:");
      expect(frame).not.toContain("malformed configuration");
      expect(frame).toContain("press c to change a step");
      tty.unmount();
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(emptyDir, { recursive: true, force: true });
      cleanup();
    }
  });
});
