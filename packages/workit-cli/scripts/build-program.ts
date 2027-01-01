#!/usr/bin/env bun
// Compiles Workit's command and hooks ahead of time into one executable for the
// system this runs on (docs/agents/compiled.md):
//
//   bun packages/workit-cli/scripts/build-program.ts [<outfile>] [--version <x.y.z>]
//
// Bun compiles for its own system alone, so CI builds each on a runner of that
// system. `--version` stamps a release's version in place of the checkout's.
// It fails on a load the program cannot follow (program-loads.ts): it would throw at
// run time, and a guard that is not there lets calls pass.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pageHtml } from "../../workit-mcp/src/card/page";
import { programModules, unknownLoads } from "./program-loads";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { version: { type: "string" } },
});
const unknown = unknownLoads(await programModules());
if (unknown.length > 0) {
  for (const { file, line, text } of unknown) console.error(`packages/${file}:${line}: ${text}`);
  console.error(
    "Each of these loads a module in a way the compiled program cannot follow, so there it throws. Load it by a constant path, or name it in COMPILED_PARTS (packages/workit-core/src/core/compiled.ts), take it from compiledPart() and explain the line in KNOWN (packages/workit-cli/scripts/program-loads.ts).",
  );
  process.exit(1);
}
const packages = path.resolve(import.meta.dir, "../..");
const outfile = path.resolve(
  positionals[0] ?? `workit-program${process.platform === "win32" ? ".exe" : ""}`,
);
mkdirSync(path.dirname(outfile), { recursive: true });

/**
 * What only Bun has. Workit's code also runs on Node, so it can use none of it but
 * bun:sqlite; the compiler alone would keep all of it for one computed name.
 */
const BUN_ONLY = (
  "native-addons ffi bundler macros test inspector profiler image archive sql redis s3 " +
  "html-rewriter webview shell serve http3 udp password yaml toml json5 jsonl xml " +
  "markdown cron secrets fs-router terminal csrf cookie color glob diff plugin module-graph"
).split(" ");

/** The compiler runs no macro, so the page of T3 Code's card is put in here. */
const PAGE = 'import { pageHtml } from "./page" with { type: "macro" };';
const withPage = (source: string): string => {
  if (!source.includes(PAGE)) throw new Error(`workit-mcp/src/card/card.ts has no longer: ${PAGE}`);
  return source.replace(
    PAGE,
    () => `const pageHtml = (): string => ${JSON.stringify(pageHtml())};`,
  );
};

const result = await Bun.build({
  entrypoints: [path.join(packages, "workit-cli/src/program.ts")],
  minify: false,
  // A project's .env and bunfig.toml are its own: they are not for Workit.
  compile: {
    aot: true,
    outfile,
    trim: { remove: BUN_ONLY },
    autoloadDotenv: false,
    autoloadBunfig: false,
  },
  plugins: [
    {
      name: "workit-program",
      setup(build) {
        // The npm packages carry no native add-on either: @openclaw/fs-safe goes
        // on without it, and both run the same code.
        build.onResolve({ filter: /^@openclaw\/fs-safe-(?:linux|darwin|win32)-/ }, () => ({
          path: "absent",
          namespace: "no-native-addon",
        }));
        build.onLoad({ filter: /.*/, namespace: "no-native-addon" }, () => ({
          contents: 'throw new Error("not in this program");',
          loader: "js",
        }));
        build.onLoad(
          { filter: /[\\/]workit-mcp[\\/]src[\\/]card[\\/]card\.ts$/ },
          ({ path: file }) => ({
            contents: withPage(readFileSync(file, "utf8")),
            loader: "ts",
          }),
        );
        const version = values.version;
        if (version)
          build.onLoad({ filter: /[\\/]workit-[a-z-]+[\\/]package\.json$/ }, ({ path: file }) => ({
            contents: JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), version }),
            loader: "json",
          }));
      },
    },
  ],
});
if (!result.success) {
  for (const log of result.logs) console.error(String(log));
  process.exit(1);
}
console.log(`program: ${outfile} (${statSync(outfile).size} bytes)`);
