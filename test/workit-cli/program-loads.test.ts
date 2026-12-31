// The compiled program holds only what the compiler can follow (docs/agents/compiled.md).
import { expect, test } from "bun:test";
import {
  computedLoads,
  KNOWN,
  programModules,
  unknownLoads,
} from "@/packages/workit-cli/scripts/program-loads";
import { COMPILED_PARTS } from "@/packages/workit-core/src/core/compiled";

test("Given the source of the compiled program, Then every load it cannot follow is explained, and each named part is one it holds", async () => {
  const modules = await programModules();
  expect(modules.length).toBeGreaterThan(500);
  expect(unknownLoads(modules)).toEqual([]);
  const parts = Object.values(KNOWN).flatMap((known) =>
    Object.values(known).flatMap((why) => /^COMPILED_PARTS: ([\w.-]+)/.exec(why)?.[1] ?? []),
  );
  expect([...new Set(parts)].toSorted()).toEqual([...COMPILED_PARTS].toSorted());
}, 60_000);

test.each([
  ["const m = await import(name);", ["import(name)"]],
  ["await import(new URL('guard.js', import.meta.url).href);", 1],
  ["await import(`./${name}.js`);", 1],
  ["const m = require(file);", ["require(file)"]],
  ["createRequire(import.meta.url)(file);", ["createRequire(import.meta.url)"]],
  ["process.getBuiltinModule(id);", 1],
  ["(process.getBuiltinModule as (id: string) => unknown)(id);", 1],
  ["await import('./guard'); require('node:fs'); process.getBuiltinModule('node:sqlite');", 0],
  ["import(`./guard`); // import(name)", 0],
])("computedLoads(%p) finds %p", (source, wanted) => {
  const found = computedLoads("x.ts", source).map(({ text }) => text);
  if (typeof wanted === "number") expect(found).toHaveLength(wanted);
  else expect(found).toEqual(wanted);
});
