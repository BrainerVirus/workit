// The hidden field's core (docs/specs/secret-field.md). Every value is made up.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createSecretQuestions,
  isThisMachine,
  thisMachine,
  type SecretAnswer,
  type SecretQuestion,
} from "@/packages/workit-core/src/core/secret/questions";
import { mask, refusal, runWithSecret } from "@/packages/workit-core/src/core/secret/run";
import { secretFieldOn } from "@/packages/workit-core/src/core/secret/setting";
import { secretWords } from "@/packages/workit-core/src/core/secret/words";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());

const VALUE = "made-up/value 1";
const cwd = mkdtempSync(path.join(tmpdir(), "secret-"));
const QUESTION: SecretQuestion = {
  name: "npm password",
  why: "npm asks for it",
  asker: { kind: "agent", session: "Publish" },
  command: "npm publish",
  cwd,
};
let scripts = 0;
/** A command that runs `code`; from a file, so that no shell reads its quotes. */
const node = (code: string, ...args: string[]): string => {
  const file = path.join(cwd, `script-${(scripts += 1)}.cjs`);
  writeFileSync(file, code);
  return [process.execPath, file, ...args].map((word) => `"${word}"`).join(" ");
};

describe("a question", () => {
  const ask = (times = { field: 5_000, answer: 5_000 }, signal?: AbortSignal) => {
    const questions = createSecretQuestions(times);
    let id = "";
    const answer = questions.ask(QUESTION, (given) => void (id = given), signal);
    return { questions, id, answer };
  };

  test("Given one field that took it, Then no other can, and its key answers once", async () => {
    const { questions, id, answer } = ask();
    const { question, key } = questions.take(id, true)!;
    expect(question).toEqual(QUESTION);
    expect(questions.take(id, true)).toBeNull();
    expect(questions.answer(id, "00", VALUE)).toBe(false);
    expect(questions.answer(id, "", VALUE)).toBe(false);
    expect(questions.answer(id, key, VALUE)).toBe(true);
    expect(questions.answer(id, key, "another")).toBe(false);
    expect(await answer).toEqual({ kind: "value", value: VALUE });
  });

  test("Given only its id, Then nobody answers it before a field took it", async () => {
    const { questions, id, answer } = ask({ field: 20, answer: 20 });
    expect(questions.answer(id, "", VALUE)).toBe(false);
    expect((await answer).kind).toBe("no_field");
  });

  const ends: [SecretAnswer["kind"], (asked: ReturnType<typeof ask>) => void][] = [
    ["declined", ({ questions, id }) => questions.answer(id, questions.take(id, true)!.key)],
    ["declined", ({ questions, id }) => questions.answer(id, questions.take(id, true)!.key, "")],
    ["stopped", ({ questions }) => questions.stop()],
  ];
  test.each(ends)("ends as %s", async (kind, act) => {
    const asked = ask();
    act(asked);
    expect(await asked.answer).toEqual({ kind } as SecretAnswer);
  });

  test("Given no answer in time, Then it is over and a late one reaches nothing", async () => {
    const { questions, id, answer } = ask({ field: 5_000, answer: 20 });
    const { key } = questions.take(id, true)!;
    expect((await answer).kind).toBe("no_answer");
    expect(questions.answer(id, key, VALUE)).toBe(false);
  });

  test("Given a turn that is stopped, Then it ends", async () => {
    const turn = new AbortController();
    const { answer } = ask(undefined, turn.signal);
    turn.abort();
    expect((await answer).kind).toBe("stopped");
  });

  test("Given a window on another machine, Then it gets nothing, and one here still can", async () => {
    const lost = ask({ field: 20, answer: 20 });
    expect(lost.questions.take(lost.id, false)).toBeNull();
    expect((await lost.answer).kind).toBe("remote");
    const { questions, id, answer } = ask();
    expect(questions.take(id, false)).toBeNull();
    expect(questions.answer(id, questions.take(id, true)!.key, VALUE)).toBe(true);
    expect((await answer).kind).toBe("value");
  });
});

test("tells this machine from another one, also one of the same name", () => {
  const here = thisMachine();
  expect(isThisMachine(here)).toBe(true);
  expect(isThisMachine({ ...here, host: "elsewhere" })).toBe(false);
  expect(isThisMachine({ ...here, boot: here.boot - 60_000 })).toBe(false);
});

describe("the command", () => {
  test("gets the value on stdin, not in its environment or arguments", async () => {
    const command = node(
      "let t='';process.stdin.on('data',d=>t+=d).on('end',()=>console.log(t.length,JSON.stringify([process.env,process.argv]).includes(t.trim())))",
    );
    expect(await runWithSecret({ command, cwd }, VALUE)).toEqual({
      exit: 0,
      output: `${VALUE.length + 1} false\n`,
    });
  });

  test("gets it in the variable it named, and its output is masked", async () => {
    const command = node("console.log('is',process.env.MY_CODE);process.exit(3)");
    const ran = await runWithSecret({ command, cwd, env: "MY_CODE" }, VALUE);
    expect(ran).toEqual({ exit: 3, output: "is [SECRET]\n" });
  });

  /** Whether a process still runs. */
  const runs = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test.each([
    ["what it started", ""],
    ["one that does not listen to the signal", "process.on('SIGTERM',()=>{});"],
  ])("Given a stopped turn, Then it ends with %s", async (_what, deaf) => {
    const file = path.join(cwd, `pid-${deaf.length}`);
    const command = node(
      `${deaf}if(process.argv[2]){require("fs").writeFileSync(process.argv[2],String(process.pid))}else{require("child_process").spawn(process.execPath,[__filename,${JSON.stringify(file)}],{stdio:"inherit"})}setInterval(()=>{},1000)`,
    );
    const turn = new AbortController();
    const ran = runWithSecret({ command, cwd }, VALUE, { signal: turn.signal });
    while (!existsSync(file) || !readFileSync(file, "utf8")) await Bun.sleep(50);
    const started = Number(readFileSync(file, "utf8"));
    expect(runs(started)).toBe(true);
    turn.abort();
    await ran;
    while (runs(started)) await Bun.sleep(50);
  });

  test("Given a turn that was stopped before, Then it does not run", async () => {
    const file = path.join(cwd, "ran");
    const command = node(`require("fs").writeFileSync(${JSON.stringify(file)},"")`);
    await runWithSecret({ command, cwd }, VALUE, { signal: AbortSignal.abort() });
    expect(existsSync(file)).toBe(false);
  });

  test("Given something in the background that keeps the output open, Then the answer still comes", async () => {
    const command = node(
      `require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},20000)"],{stdio:"inherit",detached:true}).unref();console.log("started")`,
    );
    expect(await runWithSecret({ command, cwd }, VALUE)).toEqual({ exit: 0, output: "started\n" });
  });

  test("Given an endless output, Then its end is kept, and no part of a value at a cut", async () => {
    // 262,144 bytes are kept: the first of them stand in the middle of the value.
    const command = node(
      "process.stdout.write('x'.repeat(5000)+process.env.MY_CODE+'y'.repeat(262144-7)+'end')",
    );
    const { output } = await runWithSecret({ command, cwd, env: "MY_CODE" }, VALUE);
    expect(output.length).toBeLessThan(8_100);
    expect(output).toEndWith("yend");
    // All of it is one value but for its end, so what is left of the cut one would show.
    const many = node("process.stdout.write('z'+process.env.MY_CODE.repeat(20000))");
    const masked = await runWithSecret({ command: many, cwd, env: "MY_CODE" }, VALUE);
    expect(masked.output).toMatch(/^\[…\][A-Z[\]]*$/u);
  });
});

describe("the mask", () => {
  test("hides the value and its common encodings, also cut at the start", () => {
    const bytes = Buffer.from(VALUE);
    const base64 = bytes.toString("base64").replace(/=+$/u, "");
    const hex = bytes.toString("hex");
    const text = `${VALUE} ${encodeURIComponent(VALUE)} ${base64} ${hex} ${hex.toUpperCase()}`;
    expect(mask(text, VALUE)).toBe("[SECRET] [SECRET] [SECRET] [SECRET] [SECRET]");
    expect(mask(`value 1 ${"o".repeat(50)}`, VALUE, true)).not.toContain("value 1");
  });

  test.each(["12345", " 12345 "])("Given the short value %p, Then nothing is shown", (value) => {
    const shown = mask("the pin 12345 is wrong", value);
    expect(shown).not.toContain("pin");
    expect(shown).not.toContain("12345");
  });
});

describe("is not asked", () => {
  const asked = { name: "a code", why: "npm asks", command: "npm publish" };
  test.each([
    ["the shell would put it into the arguments", { command: "x -p $MY_CODE", env: "MY_CODE" }],
    ["the same with braces", { command: 'x "${MY_CODE}"', env: "MY_CODE" }],
    ["the same on Windows", { command: "x %MY_CODE%", env: "MY_CODE" }],
    ["the variable loads code", { env: "LD_PRELOAD" }],
    ["the reason has lines that look like the question's", { why: "npm asks\nOnly this gets it" }],
    ["the command is turned around", { command: "echo \u202Eabc" }],
    ["a carriage return hides a part of it", { command: "rm -rf x\recho hello" }],
    ["a tag that no font draws", { command: "echo a\u{E0061}" }],
    ["a blank that is none", { command: "echo a\u00A0b" }],
    ["nobody can read all of it", { command: "x".repeat(4_001) }],
    ["a log would keep the output", { command: "workit check --name a -- npm publish" }],
  ])("when %s", (_why, change) => {
    expect(refusal({ ...asked, ...change })).toBeString();
  });

  test("but it is, when the program reads the variable itself, or the command has lines", () => {
    expect(refusal({ ...asked, env: "NPM_CONFIG_OTP" })).toBeNull();
    expect(refusal({ ...asked, command: "x $MY_CODES", env: "MY_CODE" })).toBeNull();
    expect(refusal({ ...asked, command: "cd a &&\n\tnpm publish" })).toBeNull();
  });
});

describe("the setting", () => {
  const before = process.env.WORKIT_CONFIG_DIR;
  afterEach(() => {
    if (before === undefined) delete process.env.WORKIT_CONFIG_DIR;
    else process.env.WORKIT_CONFIG_DIR = before;
  });
  test.each([
    [null, true],
    ["{}", true],
    ['{"secretField":"on"}', true],
    ['{"secretField":"off"}', false],
    ['{"secretField":{"default":"on"}}', false],
    ["{", false],
  ])("Given %p in config.json, Then the field is on: %p", (text, isOn) => {
    const dir = mkdtempSync(path.join(tmpdir(), "secret-config-"));
    process.env.WORKIT_CONFIG_DIR = dir;
    if (text !== null) writeFileSync(path.join(dir, "config.json"), text);
    expect(secretFieldOn()).toBe(isOn);
  });
});

describe("what the person reads", () => {
  test.each(["en", "es-419", "pt_BR"])(
    "in %s names the asker, the way in and the lines",
    (locale) => {
      const agent = secretWords(QUESTION, locale);
      const helper = secretWords(
        {
          ...QUESTION,
          asker: { kind: "helper", session: "Publish" },
          env: "MY_CODE",
          command: "a\n".repeat(20),
        },
        locale,
      );
      expect(agent.asker).toContain("Publish");
      expect(helper.asker).not.toBe(agent.asker);
      expect(helper.place).toContain("MY_CODE");
      expect(helper.scroll).toContain("21");
      expect(agent.scroll).toBe("");
      expect(agent.command).toEqual([QUESTION.command]);
    },
  );

  test("each language has its own words, and an unknown one is English", () => {
    const texts = (locale: string) => {
      const { only, placeholder, promise, decline, run } = secretWords(QUESTION, locale);
      return [only, placeholder, promise, decline, run];
    };
    const [en, es, pt] = ["en", "es", "pt"].map(texts);
    en.forEach((text, at) => {
      expect(es[at]).not.toBe(text);
      expect(pt[at]).not.toBe(text);
    });
    expect(texts("fr")).toEqual(en);
  });

  test("a title with line breaks stays one short line", () => {
    const { asker } = secretWords(
      { ...QUESTION, asker: { kind: "agent", session: `a\n\nb${"c".repeat(200)}` } },
      "en",
    );
    expect(asker).toContain('"a bc');
    expect(asker.length).toBeLessThan(90);
  });
});
