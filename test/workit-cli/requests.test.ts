// `workit requests`: the open ones, all of them, one dropped by its id, and the
// messages of the last week beside what was taken down from each.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { appendHookObserved } from "@/packages/workit-core/src/ledger";

const dirs: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const add = (root: string, type: string, row: Record<string, unknown>) =>
  appendHookObserved(root, {
    type: `request.${type}`,
    actor: { host: "opencode", session: "s-a", agentId: null },
    ...row,
  });
const repo = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-requests-cli-"));
  dirs.push(root);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  return root;
};
/** One message with two requests, one with none, one that nobody read. */
const filled = (): string => {
  const root = repo();
  add(root, "message", { message: "m1", text: "add a menu\nand a footer" });
  add(root, "asked", { message: "m1", item: "a1b2c3d4e5f6", words: "add a menu" });
  add(root, "asked", { message: "m1", item: "b1b2c3d4e5f6", words: "and a footer" });
  add(root, "read", { message: "m1", how: "read", refused: 1 });
  add(root, "message", { message: "m2", text: "thanks" });
  add(root, "read", { message: "m2", how: "read" });
  add(root, "message", { message: "m3", text: "fix the login" });
  add(root, "read", { message: "m3", how: "failed", why: "error" });
  return root;
};
const run = async (cwd: string, ...args: string[]) => {
  let out = "";
  let err = "";
  const code = await main(["requests", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: path.join(cwd, "home"),
      WORKIT_STATE_DIR: path.join(cwd, "state"),
    },
    stdout: (text: string) => void (out += text),
    stderr: (text: string) => void (err += text),
  });
  return { code, out, err };
};

test("Given two requests, When one is dropped, Then the list has the other and --all has both", async () => {
  const root = filled();
  const list = await run(root);
  expect(list.out).toContain("a1b2c3  ");
  expect(list.out).toContain('"and a footer"');
  expect(list.out).toContain('"requests": "silent"');
  const dropped = await run(root, "--drop", "a1b2c3");
  expect(dropped).toMatchObject({ code: 0, out: 'dropped: "add a menu"\n' });
  expect((await run(root)).out).not.toContain("add a menu");
  expect((await run(root, "--all")).out).toMatch(/a1b2c3 .*"add a menu" {2}\(dropped\)/u);
  const data = JSON.parse((await run(root, "--json")).out).data;
  expect(data.requests).toMatchObject([{ id: "b1b2c3", words: "and a footer", state: "asked" }]);
});

test("Given an id that names no open request, Then nothing is dropped", async () => {
  const root = filled();
  for (const id of ["a1b", "ffffff"]) expect((await run(root, "--drop", id)).code).not.toBe(0);
  expect((await run(root)).out).toContain("add a menu");
  expect((await run(root, "--all", "--review")).err).toContain("one of --all");
});

test("Given a week of messages, Then --review shows each beside what was taken down", async () => {
  const root = filled();
  const { out } = await run(root, "--review");
  expect(out).toMatch(
    /1\. .*add a menu and a footer\n {5}asked \[a1b2c3\] "add a menu"\n {5}asked \[b1b2c3\] "and a footer"\n {5}1 line left out/u,
  );
  expect(out).toMatch(/2\. .*thanks\n {5}nothing taken down/u);
  expect(out).toMatch(/3\. .*fix the login\n {5}not read yet/u);
  expect(out).toContain("3 messages, 2 requests taken down, 1 messages not read");
  setSystemTime(Date.now() + 8 * 86_400_000);
  expect((await run(root, "--review")).out).toContain("0 messages");
});
