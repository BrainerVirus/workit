// #1057 step 10: the CLI entry keeps tasks in store.db (main.ts loads
// store/clone-db/schema, which registers the opener TaskStore uses); a process
// without the CLI entry, a hook or an in-process host, stays on files.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { TaskStore } from "@/packages/workit-core/src/core";
import { zstdDecompressSync } from "node:zlib";
import { eventsOf, storeDirOf } from "../workit-core/store-files";
import { closeStoreDbs } from "@/packages/workit-core/src/store/clone-db/tasks";

const dirs: string[] = [];
afterEach(() => {
  closeStoreDbs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const repo = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-task-store-db-cli-"));
  dirs.push(root);
  for (const args of [
    ["init", "-q", "-b", "feature/store-db"],
    ["config", "user.email", "test@example.invalid"],
    ["config", "user.name", "Workit Test"],
    ["commit", "-q", "--allow-empty", "-m", "init"],
  ])
    spawnSync("git", args, { cwd: root, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
  return root;
};

const cli = async (root: string, argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(["--cwd", root, ...argv, "--json"], {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

const SLOTS = [Symbol.for("workit.migrationReporter"), Symbol.for("workit.storeDbOpener")];
/** Runs `body` as a process the CLI entry never ran in (a hook, OpenCode, Pi). */
const withoutCliEntry = (body: () => void) => {
  const global = globalThis as Record<symbol, unknown>;
  const saved = SLOTS.map((slot) => global[slot]);
  for (const slot of SLOTS) delete global[slot];
  try {
    body();
  } finally {
    SLOTS.forEach((slot, index) => {
      if (saved[index] !== undefined) global[slot] = saved[index];
    });
  }
};

// Read without loading store/clone-db/schema, which would register the opener
// itself and hide whether the CLI entry did.
const storeDb = (root: string) => path.join(storeDirOf(root), "store.db");
const storedPairs = (root: string, taskId: string) => {
  const db = new Database(storeDb(root), { readonly: true });
  try {
    return db
      .query("SELECT body FROM task_event WHERE task = ? ORDER BY seq")
      .all(Buffer.from(taskId))
      .map((row) => {
        const event = JSON.parse(
          zstdDecompressSync((row as { body: Uint8Array }).body).toString("utf8"),
        ) as { seq: number; id: string };
        return [event.seq, event.id];
      });
  } finally {
    db.close();
  }
};

test("G no CLI entry in the process, W a task is started and read, T no store.db appears", () => {
  const root = repo();
  withoutCliEntry(() => {
    const store = new TaskStore(root);
    const created = store.create({
      expectedWorkspaceRevision: null,
      provenance: { kind: "host_observed", host: "workit_cli", session: null, workerId: null },
      intent: {
        objective: "files only",
        scope: { description: "checkout", paths: ["."], exclusions: [] },
        authorityRefs: [],
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error);
    expect(store.readTask(created.data.id).ok).toBe(true);
  });
  expect(existsSync(storeDb(root))).toBe(false);
});

test("G a git checkout, W `workit task start` then `task progress` run through the CLI, T store.db holds the task's events in the order and number of its events.jsonl", async () => {
  const root = repo();
  expect((await cli(root, ["task", "start", "through the CLI"])).code).toBe(0);
  const progressed = await cli(root, [
    "task",
    "progress",
    "--payload",
    JSON.stringify({ progress: { summary: "stored", nextAction: null, blockers: [] } }),
  ]);
  expect(progressed.code).toBe(0);

  const [taskId] = readdirSync(path.join(storeDirOf(root), "tasks"));
  const file = eventsOf(root, taskId).map((event) => [event.seq, event.id]);
  expect(file).toHaveLength(2);
  expect(storedPairs(root, taskId)).toEqual(file);
  const inspected = await cli(root, ["task", "inspect"]);
  expect(inspected.code).toBe(0);
  expect(inspected.stdout).toContain('"summary":"stored"');
  expect(storedPairs(root, taskId)).toEqual(file);
});
