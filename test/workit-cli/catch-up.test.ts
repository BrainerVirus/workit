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
  ask(root, "s-a", "a1b2c3d4e5f6", { text: "Blue or green?", recommend: "blue" });
  ask(root, "s-b", "b1b2c3d4e5f6", { text: "Post it?", via: "text" });
  ask(root, "s-a", "a2b2c3d4e5f6", { text: "Change the lab password" });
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

test("Given asks of two sessions, When catch-up runs, Then a terminal shows them all and a session its own, each with its id, an unsure one marked", async () => {
  const root = repo();
  expect((await run(root, null)).out).toBe(
    "Needs you\n  a1b2c3  Blue or green?  (recommended: blue)\n  b1b2c3  ? Post it?\n  a2b2c3  Change the lab password\n",
  );
  expect((await run(root, "s-a")).out).toBe(
    "Needs you\n  a1b2c3  Blue or green?  (recommended: blue)\n  a2b2c3  Change the lab password\n",
  );
  expect((await run(root, "s-c")).out).toBe("Needs you   nothing\n");
});

test("Given an id, When --done names it, Then that one is closed, from a terminal too; a position or an unknown id closes nothing and names the ids", async () => {
  const root = repo();
  expect(await run(root, "s-a", "--done", "a2b2c3")).toMatchObject({
    code: 0,
    out: "closed: Change the lab password\n",
  });
  expect((await run(root, null, "--done", "b1b2c3")).out).toBe("closed: Post it?\n");
  for (const id of ["1", "0", "x", "a", "b1b2c3"]) {
    const refused = await run(root, null, "--done", id);
    expect(refused.code, id).not.toBe(0);
    expect(refused.err, id).toContain("a1b2c3 (Blue or green?)");
  }
  const { data } = JSON.parse((await run(root, null, "--json")).out);
  expect(data.needsYou).toMatchObject([{ id: "a1b2c3", session: "s-a", text: "Blue or green?" }]);
});

test("Given a guess that expired, When catch-up runs, Then one line counts it, --expired lists it as expired and --done takes its id", async () => {
  const root = repo();
  for (let message = 0; message < 3; message++)
    appendHookObserved(root, {
      type: "person.seen",
      actor: { host: "claude_code", session: "s-b", agentId: null },
    });
  expect((await run(root, "s-b")).out).toBe(
    "Needs you   nothing\n1 older guess hidden: workit catch-up --expired\n",
  );
  expect((await run(root, "s-b", "--expired")).out).toBe(
    "Needs you   nothing\nExpired guesses\n  b1b2c3  ? Post it?  (expired)\n",
  );
  expect(JSON.parse((await run(root, null, "--json")).out).data).toMatchObject({ expired: 1 });
  expect((await run(root, null, "--done", "b1b2c3")).out).toBe("closed: Post it?\n");
  expect((await run(root, "s-b")).out).toBe("Needs you   nothing\n");
});

test("Given a ledger with only such rows, When `ledger list` runs, Then it says that rows are hidden and how to see them", async () => {
  const root = repo();
  let out = "";
  await main(["ledger", "list"], {
    cwd: root,
    env: { PATH, HOME },
    stdout: (text) => void (out += text),
    stderr: () => {},
  });
  expect(out).toContain("3 rows are hidden");
  expect(out).toContain("workit ledger list --type needs.asked");
  expect(out).not.toContain("empty");
});
