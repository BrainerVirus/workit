// `workit requests`: the open ones, all of them, one dropped by its id, and the
// messages of the last week beside what was taken down from each.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { appendHookObserved } from "@/packages/workit-core/src/ledger";
import { wordsIn } from "@/packages/workit-core/src/requests-texts";

const dirs: string[] = [];
const saved = process.env.WORKIT_CONFIG;
beforeEach(() => {
  process.env.WORKIT_CONFIG = mkdtempSync(path.join(os.tmpdir(), "wk-requests-config-"));
  dirs.push(process.env.WORKIT_CONFIG);
  configure("silent");
});
const configure = (requests: string) =>
  writeFileSync(path.join(process.env.WORKIT_CONFIG!, "config.json"), JSON.stringify({ requests }));
afterEach(() => {
  setSystemTime();
  if (saved === undefined) delete process.env.WORKIT_CONFIG;
  else process.env.WORKIT_CONFIG = saved;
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
const envOf = (root: string) => ({
  PATH: process.env.PATH,
  HOME: path.join(root, "home"),
  WORKIT_STATE_DIR: path.join(root, "state"),
});
const wordsOf = (root: string): string => wordsIn(root, envOf(root))!;
const ITEM = ["a1b2c3d4e5f6", "b1b2c3d4e5f6"] as const;
/** One message with two requests, one with none, one that nobody read, one that changes a request. */
const filled = (): string => {
  const root = repo();
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  const dir = wordsOf(root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "store"), path.join(root, ".git", "workit"));
  const typed = {
    a1: "add a menu\nand a footer",
    a2: "thanks",
    a3: "fix the login",
    a4: "no, red",
  };
  for (const [message, text] of Object.entries(typed)) {
    writeFileSync(path.join(dir, `${message}.txt`), text);
    add(root, "message", { message });
  }
  const said = (message: string, kind: string, words: string) => ({ message, kind, words });
  writeFileSync(
    path.join(dir, `${ITEM[0]}.open`),
    JSON.stringify([said("a1", "asked", "add a menu")]),
  );
  writeFileSync(
    path.join(dir, `${ITEM[1]}.open`),
    JSON.stringify([said("a1", "asked", "and a footer"), said("a4", "changed", "no, red")]),
  );
  add(root, "asked", { message: "a1", item: ITEM[0] });
  add(root, "asked", { message: "a1", item: ITEM[1] });
  add(root, "read", { message: "a1", how: "read", refused: 1 });
  add(root, "read", { message: "a2", how: "read" });
  add(root, "read", { message: "a3", how: "failed", why: "error" });
  add(root, "changed", { message: "a4", item: ITEM[1] });
  add(root, "read", { message: "a4", how: "read" });
  return root;
};
const run = async (cwd: string, ...args: string[]) => {
  let out = "";
  let err = "";
  const code = await main(["requests", ...args], {
    cwd,
    env: envOf(cwd),
    stdout: (text: string) => void (out += text),
    stderr: (text: string) => void (err += text),
  });
  return { code, out, err };
};

test("Given two requests, When one is dropped, Then the list has the other and --all has both", async () => {
  const root = filled();
  const list = await run(root);
  expect(list.out).toContain("a1b2c3  ");
  expect(list.out).toMatch(/"no, red"\n +before: "and a footer"/u);
  expect(list.out).not.toContain("off");
  const dropped = await run(root, "--drop", "a1b2c3");
  expect(dropped).toMatchObject({ code: 0, out: 'dropped: "add a menu"\n' });
  expect((await run(root)).out).not.toContain("add a menu");
  expect((await run(root, "--all")).out).toMatch(/a1b2c3 .*"add a menu" {2}\(dropped\)/u);
  const data = JSON.parse((await run(root, "--json")).out).data;
  expect(data.requests).toMatchObject([{ id: "b1b2c3", words: "no, red", state: "asked" }]);
});

test("Given a request with a title, Then the list shows it first, as the small model's, and the person's words under it", async () => {
  const root = filled();
  const said = { message: "a1", kind: "asked", words: "add a menu", title: "Menu at the top" };
  writeFileSync(path.join(wordsOf(root), `${ITEM[0]}.open`), JSON.stringify([said]));
  expect((await run(root)).out).toMatch(
    /a1b2c3 {2}\S+ {2}Menu at the top {2}\(the small model's title\)\n +"add a menu"\n/u,
  );
  const { requests } = JSON.parse((await run(root, "--json")).out).data;
  expect(requests[0]).toMatchObject({ title: "Menu at the top", words: "add a menu" });
  expect(requests[1].title).toBeUndefined();
});

test("Given a request that is a part of its sentence, Then that part is lit: bold on a terminal, else in »«", async () => {
  const root = filled();
  const words = "never show it, add a menu";
  const said = { message: "a1", kind: "asked", words, part: "add a menu" };
  writeFileSync(path.join(wordsOf(root), `${ITEM[0]}.open`), JSON.stringify([said]));
  const lit = '"never show it, »add a menu«"';
  expect((await run(root)).out).toContain(lit);
  expect((await run(root, "--review")).out).toContain(`asked [a1b2c3] ${lit}`);
  // One from before that was kept has no part.
  expect((await run(root)).out).toContain('"no, red"');
  let out = "";
  await main(["requests"], {
    cwd: root,
    env: { ...envOf(root), FORCE_COLOR: "1" },
    stdout: (text: string) => void (out += text),
    stderr: () => {},
    terminals: { stdout: { isTTY: true } },
  });
  expect(out).toContain('"never show it, \u001b[1madd a menu\u001b[0m"');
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
  expect(out).toContain(
    "4 messages, 2 requests taken down, 1 changed, 0 dropped, 1 messages not read",
  );
  setSystemTime(Date.now() + 8 * 86_400_000);
  expect((await run(root, "--review")).out).toContain("0 messages");
});

test("Given a message that nobody read within a day, Then --review counts it as not read", async () => {
  const root = filled();
  setSystemTime(Date.now() + 86_400_000 + 60_000);
  expect((await run(root, "--review")).out).toMatch(
    /3\. .*fix the login\n {5}not read: nobody could read it within a day/u,
  );
});

test("Given --forget, Then all words on this machine go and the rows read (erased)", async () => {
  const root = filled();
  expect((await run(root, "--forget")).out).toContain("in all repositories on this machine");
  expect(existsSync(path.join(root, "state", "requests"))).toBe(false);
  expect((await run(root, "--review")).out).toMatch(
    /1\. .*\(erased\)\n {5}asked \[a1b2c3\] \(erased\)/u,
  );
  expect((await run(root)).out).toMatch(/a1b2c3 .*\(erased\)/u);
});

test("Given --forget with an id, Then only that request's words and messages go", async () => {
  const root = filled();
  expect((await run(root, "--forget", "nope")).code).not.toBe(0);
  expect((await run(root, "--forget", "a1b2c3")).code).toBe(0);
  const { out } = await run(root);
  expect(out).toMatch(/a1b2c3 .*\(erased\)/u);
  expect(out).toContain('"no, red"');
  expect((await run(root, "a1b2c3")).code).not.toBe(0);
});

test("Given the setting off, Then the list says that nothing is read, and what was kept goes", async () => {
  const root = filled();
  configure("off");
  expect((await run(root)).out).toContain("off: nothing is read until");
  expect(existsSync(path.join(root, "state", "requests"))).toBe(false);
});

test("Given words past their end, Then the list and gc erase them, and a dry run does not", async () => {
  for (const verb of [["requests"], ["gc"]]) {
    const root = filled();
    setSystemTime(Date.now() + 15 * 86_400_000);
    const file = path.join(wordsOf(root), "a2.txt");
    const call = (...args: string[]) =>
      main(args, { cwd: root, env: envOf(root), stdout: () => {}, stderr: () => {} });
    await call("gc", "--dry-run");
    expect(existsSync(file)).toBe(true);
    await call(...verb);
    expect(existsSync(file), verb.join()).toBe(false);
    expect((await run(root)).out).toContain("add a menu");
    setSystemTime();
  }
});
