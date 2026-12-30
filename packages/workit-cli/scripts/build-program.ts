#!/usr/bin/env bun
// Compiles Workit's command and hooks ahead of time into one executable for the
// system this runs on: `bun packages/workit-cli/scripts/build-program.ts <outfile>`
// (docs/agents/compiled.md). Bun compiles for its own system alone, so CI builds
// each on a runner of that system.
import { mkdirSync, statSync } from "node:fs";
import path from "node:path";

const entry = path.resolve(import.meta.dir, "..", "src", "program.ts");
const outfile = path.resolve(
  process.argv[2] ?? `workit-program${process.platform === "win32" ? ".exe" : ""}`,
);
mkdirSync(path.dirname(outfile), { recursive: true });

/**
 * What only Bun has. Workit's code also runs on Node, so it can use none of it but
 * bun:sqlite; the compiler alone would keep all of it for one computed name.
 */
const BUN_ONLY = (
  "native-addons ffi bundler macros test inspector profiler image archive sql redis s3 " +
  "html-rewriter webview shell serve http3 udp webassembly password yaml toml json5 jsonl xml " +
  "markdown cron secrets fs-router terminal csrf cookie color glob diff plugin module-graph"
).split(" ");

const result = await Bun.build({
  entrypoints: [entry],
  minify: false,
  compile: { aot: true, outfile, trim: { remove: BUN_ONLY } },
  plugins: [
    {
      name: "no-native-addon",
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
      },
    },
  ],
});
if (!result.success) {
  for (const log of result.logs) console.error(String(log));
  process.exit(1);
}
console.log(`program: ${outfile} (${statSync(outfile).size} bytes)`);
