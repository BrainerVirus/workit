// The hidden field's core (docs/specs/secret-field.md). Every value is made up.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isThisMachine, thisMachine } from "@workit-dev/core/src/secret/machine";
import { openInBrowser } from "@workit-dev/core/src/secret/browser";
import { openSecretPage, type SecretPage } from "@workit-dev/core/src/secret/page";
import {
  createSecretQuestions,
  type SecretAnswer,
  type SecretQuestion,
} from "@workit-dev/core/src/secret/questions";
import { secretWords } from "@workit-dev/core/src/secret/words";
import { mask, refusal, runWithSecret } from "@workit-dev/core/src/secret/run";

const VALUE = "made-up/value 1";
const cwd = mkdtempSync(path.join(tmpdir(), "secret-"));
const QUESTION: SecretQuestion = {
  name: "npm password",
  why: "npm asks for it",
  asker: { kind: "agent", session: "Publish" },
  command: "npm publish",
  cwd,
};
const node = (code: string) => `"${process.execPath}" -e "${code}"`;

describe("a question", () => {
  const ask = (times = { field: 5_000, answer: 5_000 }, signal?: AbortSignal) => {
    const questions = createSecretQuestions(times);
    let id = "";
    const answer = questions.ask(QUESTION, (given) => void (id = given), signal);
    return { questions, id, answer };
  };

  test("is shown by one field only, and its key answers once", async () => {
    const { questions, id, answer } = ask();
    const taken = questions.take(id)!;
    expect(taken).toMatchObject({ command: "npm publish", cwd });
    expect(questions.take(id)).toBeNull();
    expect(questions.answer(id, "00", VALUE)).toBe(false);
    expect(questions.answer(id, taken.key, VALUE)).toBe(true);
    expect(questions.answer(id, taken.key, "another")).toBe(false);
    expect(await answer).toEqual({ kind: "value", value: VALUE });
  });

  test("cannot be answered by one who did not take it", async () => {
    const { questions, id, answer } = ask({ field: 20, answer: 20 });
    expect(questions.answer(id, "", VALUE)).toBe(false);
    expect((await answer).kind).toBe("no_field");
  });

  const ends: [SecretAnswer["kind"], (asked: ReturnType<typeof ask>) => void][] = [
    ["declined", ({ questions, id }) => questions.answer(id, questions.take(id)!.key)],
    ["declined", ({ questions, id }) => questions.answer(id, questions.take(id)!.key, "")],
    ["stopped", ({ questions }) => questions.stop()],
    ["no_field", ({ questions, id }) => questions.noField(id)],
  ];
  test.each(ends)("ends as %s", async (kind, act) => {
    const asked = ask();
    act(asked);
    expect(await asked.answer).toEqual({ kind } as SecretAnswer);
  });

  test("is over when the person does not answer, and late answers reach nothing", async () => {
    const { questions, id, answer } = ask({ field: 5_000, answer: 20 });
    const { key } = questions.take(id)!;
    expect((await answer).kind).toBe("no_answer");
    expect(questions.answer(id, key, VALUE)).toBe(false);
  });

  test("ends with the turn that asked", async () => {
    const turn = new AbortController();
    const { answer } = ask(undefined, turn.signal);
    turn.abort();
    expect((await answer).kind).toBe("stopped");
  });
});

test("a server elsewhere ends the question, but not one that a field has already", async () => {
  const questions = createSecretQuestions();
  let id = "";
  const lost = questions.ask(QUESTION, (given) => void (id = given));
  questions.noField(id, "remote");
  expect((await lost).kind).toBe("remote");
  const kept = questions.ask(QUESTION, (given) => void (id = given));
  const { key } = questions.take(id)!;
  questions.noField(id, "remote");
  expect(questions.answer(id, key, VALUE)).toBe(true);
  expect((await kept).kind).toBe("value");
});

test("tells this machine from another one, also one of the same name", () => {
  const here = thisMachine();
  expect(isThisMachine(here)).toBe(true);
  expect(isThisMachine({ ...here, host: "elsewhere" })).toBe(false);
  expect(isThisMachine({ ...here, boot: here.boot - 60_000 })).toBe(false);
});

describe("the command", () => {
  test("gets the value on stdin, not in its environment or arguments", async () => {
    const code =
      "let t='';process.stdin.on('data',d=>t+=d).on('end',()=>console.log(t.length,JSON.stringify([process.env,process.argv]).includes(t.trim())))";
    const ran = await runWithSecret({ command: node(code), cwd }, VALUE);
    expect(ran).toEqual({ exit: 0, output: `${VALUE.length + 1} false\n` });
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
    ["", "what it started"],
    ["process.on('SIGTERM',()=>{});", "one that does not listen to the signal"],
  ])("ends with the turn, with %s%s", async (deaf) => {
    const file = path.join(cwd, `pid-${deaf.length}`);
    const script = path.join(cwd, `start-${deaf.length}.cjs`);
    writeFileSync(
      script,
      `${deaf}if(process.argv[2]){require("fs").writeFileSync(process.argv[2],String(process.pid))}else{require("child_process").spawn(process.execPath,[__filename,${JSON.stringify(file)}],{stdio:"inherit"})}setInterval(()=>{},1000)`,
    );
    const turn = new AbortController();
    const ran = runWithSecret({ command: `"${process.execPath}" "${script}"`, cwd }, VALUE, {
      signal: turn.signal,
    });
    while (!existsSync(file) || !readFileSync(file, "utf8")) await Bun.sleep(50);
    const started = Number(readFileSync(file, "utf8"));
    expect(runs(started)).toBe(true);
    turn.abort();
    await ran;
    while (runs(started)) await Bun.sleep(50);
  });

  test("a value at the edge of a cut output leaves no part of it", async () => {
    const command = node("console.log('x'.repeat(50)+process.env.MY_CODE+'y'.repeat(7990))");
    const { output } = await runWithSecret({ command, cwd, env: "MY_CODE" }, VALUE);
    expect(output).not.toContain("value 1");
    expect(output).toContain("SECRET]");
  });
});

test("masks the value and its common encodings, and shows nothing for a short one", () => {
  const base64 = Buffer.from(VALUE).toString("base64").replace(/=+$/u, "");
  const text = `${VALUE} ${encodeURIComponent(VALUE)} ${base64} ${Buffer.from(VALUE).toString("hex")}`;
  expect(mask(text, VALUE)).toBe("[SECRET] [SECRET] [SECRET] [SECRET]");
  expect(mask("the pin 123 is wrong", "123")).not.toContain("123");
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
    ["nobody can read all of it", { command: "x".repeat(4_001) }],
  ])("when %s", (_why, change) => {
    expect(refusal({ ...asked, ...change })).toBeString();
  });

  test("but it is, when the program reads the variable itself", () => {
    expect(refusal({ ...asked, env: "NPM_CONFIG_OTP" })).toBeNull();
    expect(refusal({ ...asked, command: "x $MY_CODES", env: "MY_CODE" })).toBeNull();
  });
});

describe("what the person reads", () => {
  const FORMS: [string, Partial<SecretQuestion>][] = [
    ["agent", {}],
    ["helper", { asker: { kind: "helper", session: "Publish" }, env: "MY_CODE" }],
    ["host", { asker: { kind: "host", name: "Codex", folder: "app" }, command: "a\n".repeat(20) }],
  ];
  test.each(["en", "es-419", "pt_BR"])(
    "in %s names the asker, the way in and the lines",
    (locale) => {
      const [agent, helper, host] = FORMS.map(([, form]) =>
        secretWords({ ...QUESTION, ...form }, locale),
      );
      expect(agent.asker).toContain("Publish");
      expect(helper.asker).not.toBe(agent.asker);
      expect(helper.place).toContain("MY_CODE");
      expect(host.asker).toContain("Codex");
      expect(host.only).toContain("21");
      expect(agent.command).toEqual([QUESTION.command]);
    },
  );

  test("no language has a text of another one, and an unknown one is English", () => {
    const texts = (locale: string) => {
      const { language, only, placeholder, promise, decline, run, ends } = secretWords(
        QUESTION,
        locale,
      );
      return [language, only, placeholder, promise, decline, run, ...Object.values(ends).flat()];
    };
    const [en, es, pt] = ["en", "es", "pt"].map(texts);
    en.forEach((text, at) => expect(new Set([text, es[at], pt[at]]).size, text).toBeGreaterThan(1));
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

describe("the browser", () => {
  const url = "http://127.0.0.1:9/x";

  test("none over SSH, nor without a display", async () => {
    expect(await openInBrowser(url, { ...process.env, SSH_CONNECTION: "x" })).toBe(false);
    if (process.platform === "linux") expect(await openInBrowser(url, { PATH: "" })).toBe(false);
  });

  // CI's Windows and macOS have a browser of their own: it opens the page as it would for a person.
  test.skipIf(!process.env.GITHUB_ACTIONS || process.platform === "linux")(
    "the system's own takes the question",
    async () => {
      const questions = createSecretQuestions();
      let id = "";
      const answer = questions.ask(QUESTION, (given) => void (id = given));
      const page = await openSecretPage(questions, id);
      expect(await openInBrowser(page.url, process.env)).toBe(true);
      const end = Date.now() + 90_000;
      while (!questions.taken(id) && Date.now() < end) await Bun.sleep(200);
      expect(questions.taken(id)).toBe(true);
      questions.stop();
      // Taken by the browser; without one it would have ended as `no_field` after 30 s.
      expect((await answer).kind).toBe("stopped");
      page.close();
    },
  );
});

describe("the page", () => {
  let page: SecretPage | undefined;
  afterEach(() => page?.close());
  const open = async (question: Partial<SecretQuestion> = {}) => {
    const questions = createSecretQuestions();
    let id = "";
    const answer = questions.ask({ ...QUESTION, ...question }, (given) => void (id = given));
    page = await openSecretPage(questions, id);
    const { url } = page;
    const send = (fields: Record<string, string>, origin = new URL(url).origin) =>
      fetch(url, { method: "POST", headers: { origin }, body: new URLSearchParams(fields) });
    return { url, answer, send };
  };
  const keyIn = (html: string) => /name="key" value="(\w+)"/u.exec(html)![1];

  test("shows the command as text, once, and sends the value on", async () => {
    const { url, answer, send } = await open({ command: "echo <b>x</b>" });
    const html = await (await fetch(url)).text();
    expect(html).toContain("echo &#60;b&#62;x&#60;/b&#62;");
    expect((await fetch(url)).status).toBe(410);
    expect((await send({ key: keyIn(html), value: VALUE, do: "run" })).status).toBe(200);
    expect(await answer).toEqual({ kind: "value", value: VALUE });
  });

  test("takes nothing from another site, another name or another address", async () => {
    const { url, answer, send } = await open();
    expect((await fetch(url.replace("127.0.0.1", "localhost")).catch(() => null))?.status).not.toBe(
      200,
    );
    expect((await fetch(new URL("/", url))).status).toBe(404);
    const key = keyIn(await (await fetch(url)).text());
    expect((await send({ key, value: VALUE, do: "run" }, "http://evil.test")).status).toBe(405);
    expect((await send({ key, value: VALUE, do: "decline" })).status).toBe(200);
    expect(await answer).toEqual({ kind: "declined" });
  });
});

test("the window part in OpenCode Desktop holds no words of its own", () => {
  const part = readFileSync(
    path.join(import.meta.dir, "../../../packages/workit-opencode/gui-experimental/secret.js"),
    "utf8",
  );
  // A change of the file asks the person again to enable it.
  expect(part).not.toMatch(/ui\.text\("|text: "|placeholder: "/u);
});
