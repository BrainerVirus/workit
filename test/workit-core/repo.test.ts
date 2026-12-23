import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { PLUGIN_ROOT } from "@/packages/workit-core/src/core/scripts";

test("changelog implementation is package-owned", () => {
  const expectedRoot = path.resolve(import.meta.dir, "..", "..", "packages", "workit-core");
  const port = path.join(PLUGIN_ROOT, "src", "core", "changelog.ts");
  expect(PLUGIN_ROOT).toBe(expectedRoot);
  expect(port.startsWith(`${PLUGIN_ROOT}${path.sep}`)).toBe(true);
  expect(port).not.toContain(".cursor/plugins");
  expect(existsSync(port)).toBe(true);
});
