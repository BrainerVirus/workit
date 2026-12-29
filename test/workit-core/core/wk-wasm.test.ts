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

      const segs = wasm.words("git status | grep modified", { spans: true });
      expect(segs).toHaveLength(2);
      expect(segs[0]?.words).toEqual(["git", "status"]);
      expect(segs[0]?.pipe).toBe(true);
      expect(segs[1]?.words).toEqual(["grep", "modified"]);

      const zeroBudget = wasm.words("echo hi", { budget: 0 });
      expect(zeroBudget.some((s) => typeof s.unanalyzable === "string")).toBe(true);

      const badUtf8Words = wasm.words(new Uint8Array([0xff, 0xfe]));
      expect(badUtf8Words[0]?.unanalyzable).toBe("invalid UTF-8 input");

      const bogusHost = wasm.prefilter(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "ls -la" },
        }),
        { host: "bogus" as unknown as "claude-code" },
      );
      expect(bogusHost.decision).toBe("needs-runtime");
      expect("reason" in bogusHost ? bogusHost.reason : null).toBe("invalid_host");

      const bogusDialectWords = wasm.words("echo hi", {
        dialect: "cmd" as unknown as "posix",
      });
      expect(bogusDialectWords[0]?.unanalyzable).toBe("invalid dialect");

      const bogusDialectJudge = wasm.judge("git status", {
        dialect: "cmd" as unknown as "posix",
      });
      expect(bogusDialectJudge.error).toBe("invalid dialect");

      const gen = wasm.instanceGeneration;
      wasm.reinstantiate();
      expect(wasm.instanceGeneration).toBe(gen + 1);
    } finally {
      wasm.dispose();
    }
  },
);
