import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { loadWkWasmFromFile } from "@/packages/workit-core/src/core/wk-wasm";
import type { ShellDialect } from "@/packages/workit-core/src/hooks/shell-words";

const repoRoot = path.resolve(import.meta.dir, "../../..");
const defaultWasm = path.join(repoRoot, "target/wasm32-unknown-unknown/release/wk_wasm.wasm");
const wasmPath = process.env.WORKIT_WASM_PATH ?? defaultWasm;
const hasWasm = existsSync(wasmPath);

const readFixture = (name: string): unknown =>
  JSON.parse(readFileSync(path.join(repoRoot, "test/fixtures", name), "utf8"));

test.skipIf(!hasWasm)(
  "G the release wk-wasm module, W Bun runs all shared hook fixtures through WkWasm, T every prefilter, delivery-verb and raw-git answer matches",
  () => {
    const wasm = loadWkWasmFromFile(wasmPath);
    try {
      const delivery = readFixture("delivery-verbs.json") as {
        cases: Array<{
          name: string;
          dialect: ShellDialect;
          command: string;
          allowed: boolean;
          bypass: boolean;
          userOnly: string[] | null;
          asked: { verb: string; plain: boolean } | null;
          depthError: boolean;
        }>;
      };

      for (const item of delivery.cases) {
        const res = wasm.judge(item.command, { dialect: item.dialect });
        if (item.dialect === "posix") {
          expect(res.allowedWorkit, `${item.name}: allowed`).toBe(item.allowed);
        }
        expect(res.bypassFlag !== null, `${item.name}: bypass`).toBe(item.bypass);
        expect(res.userOnly, `${item.name}: userOnly`).toEqual(item.userOnly);
        expect(res.scriptDepthExceeded, `${item.name}: depthError`).toBe(item.depthError);
        if (!item.depthError) {
          expect(res.asked, `${item.name}: asked`).toEqual(item.asked);
        }
      }

      const rawGit = readFixture("raw-git.json") as {
        cases: Array<{
          name: string;
          dialect: ShellDialect;
          command: string;
          analysisError?: boolean;
          invocations: unknown[];
          actions: unknown[];
        }>;
      };

      for (const item of rawGit.cases) {
        const res = wasm.judge(item.command, { dialect: item.dialect, home: "/home/tester" });
        if (item.analysisError) {
          expect(typeof res.rawAnalysisError, `${item.name}: analysisError`).toBe("string");
          continue;
        }
        expect(res.rawAnalysisError, `${item.name}: rawAnalysisError`).toBeNull();
        expect(res.rawInvocations, `${item.name}: invocations`).toEqual(item.invocations);
        expect(res.rawActions, `${item.name}: actions`).toEqual(item.actions);
      }

      const pre = wasm.prefilter(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "ls -la" },
        }),
      );
      expect(pre.decision).toBe("fast-allow");

      const late = wasm.prefilter(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "git push origin main" },
        }),
        { late: true },
      );
      expect(late.decision).toBe("late-deny");

      const capped = wasm.judge("git push origin main", { maxBytes: 4 });
      expect(capped.error).toBe("input exceeds byte limit");

      const gen = wasm.instanceGeneration;
      wasm.reinstantiate();
      expect(wasm.instanceGeneration).toBe(gen + 1);
    } finally {
      wasm.dispose();
    }
  },
);
