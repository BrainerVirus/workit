// Every guard follows nested scripts (`bash -c`, `eval`, `$( )`, wrapper runs)
// MAX_SCRIPT_DEPTH levels deep. One level more is unanalyzable for each of them
// (ScriptDepthError), so the command is denied; four levels are judged as before.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { askedWorkitCall } from "@/packages/workit-core/src/hooks/delivery-verbs";
import { hookEntryRun } from "@/packages/workit-core/src/hooks/hook-entry";
import { identityEnvChange } from "@/packages/workit-core/src/hooks/identity-env";
import { rawInvocations } from "@/packages/workit-core/src/hooks/raw-git";
import {
  MAX_SCRIPT_DEPTH,
  ScriptDepthError,
} from "@/packages/workit-core/src/hooks/shell-wrappers";
import { shellMutationTargets, shellWrites } from "@/packages/workit-core/src/hooks/write-gate";

import { fixture, tempRoot } from "./hook-fixtures";

const evals = (levels: number, inner: string) => `${"eval ".repeat(levels)}${inner}`;
const checks = (levels: number, inner: string) => `${"workit check -- ".repeat(levels)}${inner}`;
const xargs = (levels: number, inner: string) => `echo x | ${"xargs ".repeat(levels)}${inner}`;
const subs = (levels: number, inner: string) =>
  `${"echo $(".repeat(levels)}${inner}${")".repeat(levels)}`;

const CAP = MAX_SCRIPT_DEPTH;

test("G the shared cap, W it is read, T it is four levels", () => {
  expect(CAP).toBe(4);
});

test("G a delivery verb nested in scripts, W the asked-verb reading runs, T four levels are found and five are unanalyzable", () => {
  for (const nest of [evals, subs]) {
    expect(askedWorkitCall(nest(CAP, "workit feedback x"))).toEqual({
      verb: "feedback",
      plain: false,
    });
    expect(() => askedWorkitCall(nest(CAP + 1, "workit feedback x"))).toThrow(ScriptDepthError);
  }
  // A command that cannot run a Workit call is not read at all.
  expect(askedWorkitCall(evals(CAP + 1, "date"))).toBeNull();
});

test("G an identity variable set in nested scripts, W the identity reading runs, T four levels are found and five are unanalyzable", () => {
  const set = "WORKIT_SESSION_ID=x workit status";
  expect(identityEnvChange(evals(CAP, set))).toBe("WORKIT_SESSION_ID");
  expect(() => identityEnvChange(evals(CAP + 1, set))).toThrow(ScriptDepthError);
  expect(() => identityEnvChange(evals(CAP + 1, `bash -c '${set}'`))).toThrow(ScriptDepthError);
});

test("G a hook entry run in nested scripts, W the hook-entry reading runs, T four levels are found and five are unanalyzable", () => {
  const entry = "workit-codex-hook < /tmp/payload.json";
  expect(hookEntryRun("/", evals(CAP, entry))).not.toBeNull();
  expect(() => hookEntryRun("/", evals(CAP + 1, entry))).toThrow(ScriptDepthError);
});

test("G a write through nested `workit check --` runs, W the edit analysis runs, T four levels are read and five are unanalyzable", () => {
  expect(shellWrites(checks(CAP, "touch /tmp/x"))).toEqual({
    writes: true,
    targets: ["/tmp/x"],
  });
  expect(() => shellWrites(checks(CAP + 1, "touch /tmp/x"))).toThrow(ScriptDepthError);
});

test("G a write in nested scripts, W the strict and registry analyses run, T four levels are read and five are unanalyzable", () => {
  for (const strict of [true, "registry"] as const)
    for (const nest of [evals, subs, checks]) {
      expect(shellMutationTargets("/", nest(CAP, "touch /tmp/x"), "posix", strict)).toContain(
        "/tmp/x",
      );
      expect(() =>
        shellMutationTargets("/", nest(CAP + 1, "touch /tmp/x"), "posix", strict),
      ).toThrow(ScriptDepthError);
    }
  // The edit analysis reads `workit check --` runs too.
  expect(() => shellMutationTargets("/", checks(CAP + 1, "touch /tmp/x"))).toThrow(
    ScriptDepthError,
  );
});

test("G git run through nested wrapper runs, W the raw-git reading runs, T four hops are read and five are unanalyzable", () => {
  for (const nest of [xargs, checks]) {
    expect(rawInvocations(nest(CAP, "git push origin main")).map((raw) => raw.args[0])).toContain(
      "push",
    );
    expect(() => rawInvocations(nest(CAP + 1, "git push origin main"))).toThrow(ScriptDepthError);
  }
});

test("G a verifier, W it writes outside its scratch dir from five nested scripts, T Claude Code denies it as unanalyzable; four levels meet the scratch confinement", () => {
  const root = tempRoot();
  try {
    spawnSync("git", ["init", "-q", "-b", "main", root], { timeout: 30_000 });
    const verifier = (command: string) => {
      const payload = fixture("claude-code", "pre-tool-use-bash", root, {
        tool_input: { command },
      });
      payload.agent_id = "ver-depth";
      payload.agent_type = "workit:verifier";
      return (
        dispatchHook(claudeCodeAdapter, payload, {}).json as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        }
      ).hookSpecificOutput;
    };
    const deep = verifier(evals(CAP + 1, "touch src.ts"));
    expect(deep?.permissionDecision).toBe("deny");
    expect(deep?.permissionDecisionReason).toContain("nest too deep");
    const four = verifier(evals(CAP, "touch src.ts"));
    expect(four?.permissionDecision).toBe("deny");
    expect(four?.permissionDecisionReason).toBe(verifier("touch src.ts")?.permissionDecisionReason);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
