import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  rawAction,
  rawInvocations,
  type RawAction,
  type RawInvocation,
} from "@/packages/workit-core/src/hooks/raw-git";
import {
  ShellAnalysisError,
  type ShellDialect,
} from "@/packages/workit-core/src/hooks/shell-words";

type FixtureCase = {
  name: string;
  dialect: ShellDialect;
  command: string;
  analysisError?: boolean;
  invocations: RawInvocation[];
  actions: Array<RawAction | null>;
};

const fixture: { cases: FixtureCase[] } = JSON.parse(
  readFileSync(path.resolve(import.meta.dir, "../../../test/fixtures/raw-git.json"), "utf8"),
);

const normalizeInvocation = (inv: RawInvocation): Record<string, unknown> => {
  const out: Record<string, unknown> = { tool: inv.tool };
  if (inv.dir !== undefined) {
    out.dir = typeof inv.dir === "string" ? inv.dir.replaceAll("\\", "/") : inv.dir;
  }
  out.args = inv.args;
  if (inv.config && inv.config.length > 0) out.config = inv.config;
  if (inv.env && Object.keys(inv.env).length > 0) out.env = inv.env;
  if (inv.stdin !== undefined) out.stdin = inv.stdin;
  if (inv.expanded !== undefined) out.expanded = inv.expanded;
  return out;
};

test("G the shared raw-git fixture, W TypeScript classifies every case, T it matches the shared fixture expectations", () => {
  for (const item of fixture.cases) {
    if (item.analysisError) {
      expect(
        () => rawInvocations(item.command, item.dialect),
        `${item.name}: analysisError`,
      ).toThrow(ShellAnalysisError);
      continue;
    }
    const invs = rawInvocations(item.command, item.dialect);
    expect(invs.map(normalizeInvocation), `${item.name}: invocations`).toEqual(
      item.invocations.map(normalizeInvocation),
    );
    expect(
      invs.map((inv) => rawAction(inv)),
      `${item.name}: actions`,
    ).toEqual(item.actions);
  }
});
