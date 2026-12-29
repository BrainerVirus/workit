import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import React from "react";
import { Wizard } from "../../packages/workit-cli/src/steps";
import { renderInk } from "../shared/helpers/ink-tty";
import { applyWizardBranchPolicy } from "../../packages/workit-cli/src/logic";
import type { SetupValues } from "../../packages/workit-cli/src/wizard-state";
import { emptyDetection } from "../../packages/workit-cli/src/admin/detect-hosts";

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

// Task 5 (CA-06): what the CLI wizard's branch-policy apply writes. The Wizard
// component only collects values; the apply runs through applyWizardBranchPolicy
// exactly like runInit does, so the test drives the wizard to accept defaults,
// replays its values through the wizard apply path, and reads the written
// workspaces.json.

const ENTER = "\r";
const DOWN = "\u001b[B";
const SPACE = " ";

const repoWith = (branches: string[]) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wf-bpw-"));
  const run = (args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  run(["init", "-q", "-b", branches[0] ?? "main"]);
  run(["config", "user.name", "T"]);
  run(["config", "user.email", "t@t"]);
  writeFileSync(path.join(root, "r.md"), "x");
  run(["add", "r.md"]);
  run(["commit", "-q", "-m", "base"]);
  for (const b of branches.slice(1)) run(["branch", "-q", b]);
  return root;
};

test("CA-06: wizard branch-policy apply writes the accepted policy", async () => {
  const root = repoWith(["main", "develop"]);
  const cfg = mkdtempSync(path.join(os.tmpdir(), "wf-bpw-cfg-"));
  writeFileSync(path.join(cfg, "workspaces.json"), JSON.stringify({ workspaces: [] }));
  const prevCwd = process.cwd();
  const prevCfg = process.env.WORKIT_CONFIG;
  const prevRoot = process.env.WORKIT_WORKSPACE_ROOT;
  process.chdir(root);
  process.env.WORKIT_CONFIG = cfg;
  process.env.WORKIT_WORKSPACE_ROOT = root;
  try {
    let exitValues: SetupValues | undefined;
    const tty = await renderInk(
      <Wizard
        onExit={(complete, values) => {
          if (complete) exitValues = values;
        }}
        detection={{
          ...emptyDetection(),
          opencode: { detected: true, configured: false },
        }}
      />,
    );
    // start (Choose each step: DOWN+ENTER), platforms SPACE+ENTER,
    // locale/branchPreset ENTERs, issueTracker ENTER (YouTrack),
    // youtrack/vcs ENTERs, workspaces Done ENTER -> branchPolicy (git repo),
    // accept defaults ENTER -> project, project y -> summary, summary y -> apply -> exit
    await tty.keys(
      DOWN,
      ENTER,
      SPACE,
      ENTER,
      ENTER,
      ENTER,
      ENTER,
      ENTER,
      ENTER,
      ENTER,
      ENTER,
      ENTER,
      "y",
      "y",
    );
    tty.unmount();
    expect(
      exitValues?.branchPolicy,
      "wizard reached and accepted the branchPolicy screen",
    ).toBeDefined();
    expect(exitValues?.branchPolicy?.preset).toBe("gitflow");

    // Replay the wizard's values through the exact apply path runInit uses
    // (applyWizardBranchPolicy — the shared seam owns env construction, so
    // runInit and this test cannot drift).
    const viaWizard = applyWizardBranchPolicy(exitValues!.branchPolicy, root, {});
    expect(viaWizard.ok, JSON.stringify(viaWizard)).toBe(true);
    expect(viaWizard.status).toBe("configured");
    const written = JSON.parse(readFileSync(path.join(cfg, "workspaces.json"), "utf8"));
    expect(written.workspaces).toHaveLength(1);
    expect(written.workspaces[0]).toMatchObject({
      name: path.basename(root),
      glob: `${root}/**`,
      branchPolicy: { preset: "gitflow", developBranch: "develop", integration: "merge" },
    });
  } finally {
    process.chdir(prevCwd);
    if (prevCfg === undefined) delete process.env.WORKIT_CONFIG;
    else process.env.WORKIT_CONFIG = prevCfg;
    if (prevRoot === undefined) delete process.env.WORKIT_WORKSPACE_ROOT;
    else process.env.WORKIT_WORKSPACE_ROOT = prevRoot;
    rmSync(root, { recursive: true, force: true });
    rmSync(cfg, { recursive: true, force: true });
  }
});
