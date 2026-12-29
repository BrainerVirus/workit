import { existsSync } from "node:fs";
import path from "node:path";
import { inkColor, StableTextInput } from "./ink-style";
import { Box, Text } from "ink";
import { ConfirmInput } from "@inkjs/ui";
import { useCallback, useEffect, useState, type JSX } from "react";
import { mergePreset, readConfig } from "@workit-dev/core/src/core/config.ts";
import {
  resolveWorkspaceFromEntries,
  resolveWorkspacePolicy,
} from "@workit-dev/core/src/core/workspaces.ts";
import { detectBranchPolicy, repoBranchPreset } from "@workit-dev/core/src/core/branch-policy.ts";
import { projectTarget, type ProjectTarget } from "@workit-dev/core/src/core/hygiene.ts";
import { buildSetupPreview, parseList, type SetupMutation } from "../logic";
import type { SetupPreview } from "../admin/setup";
import { resolveBasePath, type EditableStepScreen } from "../wizard-state";
import { SelectList } from "./select-list";
import { SphereSpinner } from "./sphere-spinner";
import type { ScreenProps } from "./screen-props";
import { effectivePolicy, SCREEN_PLACEHOLDERS } from "./options";

// Every keypress re-renders the project step: spawn `git rev-parse` once per
// base path, not once per frame.
let lastProjectTarget: { base: string; target: ProjectTarget } | null = null;
const projectTargetFor = (base: string): ProjectTarget => {
  if (lastProjectTarget?.base !== base) lastProjectTarget = { base, target: projectTarget(base) };
  return lastProjectTarget.target;
};

// CA-06: proposal screen shown between workspaces and project when the
// resolution root is a git repo. On mount it runs the shared detector and
// dispatches the proposal into the draft; the develop-branch edit is a real
// top-level text screen ("branchPolicyDevelop") so 'b' types into the input
// instead of navigating back (I2); the integration edit stays a component-local
// select (selects already have correct b/Esc semantics on this screen).
// Accepting stores the proposal into values.branchPolicy so runInit applies it
// through applyWizardBranchPolicy.
type BranchPolicyEditMode = "menu" | "integration";

const BRANCH_POLICY_ACTIONS: { label: string; value: string }[] = [
  { label: "Accept defaults", value: "accept" },
  { label: "Edit integration", value: "integration" },
  { label: "Edit develop", value: "develop" },
  { label: "Skip", value: "skip" },
];

const INTEGRATION_OPTIONS: { label: string; value: "pr" | "merge" }[] = [
  { label: "Pull request (pr)", value: "pr" },
  { label: "Merge commit", value: "merge" },
];

export function BranchPolicyScreen({ draft, dispatch }: ScreenProps): JSX.Element {
  const detected = draft.values.branchPolicyDetected;
  // I1: render the composed (edited) policy when present, the proposal otherwise
  // so edits show live on return from the integration/develop editors.
  const policy = draft.values.branchPolicy ?? detected;
  const [mode, setMode] = useState<BranchPolicyEditMode>("menu");
  const basePath = resolveBasePath(draft.values);

  useEffect(() => {
    if (detected) return;
    dispatch({
      type: "set",
      field: "branchPolicyDetected",
      value: detectBranchPolicy(basePath),
    });
  }, [detected, dispatch, basePath]);

  if (mode === "integration") {
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>Step 5 — Branch policy · Integration</Text>
        <SelectList
          options={INTEGRATION_OPTIONS}
          value={policy?.integration ?? "merge"}
          onSelect={(value) => {
            dispatch({ type: "set", field: "branchPolicyIntegration", value });
            setMode("menu");
          }}
        />
        <Text dimColor>Enter to select · b Back · Esc Cancel</Text>
      </Box>
    );
  }
  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>Step 5 — Branch policy</Text>
      {policy ? (
        <Box flexDirection="column" gap={0}>
          <Text>
            Detected preset: <Text color={inkColor("ok")}>{policy.preset}</Text>
          </Text>
          <Text>
            Develop branch: <Text color={inkColor("ok")}>{policy.developBranch ?? "—"}</Text>
          </Text>
          <Text>
            Integration: <Text color={inkColor("ok")}>{policy.integration}</Text>
          </Text>
          <Text>
            Prefixes:{" "}
            <Text color={inkColor("ok")}>
              {Object.values(policy.prefixes ?? {}).join(", ") || "—"}
            </Text>
          </Text>
          <Text>
            Protected: <Text color={inkColor("ok")}>{policy.protected?.join(", ") || "—"}</Text>
          </Text>
        </Box>
      ) : (
        <SphereSpinner label="Detecting branch policy" />
      )}
      <SelectList
        options={BRANCH_POLICY_ACTIONS}
        value="accept"
        onSelect={(value) => {
          // I1: Accept keeps whatever the user already edited; without edits it
          // stores the detected proposal.
          if (value === "accept" && policy) {
            if (detected) dispatch({ type: "set", field: "branchPolicy", value: detected });
            dispatch({ type: "next" });
          } else if (value === "integration") setMode("integration");
          else if (value === "develop") dispatch({ type: "branchPolicyEditDevelop" });
          else {
            dispatch({ type: "branchPolicyClear" });
            dispatch({ type: "next" });
          }
        }}
      />
      <Text dimColor>Enter to continue · b Back · Esc Cancel</Text>
    </Box>
  );
}

function describeMutation(m: SetupMutation): string {
  switch (m.type) {
    case "create-file":
      return `+ create ${m.path}`;
    case "merge-json":
      return `+ write ${m.path}`;
    case "update-workspaces":
      return `+ update ${m.path} (${m.entries.length} workspace${m.entries.length === 1 ? "" : "s"})`;
    case "append-gitignore":
      return `+ append ${m.path} (${m.entries.length} entr${m.entries.length === 1 ? "y" : "ies"})`;
    case "register-platform":
      return `+ register ${m.platform}: ${m.path}`;
    case "install-host":
      return `+ install ${m.platform}: ${m.commands.map((command) => command.command).join(", ")}`;
  }
}

// Each row is keyed by its own text; a repeated row gets an occurrence suffix.
function mutationRows(mutations: SetupMutation[]): { key: string; text: string }[] {
  const seen = new Map<string, number>();
  return mutations.map((m) => {
    const text = describeMutation(m);
    const count = seen.get(text) ?? 0;
    seen.set(text, count + 1);
    return { key: count === 0 ? text : `${text}#${count}`, text };
  });
}

// D-06: shown only when WORKIT_WORKSPACE_ROOT is unset — the prompt IS the
// resolution root for every workspace preview and hygiene target. Extracted
// component with stable callbacks: @inkjs/ui re-fires its onChange effect
// whenever the handler identity changes, and fresh inline arrows per render
// multiply dispatch rounds per keystroke (long error strings commit a frame
// per change) — enough to trip React's update-depth guard on backspace runs.
export function BasePathScreen({ draft, dispatch }: ScreenProps): JSX.Element {
  const onChange = useCallback(
    (value: string) => dispatch({ type: "set", field: "basePath", value }),
    [dispatch],
  );
  // Commit the submitted value before validating: @inkjs/ui fires onChange
  // from an effect, so a keystroke can land after Enter — the same ordering
  // hazard branchPolicyDevelop guards against.
  const onSubmit = useCallback(
    (value: string) => {
      dispatch({ type: "set", field: "basePath", value });
      dispatch({ type: "next" });
    },
    [dispatch],
  );
  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>Step 5 — Workspace root</Text>
      <Text dimColor>Absolute path where your projects live (e.g. /work):</Text>
      <StableTextInput
        placeholder={SCREEN_PLACEHOLDERS.basePath}
        defaultValue={draft.values.basePath}
        onChange={onChange}
        onSubmit={onSubmit}
      />
      {draft.errors.basePath && <Text color={inkColor("fail")}>{draft.errors.basePath}</Text>}
      <Text dimColor>Enter to continue · Esc Back</Text>
    </Box>
  );
}

export function BranchPolicyDevelopScreen({ draft, dispatch }: ScreenProps): JSX.Element {
  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>Step 5 — Branch policy · Develop branch</Text>
      <Text dimColor>Integration/develop branch name (leave empty to unset):</Text>
      <StableTextInput
        placeholder={SCREEN_PLACEHOLDERS.branchPolicyDevelop}
        defaultValue={
          draft.values.branchPolicy?.developBranch ??
          draft.values.branchPolicyDetected?.developBranch ??
          ""
        }
        onSubmit={(value) => {
          dispatch({ type: "set", field: "branchPolicyDevelop", value });
          dispatch({ type: "next" });
        }}
      />
      <Text dimColor>Enter to save · Esc Back</Text>
    </Box>
  );
}

export function ProjectScreen({ draft, dispatch }: ScreenProps): JSX.Element {
  // CA-07: print the exact directory Apply will touch — the git toplevel
  // of the resolved base path, never an implicit process.cwd(). Outside a
  // repository nothing is offered: the refusal names the way out.
  const target = projectTargetFor(resolveBasePath(draft.values));
  if (!target.ok) {
    // y carries the refusal into the summary and the Apply output (a
    // Skipped row naming `cd <repo>`); n leaves project files out silently.
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>Step 6 — Project setup</Text>
        <Text color={inkColor("warn")}>Skipped: {target.refused}</Text>
        <ConfirmInput
          defaultChoice="confirm"
          submitOnEnter={false}
          onConfirm={() => {
            dispatch({ type: "set", field: "applyProject", value: true });
            dispatch({ type: "next" });
          }}
          onCancel={() => {
            dispatch({ type: "set", field: "applyProject", value: false });
            dispatch({ type: "next" });
          }}
        />
        <Text dimColor>
          y to keep this note in the summary · n to skip it · either adds no project files · b Back
          · Esc Cancel
        </Text>
      </Box>
    );
  }
  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>Step 6 — Project setup</Text>
      <Text dimColor>
        Apply gitignore + hygiene in {target.root}? (Existing files are never overwritten.)
      </Text>
      <ConfirmInput
        defaultChoice="cancel"
        submitOnEnter={false}
        onConfirm={() => {
          dispatch({ type: "set", field: "applyProject", value: true });
          dispatch({ type: "next" });
        }}
        onCancel={() => {
          dispatch({ type: "set", field: "applyProject", value: false });
          dispatch({ type: "next" });
        }}
      />
      <Text dimColor>y to add project files · n to skip · b Back · Esc Cancel</Text>
    </Box>
  );
}

/** The summary's ytrack line: YouTrack goes through ytrack, so its state shows before Apply. */
function YtrackLine({
  ytrack,
}: {
  ytrack: { onPath: boolean; unblock?: string | null } | null | undefined;
}): JSX.Element | null {
  if (!ytrack) return null;
  return (
    <Text>
      ytrack:{" "}
      {ytrack.onPath ? (
        <Text color={inkColor("ok")}>on PATH · Apply checks the login</Text>
      ) : (
        <Text color={inkColor("warn")}>not on PATH · {ytrack.unblock}</Text>
      )}
    </Text>
  );
}

/** The summary's ytrack path lines: the `ytrack auth paths` changes Apply will make, or why none. */
export function YtrackPathsLines({
  paths,
}: {
  paths: SetupPreview["ytrackPaths"];
}): JSX.Element | null {
  if (!paths) return null;
  if ("skipped" in paths)
    return (
      <Text color={inkColor("warn")}>
        ytrack paths: skipped — {paths.skipped} · {paths.unblock}
      </Text>
    );
  return (
    <>
      {paths.planned.map((fix) => (
        <Text key={fix.host}>
          ytrack paths: <Text color={inkColor("ok")}>{fix.add.join(", ")}</Text> {"->"} {fix.host}
        </Text>
      ))}
    </>
  );
}

function ApplyBlockedSection({ preview }: { preview: SetupPreview }): JSX.Element {
  const hasMalformedConfig = [
    preview.state.config,
    preview.state.youtrack,
    preview.state.vcs,
    preview.state.workspaces,
  ].some((entry) => entry.status === "malformed");
  return (
    <Box flexDirection="column" gap={0}>
      <Text bold color={inkColor("fail")}>
        {hasMalformedConfig ? "Apply blocked — malformed configuration:" : "Apply blocked:"}
      </Text>
      {preview.blocked.map((b) => (
        <Text key={b} color={inkColor("fail")}>
          {b}
        </Text>
      ))}
      <Text dimColor>
        {hasMalformedConfig
          ? "Fix or remove the blocked file above, then return here. Esc Cancel."
          : "Fix the error above or press c to change a step. Esc Cancel."}
      </Text>
    </Box>
  );
}

export function SummaryScreen({ draft, dispatch, cliLine }: ScreenProps): JSX.Element {
  const policy = effectivePolicy(draft.values);
  // WZ-08: the summary renders the authoritative preview (read-only) — the
  // exact mutations Apply would perform. Malformed setup state (WZ-06)
  // blocks Apply: no confirm control is mounted until it is fixed.
  // CA-07: the preview's hygiene target is the same displayed base path
  // runInit will pass to Apply.
  const preview = buildSetupPreview(draft.values, {
    cwd: resolveBasePath(draft.values),
  });
  const policyPreview = (() => {
    try {
      const current = readConfig();
      const config = {
        ...current,
        branchPolicy: mergePreset(
          draft.values.branchPreset,
          {
            allowed: parseList(draft.values.branchAllowed),
            protectedNames: parseList(draft.values.branchProtected),
          },
          current,
        ),
        commitPolicy: draft.values.commitPolicy,
      };
      const checkout = resolveBasePath(draft.values);
      const workspace = resolveWorkspaceFromEntries(checkout, draft.values.workspaces);
      const resolved = resolveWorkspacePolicy(config, workspace, undefined, () =>
        repoBranchPreset(checkout),
      );
      if (resolved.status === "invalid") return { error: resolved.error };
      return {
        error: null,
        workspace: workspace?.name ?? null,
        branchSource: resolved.provenance.branchPolicy,
        commitSource: resolved.provenance.commitPolicy,
        target: resolved.branchPolicy.defaultTargetBranch,
        branchPreset: resolved.branchPolicy.preset,
        commitPreset: resolved.commitPolicy.preset,
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  })();
  const canApply = preview.ok && policyPreview.error === null;
  return (
    <Box flexDirection="column" gap={1}>
      <Text bold color={inkColor("accent")}>
        Review
      </Text>
      <Text>
        Platforms: <Text color={inkColor("ok")}>{draft.values.platforms.join(", ") || "—"}</Text>
      </Text>
      <Text>
        Locale: <Text color={inkColor("ok")}>{draft.values.locale}</Text>
      </Text>
      <Text>
        Branch policy: <Text color={inkColor("ok")}>{policy.preset}</Text> — allowed:{" "}
        {policy.allowed.join(", ")} · protected: {policy.protected.join(", ")}
      </Text>
      {policyPreview.error === null ? (
        <Box flexDirection="column" gap={0}>
          <Text>
            Sample checkout: <Text color={inkColor("ok")}>{resolveBasePath(draft.values)}</Text>
            {policyPreview.workspace
              ? ` · workspace ${policyPreview.workspace}`
              : " · no matching workspace"}
          </Text>
          <Text>
            Effective branch policy:{" "}
            <Text color={inkColor("ok")}>{policyPreview.branchPreset}</Text> · target{" "}
            {policyPreview.target} · source {policyPreview.branchSource}
          </Text>
          <Text>
            Effective commit policy:{" "}
            <Text color={inkColor("ok")}>{policyPreview.commitPreset}</Text> · source{" "}
            {policyPreview.commitSource}
          </Text>
        </Box>
      ) : (
        <Text color={inkColor("fail")}>Policy preview failed: {policyPreview.error}</Text>
      )}
      <Text>
        YouTrack base URL:{" "}
        <Text color={inkColor("ok")}>
          {draft.values.issueTracker === "youtrack"
            ? draft.values.baseUrl.trim()
              ? draft.values.baseUrl
              : "— (skip)"
            : "—"}
        </Text>
      </Text>
      <YtrackLine ytrack={preview.ytrack} />
      <YtrackPathsLines paths={preview.ytrackPaths} />
      <Text>
        VCS provider: <Text color={inkColor("ok")}>{draft.values.vcsProvider}</Text>
      </Text>
      <Text>
        Project hygiene:{" "}
        {preview.projectRefused ? (
          <Text color={inkColor("warn")}>skipped — {preview.projectRefused}</Text>
        ) : (
          <Text color={inkColor("ok")}>{draft.values.applyProject ? "yes" : "no"}</Text>
        )}
      </Text>
      {canApply ? (
        <Box flexDirection="column" gap={0}>
          <Text bold>Will apply:</Text>
          {cliLine && <Text>{cliLine}</Text>}
          {mutationRows(preview.mutations).map((row) => (
            <Text key={row.key}>{row.text}</Text>
          ))}
          {preview.preserved.map((p) => (
            <Text key={p} color={inkColor("ok")}>
              leave {p} untouched (legacy token file; Workit no longer reads it)
            </Text>
          ))}
        </Box>
      ) : (
        <ApplyBlockedSection preview={preview} />
      )}
      {canApply && (
        <ConfirmInput
          defaultChoice="confirm"
          submitOnEnter={false}
          onConfirm={() => dispatch({ type: "apply" })}
          onCancel={() => {}}
        />
      )}
      <Text dimColor>
        {canApply
          ? "y to apply · c Change a step · b Back · Esc Cancel"
          : "c Change a step · b Back · Esc Cancel"}
      </Text>
    </Box>
  );
}

export function ChangeStepScreen({ draft, dispatch }: ScreenProps): JSX.Element {
  const basePath = resolveBasePath(draft.values);
  const envPinned = Boolean(process.env.WORKIT_WORKSPACE_ROOT?.trim());
  const isGitRepo = Boolean(basePath && existsSync(path.join(basePath, ".git")));
  const options: { label: string; value: EditableStepScreen | "back" }[] = [
    {
      label: `Platforms (${draft.values.platforms.join(", ") || "none"})`,
      value: "platforms",
    },
    { label: `Locale (${draft.values.locale})`, value: "locale" },
    { label: `Branch policy (${draft.values.branchPreset})`, value: "branchPreset" },
    { label: `Issue tracker (${draft.values.issueTracker})`, value: "issueTracker" },
    { label: `Version control (${draft.values.vcsProvider})`, value: "vcs" },
    ...(!envPinned
      ? [{ label: `Workspace root (${basePath || "unset"})`, value: "basePath" as const }]
      : []),
    {
      label: `Workspaces (${draft.values.workspaces.length} configured)`,
      value: "workspaces",
    },
    ...(isGitRepo
      ? [
          {
            label: `Repo branch policy (${draft.values.branchPolicy?.preset ?? "skip"})`,
            value: "branchPolicy" as const,
          },
        ]
      : []),
    {
      label: `Project setup (${draft.values.applyProject ? "yes" : "no"})`,
      value: "project",
    },
    { label: "Back to review", value: "back" },
  ];
  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>Change a step</Text>
      <Text dimColor>Pick any step to update before applying:</Text>
      <SelectList
        options={options}
        value="platforms"
        onSelect={(value) => {
          if (value === "back") dispatch({ type: "back" });
          else dispatch({ type: "jumpToStep", screen: value });
        }}
      />
      <Text dimColor>Enter to edit · b Back · Esc Cancel</Text>
    </Box>
  );
}

export function ExitScreen(): JSX.Element {
  return (
    <Box flexDirection="column" gap={1}>
      <Text dimColor>Exiting…</Text>
    </Box>
  );
}
