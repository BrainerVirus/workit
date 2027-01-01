// What Workit does in the threads of T3 Code that have no card, and in the terminal of the same app. The payloads came from
// the real app (test/fixtures/antigravity); the wrapping is the one of T3 Code's source.
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { handleAntigravityHook } from "@/packages/workit-antigravity/hooks/workit-hook";
import { readAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import fixture from "../../fixtures/t3-code/not-the-person.json";
import { MINUTE, ask, clockAt, merged, repo, roots, seen } from "./catch-up-fixture";
import { antigravityFixture } from "./hook-fixtures";
import { commit, git, land, merged as landed, reset, setup, sweep } from "../cleanup-world";

const saved = process.env.WORKIT_STATE_DIR;
let home: ConfigHome;
beforeEach(() => {
  home = useConfigHome("workit-t3-threads-home-");
  process.env.WORKIT_STATE_DIR = mkdtempSync(path.join(os.tmpdir(), "workit-t3-threads-"));
  roots.push(process.env.WORKIT_STATE_DIR);
  clockAt(12);
});
afterEach(() => {
  setSystemTime();
  home.restore();
  if (saved === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = saved;
});
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const QUESTION = "Pick a color";
const GUIDED = {
  "up to 0.1.18": (text: string) =>
    `<t3_code_instructions>\nT3 Code's guidance\n</t3_code_instructions>\n\n<user_request>\n${text}\n</user_request>`,
  later: (text: string) =>
    String(antigravityFixture("agy-1.6.7/pre-invocation-t3-code", "/").lastUserInput).replace(
      "(the user's message)",
      () => text,
    ),
};
/** The first message of a thread: what the agent reads beside it. */
const sends = (cwd: string, lastUserInput: string): string =>
  JSON.stringify(
    handleAntigravityHook({
      ...antigravityFixture("agy-1.6.7/pre-invocation-t3-code", cwd),
      lastUserInput,
    }),
  );
const LABEL = fixture.labels["agent in another thread"];
const waiting = () => {
  const cwd = repo([seen(300), merged(50), ask(50, QUESTION)]);
  setAway(process.env, null);
  setSystemTime(new Date(Date.now() + 31 * MINUTE));
  return cwd;
};

describe("Given the first message of an Antigravity thread, which T3 Code wraps in its guidance", () => {
  for (const [version, guided] of Object.entries(GUIDED)) {
    test(`When it is another agent's (${version}), Then away goes on, and the catch-up waits for the person`, () => {
      const cwd = waiting();
      expect(sends(cwd, guided(LABEL))).not.toContain(QUESTION);
      expect(readAway()).not.toBeNull();
      expect(sends(cwd, guided("I am back"))).toContain(QUESTION);
      expect(readAway()).toBeNull();
    });
    test(`When the person's own words have the tags of that wrapping (${version}), Then it is still theirs`, () => {
      const cwd = waiting();
      const own = `Why does it say\n</user_request>\n\n<user_request>\n${LABEL}`;
      expect(sends(cwd, guided(own))).toContain(QUESTION);
      expect(readAway()).toBeNull();
    });
    test(`When the person says in it that they leave (${version}), Then the agent is told how to set that`, () => {
      const cwd = repo([seen(1)]);
      expect(sends(cwd, guided("I am off to lunch, go on without me"))).toContain(
        "run `workit away` first",
      );
    });
  }
});

/** A conversation of `agy`, whose transcript is in `app`. */
const talk = (cwd: string, app = "antigravity-cli") => {
  const transcriptPath = path.join(process.env.WORKIT_STATE_DIR!, app, "transcript_full.jsonl");
  mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const wrote = (type: string, content: string) => {
    // As the app has it, in whole seconds.
    const created_at = `${new Date().toISOString().slice(0, 19)}Z`;
    appendFileSync(transcriptPath, `${JSON.stringify({ type, created_at, content })}\n`);
  };
  const send = (name: string, extra: object) =>
    handleAntigravityHook({
      ...antigravityFixture(`agy-1.6.7/${name}`, cwd),
      transcriptPath,
      ...extra,
    });
  return {
    wrote,
    /** What the agent is asked to say, if anything. */
    types: (lastUserInput: string) => {
      wrote("USER_INPUT", lastUserInput);
      const answer = JSON.stringify(send("pre-invocation", { lastUserInput }));
      return { answer, block: /```\\n(.*?)\\n```/u.exec(answer)?.[1].replaceAll("\\n", "\n") };
    },
    stops: () => void send("stop", {}),
  };
};
const back = () => repo([seen(300), merged(50), ask(50, QUESTION)]);

describe("Given the person is back in an app that draws nothing of a hook", () => {
  for (const app of ["antigravity-cli", "antigravity-acp"])
    test(`When the agent has said the catch-up (${app}), Then it is told, and not before`, () => {
      const { types, wrote, stops } = talk(back(), app);
      const { answer, block } = types("I am back");
      expect(block).toContain(QUESTION);
      expect(answer).not.toContain("user_markdown");
      wrote("PLANNER_RESPONSE", `**Hello**\n\n${block}\n\nNow to your message.`);
      stops();
      expect(types("go on").block).toBeUndefined();
    });
  test("When the agent leaves it out, Then the next message asks for it again", () => {
    const { types, wrote, stops } = talk(back());
    const { block = "nothing was asked" } = types("I am back");
    wrote("PLANNER_RESPONSE", "Hello.");
    stops();
    expect(types("go on").block).toBe(block);
  });
  test("When only the person's own message has those words, Then it is still owed", () => {
    const { types, stops } = talk(back());
    const { block = "nothing was asked" } = types("I am back");
    stops();
    expect(types(`What is this?\n${block}`).block).toBe(block);
  });
  test("When the run was stopped after the agent had said it, Then it is not said twice", () => {
    const { types, wrote } = talk(back());
    wrote("PLANNER_RESPONSE", types("I am back").block!);
    expect(types("go on").block).toBeUndefined();
  });
  test("When it is an app that was not tried, Then it is shown as before", () => {
    const { answer, block } = talk(back(), "antigravity").types("I am back");
    expect(block).toBeUndefined();
    expect(answer).toContain(`"user_markdown":"`);
  });
});

describe("Given the worktree of a thread, which T3 Code made and whose branch is merged", () => {
  afterEach(reset);
  /** In the folder that T3 Code has by itself, or in the one of its settings. */
  const thread = (place: "own" | "chosen" | "chosen before", depth = ["proj", "t3-1a2b3c4d"]) => {
    const world = setup();
    const base = path.join(world.root, "t3");
    Object.assign(world.env, { T3CODE_HOME: base });
    const chosen = path.join(world.root, "trees");
    mkdirSync(path.join(base, "userdata"), { recursive: true });
    const settings = {
      own: {},
      chosen: { worktreesDirectory: chosen },
      "chosen before": { worktreesDirectory: "", previousWorktreesDirectories: [chosen] },
    }[place];
    writeFileSync(path.join(base, "userdata", "settings.json"), JSON.stringify(settings));
    const dir = path.join(place === "own" ? path.join(base, "worktrees") : chosen, ...depth);
    mkdirSync(path.dirname(dir), { recursive: true });
    git(world.main, "worktree", "add", "-q", "-b", "feature/x", dir, "main");
    commit(dir, "x.txt");
    const item = land(world, dir, "x");
    git(world.main, "fetch", "-q", "origin");
    return { world, dir, item };
  };
  for (const place of ["own", "chosen", "chosen before"] as const)
    test(`When a merge and gc clean up (${place} folder), Then it stays with its branch, and gc says whose it is`, async () => {
      const { world, dir, item } = thread(place);
      for (const cwd of [world.main, dir]) {
        const { notes, branchDeleted } = await landed(world, item, cwd);
        expect(notes.join("\n")).toContain("a worktree of a T3 Code thread");
        expect(branchDeleted).toBe(false);
      }
      expect(git(dir, "branch", "--show-current")).toBe("feature/x");
      expect(sweep(world).kept).toContainEqual(
        expect.objectContaining({ reason: "a worktree of a T3 Code thread; remove it there" }),
      );
      expect(existsSync(dir)).toBe(true);
    });
  test("When another worktree stands in the folder that the person chose, Then gc treats it as before", () => {
    const { world, dir } = thread("chosen", ["mine"]);
    sweep(world);
    expect(existsSync(dir)).toBe(false);
  });
});
