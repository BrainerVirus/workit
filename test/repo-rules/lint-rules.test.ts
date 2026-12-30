// The rules `bun lint` has on, against the stored list: a Bun update that drops
// or adds one shows here, not in silence. After a change on purpose:
// `bun test test/repo-rules/lint-rules.test.ts -u`.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { REPO_ROOT } from "@/test/shared/helpers/packages";

type Setting = string | [string, ...unknown[]];

test("the active lint rules are the stored ones", () => {
  const run = spawnSync(process.execPath, ["lint", "--no-script", "--print-config"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
  });
  const { rules } = JSON.parse(run.stdout) as { rules: Record<string, Setting> };
  const active = Object.entries(rules)
    .map(([rule, set]) => `${rule}: ${typeof set === "string" ? set : set[0]}`)
    .filter((line) => !line.endsWith(": allow"))
    .toSorted();
  expect(active.join("\n")).toMatchSnapshot();
});
