// #1546: a run of the words' collector that is killed at any point of any of its writes, and two at once.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { CLAUDE, CODEX, makeWorld, START, type World } from "./words-world";

setDefaultTimeout(spawnHeavyTimeout());

const COLLECT = path.resolve(
  import.meta.dir,
  "../../../packages/workit-core/src/store/index-db/collect.ts",
);
const STORE = path.resolve(
  import.meta.dir,
  "../../../packages/workit-core/src/store/threads/sqlite.ts",
);

const worlds: World[] = [];
afterEach(() => {
  for (const { root } of worlds.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** Dies by SIGKILL right before the n-th statement that begins, writes or commits. */
const CHILD = `
  import { mock } from "bun:test";
  const real = await import(${JSON.stringify(STORE)});
  const open = real.openSqlite;
  let left = Number(process.env.DIE_AT);
  const step = (sql) => {
    if (!/^\\s*(?:BEGIN|COMMIT|INSERT|UPDATE|DELETE)/.test(sql)) return;
    if (--left === 0) process.kill(process.pid, "SIGKILL");
  };
  mock.module(${JSON.stringify(STORE)}, () => ({
    ...real,
    openSqlite: (file) => {
      const db = open(file);
      return {
        ...db,
        exec: (sql) => (step(sql), db.exec(sql)),
        run: (sql, params) => (step(sql), db.run(sql, params)),
      };
    },
  }));
  const { collectWords } = await import(${JSON.stringify(COLLECT)});
  await collectWords(process.env);
  console.log("left " + left);
`;

/** On Windows a killed process has no signal, only an exit code; one that failed also says why. */
const isKilled = (code: number | null, signal: string | null, err: string): boolean =>
  process.platform === "win32" ? code !== 0 && err === "" : signal === "SIGKILL";

const run = (w: World, dieAt: number): Promise<{ killed: boolean; out: string }> =>
  new Promise((done, fail) => {
    const child = spawn(process.execPath, ["-e", CHILD], {
      env: { ...w.env, PATH: process.env.PATH, DIE_AT: String(dieAt) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.once("close", (code, signal) =>
      code === 0 || isKilled(code, signal, err)
        ? done({ killed: code !== 0, out })
        : fail(new Error(err)),
    );
  });

/** One session of each host and a decision, some of it from a month that is over. */
const filled = (): World => {
  const w = makeWorld();
  worlds.push(w);
  const old = START - 60 * 86_400_000;
  writeFileSync(
    w.transcript,
    w.lines([
      w.claude.typed("c1", old),
      w.claude.answer("c2", START),
      w.claude.typed("c3", START + 1),
    ]),
  );
  w.session("ses_a");
  w.message("ses_a", 1, "user", { text: "o1" }, [], old);
  w.message("ses_a", 2, "assistant", { time: { completed: 1 } }, [["text", "o2"]]);
  w.codexThread();
  writeFileSync(w.rollout, w.lines([w.codex.typed("x1", old), w.codex.answer("x2")]));
  writeFileSync(
    w.ledger,
    w.lines([w.decision("d1", { host: "claude_code", session: CLAUDE }, START + 2)]),
  );
  return w;
};
const kept = (w: World): string[] => [
  ...w.words("claude-code", CLAUDE),
  ...w.words("opencode", "ses_a"),
  ...w.words("codex", CODEX),
];
const ALL = [
  "typed: c1",
  "answer: c2",
  "typed: c3",
  "decision: d1\nbecause d1",
  "typed: o1",
  "answer: o2",
  "typed: x1",
  "answer: x2",
];

test("Given a run that is killed before any one of its statements, When the next one ends, Then every word is there once, and none that was in before the kill is gone", async () => {
  const whole = filled();
  const { out } = await run(whole, 1_000_000);
  expect(kept(whole)).toEqual(ALL);
  const statements = 1_000_000 - Number(/left (\d+)/.exec(out)?.[1]);
  expect(statements).toBeGreaterThan(30);

  const killedAt = async (at: number): Promise<void> => {
    const w = filled();
    expect((await run(w, at)).killed, `statement ${at}`).toBe(true);
    const before = kept(w);
    expect(ALL, `statement ${at}`).toEqual(expect.arrayContaining(before));
    await w.collect();
    expect(kept(w), `statement ${at}`).toEqual(ALL);
  };
  for (let at = 1; at <= statements; at += 4)
    await Promise.all(
      [at, at + 1, at + 2, at + 3].filter((each) => each <= statements).map(killedAt),
    );
});

test("Given three runs at once over the same sessions, When all have ended, Then every word is there once", async () => {
  const w = filled();
  await Promise.all([run(w, 1_000_000), run(w, 1_000_000), run(w, 1_000_000)]);
  expect(kept(w)).toEqual(ALL);
});
