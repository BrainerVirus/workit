// Audit S5: two `fanout plan` runs on one plan at once. The second process is a
// real CLI run, started from inside the first one at the exact point under test.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { planFanout, readFanout } from "@/packages/workit-core/src/fanout";
import type { LedgerActor } from "@/packages/workit-core/src/ledger";

setDefaultTimeout(60_000);

const MAIN = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
};

const slice = (id: string) => ({
  id,
  branch: `feature/${id}`,
  tier: "standard",
  reason: "parallel",
  scope: [`src/${id}/**`],
  goal: `ship ${id}`,
  acceptance: [`Given the app, When ${id} runs, Then it works`],
  verify: ["workit check test"],
  forbidden: ["no edits outside SCOPE"],
});

const doc = (...ids: string[]) => ({ name: "wave", trunk: "main", slices: ids.map(slice) });
const actor = (session: string): LedgerActor => ({ host: "cli", session, agentId: null });

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-fanout-race-"));
  dirs.push(root);
  const cwd = path.join(root, "app");
  mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.name", "t");
  git(cwd, "config", "user.email", "t@t");
  git(cwd, "config", "commit.gpgsign", "false");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "chore: base");
  const plan = (raw: unknown, now?: Date) =>
    planFanout(cwd, { raw, name: null, trunk: null, actor: actor("lead-1") }, now);
  expect(plan(doc("a")).ok).toBe(true);
  /** Another session takes the lead and adds slice b, in its own process. */
  const other = () => {
    const file = path.join(root, "other.json");
    writeFileSync(file, JSON.stringify(doc("a", "b")));
    return spawnSync("bun", [MAIN, "--cwd", cwd, "fanout", "plan", file, "--take-lead", "--json"], {
      encoding: "utf8",
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        WORKIT_SESSION_ID: "lead-2",
        WORKIT_STATE_DIR: path.join(root, "state"),
        WORKIT_CONFIG: path.join(root, "config"),
      },
    });
  };
  const stored = () => {
    const read = readFanout(cwd, "wave");
    if (!read.ok || !read.data) throw new Error("no plan");
    return read.data;
  };
  return { cwd, plan, other, stored };
};

const ids = (plan: { slices: Array<{ id: string }> }) => plan.slices.map((item) => item.id);

test("fanout plan: given another session re-plans while this one is checking its slices, then this one is refused with a retry and the other's slices and lead stay", () => {
  const { plan, other, stored } = setup();
  let child: ReturnType<typeof other> | null = null;
  const raw = {
    ...doc("a", "c"),
    // Read while the plan is parsed, before it is stored.
    get shared() {
      child ??= other();
      return [];
    },
  };
  const result = plan(raw);
  expect((child as ReturnType<typeof other> | null)?.status).toBe(0);
  expect(result).toMatchObject({ ok: false, code: "busy" });
  expect(ids(stored())).toEqual(["a", "b"]);
  expect(stored()).toMatchObject({ leadSession: "lead-2", formerLeads: ["lead-1"] });
  // The retry reads the plan as it is now and keeps the lead that took over.
  expect(plan(doc("a", "b", "c")).ok).toBe(true);
  expect(ids(stored())).toEqual(["a", "b", "c"]);
  expect(stored()).toMatchObject({ leadSession: "lead-2", formerLeads: ["lead-1"] });
});

test("fanout plan: given another session re-plans between this one's read and its write, then that session is refused as busy, never told its lost change was stored", () => {
  const { cwd, plan, other, stored } = setup();
  let child: ReturnType<typeof other> | null = null;
  // The plan stamps `updatedAt` after it read the stored plan and before it writes.
  class Stamp extends Date {
    override toISOString() {
      child ??= other();
      return super.toISOString();
    }
  }
  expect(plan(doc("a", "c"), new Stamp()).ok).toBe(true);
  const ran = child as ReturnType<typeof other> | null;
  expect(ran?.status, `${ran?.stderr}${ran?.stdout}`).toBe(4);
  expect(ids(stored())).toEqual(["a", "c"]);
  expect(readdirSync(path.join(cwd, ".git", "workit", "fanouts"))).toHaveLength(1);
  // Its retry goes through.
  expect(other().status).toBe(0);
  expect(stored()).toMatchObject({ leadSession: "lead-2", formerLeads: ["lead-1"] });
});
