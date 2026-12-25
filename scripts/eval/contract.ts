// Which Workit contract the model got (docs/agents/eval.md): the text in each
// request the guard saw (guard.ts) must be the one the checkout under test
// renders. A run that tested another text (an old build, a world where a
// feature is off) is void.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import type { Seen } from "./guard";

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

/**
 * The digest of the contract under test, and why the run did not test it. Null
 * only when every request of the lead's loop held that contract, and no request
 * of any session held another.
 */
export const contractProof = (
  { contexts, requests, cut }: Seen,
  expected: string,
): { contract: string; fault: string | null } => {
  const contract = digest(expected);
  const blocks = contexts.map(({ session, text }) => ({
    session,
    // A part that is no text comes out of the capture as null.
    held: text.flatMap((part) => part?.match(BLOCK) ?? []),
  }));
  // The lead's session asks first; a subagent has its own and gets no contract.
  const lead = blocks.filter(({ session }) => session === blocks[0]?.session);
  const other = blocks.flatMap(({ held }) => held).find((block) => block !== expected);
  const without = lead.filter(({ held }) => held.length === 0).length;
  const fault = (): string | null => {
    if (cut > 0) return "a captured model request is cut: what the model got is not known";
    if (contexts.length === 0) return "no model request was captured";
    if (requests.length === 0) return "no model request went through the guard";
    if (other !== undefined)
      return `the model got contract ${digest(other)}, the checkout under test has ${contract}`;
    return without > 0
      ? `${without} of the lead's ${lead.length} model request(s) held no Workit contract`
      : null;
  };
  return { contract, fault: fault() };
};
