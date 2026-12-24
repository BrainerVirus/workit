// `workit doctor` (`model_limits`): a usage-limit mark that holds for more than
// a day gets a line with the command that ends it.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
  mkdirSync(home);
  return {
    mark: (key: string, hours: number, lasting = false) =>
      markExhausted(key, ago(-100), "limit", ago(hours), stateDir, { lasting }),
    row: () =>
      runDoctor({
        cwd: dir,
        home,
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
