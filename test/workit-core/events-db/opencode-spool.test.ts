// docs/specs/events-db.md#hook-denials: OpenCode denies from its own plugin
// code, not through dispatchHook, so its deny path spools the line itself.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DENY_HOSTS,
  DENY_SPOOL_FILE,
  denyRuleId,
} from "@/packages/workit-core/src/hooks/deny-spool";
import { evaluateShellPermission } from "@/packages/workit-opencode/src/v2/permissions";

const state = mkdtempSync(path.join(tmpdir(), "wk-events-opencode-"));
const root = mkdtempSync(path.join(tmpdir(), "wk-events-opencode-root-"));
const spool = path.join(state, DENY_SPOOL_FILE);
const saved = process.env.WORKIT_STATE_DIR;
beforeAll(() => {
  process.env.WORKIT_STATE_DIR = state;
});
afterAll(() => {
  if (saved === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = saved;
  rmSync(state, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

const shell = (command: string) => {
  const event = { action: "shell", resources: [command], effect: "allow", message: undefined };
  evaluateShellPermission(root, event);
  return event.effect;
};

const lines = () =>
  existsSync(spool) ? readFileSync(spool, "utf8").split("\n").filter(Boolean) : [];

test("G the OpenCode plugin, W it allows a shell call, T nothing is spooled; W it denies one, T one numeric line names OpenCode and the rule", () => {
  expect(shell("ls")).toBe("allow");
  expect(lines()).toEqual([]);

  // A write a workit youtrack call carries is denied naming it (an unmapped one is asked, #1149).
  expect(shell("ytrack issue comment X-1 --body hi")).toBe("deny");
  const [line] = lines();
  expect(lines()).toHaveLength(1);
  const [, host, rule] = line.split(" ").map(Number);
  expect(line).toMatch(/^\d+ \d+ \d+$/u);
  expect(host).toBe((DENY_HOSTS as readonly string[]).indexOf("opencode"));
  expect(rule).toBe(denyRuleId("A raw ytrack write"));
});
