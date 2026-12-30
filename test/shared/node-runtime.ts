// Which program runs shipped code in the tests. The suite starts the shipped CLI, hooks and
// installers as `node`, as a user's machine does. A Node of the supported
// version on PATH runs them; without one Bun does, under the name `node`, so
// development needs Bun alone. CI must prove the shipped code on Node: there a
// missing or old Node stops the run, except in a job that says
// WORKIT_TESTS_ON=bun because it starts no shipped code.
// (Bun reports its own process.versions.node, so ask the PATH binary.)
import { spawnSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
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

/** Whether real Node runs the shipped code: for a test about Node or npm itself. CI always has it. */
export const onNode = (): boolean => process.env[RUNTIME_ENV]?.startsWith("Node") === true;

/** Settles on Node or Bun for this process and its children, and says which. */
export const settleRuntime = (): void => {
  if (process.env[RUNTIME_ENV]) return;
  const forced = process.env.WORKIT_TESTS_ON === "bun";
  const found = forced ? null : nodeOnPath();
  const major = Number(/^v(\d+)\./.exec(found ?? "")?.[1] ?? 0);
  if (major >= required) process.env[RUNTIME_ENV] = `Node ${found}`;
  else if (process.env.GITHUB_ACTIONS === "true" && !forced) {
    console.error(
      `workit tests need Node ${required}+ on PATH in CI (found ${found ?? "no node"}): ` +
        "add actions/setup-node to the job.",
    );
    process.exit(1);
  } else {
    process.env.PATH = `${bunAsNode()}${path.delimiter}${process.env.PATH ?? ""}`;
    // Bun.which looks in the PATH this process started with, unless told another.
    const which = Bun.which;
    Bun.which = (command, options) => which(command, { PATH: process.env.PATH, ...options });
    const why = forced
      ? "WORKIT_TESTS_ON=bun"
      : `no Node ${required}+ on PATH${found ? `, only ${found}` : ""}`;
    process.env[RUNTIME_ENV] = `Bun ${Bun.version} as node (${why})`;
  }
  console.error(`workit tests: shipped code runs on ${process.env[RUNTIME_ENV]}`);
};
