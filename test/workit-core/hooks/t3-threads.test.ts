// What Workit does in the threads of T3 Code that have no card, and in the terminal of the same app. The payloads came from
// the real app (test/fixtures/antigravity), with what T3 Code puts around a message.
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { handleAntigravityHook } from "@/packages/workit-antigravity/hooks/workit-hook";
import { readAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import { liveProbe } from "@/packages/workit-core/src/core/live-session";
import { withoutT3Guidance } from "@/packages/workit-core/src/hooks/prompt-text";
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
const wrapped = (name: string) => (text: string) =>
  String(antigravityFixture(`agy-1.6.7/${name}`, "/").lastUserInput).replace(
    "(the user's message)",
    () => text,
  );
const GUIDED = {
  "up to 0.1.18": wrapped("pre-invocation-t3-code"),
  later: wrapped("pre-invocation-t3-code-later"),
};
/** What it writes behind the message, where the agent has the guidance already. */
const RUNTIME = /<runtime_info>[^]*$/u.exec(GUIDED["up to 0.1.18"](""))![0];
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
  test("When only the block about what it runs on stands behind it, Then the message is taken as it was typed", () => {
    for (const between of ["", "\n"])
      expect(withoutT3Guidance(`/wk-catch-up${between}${RUNTIME}`)).toBe("/wk-catch-up");
  });
  test("When the person quotes that block and writes on, Then nothing is taken away", () => {
    const quoted = `${RUNTIME}\n\nWhat is this?`;
    expect(withoutT3Guidance(quoted)).toBe(quoted);
    for (const guided of Object.values(GUIDED)) {
      expect(withoutT3Guidance(guided(quoted))).toBe(quoted);
      const more = `${guided("x")}\n\nWhat is this?`;
      expect(withoutT3Guidance(more)).toBe(more);
    }
  });
});

test("Given megabytes of pasted blocks of that kind, When the message is taken out, Then nothing of it is lost, and no form of them is read again for each", () => {
  const ends = "</pull_request_linking>\n<workspace_folders>\n";
  const middle = "\n</t3_code_instructions>\n\n<user_request>\n";
  // No time is measured: linear work takes a few ms, quadratic work outlasts the runner's limit.
  for (const block of [RUNTIME, `${RUNTIME}${ends}`, ends, middle, "<runtime_info>"]) {
    const pasted = `Look:\n${block.repeat(Math.ceil(6_000_000 / block.length))}\nWhat is this?`;
    expect(withoutT3Guidance(pasted) === pasted).toBe(true);
    for (const guided of Object.values(GUIDED))
      expect(withoutT3Guidance(guided(pasted)) === pasted).toBe(true);
    expect(withoutT3Guidance(`${pasted}\n${RUNTIME}`) === pasted).toBe(true);
  }
});

/** A conversation of `agy`, whose transcript is in `app`. */
const TALK = "00000000-0000-4000-8000-00000000000a";
const talk = (cwd: string, app = "antigravity-cli") => {
  const transcriptPath = path.join(process.env.WORKIT_STATE_DIR!, app, "transcript_full.jsonl");
  mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const wrote = (type: string, content: string) => {
    // As the app has it, in whole seconds.
    const created_at = `${new Date().toISOString().slice(0, 19)}Z`;
    const line = { ...antigravityFixture("agy-1.6.7/transcript-answer", cwd), type, created_at };
    appendFileSync(transcriptPath, `${JSON.stringify({ ...line, content })}\n`);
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
    stops: (extra = {}) => void send("stop", extra),
    /** A message that the app takes while the agent works: only its transcript has it. */
    typesMeanwhile: (text: string) => {
      const line = antigravityFixture("agy-1.6.7/transcript-typed-while-working", cwd);
      wrote(
        "USER_INPUT",
        String(line.content).replace("(the user's message)", () => text),
      );
    },
    /** The next call to the model in the same run. */
    goesOn: () => void send("pre-invocation", { invocationNum: 1 }),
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
  test("When the run ends after the agent has said it, Then it counts as told at once, also for another session", () => {
    const cwd = back();
    const { types, wrote, stops } = talk(cwd);
    wrote("PLANNER_RESPONSE", types("I am back").block!);
    const back0 = path.join(process.env.WORKIT_STATE_DIR!, "person.back");
    expect(readFileSync(back0, "utf8")).not.toBe("");
    stops();
    expect(readFileSync(back0, "utf8")).toBe("");
  });
  test("When the agent leaves it out three times, Then the person's next message brings one line that says so, once", () => {
    const { types } = talk(back());
    for (const text of ["I am back", "go on", "and now?"])
      expect(types(text).block).toContain(QUESTION);
    expect(types(LABEL).answer).not.toContain("could not be shown");
    const { answer, block } = types("still there?");
    expect(block).toBeUndefined();
    expect(answer).toContain("could not be shown on their screen. Tell them in one line");
    expect(types("fine").answer).not.toContain("could not be shown");
  });
  const later = () => setSystemTime(new Date(Date.now() + 300 * MINUTE));
  const owns = (...texts: string[]) =>
    talk(
      repo([
        seen(300),
        ...texts.map((text, at) => ({ ...ask(280 - at, text, TALK), item: `a1b2c3d4e5f${at}` })),
      ]),
    );
  test("When this session's own question was told, Then it is not said twice in that return, and again at the next, as on other hosts", () => {
    const { types, wrote, stops } = owns(QUESTION);
    wrote("PLANNER_RESPONSE", types("I am back").block!);
    stops();
    expect(types("go on").block).toBeUndefined();
    later();
    expect(types("here again").block).toContain(QUESTION);
  });
  test("When the agent left it out three times and the line said so, Then the next return asks for it again", () => {
    const { types } = owns(QUESTION);
    for (const text of ["I am back", "go on", "and now?"])
      expect(types(text).block).toContain(QUESTION);
    expect(types("still there?").answer).toContain("could not be shown");
    later();
    expect(types("here again").block).toContain(QUESTION);
  });
  test("When the text had room for three of six questions, Then the next return brings the others", () => {
    const { types, wrote, stops } = owns("One?", "Two?", "Three?", "Four?", "Five?", "Six?");
    const { block } = types("I am back");
    expect(block).not.toContain("Six?");
    wrote("PLANNER_RESPONSE", block!);
    stops();
    later();
    expect(types("here again").block).toContain("Six?");
  });
  test("When a script sends the prompt (`agy -p`), Then its output has no catch-up, and the person is still away", () => {
    const cwd = waiting();
    const { types } = talk(cwd);
    const host = spyOn(liveProbe, "run");
    const platform = liveProbe.platform;
    liveProbe.platform = "test";
    try {
      const script = ["agy --model gemini-helium-low -p Say blue.", "/opt/bin/agy --print=x"];
      for (const command of script) {
        host.mockReturnValue(` 1 ${command}\n`);
        expect(types("I am back").answer).not.toContain(QUESTION);
        expect(readAway()).not.toBeNull();
      }
      host.mockReturnValue(" 1 agy --model gemini-helium-low -i what does the -p option do\n");
      expect(types("I am back").block).toContain(QUESTION);
    } finally {
      liveProbe.platform = platform;
      host.mockRestore();
    }
  });
  test("When it is an app that was not tried, Then it is shown as before", () => {
    const { answer, block } = talk(back(), "antigravity").types("I am back");
    expect(block).toBeUndefined();
    expect(answer).toContain(`"user_markdown":"`);
  });
});

describe("Given the person left while the agent works in Antigravity", () => {
  const leaves = () => {
    const world = talk(repo([seen(1), ask(50, QUESTION)]));
    world.types("I am off to lunch, go on without me");
    setAway(process.env, null);
    const later = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * MINUTE));
    return { ...world, later };
  };
  for (const hook of ["goesOn", "stops"] as const)
    test(`When they write before the run is over, Then the next hook that runs (${hook}) ends the absence, and their next message brings the catch-up`, () => {
      const { later, typesMeanwhile, types, [hook]: runs } = leaves();
      later(40);
      runs();
      expect(readAway()).not.toBeNull();
      typesMeanwhile("I am back");
      runs();
      expect(readAway()).toBeNull();
      later(1);
      expect(types("go on").block).toContain(QUESTION);
    });
  test("When they wrote within the half hour after they left, or another agent did, or it is a helper's own run, Then it goes on", () => {
    const { later, typesMeanwhile, wrote, stops } = leaves();
    later(5);
    typesMeanwhile("one more thing");
    later(60);
    typesMeanwhile(LABEL);
    // With a block behind it that Workit does not know, in T3 Code's wrapping or in the app's.
    typesMeanwhile(`<user_request>\n${LABEL}\n</user_request>\n<new_block>\nx\n</new_block>`);
    typesMeanwhile(
      `<t3_code_instructions>\nx\n</t3_code_instructions>\n\n<user_request>\n${LABEL}\n</user_request>\n<new_block>\nx\n</new_block>`,
    );
    wrote("USER_INPUT", `<USER_REQUEST>\n${LABEL}\n</USER_REQUEST>\n<NEW_BLOCK>\nx\n</NEW_BLOCK>`);
    wrote("USER_INPUT", `<NEW_BLOCK>\n${LABEL}\n</NEW_BLOCK>`);
    stops();
    expect(readAway()).not.toBeNull();
    typesMeanwhile("the lead's words to its helper");
    stops({ conversationId: "00000000-0000-4000-8000-00000000000b" });
    expect(readAway()).not.toBeNull();
    stops();
    expect(readAway()).toBeNull();
  });
});

describe("Given the worktree of a thread, which T3 Code made and whose branch is merged", () => {
  afterEach(reset);
  /** In the folder that T3 Code has by itself, or in the one of its settings. */
  const thread = (
    place: "own" | "chosen" | "chosen before" | "beside",
    depth = ["proj", "t3-1a2b3c4d"],
  ) => {
    const world = setup();
    const beside = path.dirname(world.main);
    if (place === "beside") depth = [`${path.basename(world.main)}-wt`, "x"];
    const base = path.join(world.root, "t3");
    Object.assign(world.env, { T3CODE_HOME: base });
    const chosen = place === "beside" ? beside : path.join(world.root, "trees");
    mkdirSync(path.join(base, "userdata"), { recursive: true });
    const settings = {
      own: {},
      chosen: { worktreesDirectory: chosen },
      beside: { worktreesDirectory: chosen },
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
  test("When the thread has several repositories, which stand one level deeper, Then they stay", () => {
    const { world, dir } = thread("own", ["proj", "feature-x-0123456789abcdef", "api"]);
    sweep(world);
    expect(existsSync(dir)).toBe(true);
  });
  test("When the person chose the parent of our old `<repo>-wt` folder, Then gc takes ours as before", () => {
    const { world, dir } = thread("beside");
    sweep(world);
    expect(existsSync(dir)).toBe(false);
  });
  test("When another worktree stands in the folder that the person chose, Then gc treats it as before", () => {
    const { world, dir } = thread("chosen", ["mine"]);
    sweep(world);
    expect(existsSync(dir)).toBe(false);
  });
});
