// The preload (state-isolation.ts) drops the git settings the shell exports,
// so a run started by an agent whose shell sets GIT_EDITOR=false still passes.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { REPO_ROOT } from "@/test/shared/helpers/packages";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

const PROBE = "WK_GIT_ENV_PROBE";
const SELF = `./${path.relative(REPO_ROOT, import.meta.path).replaceAll("\\", "/")}`;

if (process.env[PROBE]) {
  test("probe: prints the git variables a test sees", () => {
    const seen = Object.keys(process.env).filter((key) => key.startsWith("GIT_"));
    console.log(`seen=${JSON.stringify(seen.toSorted())}`);
  });
} else {
  test(
    "Given a shell that exports git overrides, When a test file runs, Then it sees only the preload's git config and the prompt guard",
    () => {
      const run = spawnSync(process.execPath, ["test", SELF], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: spawnHeavyTimeout(),
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          [PROBE]: "1",
          GIT_EDITOR: "false",
          GIT_SEQUENCE_EDITOR: "false",
          GIT_DIR: "/nonexistent",
          GIT_CONFIG_PARAMETERS: "'core.editor=false'",
          GIT_TERMINAL_PROMPT: "0",
        },
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout + run.stderr).toContain(
        `seen=${JSON.stringify([
          "GIT_CONFIG_COUNT",
          "GIT_CONFIG_KEY_0",
          "GIT_CONFIG_KEY_1",
          "GIT_CONFIG_VALUE_0",
          "GIT_CONFIG_VALUE_1",
          "GIT_TERMINAL_PROMPT",
        ])}`,
      );
    },
    spawnHeavyTimeout(),
  );
}
