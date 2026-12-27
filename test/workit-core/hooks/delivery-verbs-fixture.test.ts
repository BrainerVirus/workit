import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  askedWorkitCall,
  isAllowedWorkitCommand,
  userOnlyWorkitCall,
  workitBypassFlag,
} from "@/packages/workit-core/src/hooks/delivery-verbs";
import { ScriptDepthError } from "@/packages/workit-core/src/hooks/shell-wrappers";
import type { ShellDialect } from "@/packages/workit-core/src/hooks/shell-words";

type FixtureCase = {
  name: string;
  dialect: ShellDialect;
  command: string;
  allowed: boolean;
  bypass: boolean;
  userOnly: string[] | null;
  asked: { verb: string; plain: boolean } | null;
  depthError: boolean;
};

const fixture: { cases: FixtureCase[] } = JSON.parse(
  readFileSync(path.resolve(import.meta.dir, "../../../test/fixtures/delivery-verbs.json"), "utf8"),
);

test("G the shared delivery-verbs fixture, W TypeScript judges every case, T it matches the shared fixture expectations", () => {
  for (const item of fixture.cases) {
    if (item.dialect === "posix") {
      expect(isAllowedWorkitCommand(item.command), `${item.name}: allowed`).toBe(item.allowed);
    }
    expect(workitBypassFlag(item.command, item.dialect) !== null, `${item.name}: bypass`).toBe(
      item.bypass,
    );
    expect(userOnlyWorkitCall(item.command, item.dialect), `${item.name}: userOnly`).toEqual(
      item.userOnly,
    );
    if (item.depthError) {
      expect(() => askedWorkitCall(item.command, item.dialect), `${item.name}: depthError`).toThrow(
        ScriptDepthError,
      );
    } else {
      expect(askedWorkitCall(item.command, item.dialect), `${item.name}: asked`).toEqual(
        item.asked,
      );
    }
  }
});
