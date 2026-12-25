// `workit doctor` (`model_limits`): a usage-limit mark that holds for more than
// a day gets a line with the command that ends it.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";
import { markExhausted } from "@/packages/workit-core/src/core/model-fallback";

setDefaultTimeout(60_000);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);

const bench = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-doctor-model-limits-"));
  dirs.push(dir);
  const [home, stateDir] = [path.join(dir, "home"), path.join(dir, "state")];
  const configDir = path.join(dir, "config");
  mkdirSync(home);
  mkdirSync(configDir);
  return {
    mark: (key: string, hours: number, lasting = false, reason = "limit") =>
      markExhausted(key, ago(-100), reason, ago(hours), stateDir, { lasting }),
    set: (whenUsedUp: string) =>
      writeFileSync(
        path.join(configDir, "workspaces.json"),
        JSON.stringify({ models: { whenUsedUp } }),
      ),
    row: () =>
      runDoctor({
        cwd: dir,
        home,
        configDir,
        stateDir,
        env: { PATH: "", HOME: home, WORKIT_STATE_DIR: stateDir },
      }).checks.find((check) => check.id === "model_limits"),
  };
};

test("Given no mark, or one of this morning, When doctor runs, Then it says nothing of limits", () => {
  const { mark, row } = bench();
  expect(row()).toBeUndefined();
  mark("openai", 5);
  expect(row()).toBeUndefined();
});

test("Given marks older than a day, When doctor runs, Then it warns with each and the command that ends it; one that only the person can end is no warning", () => {
  const { mark, row } = bench();
  mark("opencode/free", 40, true);
  expect(row()).toMatchObject({ status: "pass" });
  mark("claude-agent", 30);
  const found = row();
  expect(found?.status).toBe("warn");
  expect(found?.detail).toContain("claude-agent since");
  expect(found?.fix).toContain("workit models clear claude-agent");
});

test("Given a mark whose reason advises another model, When whenUsedUp is off, Then doctor names the limit and the command that ends it, without the advice", () => {
  const { mark, row, set } = bench();
  mark("opencode/free", 40, true, "Go is active: use an OpenCode Go model");
  set("ask");
  expect(row()?.detail).toContain("Go is active: use an OpenCode Go model");
  set("off");
  expect(row()?.detail).toEndWith(
    "out for now: opencode/free cannot be used on this account for now",
  );
  expect(row()?.fix).toContain("workit models clear opencode/free");
});
