// Retro W2.35: a host lists an agent as running while any background command
// it started lives, so the worker orders (and every agent that gets none) tell it to stop them.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { WORKER_ORDERS } from "@/packages/workit-core/src/worker-orders";

const ROOT = path.resolve(import.meta.dir, "../..");
const RULE = "wait for or stop every background command you started";

test("Given the worker orders, When they are read, Then they tell every worker to stop its background commands before the report", () => {
  expect(WORKER_ORDERS).toContain(RULE);
});

// The babysitter and decider get no worker orders, so their own files carry the rule.
test.each([
  ["packages/workit-claude-code/agents/babysitter.md"],
  ["packages/workit-codex/agents/workit-babysitter.toml"],
])(
  "Given the agent definition %s, When it is read, Then it tells the agent to stop its background commands before the final report",
  (file) => {
    expect(readFileSync(path.join(ROOT, file), "utf8")).toContain(RULE);
  },
);

test.each([
  ["packages/workit-core/skills/workit-fanout/SKILL.md"],
  ["packages/workit-cursor/skills/workit-fanout/SKILL.md"],
])(
  "Given the fanout skill %s, When step 5 is read, Then it tells the lead to stop a worker whose final report arrived",
  (file) => {
    const text = readFileSync(path.join(ROOT, file), "utf8");
    const step5 = text.slice(text.indexOf("\n5. "), text.indexOf("\n6. "));
    expect(step5).toContain("stop a finished one when its");
    expect(step5).toContain("TaskStop");
  },
);
