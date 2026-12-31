// The TypeScript judge on test/fixtures/shell-judge.json, the list that holds
// the binary's own answers to it (#1254): crates/workit-native/tests/shell_judge.rs
// is the other side.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { layHome, type Places, settle } from "@/scripts/fuzz-hooks";
import { HOSTS, payloadOf, runJudge, verdictOf } from "@/scripts/replay-hooks";
import FIXTURE from "../../fixtures/shell-judge.json" with { type: "json" };

// The binary reads no command on Windows: every such call is left to the judge there.
const posixTest = test.skipIf(process.platform === "win32");
const home = realpathSync(mkdtempSync(path.join(tmpdir(), "wk-shell-judge-")));
const env = {
  HOME: home,
  WORKIT_STATE_DIR: path.join(home, ".local", "state", "workit"),
  WORKIT_CONFIG_DIR: path.join(home, ".config", "workit"),
  WORKIT_SESSION_ID: "",
};
const saved = { ...process.env };
let places: Places;

beforeAll(() => {
  Object.assign(process.env, env);
  if (process.platform !== "win32") places = layHome(home);
});
afterAll(() => {
  for (const key of Object.keys(env)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

posixTest.each(HOSTS)(
  "Given the shared calls on %s, When the judge answers, Then it is as listed, and silent on each one the binary answers itself",
  async (host) => {
    const wrong: string[] = [];
    for (const [at, call] of FIXTURE.calls.entries()) {
      if (host === "antigravity" && call.as !== "lead") continue;
      const session = `s${at}`;
      const agent = `workit:${call.as}`;
      const stored = {
        command: call.command,
        cwd: places[call.at as keyof Places],
        session,
        agent,
      };
      settle(host, `replay-${session}`, places);
      const answer = await runJudge(host, JSON.stringify(payloadOf(host, stored, at)));
      const verdict = answer && verdictOf(answer);
      // A note beside a call that runs shows at once on two hosts only.
      const listed = host === "antigravity" && call.judge === "other" ? "quiet" : call.judge;
      if (verdict !== listed || (call.native === null && verdict !== "quiet"))
        wrong.push(`${call.name}: ${verdict}`);
    }
    expect(wrong).toEqual([]);
  },
  120_000,
);
