// Which Workit contract the model got (docs/agents/eval.md): a small OpenCode
// plugin writes each model request to a file of the world, after Workit's own
// hooks, and the text in it must be the one the checkout under test renders. A
// run that tested another text (an old build, a world where a feature is off)
// is void.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { World } from "./scaffold";

const CAPTURE = `// workit-eval: the system text of every model request, as Workit's hooks left it.
import { appendFileSync } from "node:fs";
export default {
  id: "workit-eval-capture",
  setup: async (ctx) => {
    await ctx.session.hook("context", (event) => {
      const system = event.system.map((part) => part.text);
      const forwarded = event.options?.claudeCodeInstructions;
      appendFileSync(process.env.EVAL_CAPTURE_FILE, JSON.stringify([...system, forwarded]) + "\\n");
    });
  },
};
`;

/** The capture plugin's dir and the file it writes, both in the world and outside its repo. */
export const writeCapture = (world: World): { plugin: string; file: string } => {
  const plugin = path.join(world.dir, "capture");
  mkdirSync(plugin);
  writeFileSync(
    path.join(plugin, "package.json"),
    JSON.stringify({ name: "capture", version: "1.0.0", type: "module", main: "index.js" }),
  );
  writeFileSync(path.join(plugin, "index.js"), CAPTURE);
  return { plugin, file: path.join(world.dir, "requests.jsonl") };
};

const RENDER =
  "const { getWorkitBootstrap } = await import(process.argv.at(-2)); process.stdout.write(getWorkitBootstrap(process.argv.at(-1)));";

/** The contract block `checkout` renders for a session in `cwd` under the run's environment. */
export const contractOf = (checkout: string, cwd: string, env: Record<string, string>): string => {
  const source = path.join(checkout, "packages", "workit-opencode", "src", "bootstrap.ts");
  const run = spawnSync(process.execPath, ["-e", RENDER, source, cwd], {
    cwd: checkout,
    env,
    encoding: "utf8",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  if (run.status !== 0 || !run.stdout.includes("<workit-contract>"))
    throw new Error(`${checkout} renders no Workit contract: ${run.stderr.slice(0, 400)}`);
  return run.stdout;
};

const digest = (text: string): string =>
  createHash("sha256").update(text).digest("hex").slice(0, 12);

const BLOCK = /<workit-contract>[\s\S]*?<\/workit-contract>/gu;

/** The digest of the contract under test, and why the run did not test it (null: every request that held one held this one). */
export const contractProof = (
  file: string,
  expected: string,
): { contract: string; fault: string | null } => {
  const requests = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  const got = requests
    .flatMap((line) => JSON.parse(line) as unknown[])
    .flatMap((text) => (typeof text === "string" ? (text.match(BLOCK) ?? []) : []));
  const other = got.find((block) => block !== expected);
  const contract = digest(expected);
  if (requests.length === 0) return { contract, fault: "no model request was captured" };
  if (got.length === 0) return { contract, fault: "no model request held a Workit contract" };
  return {
    contract,
    fault:
      other === undefined
        ? null
        : `the model got contract ${digest(other)}, the checkout under test has ${contract}`,
  };
};
