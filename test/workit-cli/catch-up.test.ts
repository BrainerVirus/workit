// `workit catch-up`: what waits for the person, of the session inside a host
// and of the repository in a terminal, and `--done <n>`.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { appendHookObserved } from "@/packages/workit-core/src/ledger";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ask = (root: string, session: string, item: string, row: Record<string, unknown>) =>
  appendHookObserved(root, {
    type: "needs.asked",
    actor: { host: "claude_code", session, agentId: null },
    item,
    via: "list",
    ...row,
  });

/** Session s-a asks two things, s-b one. */
const repo = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-catch-up-"));
  dirs.push(root);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  ask(root, "s-a", "a1", { text: "Blue or green?", recommend: "blue" });
  ask(root, "s-b", "b1", { text: "Post it?", via: "text" });
  ask(root, "s-a", "a2", { text: "Change the lab password" });
  return root;
};

const { PATH, HOME } = process.env;
const run = async (cwd: string, session: string | null, ...args: string[]) => {
  let out = "";
  let err = "";
  const code = await main(["catch-up", ...args], {
    cwd,
    env: { PATH, HOME, ...(session ? { WORKIT_SESSION_ID: session } : {}) },
    stdout: (text) => void (out += text),
    stderr: (text) => void (err += text),
  });
  return { code, out, err };
};

test("Given asks of two sessions, When catch-up runs, Then a terminal shows them all and a session its own, an unsure one marked", async () => {
  const root = repo();
  expect((await run(root, null)).out).toBe(
    "Needs you\n  1. Blue or green?  (recommended: blue)\n  2. ? Post it?\n  3. Change the lab password\n",
  );
  expect((await run(root, "s-a")).out).toBe(
    "Needs you\n  1. Blue or green?  (recommended: blue)\n  2. Change the lab password\n",
  );
  expect((await run(root, "s-c")).out).toBe("Needs you   nothing\n");
});

test("Given a listed number, When --done names it, Then that one is closed, from a terminal too; an unknown number closes nothing", async () => {
  const root = repo();
  expect(await run(root, "s-a", "--done", "2")).toMatchObject({
    code: 0,
    out: "closed: Change the lab password\n",
  });
  expect((await run(root, null, "--done", "2")).out).toBe("closed: Post it?\n");
  for (const number of ["2", "0", "x"])
    expect((await run(root, null, "--done", number)).code, number).toBe(1);
  const { data } = JSON.parse((await run(root, null, "--json")).out);
  expect(data.needsYou).toMatchObject([{ session: "s-a", text: "Blue or green?" }]);
});
