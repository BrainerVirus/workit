// `workit breaks`: the setting of a long session's compaction at a good moment.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "@/packages/workit-cli/src/verbs/breaks";

const before = { config: process.env.WORKIT_CONFIG_DIR, legacy: process.env.WORKIT_CONFIG };
let root = "";
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "workit-breaks-cli-"));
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

const breaks = async (args: string[], cwd = root) => {
  let [out, err] = ["", ""];
  const io = {
    cwd,
    env: process.env,
    stdout: (text: string) => (out += text),
    stderr: (text: string) => (err += text),
  };
  return { code: await run(args, io as never), text: out + err };
};

test("Given no setting, Then it says auto; a mode set for one workspace counts there alone, and a general one does not hide it", async () => {
  const own = path.join(root, "own");
  expect((await breaks([])).text).toContain("breaks: auto");
  expect((await breaks(["--set", "ask", "--workspace"], own)).text).toContain("ask in own");
  expect((await breaks([], own)).text).toContain("breaks: ask");
  expect((await breaks([])).text).toContain("breaks: auto");
  expect((await breaks(["--set", "off"], own)).text).toContain("has its own: ask");
  expect((await breaks([])).text).toContain("breaks: off");
});

test("Given a mode that does not exist, --workspace alone or outside of any, Then it is refused and nothing changes", async () => {
  expect(await breaks(["--set", "always"])).toMatchObject({ code: expect.any(Number) });
  for (const args of [["--set", "always"], ["--workspace"], ["--set", "auto", "--workspace"]])
    expect((await breaks(args)).code).not.toBe(0);
  expect((await breaks([])).text).toContain("breaks: auto");
});
