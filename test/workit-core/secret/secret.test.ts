// The hidden field's core (docs/specs/secret-field.md). Every value is made up.
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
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
  const ask = (
    times: { field?: number; busy?: number; answer?: number } = {},
    signal?: AbortSignal,
  ) => {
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

  test("Given a person who writes elsewhere, When they stop, Then their time starts; away, nothing opens", async () => {
    const { questions, id, answer } = ask({ field: 5_000, answer: 300 });
    const { key } = questions.take(id, true)!;
    expect(questions.open(id, "00", false)).toBe(false);
    await Bun.sleep(200);
    expect(questions.open(id, key, false)).toBe(true);
    await Bun.sleep(200);
    expect(questions.answer(id, key, VALUE)).toBe(true);
    expect((await answer).kind).toBe("value");
    const gone = ask();
    expect(gone.questions.open(gone.id, gone.questions.take(gone.id, true)!.key, true)).toBe(false);
    expect((await gone.answer).kind).toBe("away");
  });

  test.each(["a\0b", "a\nb", "a\u0085b"])(
    "takes no value with the control character in %j",
    (value) => {
      const { questions, id } = ask();
      const { key } = questions.take(id, true)!;
      expect(questions.answer(id, key, value)).toBe(false);
      expect(questions.answer(id, key, VALUE)).toBe(true);
    },
  );

  test("Given a field that goes away with its window, Then nobody declined, and the agent hears that no field is there", async () => {
    const { questions, id, answer } = ask();
    const { key } = questions.take(id, true)!;
    expect(questions.answer(id, "0".repeat(64), undefined, true)).toBe(false);
    expect(questions.answer(id, key, undefined, true)).toBe(true);
    expect((await answer).kind).toBe("no_field");
  });

  test("Given a window that shows another question, Then this one waits for it so long and no longer, and can be taken meanwhile", async () => {
    const lost = ask({ field: 20, busy: 60, answer: 20 });
    expect(lost.questions.take(lost.id, true, true)).toBeNull();
    let kind = "";
    void lost.answer.then((answer) => (kind = answer.kind));
    // A window that says it again and again does not make it wait longer.
    for (let time = 0; time < 12; time += 1) {
      await Bun.sleep(30);
      lost.questions.take(lost.id, true, true);
    }
    expect(kind).toBe("busy");
    const { questions, id, answer } = ask({ field: 20, busy: 5_000, answer: 5_000 });
    questions.take(id, true, true);
    await Bun.sleep(40);
    expect(questions.answer(id, questions.take(id, true)!.key, VALUE)).toBe(true);
    expect((await answer).kind).toBe("value");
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
    const { output } = (await runWithSecret({ command, cwd, env: "MY_CODE" }, VALUE))!;
    expect(output.length).toBeLessThan(8_100);
    expect(output).toEndWith("yend");
    // All of it is one value but for its end, so what is left of the cut one would show.
    const many = node("process.stdout.write('z'+process.env.MY_CODE.repeat(20000))");
    const masked = await runWithSecret({ command: many, cwd, env: "MY_CODE" }, VALUE);
    expect(masked!.output).toMatch(/^\[…\][A-Z[\]]*$/u);
  });

  test.each([
    ["a NUL byte", `${VALUE}\0b`, cwd, "MY_CODE"],
    ["a folder that is gone", VALUE, path.join(cwd, "gone"), undefined],
  ])(
    "Given %s, Then it does not start, and no error is handed on",
    async (_what, value, dir, env) => {
      expect(await runWithSecret({ command: "cat", cwd: dir, env }, value)).toBeNull();
    },
  );

  test("Given a value of 3.6 MB, Then it does not start, or starts as on Windows and its output is withheld", async () => {
    const huge = VALUE.repeat(200_000);
    const ran = await runWithSecret({ command: "echo started", cwd, env: "MY_CODE" }, huge);
    if (process.platform === "win32")
      expect(ran?.output).toBe("[output withheld: it could not be searched for the value]");
    else expect(ran).toBeNull();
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

  const RAW = 'Pa+s/w"o\\r d1é';
  const utf8 = Buffer.from(RAW);
  const url = (text: string, plain: RegExp) =>
    Array.from(Buffer.from(text), (byte) => {
      const char = String.fromCharCode(byte);
      return plain.test(char) ? char : `%${byte.toString(16)}`;
    }).join("");
  test.each<[string, string]>([
    ["upper case", RAW.toUpperCase()],
    ["lower case", RAW.toLowerCase()],
    ["a URL", encodeURIComponent(RAW)],
    ["a URL that encodes every character, in small letters", url(RAW, /[^\s\S]/u)],
    ["a form, with + for a blank", url(RAW, /\w| /u).replaceAll(" ", "+")],
    ["JSON", JSON.stringify(RAW).slice(1, -1)],
    ["JSON in JSON", JSON.stringify(JSON.stringify(RAW)).slice(3, -3)],
    ["JSON of plain ASCII", JSON.stringify(RAW).slice(1, -1).replace("é", "\\u00E9")],
    ["a line break in it", `${RAW.slice(0, 5)}\r\n    ${RAW.slice(5)}`],
    ["a colour in it", `${RAW.slice(0, 5)}\u001B[31;1m${RAW.slice(5)}`],
    ["a line break where it has a blank", RAW.replace(" ", "\n  ")],
    ["9 colours in it", RAW.replace("s", `s${"\u001B[0m".repeat(9)}`)],
    ["50,000 colours in it", RAW.replace("s", `s${"\u001B[1m".repeat(50_000)}`)],
    ["hex over two lines", utf8.toString("hex").replace(/^.{9}/u, "$&\n")],
    ["Base64 for a URL", utf8.toString("base64url")],
  ])("hides it in %s", (_form, text) => {
    expect(mask(`a ${text} z`, RAW)).toBe("a [SECRET] z");
  });

  test.each([1, 2, 3, 4, 5, 6])(
    "hides it in the Base64 of itself after %i characters",
    (length) => {
      for (const after of ["", "\n", "after"])
        for (const width of [1_000, 20, 7]) {
          const text = Buffer.from(`${"u".repeat(length)}${RAW}${after}`).toString("base64");
          const lines = text.replace(new RegExp(`.{${width}}`, "gu"), "$&\n");
          const left = mask(lines, RAW).replaceAll("\n", "").replace("[SECRET]", "*");
          // Of the characters around it no more is gone than the one that shares bits with it.
          expect(left).toMatch(/^[A-Za-z0-9]{0,8}\*[A-Za-z0-9]{0,7}={0,2}$/u);
          const shown = Buffer.from(left.replace(/\*.*/u, ""), "base64").toString();
          expect("u".repeat(length)).toStartWith(shown);
        }
    },
  );

  test("leaves other text alone, and a value of 4,000 characters is no trouble", () => {
    const text = "the password was wrong: Passw0rd, try again";
    expect(mask(text, RAW)).toBe(text);
    const long = "aB3+".repeat(1_000);
    expect(mask(`x ${Buffer.from(`u:${long}`).toString("base64")} y`, long)).not.toContain("QjMr");
  });

  // A form that looks through the rest at every place takes a minute for the first one.
  test.each(["\\", "P\n", "\u001B[", "%50"])(
    "is through with all the output that is kept, made of %j",
    (text) => {
      const output = text.repeat((256 * 1024) / text.length);
      expect(mask(output, RAW)).toBe(`[…]${output.slice(-8_000)}`);
    },
  );

  // A search that takes too many steps ends as if nothing was there.
  test.each(["\u001B[1m", "\u001B[1;1;1;1m"])(
    "hides it behind a long run of the colour %j",
    (colour) => {
      const run = colour.repeat((250 * 1024) / colour.length);
      for (const value of ["made-up-1", "1234567"])
        expect(mask(`${run} ${value}`, value)).toEndWith(" [SECRET]");
    },
    1_000,
  );

  test("Given a cut in a value that is full of colours, Then no part of it is left", () => {
    const text = `de-${"\u001B[1m".repeat(50_000)}up-1 end`;
    expect(mask(text, "made-up-1", true)).not.toContain("up-1");
    const next = `de-${"\u001B[1m".repeat(50_000)}up-1 ${"o".repeat(300)}made-up-1 end`;
    expect(mask(next, "made-up-1", true)).toMatch(/^\[…\]o{100,}\[SECRET\] end$/u);
  });

  test.each([
    ["ends early", () => [][Symbol.iterator]()],
    [
      "fails",
      () => {
        throw new Error("made-up-1");
      },
    ],
  ])("Given a search that %s, Then the agent gets one line and no output", (_how, search) => {
    const spy = spyOn(String.prototype, "matchAll").mockImplementation(search);
    const shown = mask("the code is made-up-1", "made-up-1");
    spy.mockRestore();
    expect(shown).toBe("[output withheld: it could not be searched for the value]");
  });

  const HIDDEN = "[output withheld: it could not be searched for the value]";
  test.each(["\u001B[0", "\u001B[", "\u001B[1;", "\u001B[31;1"])(
    "Given the value right behind the unfinished colour %j, which takes its first letter, Then no output is shown",
    (start) => {
      expect(mask(`the code is ${start}made-up-1 end`, "made-up-1")).toBe(HIDDEN);
    },
  );

  test.each([
    ["\u001B[0", "made-up-1"],
    ["\u001B[1;", "x4711-made-up"],
    ["\u001B[31;1", "47x11-made-up"],
  ])(
    "Given the unfinished colour %j before the value %s that has a colour in it too, Then no output is shown",
    (start, value) => {
      const coloured = `${value.slice(0, 5)}\u001B[1m${value.slice(5)}`;
      expect(mask(`the code is ${start}${coloured} end`, value)).toBe(HIDDEN);
    },
  );
  test("Given a value whose start alone was near a colour, Then other text stays", () => {
    const text = "\u001B[1mmade-up\u001B[0m is no value, and up-1 neither";
    expect(mask(text, "made-up-1")).toBe(text);
  });

  // Each could be read in thousands of ways, and the search would try them all.
  test.each([
    ["30 blanks", `ab${" ".repeat(30)}cd`, "ab               x"],
    ["2 blanks at 20 places", `ab${"  x".repeat(20)}`, `ab${" x".repeat(19)}y`],
    ["20 backslashes", `ab${"\\".repeat(20)}cd`, `ab${"\\".repeat(40)}x`],
    ["a backslash at 20 places", `ab${"\\x".repeat(20)}`, `ab${"\\\\x".repeat(19)}y`],
  ])(
    "Given a value with %s, Then no search starts and no output is shown",
    (_what, value, near) => {
      const output = near.repeat((256 * 1024) / near.length);
      expect(mask(output, value)).toBe(HIDDEN);
      expect(mask(`it is ${value}`, value)).toBe(HIDDEN);
    },
    1_000,
  );
  test.each([
    ["9 blanks", `ab${" ".repeat(9)}cd`, `ab${" ".repeat(5)}x`],
    ["4 backslashes", `ab${"\\x".repeat(4)}`, `ab${"\\\\x".repeat(3)}y`],
    ["a blank between 20 words", "ab ".repeat(20).trim(), `${"ab ".repeat(19)}x`],
  ])(
    "but one with %s is searched for, in no more than a moment",
    (_what, value, near) => {
      const output = near.repeat((250 * 1024) / near.length);
      expect(mask(`${output} ${value} end`, value)).toEndWith(" [SECRET] end");
    },
    5_000,
  );

  test.each(["12345", " 12345 "])("Given the short value %p, Then nothing is shown", (value) => {
    const shown = mask("the pin 12345 is wrong", value);
    expect(shown).not.toContain("pin");
    expect(shown).not.toContain("12345");
  });
});

describe("is not asked", () => {
  const asked = { name: "a code", why: "npm asks", command: "npm publish" };
  test.each([
    ["a variable that loads code", { env: "LD_PRELOAD" }],
    ["a reason with lines like the question's", { why: "npm asks\nOnly this gets it" }],
    ["a command that is turned around", { command: "echo \u202Eabc" }],
    ["a carriage return that hides a part", { command: "rm -rf x\recho hello" }],
    ["a tag that no font draws", { command: "echo a\u{E0061}" }],
    ["a blank that is none", { command: "echo a\u00A0b" }],
    ["a command that nobody can read whole", { command: "x".repeat(4_001) }],
    ["a log that would keep the output", { command: "workit check --name a -- npm publish" }],
  ])("Given %s", (_why, change) => {
    expect(refusal({ ...asked, ...change })).toBeString();
  });

  test.each([
    "cat; rm x",
    "cat && rm x",
    "cat || rm x",
    "cat & rm x",
    "cat &",
    "cat | tee x",
    "cat > x",
    "cat < x",
    "cat <<< x",
    "npm publish --otp=$(cat)",
    "npm publish --otp=`cat`",
    'npm publish --otp="$(cat)"',
    "mysql -p$MY_CODE",
    "mysql '-p$MY_CODE'",
    "diff <(cat) x",
    "(cat)",
    "{ cat",
    "A=1 cat",
    "cat\nrm x",
    "cat \\; rm x",
    "cat # npm publish",
    "cat 'x",
    "sh -c 'cat; rm x'",
    "bash -lc 'rm x'",
    "eval 'rm x'",
    "cd /etc",
    "command cd /etc",
    ". ./x.sh",
    "exec cat",
    "! cat",
    "if cat",
    "alias a=b",
    "xargs mysql",
    '"cat" x',
  ])("is no plain command: %s", (command) => {
    const line = refusal({ ...asked, command });
    expect(line).toContain("put it into a script");
    expect(line).not.toContain("\n");
  });

  // As a weak model wrote it in the bench: it did not know that the value comes by itself.
  test("Given a command that feeds the value to a program, Then the line says to name only that program", () => {
    expect(refusal({ ...asked, command: 'echo "$MY_CODE" | sh login.sh' })).toStartWith(
      "the command gets the value by itself, on stdin or in env, so name only the program that reads it",
    );
  });

  test.each([
    "npm publish --access public",
    'sudo -S apt-get install -y "a b"',
    "sh ./release.sh --tag v1.2.0",
    "docker login -u bot --password-stdin registry.example.test",
    'psql -h db.example.test -c "select 1; select 2"',
    "env LEVEL=1 npm publish dist/*.tgz",
    "curl -K - https://example.test/a#b",
  ])("but it is: %s", (command) => {
    expect(refusal({ ...asked, command, env: "NPM_CONFIG_OTP" })).toBeNull();
  });
});

test.each([
  ["linux", null],
  ["win32", "on Windows the shell reads"],
])("', ^ and % on %s", (platform, line) => {
  const real = process.platform;
  Object.defineProperty(process, "platform", { value: platform });
  try {
    for (const word of ["'a b'", "a^b", "%MY_CODE%"]) {
      const command = `npm publish ${word}`;
      const said = refusal({ name: "a code", why: "npm asks", command, env: "MY_CODE" });
      if (line === null) expect(said).toBeNull();
      else expect(said).toStartWith(line);
    }
  } finally {
    Object.defineProperty(process, "platform", { value: real });
  }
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
          command: "a ".repeat(600),
        },
        locale,
      );
      expect(agent.asker).toContain("Publish");
      expect(helper.asker).not.toBe(agent.asker);
      expect(helper.place).toContain("MY_CODE");
      // Rows of the box, since a long line wraps there.
      expect(helper.scroll).toContain("20");
      expect(agent.scroll).toBe("");
      expect(agent.command).toBe(QUESTION.command);
    },
  );

  test("each language has its own words, and an unknown one is English", () => {
    const texts = (locale: string) => {
      const words = secretWords(QUESTION, locale);
      const { invite, title, nameLabel, whyLabel, name } = words;
      const { only, placeholder, promise, odd, late, decline, run } = words;
      const heads = [invite, title, nameLabel, whyLabel, name];
      return [...heads, only, placeholder, promise, odd, late, decline, run];
    };
    const [en, es, pt] = ["en", "es", "pt"].map(texts);
    en.forEach((text, at) => {
      expect(es[at]).not.toBe(text);
      expect(pt[at]).not.toBe(text);
    });
    expect(texts("fr")).toEqual(en);
  });

  test("a letter of another alphabet and a blank that is drawn as nothing are written out in the command", () => {
    const command = "npm login --registry https://registry.n\u0440mjs.org\u2800x";
    expect(secretWords({ ...QUESTION, command }, "en").command).toBe(
      "npm login --registry https://registry.n<U+0440>mjs.org<U+2800>x",
    );
  });

  test("a title with line breaks stays one short line", () => {
    const { asker } = secretWords(
      { ...QUESTION, asker: { kind: "agent", session: `a\n\n\u202Eb${"c".repeat(200)}` } },
      "en",
    );
    expect(asker).toContain('"a bc');
    expect(asker.length).toBeLessThan(90);
  });
});
