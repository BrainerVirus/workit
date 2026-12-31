// Which program runs shipped code in the tests. The suite starts the shipped CLI, hooks and
// installers as `node`, as a user's machine does. A Node of the supported
// version on PATH runs them; without one Bun does, under the name `node`, so
// development needs Bun alone. CI must prove the shipped code on Node: there a
// missing or old Node stops the run, except in a job that says
// WORKIT_TESTS_ON=bun because it starts no shipped code.
// WORKIT_TEST_PROGRAM=<file> puts the compiled program (docs/agents/compiled.md) in
// Node's place wherever a test starts one of Workit's own entry scripts.
// (Bun reports its own process.versions.node, so ask the PATH binary.)
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { SUPPORT_MATRIX } from "@/packages/workit-core/src/core/support-matrix";

const required = Number(SUPPORT_MATRIX.node.minimum);
/** The choice, for child processes: workers and nested runs neither ask nor print again. */
const RUNTIME_ENV = "WORKIT_TEST_RUNTIME";

/** The version of the `node` on PATH; null for none, or for Bun under that name (`bun run` does that). */
const nodeOnPath = (): string | null => {
  const probe = spawnSync("node", ["-p", "process.versions.bun ? '' : process.version"], {
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "", BUN_OPTIONS: "" },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 30_000,
  });
  return (probe.status === 0 && probe.stdout.trim()) || null;
};

/** Puts `file` in place in one step: parallel workers make the same one. */
const place = (file: string, make: (draft: string) => void): void => {
  const draft = `${file}.${process.pid}`;
  make(draft);
  renameSync(draft, file);
};

/** A folder whose `node` is this Bun, which acts as Node when started under that name. */
const bunAsNode = (): string => {
  const dir = path.resolve(import.meta.dir, "../../.cache/bun-as-node", Bun.version);
  if (process.platform === "win32") {
    mkdirSync(dir, { recursive: true });
    place(path.join(dir, "node.exe"), (draft) => linkSync(process.execPath, draft));
    return dir;
  }
  const inner = path.join(dir, "runtime", "node");
  mkdirSync(path.dirname(inner), { recursive: true });
  place(inner, (draft) => symlinkSync(process.execPath, draft));
  // Bun under the name node has no --version, which the shipped launchers ask for,
  // and without a HOME it would write its cache into the current directory.
  place(path.join(dir, "node"), (draft) => {
    writeFileSync(
      draft,
      `#!/bin/sh\ncase "$1" in -v | --version) echo ${process.version}; exit ;; esac\n[ -n "$HOME" ] || export BUN_RUNTIME_TRANSPILER_CACHE_PATH=0\nexec "${inner}" "$@"\n`,
    );
    chmodSync(draft, 0o755);
  });
  return dir;
};

/** The entry scripts the program stands in for (packages/workit-cli/src/program.ts). */
const ENTRY = /[\\/](?:dist[\\/](?:index|workit|workit-hook)\.js|bin[\\/]workit-hook\.mjs)$/;

/** A bundle of a test's own is smaller, a real one larger. */
const STAND_IN_BYTES = 1500;

/**
 * A folder whose `node` starts the program for Workit's entry scripts and the real Node for
 * everything else, as the launchers do: what has no package.json or runs from source
 * (WORKIT_BUN), and a test's few lines in the place of a bundle. `starts` gets a line for each start of the program, which takes no
 * --preload: the store guard (store-guard.ts) is not in it.
 */
const programAsNode = (program: string, node: string): string => {
  const dir = path.resolve(import.meta.dir, "../../.cache/program-as-node");
  const starts = path.join(dir, "starts");
  mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    // CreateProcess takes no script: a small program of Bun's in between.
    const source = path.join(dir, "node.ts");
    writeFileSync(
      source,
      `import { appendFileSync, existsSync, statSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const script = args[0] ?? "";
const bundle = script.replace(/bin([\\\\/])workit-hook\\.mjs$/, "dist$1workit-hook.js");
const own = ${ENTRY}.test(script) && !process.env.WORKIT_BUN && existsSync(path.join(bundle, "../../package.json")) && (statSync(bundle, { throwIfNoEntry: false })?.size ?? 0) > ${STAND_IN_BYTES};
if (own) appendFileSync(${JSON.stringify(starts)}, "1\\n");
const run = Bun.spawnSync([own ? ${JSON.stringify(program)} : ${JSON.stringify(node)}, ...args], { stdio: ["inherit", "inherit", "inherit"], env: { ...process.env, ...(own ? { BUN_OPTIONS: undefined } : {}) } });
process.exit(run.exitCode ?? 1);
`,
    );
    place(path.join(dir, "node.exe"), (draft) => {
      const built = spawnSync(
        process.execPath,
        ["build", "--compile", source, "--outfile", draft],
        { encoding: "utf8", timeout: 120_000 },
      );
      if (built.status !== 0) throw new Error(`no node.exe for the program: ${built.stderr}`);
      if (existsSync(`${draft}.exe`)) renameSync(`${draft}.exe`, draft);
    });
    return dir;
  }
  place(path.join(dir, "node"), (draft) => {
    writeFileSync(
      draft,
      `#!/bin/sh
case "$1" in
  */dist/index.js | */dist/workit.js | */dist/workit-hook.js) bundle=$1 ;;
  */bin/workit-hook.mjs) bundle=\${1%/bin/*}/dist/workit-hook.js ;;
  *) bundle= ;;
esac
if [ -z "\${WORKIT_BUN:-}" ] && [ -f "\${bundle%/dist/*}/package.json" ] && [ -n "$(find "$bundle" -size +${STAND_IN_BYTES}c 2>/dev/null)" ]; then
  echo 1 >>"${starts}"
  unset BUN_OPTIONS
  exec "${program}" "$@"
fi
exec "${node}" "$@"
`,
    );
    chmodSync(draft, 0o755);
  });
  return dir;
};

/** Puts `dir` first on PATH, for this process too. */
const firstOnPath = (dir: string): void => {
  process.env.PATH = `${dir}${path.delimiter}${process.env.PATH ?? ""}`;
  // Bun.which looks in the PATH this process started with, unless told another.
  const which = Bun.which;
  Bun.which = (command, options) => which(command, { PATH: process.env.PATH, ...options });
};

/** Whether real Node runs the shipped code: for a test about Node or npm itself. CI always has it. */
export const onNode = (): boolean => process.env[RUNTIME_ENV]?.startsWith("Node") === true;

/** Settles on Node or Bun for this process and its children, and says which. */
export const settleRuntime = (): void => {
  if (process.env[RUNTIME_ENV]) return;
  const forced = process.env.WORKIT_TESTS_ON === "bun";
  const found = forced ? null : nodeOnPath();
  const major = Number(/^v(\d+)\./.exec(found ?? "")?.[1] ?? 0);
  const program = process.env.WORKIT_TEST_PROGRAM;
  if (program && major >= required) {
    firstOnPath(programAsNode(path.resolve(program), Bun.which("node")!));
    process.env[RUNTIME_ENV] = `the compiled program ${program}`;
  } else if (major >= required) process.env[RUNTIME_ENV] = `Node ${found}`;
  else if (process.env.GITHUB_ACTIONS === "true" && !forced) {
    console.error(
      `workit tests need Node ${required}+ on PATH in CI (found ${found ?? "no node"}): ` +
        "add actions/setup-node to the job.",
    );
    process.exit(1);
  } else {
    firstOnPath(bunAsNode());
    const why = forced
      ? "WORKIT_TESTS_ON=bun"
      : `no Node ${required}+ on PATH${found ? `, only ${found}` : ""}`;
    process.env[RUNTIME_ENV] = `Bun ${Bun.version} as node (${why})`;
  }
  console.error(`workit tests: shipped code runs on ${process.env[RUNTIME_ENV]}`);
};
