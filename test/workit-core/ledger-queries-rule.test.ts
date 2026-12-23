// The repo rule `ledger-queries` (scripts/repo-rules/plugin.mts): a package file
// asks the ledger a named question, and never reads the file itself.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/scripts/repo-rules/check.mts";

const root = mkdtempSync(path.join(os.tmpdir(), "wk-ledger-rule-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("G a new caller of the whole ledger, one beyond the named exceptions, and a query, W the repo rules run, T all but the query and the exception are reported", () => {
  const files: Record<string, string> = {
    // The shape every caller had before the named queries.
    "packages/workit-core/src/hooks/nudge.ts": `import { readLedger } from "../ledger";
export const rows = (cwd: string) => readLedger(cwd);
`,
    "packages/workit-cli/src/verbs/gc.ts": `import * as ledger from "@workit-dev/core/src/ledger-file";
export const named = (cwd: string) => ledger.readLedger(cwd);
export const another = (cwd: string) => ledger.readLedger(cwd);
`,
    "packages/workit-core/src/hooks/raw.ts": `import fs from "node:fs";
import { ledgerPath, readLedger as whole } from "../ledger";
export const rows = (cwd: string) => {
  const file = ledgerPath(cwd);
  return file.ok ? fs.readFileSync(file.value, "utf8") : whole;
};
`,
    "packages/workit-core/src/hooks/stop.ts": `import { branchRows } from "../ledger-queries";
export const mine = (cwd: string) => branchRows(cwd, "feature/x");
`,
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  const baseline = path.join(root, "baseline.json");
  writeFileSync(baseline, "{}\n");
  const lines: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  expect(main(["--root", root, "--baseline", baseline], io)).toBe(1);
  const hits = lines.flatMap(
    (line) => /^(\S+:\d+):\d+ workit\/ledger-queries/u.exec(line)?.[1] ?? [],
  );
  expect(hits.toSorted()).toEqual([
    "packages/workit-cli/src/verbs/gc.ts:3",
    "packages/workit-core/src/hooks/nudge.ts:2",
    "packages/workit-core/src/hooks/raw.ts:2",
    "packages/workit-core/src/hooks/raw.ts:5",
  ]);
  expect(lines.join("\n")).toContain("ledger-queries.ts");
});
