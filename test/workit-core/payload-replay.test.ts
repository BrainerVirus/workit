// S17 invalid_input rate: realistic agent payloads (flat, aliased,
// stringified) replayed against one branch
// task through every host's parse path and the engine. None is rejected for
// shape.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  TaskStore,
  WorkitCore,
  parseAdvertisedOperation,
  type OperationFamily,
} from "@/packages/workit-core/src/core";
import { main } from "@/packages/workit-cli/src/main";
import { REMOVED_FAMILIES } from "@/packages/workit-core/src/core/task-removed";
import type { Host } from "@/packages/workit-core/src/core/task-contract";

type Payload<F = OperationFamily> = { name: string; family: F; input: Record<string, unknown> };
const { payloads: replayed } = JSON.parse(
  readFileSync(path.join(import.meta.dir, "../fixtures/agent-payloads/replay.json"), "utf8"),
) as { payloads: Payload<string>[] };
const removed = replayed.filter(({ family }) => Object.hasOwn(REMOVED_FAMILIES, family));
const payloads = replayed.filter((payload) => !removed.includes(payload)) as Payload[];

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test.each<Host>(["opencode", "cursor", "pi", "workit_cli"])(
  "%s: every realistic agent payload is accepted for shape (0 invalid_input)",
  (host) => {
    const root = mkdtempSync(path.join(tmpdir(), "workit-replay-"));
    roots.push(root);
    spawnSync("git", ["init", "-q", "-b", "feature/replay"], { cwd: root });
    spawnSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "i"],
      { cwd: root },
    );
    const core = new WorkitCore(new TaskStore(root), {
      root,
      caller: { host, actor: "agent-session" },
      callerAttested: true,
      capabilities: [],
      constraints: [],
      now: "2026-01-01T00:00:00Z",
    });
    const rejected: string[] = [];
    for (const payload of payloads) {
      // The host-side parse every adapter runs before the engine.
      const parsed = parseAdvertisedOperation(payload.family, payload.input, host);
      if (!parsed.ok) {
        rejected.push(`${payload.name}: host parse ${JSON.stringify(parsed.details)}`);
        continue;
      }
      const run = core[payload.family] as unknown as (input: unknown) => {
        ok: boolean;
        code?: string;
        details?: unknown;
      };
      const result = run.call(core, parsed.data);
      if (!result.ok)
        rejected.push(`${payload.name}: ${result.code} ${JSON.stringify(result.details)}`);
    }
    expect(rejected).toEqual([]);
    expect(payloads.length).toBeGreaterThanOrEqual(7);
  },
);

test("an old payload of each removed family gets one line: gone since 4.0, and what to use", async () => {
  expect(removed.map(({ family }) => family).toSorted()).toEqual(["evidence", "policy", "state"]);
  for (const { family, input } of removed) {
    let stderr = "";
    const code = await main([family, String(input.action), "--payload", JSON.stringify(input)], {
      cwd: tmpdir(),
      stdout: () => {},
      stderr: (text) => void (stderr += text),
    });
    expect(code, family).toBe(2);
    expect(stderr.trim().split("\n"), family).toHaveLength(1);
    expect(stderr).toContain(`workit ${family} is gone since 4.0: ${REMOVED_FAMILIES[family]}`);
  }
});
