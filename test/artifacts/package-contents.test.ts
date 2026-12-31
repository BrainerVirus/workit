import { expect, test } from "bun:test";
import path from "node:path";
import {
  listTarball,
  packWorkspacePackages,
  readTarballFile,
  REPO_ROOT,
  SLOW_TEST_TIMEOUT_MS,
} from "@/test/shared/helpers/packages";

// Package-content gate (PT-08 / PT-10 / RR-08 / #1254): adapter tarballs ship
// package-local JS + assets with no raw TS, core subpaths, or checkout paths.

const CORE = "@workit-dev/core";
const OPENCODE = "@workit-dev/opencode";
const CLI = "@workit-dev/cli";

/**
 * What a host puts in the place of an import, by the one file that has it. OpenCode's terminal app
 * hands its own drawing library to a plugin that names it; a copy of ours would draw into nothing,
 * so it is no dependency, and without it no field opens (src/tui/secret.ts).
 */
const HOST_GIVEN: Record<string, string> = {
  [`${OPENCODE}/dist/tui.js`]: "@opentui/core",
};

const byName = (packs: ReturnType<typeof packWorkspacePackages>, name: string) =>
  packs.find((p) => p.packageName === name)!;

// Files that are allowed to stay in a tarball even though they are `.ts`:
//
// - vendored upstream skill examples are documented test/vendor data, not
//   runtime entries of this project;
// - exactly one package-root `index.ts` (matched by full path equality, never by
//   basename or extension) is permitted as OpenCode's V2 directory-loader shim.
//   It is not a second runtime build: it only re-exports the single packed
//   bundle via `export { default } from "./dist/plugin.js"` so OpenCode's
//   directory entry resolves. Any other `.ts` path — a nested `index.ts`,
//   `dist/index.ts`, `src/index.ts`, anything else — is still rejected.
const ROOT_LOADER_SHIM = "index.ts";
const isAllowedTs = (entry: string) =>
  entry === ROOT_LOADER_SHIM ||
  ((entry.startsWith("assets/vendor/") || entry.startsWith("vendor/")) && entry.endsWith(".ts"));

const tsEntries = (tarball: string) =>
  listTarball(tarball).filter((e) => e.endsWith(".ts") && !isAllowedTs(e));

const distJs = (tarball: string, prefix = "dist/") =>
  listTarball(tarball).filter((e) => e.startsWith(prefix) && e.endsWith(".js"));

// Guard the `tsEntries` gate above: the root loader shim is the ONLY non-vendor
// exemption. A nested `index.ts` (or any other TS path) must stay rejected, so
// a future source tree renamed into the allowlist shape still fails the gate.
test(
  "runtime TS allowlist permits vendor examples and exactly the root loader shim",
  () => {
    expect(isAllowedTs(ROOT_LOADER_SHIM)).toBe(true);
    expect(isAllowedTs("assets/vendor/example.ts")).toBe(true);
    expect(isAllowedTs("vendor/example.ts")).toBe(true);
    for (const rejected of [
      "dist/index.ts",
      "src/index.ts",
      "v2/index.ts",
      "packages/index.ts",
      "assets/skills/index.ts",
      "assets/index.ts",
      "index.d.ts",
    ]) {
      expect(isAllowedTs(rejected), rejected).toBe(false);
    }
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "opencode tarball ships one bundled dist entry and no commands, templates or vendor trees",
  () => {
    const packs = packWorkspacePackages();
    const tarball = byName(packs, OPENCODE).tarball;
    const entries = listTarball(tarball);

    expect(entries).toContain("dist/plugin.js");
    expect(entries.some((e) => e.startsWith("assets/commands/"))).toBe(false);
    expect(entries.some((e) => e.startsWith("assets/templates/"))).toBe(false);
    expect(entries.some((e) => e.startsWith("assets/vendor/"))).toBe(false);
    expect(tsEntries(tarball)).toEqual([]);
    // The one allowed root `index.ts` is the V2 directory-loader shim, not a
    // second bundle: it re-exports the single packed dist entry asserted above.
    expect(readTarballFile(tarball, ROOT_LOADER_SHIM)).toContain('"./dist/plugin.js"');

    // CA-07: the SDK helper/schema runtime is bundled, so the packed entry has no
    // unresolved `@opencode-ai/plugin` import to resolve at load time.
    const pluginJs = readTarballFile(tarball, "dist/plugin.js");
    expect(pluginJs, "dist/plugin.js").not.toMatch(
      /(?:from\s+|import\s*\(\s*)\s*["']@opencode(?:-ai)?\/plugin["']/,
    );
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "cli tarball ships a code-split dist/index.js entry plus lazy chunks and bin (PT-10)",
  () => {
    const packs = packWorkspacePackages();
    const tarball = byName(packs, CLI).tarball;

    const jsEntries = distJs(tarball);
    expect(jsEntries).toContain("dist/index.js");
    expect(jsEntries.length).toBeGreaterThan(1);
    for (const file of jsEntries) {
      expect(
        file === "dist/index.js" || /^dist\/chunk-[a-z0-9]+\.js$/u.test(file),
        `unexpected CLI dist file ${file}`,
      ).toBe(true);
    }

    const entryJs = readTarballFile(tarball, "dist/index.js");
    expect(entryJs.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(Buffer.byteLength(entryJs, "utf8")).toBeLessThanOrEqual(64 * 1024);

    // Walk static imports from dist/index.js to prove cold startup never loads zod or ink.
    const seen = new Set<string>();
    const queue = ["dist/index.js"];
    let eagerBytes = 0;
    while (queue.length > 0) {
      const current = queue.shift() as string;
      if (seen.has(current)) continue;
      seen.add(current);
      const body = readTarballFile(tarball, current);
      eagerBytes += Buffer.byteLength(body, "utf8");
      expect(body, `${current} must not pull zod onto cold CLI startup`).not.toContain(
        "// node_modules/zod/",
      );
      expect(body, `${current} must not pull ink onto cold CLI startup`).not.toContain(
        "// node_modules/ink/",
      );
      for (const m of body.matchAll(
        /^(?:import|export)(?:\s+[\s\S]*?\s+from)?\s*["']\.\/([^"']+\.js)["']/gmu,
      )) {
        queue.push(`dist/${m[1]}`);
      }
    }
    expect(eagerBytes).toBeLessThanOrEqual(256 * 1024);

    const pkg = JSON.parse(readTarballFile(tarball, "package.json"));
    expect(pkg.bin.workit).toBe("dist/index.js");
    expect(tsEntries(tarball)).toEqual([]);
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "every workspace package bin entry is normalized without leading ./ and resolves inside its tarball",
  () => {
    const packs = packWorkspacePackages();
    for (const pack of packs) {
      const entries = new Set(listTarball(pack.tarball));
      const pkg = JSON.parse(readTarballFile(pack.tarball, "package.json")) as {
        bin?: string | Record<string, string>;
      };
      if (!pkg.bin) continue;
      const bins = typeof pkg.bin === "string" ? { [pack.packageName]: pkg.bin } : pkg.bin;
      for (const [name, target] of Object.entries(bins)) {
        expect(target.startsWith("./"), `${pack.packageName} bin[${name}]=${target}`).toBe(false);
        expect(target.startsWith("/"), `${pack.packageName} bin[${name}]=${target}`).toBe(false);
        expect(entries.has(target), `${pack.packageName} tarball missing bin ${target}`).toBe(true);
      }
    }
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "core tarball keeps its source package layout without legacy vendor shell (PT-08)",
  () => {
    const packs = packWorkspacePackages();
    const tarball = byName(packs, CORE).tarball;
    const entries = listTarball(tarball);

    for (const required of [
      "src/core.ts",
      "scripts/rewrite-workspace-deps.ts",
      "scripts/install-opencode-plugin.sh",
      "scripts/sync-runtime.sh",
      "templates/",
      "skills/",
    ]) {
      expect(
        entries.some((e) => e.startsWith(required)),
        required,
      ).toBe(true);
    }
    expect(entries.some((e) => e.includes("vendor/superpowers"))).toBe(false);
    expect(entries).not.toContain("scripts/verify-project.sh");
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "packed runtime JS imports no core source subpaths and no checkout paths",
  () => {
    const packs = packWorkspacePackages();
    const normalized = REPO_ROOT.split(path.sep).join("/");
    for (const pack of packs) {
      if (pack.packageName === CORE) continue; // source package ships src/*.ts by design
      for (const entry of distJs(pack.tarball)) {
        const js = readTarballFile(pack.tarball, entry);
        expect(js, `${pack.packageName}/${entry}`).not.toContain("@workit-dev/core/src/");
        // bun bakes relative `// packages/...` source comments (harmless), but no
        // absolute checkout or share paths may leak into packaged runtime JS.
        expect(js, `${pack.packageName}/${entry}`).not.toContain(normalized);
        expect(js, `${pack.packageName}/${entry}`).not.toContain(".local/share/workit");
      }
    }
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "packed runtime JS resolves only declared dependencies (RR-08)",
  () => {
    const packs = packWorkspacePackages();
    const nodeBuiltins = new Set([
      "node:assert",
      "node:async_hooks",
      "node:buffer",
      "node:child_process",
      "node:cluster",
      "node:console",
      "node:constants",
      "node:crypto",
      "node:dgram",
      "node:diagnostics_channel",
      "node:dns",
      "node:domain",
      "node:events",
      "node:fs",
      "node:http",
      "node:http2",
      "node:https",
      "node:inspector",
      "node:module",
      "node:net",
      "node:os",
      "node:path",
      "node:perf_hooks",
      "node:process",
      "node:punycode",
      "node:querystring",
      "node:readline",
      "node:repl",
      "node:stream",
      "node:string_decoder",
      "node:sys",
      "node:timers",
      "node:tls",
      "node:trace_events",
      "node:tty",
      "node:url",
      "node:util",
      "node:v8",
      "node:vm",
      "node:wasi",
      "node:worker_threads",
      "node:zlib",
    ]);
    for (const pack of packs) {
      if (pack.packageName === CORE) continue; // source package, not bundled JS
      const pkg = JSON.parse(readTarballFile(pack.tarball, "package.json"));
      const declared = new Set(Object.keys(pkg.dependencies ?? {}));
      for (const entry of distJs(pack.tarball)) {
        const js = readTarballFile(pack.tarball, entry);
        const found = new Set<string>();
        // Only literal string specifiers count as runtime dependency resolution;
        // bun's codegen for computed `import(expr)` is not a literal import.
        const re = /(?:from\s+|import\s*\(\s*)\s*["']([^"'\s]+)["']/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(js)) !== null) {
          const spec = m[1];
          if (spec.startsWith("node:") || nodeBuiltins.has(spec)) continue;
          if (spec.startsWith(".") || spec.startsWith("/")) continue;
          // @babel/parser (bundled into the CLI) has `... from 'some-module'`
          // inside an error-message template, not an import.
          if (spec === "some-module") continue;
          found.add(spec);
        }
        const undeclared = [...found].filter(
          (s) => !declared.has(s) && HOST_GIVEN[`${pack.packageName}/${entry}`] !== s,
        );
        expect(undeclared, `${pack.packageName}/${entry}`).toEqual([]);
      }
    }
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "adapter tarballs expose a top-level assets root and no runtime TypeScript",
  () => {
    const packs = packWorkspacePackages();
    for (const name of [OPENCODE, CLI]) {
      const tarball = byName(packs, name).tarball;
      expect(
        listTarball(tarball).some((e) => e.startsWith("assets/")),
        name,
      ).toBe(true);
      expect(tsEntries(tarball), name).toEqual([]);
    }
  },
  SLOW_TEST_TIMEOUT_MS,
);

// --- Finding: vendored content must be inert and internally consistent ---
// The opencode build copies the core vendor skill tree into assets/vendor with a
// filter that dropped only `.sh`, so executable shell/JS tools shipped alongside
// skill markdown that (after filtering) referenced them. Packaged vendor content
// must ship no executable or shebang file, and shipped vendor markdown must not
// point at files that the build filtered out (unless explicitly allowlisted as
// intentionally filtered operational tools).

// --- Tool-rename content gate: shipped prose names only live workit_* tools ---
// The orchestration tools are registered as workit_*; a live workflow_*
// reference in shipped skill/template/vendor markdown points at a tool that no
// longer exists.
const LIVE_LEGACY_TOOL = /\bworkflow_[a-z0-9_]+\b/;
const CONTENT_TREES = [
  "skills/",
  "templates/",
  "vendor/",
  "rules/",
  "assets/skills/",
  "assets/templates/",
  "assets/vendor/",
];

test(
  "shipped skill/template/vendor markdown has no live workflow_ tool references",
  () => {
    const packs = packWorkspacePackages();
    for (const pack of packs) {
      const offenders: string[] = [];
      for (const entry of listTarball(pack.tarball)) {
        if (!entry.endsWith(".md") && !entry.endsWith(".mdc")) continue;
        if (!CONTENT_TREES.some((tree) => entry.startsWith(tree))) continue;
        const md = readTarballFile(pack.tarball, entry);
        const stale = LIVE_LEGACY_TOOL.exec(md);
        if (stale) offenders.push(`${entry}: ${stale[0]}`);
      }
      expect(offenders, `${pack.packageName} ships stale workflow_ tool references`).toEqual([]);
    }
  },
  SLOW_TEST_TIMEOUT_MS,
);

test(
  "adapter tarballs ship no legacy vendor trees",
  () => {
    const packs = packWorkspacePackages();
    for (const pack of packs) {
      const entries = listTarball(pack.tarball);
      expect(
        entries.some((e) => e.includes("vendor/superpowers")),
        pack.packageName,
      ).toBe(false);
      expect(
        entries.some((e) => e.startsWith("assets/vendor/")),
        pack.packageName,
      ).toBe(false);
    }
  },
  SLOW_TEST_TIMEOUT_MS,
);
