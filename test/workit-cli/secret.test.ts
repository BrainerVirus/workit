// `workit secret set`: whether an agent may ask for a secret in the hidden field.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "@/packages/workit-cli/src/verbs/secret";

const before = { config: process.env.WORKIT_CONFIG_DIR, legacy: process.env.WORKIT_CONFIG };
let root = "";
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "workit-secret-cli-"));
  delete process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG_DIR = root;
  mkdirSync(path.join(root, "own"));
  writeFileSync(
    path.join(root, "workspaces.json"),
    JSON.stringify({ workspaces: [{ name: "own", glob: `${path.join(root, "own")}*` }] }),
  );
});
afterEach(() => {
  if (before.config === undefined) delete process.env.WORKIT_CONFIG_DIR;
  else process.env.WORKIT_CONFIG_DIR = before.config;
  if (before.legacy !== undefined) process.env.WORKIT_CONFIG = before.legacy;
});

const secret = async (args: string[], cwd = root) => {
  let [out, err] = ["", ""];
  const io = {
    cwd,
    env: process.env,
    stdout: (text: string) => (out += text),
    stderr: (text: string) => (err += text),
  };
  return { code: await run(args, io as never), text: out + err };
};

const ASK = ["run", "--name", "a code", "--why", "it asks", "--", "true"];

test("Given no setting, Then it is on; a workspace can turn it off for itself, and a general one does not hide that", async () => {
  const own = path.join(root, "own");
  expect((await secret([])).text).toContain("secret field: on");
  expect((await secret(["set", "off", "--workspace"], own)).text).toContain("off in own");
  expect((await secret([])).text).toContain("secret field: on");
  expect((await secret(["set", "on"], own)).text).toContain("has its own: off");
  // No page opens there, and the agent is told not to ask in the chat.
  const asked = await secret(ASK, own);
  expect(asked.code).toBe(3);
  expect(asked.text).toContain("turned the secret field off");
});

test("Given a setting that nobody can read, Then nothing opens", async () => {
  writeFileSync(path.join(root, "config.json"), JSON.stringify({ secretField: "maybe" }));
  expect((await secret([])).text).toContain("secret field: off");
  writeFileSync(path.join(root, "config.json"), "{ broken");
  expect((await secret(ASK)).text).toContain("turned the secret field off");
});

test("Given a mode that does not exist, or --workspace alone or outside of any, Then nothing changes", async () => {
  for (const args of [["set", "maybe"], ["--workspace"], ["set", "off", "--workspace"]])
    expect((await secret(args)).code).not.toBe(0);
  expect((await secret([])).text).toContain("secret field: on");
});
