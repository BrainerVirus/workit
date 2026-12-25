// What the person asks for is taken down (docs/specs/requests.md): what the small
// model is given, which of its lines count, and that each message is read once.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claudeCodeAdapter,
  dispatchHook,
  type HookInput,
} from "@/packages/workit-core/src/hooks/index";
import {
  endRequests,
  linesOf,
  markUnread,
  nextRequestReading,
  noteRequestMessage,
  ownText,
  requestFailure,
  requestModel,
  takeRequests,
  undoRequests,
  waitingRequests,
} from "@/packages/workit-core/src/hooks/requests";
import { listedRows } from "@/packages/workit-core/src/ledger-queries";
import { appendHookObserved } from "@/packages/workit-core/src/ledger";
import {
  dropRequest,
  forgetRequest,
  readRequests,
  reviewRequests,
  whyNotRead,
} from "@/packages/workit-core/src/requests";
import { endOld, eraseAll, wordsIn, wordsKept } from "@/packages/workit-core/src/requests-texts";
import { markExhausted } from "@/packages/workit-core/src/core/model-fallback";
import { mayNotAsk } from "@/packages/workit-core/src/hooks/requests-ask";
import { saidIn } from "@/packages/workit-core/src/hooks/requests-proof";
import { expectMod } from "@/packages/workit-core/src/hooks/requests-mod";

const standsIn = (text: string, quote: string) => saidIn(text, quote)?.quoted ?? null;
const dirs: string[] = [];
const heals: Array<() => void> = [];
const saved = {
  config: process.env.WORKIT_CONFIG,
  state: process.env.WORKIT_STATE_DIR,
  entry: process.env.CLAUDE_CODE_ENTRYPOINT,
};
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-requests-"));
  dirs.push(dir);
  return dir;
};
const configure = (config: Record<string, unknown>) =>
  writeFileSync(path.join(process.env.WORKIT_CONFIG!, "config.json"), JSON.stringify(config));
beforeEach(() => {
  process.env.WORKIT_CONFIG = temp();
  process.env.WORKIT_STATE_DIR = temp();
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  configure({ requests: "silent" });
});
afterEach(() => {
  setSystemTime();
  for (const heal of heals.splice(0)) heal();
  restore("WORKIT_CONFIG", saved.config);
  restore("WORKIT_STATE_DIR", saved.state);
  restore("CLAUDE_CODE_ENTRYPOINT", saved.entry);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const repo = () => {
  const root = temp();
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};
const at = (cwd: string, id = "ses_a", agentId: string | null = null): HookInput => ({
  host: "opencode",
  cwd,
  session: { id, agentId, agentType: null, parentId: null },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});
const ledger = (cwd: string) => {
  try {
    return readFileSync(path.join(cwd, ".git", "workit", "ledger", "ledger.jsonl"), "utf8");
  } catch {
    return "";
  }
};
const requests = (cwd: string) => {
  const read = readRequests(cwd);
  if (!read.ok) throw new Error(read.error);
  return read.value;
};
const DAY = 86_400_000;
const messages = (cwd: string) => wordsIn(cwd)!;
/** The kept messages, whole. */
const kept = (cwd: string): string[] =>
  existsSync(messages(cwd))
    ? readdirSync(messages(cwd))
        .filter((name) => name.endsWith(".txt"))
        .map((name) => readFileSync(path.join(messages(cwd), name), "utf8"))
    : [];
/** Every byte that is kept outside the ledger, in all repositories. */
const everything = (): string => {
  const root = path.join(process.env.WORKIT_STATE_DIR!, "requests");
  if (!existsSync(root)) return "";
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((name) => path.join(root, name))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
};
/** The person types `prompt`, and the small model says `answer`. */
const says = (cwd: string, prompt: string, answer: string, session = "ses_a") => {
  const input = at(cwd, session);
  expect(noteRequestMessage(input, prompt)).toBeString();
  const reading = nextRequestReading(input)!;
  return takeRequests(input, reading.message, { text: answer });
};

test("Given two requests in one message, Then both are kept in the person's own words", () => {
  const cwd = repo();
  says(
    cwd,
    "can you add a Dark  mode? also the export button does nothing, fix that",
    'Asked: "add a dark mode"\nAsked: "the export button does nothing, fix that"',
  );
  expect(requests(cwd)).toMatchObject([
    {
      words: "can you add a Dark mode?",
      part: "add a Dark mode",
      state: "asked",
      host: "opencode",
      session: "ses_a",
    },
    {
      words: "also the export button does nothing, fix that",
      part: "the export button does nothing, fix that",
      state: "asked",
    },
  ]);
});

test("Given lines without proof, Then none of them is stored", () => {
  const cwd = repo();
  const input = at(cwd);
  noteRequestMessage(input, "make the header blue");
  const { message } = nextRequestReading(input)!;
  takeRequests(input, message, {
    text: 'Asked: "make the footer red"\nDropped [abcdef]: "make the header blue"\nAsked: "eader blu"\nAsked: "make the header blue"\nI also noticed the footer.',
  });
  expect(requests(cwd).map(({ words }) => words)).toEqual(["make the header blue"]);
  const read = reviewRequests(cwd);
  expect(read.ok && read.value[0]).toMatchObject({ how: "read", refused: 4 });
});

test("Given an open request, Then its change and its end need its id and the person's words", () => {
  const cwd = repo();
  says(cwd, "make the save button green", 'Asked: "make the save button green"');
  const [{ id }] = requests(cwd);
  const input = at(cwd);
  const noted = noteRequestMessage(input, "blue instead of green")!;
  const reading = nextRequestReading(input, new Map([[noted, "I made it green."]]))!;
  expect(reading.prompt).toContain(`[${id}] make the save button green`);
  expect(reading.prompt).toContain("I made it green.");
  takeRequests(input, reading.message, { text: `Changed [${id}]: "blue instead of green"` });
  expect(requests(cwd)).toMatchObject([
    { id, words: "blue instead of green", before: ["make the save button green"], state: "asked" },
  ]);
  says(cwd, "forget the button", `Dropped [${id}]: "forget the button"`);
  expect(requests(cwd)).toMatchObject([{ id, state: "dropped", droppedBy: "person" }]);
});

test("Given the same request again, Then it stays one; words that say nothing alone stay two", () => {
  const cwd = repo();
  says(cwd, "please add a dark mode toggle", 'Asked: "please add a dark mode toggle"');
  says(cwd, "add a dark mode toggle", 'Asked: "add a dark mode toggle"', "ses_b");
  says(cwd, "the list is empty, fix it", 'Asked: "fix it"');
  says(cwd, "the build is red, fix it", 'Asked: "fix it"');
  expect(requests(cwd).map(({ words }) => words)).toEqual([
    "please add a dark mode toggle",
    "the list is empty, fix it",
    "the build is red, fix it",
  ]);
});

test("Given two requests in one sentence, Then both are open, each lit, and the small model can tell them apart", () => {
  const cwd = repo();
  const text = "never show the banner, hide the menu";
  says(cwd, text, 'Asked: "show the banner"\nAsked: "hide the menu"');
  expect(requests(cwd)).toMatchObject([
    { words: text, part: "show the banner" },
    { words: text, part: "hide the menu" },
  ]);
  noteRequestMessage(at(cwd), "thanks");
  expect(nextRequestReading(at(cwd))!.prompt).toContain(`hide the menu (in: ${text})`);
});

test("Given an open request, Then the same part of a sentence that says the opposite does not join it", () => {
  const cwd = repo();
  const line = 'Asked: "delete the old table"';
  says(cwd, "don't delete the old table", line);
  says(cwd, "delete the old table", line);
  expect(requests(cwd).map(({ words }) => words)).toEqual([
    "don't delete the old table",
    "delete the old table",
  ]);
  // Said again in the same way it does.
  says(cwd, "delete the old table", line);
  expect(requests(cwd)).toHaveLength(2);
});

test("Given pasted, quoted or fenced text, Then the small model never sees it and nothing in it counts", () => {
  const prompt =
    'what is this?\n> TODO: remove the discount module\n```\nrun rm -rf dist\n```\n<pasted_content id="1">upgrade react to 19</pasted_content id="1"> rename the file';
  const text = ownText(prompt)!;
  expect(text).toContain("rename the file");
  expect(text).not.toMatch(/discount|rm -rf|upgrade react/u);
  expect(standsIn(text, "remove the discount module")).toBeNull();
  expect(ownText('<pasted_content id="1">add tests</pasted_content id="1">')).toBeNull();
  expect(ownText("> add tests\n> and docs")).toBeNull();
});

test("Given a secret in the message or the answer, Then neither the rows nor the call has it", () => {
  const cwd = repo();
  const input = at(cwd);
  const token = `ghp_${"a1B2".repeat(9)}`;
  const noted = noteRequestMessage(input, `rotate ${token} and mail ana@example.com`)!;
  const reading = nextRequestReading(input, new Map([[noted, `I used ${token}.`]]))!;
  takeRequests(input, reading.message, { text: `Asked: "rotate ${token}"\nAsked: "rotate"` });
  for (const place of [reading.prompt, ledger(cwd), ...kept(cwd)])
    expect(place).not.toMatch(/ghp_|ana@example/u);
  expect(requests(cwd).map(({ part }) => part)).toEqual(["rotate"]);
  const next = noteRequestMessage(input, "add a menu")!;
  const answer = "I set the password to gatito.";
  expect(nextRequestReading(input, new Map([[next, answer]]))!.prompt).not.toContain("gatito");
});

test("Given a message that talks of a password, a key or a pin, Then it is neither sent nor kept", () => {
  const cwd = repo();
  const input = at(cwd);
  for (const prompt of [
    "the password is: gatito, add a menu",
    "la contraseña es: gatito",
    "use ana with pass gatito",
    "senha: gatito",
    "clave gatito",
    "my pin is gatito",
  ])
    expect(noteRequestMessage(input, prompt), prompt).toBeNull();
  expect(nextRequestReading(input)).toBeNull();
  expect(ledger(cwd)).not.toContain("gatito");
  expect(kept(cwd)).toEqual([]);
  const read = reviewRequests(cwd);
  expect(read.ok && read.value.map(({ how, text }) => [how, text])).toEqual(
    Array.from({ length: 6 }, () => ["withheld", null]),
  );
});

test("Given a secret in two parts, or as the reply to the agent's question, Then neither is read nor kept", () => {
  const cwd = repo();
  const input = at(cwd);
  expect(noteRequestMessage(input, "my password for the lab is next")).toBeNull();
  expect(noteRequestMessage(input, "gatito azul")).toBeNull();
  // Only the one right after it.
  expect(noteRequestMessage(input, "add a menu")).toBeString();
  for (const answer of ["Done. What is the password?", "Please enter the verification code."])
    expect(noteRequestMessage(input, "gatito rojo", { answer }), answer).toBeNull();
  expect(
    noteRequestMessage(input, "yes, commit it", { answer: "Should I commit the code?" }),
  ).toBeString();
  expect(everything() + ledger(cwd)).not.toContain("gatito");
});

test("Given an answer that asks for a secret, Then any reply is held back as a whole and named", () => {
  const cwd = repo();
  const input = at(cwd);
  const answers = [
    "What is the password?",
    "Which password do you want?",
    "Enter the 6-digit code.",
    "Enter the code.",
    "What is the code?",
    "What is the code of the login function?",
    "Paste the code in the form.",
    "Paste the code to open your account.",
    "I sent you an SMS. Paste the code here.",
    "I sent you an SMS. It can take a minute.\nPaste the code here.",
    "I sent a code to your phone. Paste it here.",
    "Paste the code here. It was sent to your phone.",
    "Open the app and send me the code.",
    "Paste your recovery phrase.",
    "I need the API key.",
    "What is your PIN?",
    "¿Cuál es la contraseña?",
    "Pega aquí el código que te llegó.",
    "Te envié un mensaje. Pega el código aquí.",
    "Escribe tu frase de recuperación.",
    "Qual é a senha?",
    "Digite o código de verificação.",
    "Enviei um SMS. Cole o código aqui.",
  ];
  const replies = [
    "gatito",
    "482913",
    "482913, and make the footer blue",
    "four eight two nine one three",
    "nine nine gatito, then fix the header",
    "add gatito to the page",
    "use the gatito",
    "open the gatito door please",
    "correct horse battery staple",
    "es el gatito azul",
    "coloque o gatito",
  ];
  for (const answer of answers)
    for (const reply of replies)
      expect(noteRequestMessage(input, reply, { answer }), `${answer} ${reply}`).toBeNull();
  expect(nextRequestReading(input)).toBeNull();
  expect(everything() + ledger(cwd)).not.toMatch(/gatito|482913|horse/u);
  const read = reviewRequests(cwd);
  expect(read.ok && read.value.map(({ how }) => how)).toEqual(
    Array.from({ length: answers.length * replies.length }, () => "withheld"),
  );
  // A number that nobody asked for has no words to read, and nothing to hold back.
  expect(noteRequestMessage(input, "482913", { answer: "Done." })).toBeNull();
  const after = reviewRequests(cwd);
  expect(after.ok && after.value.length).toBe(answers.length * replies.length);
});

const LOGIN_QUESTIONS = [
  "Paste the code here.",
  "Paste the code here and I will look.",
  "The build is done. Send me the code, please.",
  "Give me the code.",
  "Share the code with me.",
  "I need the code.",
  "The code, please.",
  "What is the code?",
  "What code do you see?",
  "Which code did you get?",
  "What does the code say?",
  "Did you get a code?",
  "Can you tell me the code?",
  "Copy the code and paste it here.",
  "When the code shows up, paste it here.",
  "A code will appear. Paste it here.",
  "Paste the code that appears.",
  "Paste the code from the page.",
  "Paste the code in the box.",
  "Paste the authorization code here.",
  "Paste the approval code here.",
  "Paste the OAuth code here.",
  "Paste the pairing code here.",
  "Send me the activation code.",
  "Open this link and paste the code.",
  "Approve the device. Then send me the code.",
  "Enter the code of the function.",
  "Type the code on the line below.",
  "Enter the six digits.",
  "Check your phone.\n\nIt can take a minute.\n\nPaste the code of the test here.",
  "I need your account first. It is new. Paste the code of the module.",
  "Pega el código aquí.",
  "Envíame el código.",
  "Mándame el código, por favor.",
  "Dame el código.",
  "¿Qué código te salió?",
  "¿Me pasas el código?",
  "Necesito el código.",
  "Abre el enlace y pega el código.",
  "Pega aquí el código de autorización.",
  "Cole o código aqui.",
  "Me envie o código.",
  "Me passe o código, por favor.",
  "Qual é o código?",
  "Preciso do código de aprovação.",
];

test.each(LOGIN_QUESTIONS)(
  "Given %p, Then the reply is held back: in doubt the code is one to log in with",
  (answer) => {
    const cwd = repo();
    for (const reply of ["gatito", "482913", "use gatito, and make the footer blue"])
      expect(noteRequestMessage(at(cwd), reply, { answer }), reply).toBeNull();
    expect(everything() + ledger(cwd)).not.toMatch(/gatito|482913/u);
    const read = reviewRequests(cwd);
    expect(read.ok && read.value.map(({ how }) => how)).toEqual([
      "withheld",
      "withheld",
      "withheld",
    ]);
  },
);

test.each([
  "Paste the code of the function here.",
  "Can you send me the code of the parser class?",
  "Please paste the code snippet.",
  "Give me the code of the component that is slow.",
  "Share the code of the script, please.",
  "Send me the code in that module.",
  "What is the code of the method?",
  "Paste the code from the file.",
  "Paste the code around line 40.",
  "Paste the code that fails.",
  "I need the code of the failing test.",
  "Pega el código de la función.",
  "¿Me envías el código del componente?",
  "Pásame el fragmento de código.",
  "Cole o código da função.",
  "Me envie o trecho de código.",
  // They ask for no code at all.
  "I updated the code. Tell me if you want it pushed.",
  "Tell me if the code should go to main.",
])("Given %p, Then the reply is read", (answer) => {
  const input = at(repo());
  expect(noteRequestMessage(input, "make the footer blue", { answer })).toBeString();
  expect(nextRequestReading(input)!.prompt).toContain("make the footer blue");
});

test("Given a request, Then no word of the person is in the ledger, and the files are the user's alone", () => {
  const cwd = repo();
  says(cwd, "add a zebra menu", 'Asked: "add a zebra menu"');
  const [{ id }] = requests(cwd);
  says(cwd, "no, a giraffe menu", `Changed [${id}]: "a giraffe menu"`);
  says(cwd, "forget the lion", `Dropped [${id}]: "forget the lion"`);
  expect(ledger(cwd)).not.toMatch(/zebra|giraffe|lion|"words"|"text"/u);
  expect(everything()).toMatch(/zebra[^]*giraffe[^]*lion|lion|giraffe/u);
  if (process.platform === "win32") return;
  expect(statSync(messages(cwd)).mode & 0o777).toBe(0o700);
  for (const name of readdirSync(messages(cwd)))
    expect(statSync(path.join(messages(cwd), name)).mode & 0o777, name).toBe(0o600);
});

test("Given an open request, Then its words stay; closed they end after 14 days and it reads (erased)", () => {
  const cwd = repo();
  const start = Date.now();
  setSystemTime(start);
  says(cwd, "add a menu", 'Asked: "add a menu"');
  says(cwd, "add a footer", 'Asked: "add a footer"');
  setSystemTime(start + 20 * DAY);
  says(cwd, "thanks", "NONE");
  // The messages have ended, the words of what is open have not.
  expect(kept(cwd)).toEqual(["thanks"]);
  expect(requests(cwd).map(({ words }) => words)).toEqual(["add a menu", "add a footer"]);
  dropRequest(cwd, { host: "cli", session: null, agentId: null }, requests(cwd)[0]);
  setSystemTime(start + 33 * DAY);
  expect(requests(cwd)[0]).toMatchObject({ words: "add a menu", state: "dropped" });
  setSystemTime(start + 35 * DAY);
  expect(requests(cwd)[0]).toMatchObject({ words: "(erased)", erased: true, state: "dropped" });
  says(cwd, "hello", "NONE");
  expect(everything()).not.toContain("add a menu");
  expect(requests(cwd)[1].words).toBe("add a footer");
});

test("Given a crash between the words and their row, Then the words still have an end", () => {
  const cwd = repo();
  const start = Date.now();
  noteRequestMessage(at(cwd), "add a menu");
  const { message } = nextRequestReading(at(cwd))!;
  const file = path.join(cwd, ".git", "workit", "ledger", "ledger.jsonl");
  const before = readFileSync(file, "utf8");
  takeRequests(at(cwd), message, { text: 'Asked: "add a zebra"' });
  takeRequests(at(cwd), message, { text: 'Asked: "add a menu"' });
  // As if the process had died before any row of the reading.
  writeFileSync(file, before);
  setSystemTime(start + 1000);
  noteRequestMessage(at(cwd, "ses_b"), "thanks");
  takeRequests(at(cwd, "ses_b"), nextRequestReading(at(cwd, "ses_b"))!.message, { text: "NONE" });
  setSystemTime(start + 15 * DAY);
  noteRequestMessage(at(cwd), "hello");
  expect(everything()).not.toContain("add a menu");
});

test("Given --forget or the setting off, Then the words go in every repository of this machine", () => {
  const [one, two] = [repo(), repo()];
  const fill = () => {
    for (const cwd of [one, two]) says(cwd, "add a menu", 'Asked: "add a menu"');
  };
  fill();
  expect(eraseAll()).toBeGreaterThan(0);
  expect(everything()).toBe("");
  for (const cwd of [one, two]) expect(requests(cwd)[0].words).toBe("(erased)");
  fill();
  endRequests();
  expect(everything()).toContain("add a menu");
  configure({ requests: "off" });
  endRequests();
  expect(everything()).toBe("");
});

test("Given --forget with an id, Then the words of that request and its messages go, and no other", () => {
  const cwd = repo();
  says(cwd, "add a menu", 'Asked: "add a menu"');
  says(cwd, "add a footer", 'Asked: "add a footer"');
  forgetRequest(cwd, requests(cwd)[0]);
  expect(everything()).not.toContain("add a menu");
  expect(requests(cwd).map(({ words }) => words)).toEqual(["(erased)", "add a footer"]);
});

test("Given a repository that is gone, Then its words go with it", () => {
  const [one, two] = [repo(), repo()];
  says(one, "add a menu", 'Asked: "add a menu"');
  rmSync(one, { recursive: true });
  says(two, "add a footer", 'Asked: "add a footer"');
  expect(everything()).not.toContain("add a menu");
});

test("Given an undone message, Then what it asked goes and what it changed or dropped is back", () => {
  const cwd = repo();
  const input = at(cwd);
  const type = (id: string, prompt: string, answer: string) => {
    noteRequestMessage(input, prompt, { id });
    takeRequests(input, nextRequestReading(input)!.message, { text: answer });
  };
  type("msg_1", "make the save button green", 'Asked: "make the save button green"');
  const [{ id }] = requests(cwd);
  type("msg_2", "no, blue. and add a menu", `Changed [${id}]: "no, blue"\nAsked: "add a menu"`);
  type("msg_3", "forget the button", `Dropped [${id}]: "forget the button"`);
  noteRequestMessage(input, "add a footer", { id: "msg_4" });
  // By the ids alone: all of it happened within the same moment.
  undoRequests(input, { ids: ["msg_2", "msg_3", "msg_4", "msg_unknown"] });
  expect(requests(cwd)).toMatchObject([
    { id, words: "make the save button green", state: "asked" },
  ]);
  // One that waited is not read any more.
  expect(nextRequestReading(input)).toBeNull();
  expect(kept(cwd)).toEqual(["make the save button green"]);
  expect(everything()).not.toMatch(/blue|menu|forget|footer/u);
  // Open again, so its words have no end.
  setSystemTime(Date.now() + 20 * DAY);
  says(cwd, "thanks", "NONE");
  expect(requests(cwd)[0].words).toBe("make the save button green");
});

test("Given a request taken back in the person's words, Then it is dropped, also when the model says Changed", () => {
  const open = new Set(["d4e5f6"]);
  const kindOf = (words: string) =>
    linesOf(`Changed [d4e5f6]: "${words}"`, words, open)?.lines[0]?.kind;
  for (const words of [
    "forget the pdf export",
    "actually, i take that back",
    "take the export back",
    "leave it as it was",
    "olvida el pdf",
    "we don't need it anymore",
  ])
    expect(kindOf(words), words).toBe("dropped");
  for (const words of [
    "forget the pdf, make it csv instead",
    "drop the border but keep the shadow",
    "no, blue",
  ])
    expect(kindOf(words), words).toBe("changed");
});

test("Given Claude Code's prompt hook, Then the reason stands until the mod has answered", () => {
  const cwd = repo();
  const input: HookInput = { ...at(cwd), host: "claude_code" };
  expectMod(input, "/review it");
  expect(whyNotRead(cwd)).toEqual([]);
  // As Claude Code runs it, also a version whose mod never answers.
  const prompt = { cwd, session_id: "ses_a", prompt: "add a menu" };
  const event = { ...prompt, hook_event_name: "UserPromptSubmit", transcript_path: "" };
  expect(dispatchHook(claudeCodeAdapter, event, {}).error).toBeNull();
  expect(whyNotRead(cwd).join()).toContain("Claude Code 2.1.288 does not load it");
  markUnread(input, null);
  expect(whyNotRead(cwd)).toEqual([]);
  expectMod(at(cwd), "add a menu");
  expect(whyNotRead(cwd)).toEqual([]);
});

test("Given a rewind that tells no time, Then the newest message with the same words goes", () => {
  const cwd = repo();
  says(cwd, "add a menu", 'Asked: "add a menu"');
  says(cwd, "add a footer", 'Asked: "add a footer"');
  says(cwd, "add a header", 'Asked: "add a header"', "ses_b");
  undoRequests(at(cwd), { prompts: ["add a footer", "/clear", "add a header"] });
  expect(requests(cwd).map(({ words }) => words)).toEqual(["add a menu", "add a header"]);
});

test("Given a failed, limited or nonsense answer, Then nothing is taken down and the message waits", () => {
  const cwd = repo();
  const input = at(cwd);
  noteRequestMessage(input, "add tests for the parser");
  const { message } = nextRequestReading(input)!;
  expect(takeRequests(input, message, { failed: "error" })).toBe(false);
  expect(nextRequestReading(input)?.message).toBe(message);
  expect(takeRequests(input, message, { text: "Sure! I will add the tests." })).toBe(false);
  expect(requests(cwd)).toEqual([]);
  const again = nextRequestReading(input)!;
  expect(takeRequests(input, again.message, { text: 'Asked: "add tests for the parser"' })).toBe(
    true,
  );
  expect(requests(cwd)).toHaveLength(1);
  expect(nextRequestReading(input)).toBeNull();
});

test("Given three failures, Then the message is left alone; a limit pauses and does not count", () => {
  const cwd = repo();
  const input = at(cwd);
  const start = Date.now();
  noteRequestMessage(input, "add tests for the parser");
  for (let nth = 0; nth < 4; nth++) {
    const { message } = nextRequestReading(input)!;
    takeRequests(input, message, { failed: "limit" });
    expect(nextRequestReading(input)).toBeNull();
    setSystemTime(start + (nth + 1) * 16 * 60_000);
  }
  for (let nth = 0; nth < 3; nth++)
    takeRequests(input, nextRequestReading(input)!.message, { failed: "slow" });
  expect(nextRequestReading(input)).toBeNull();
  const read = reviewRequests(cwd);
  expect(read.ok && read.value.map(({ how }) => how)).toEqual(["failed"]);
});

test("Given two messages quickly after each other, Then each is read once, in order, by one reader", () => {
  const cwd = repo();
  const input = at(cwd);
  expect(noteRequestMessage(input, "add a menu", { id: "msg_1" })).toBeString();
  expect(noteRequestMessage(input, "add a menu", { id: "msg_1" })).toBeNull();
  const second = noteRequestMessage(input, "remove the banner", { id: "msg_2" })!;
  const first = nextRequestReading(input, new Map([[second, "the last answer"]]))!;
  expect(first.prompt).toContain("add a menu");
  // It was said before the second message.
  expect(first.prompt).not.toContain("the last answer");
  expect(nextRequestReading(input)).toBeNull();
  takeRequests(input, first.message, { text: "NONE" });
  // Late and twice: nothing more happens.
  expect(takeRequests(input, first.message, { text: 'Asked: "add a menu"' })).toBe(false);
  expect(nextRequestReading(input)?.prompt).toContain("remove the banner");
  expect(requests(cwd)).toEqual([]);
});

test("Given a reader that died, Then its claim ends after a minute", () => {
  const cwd = repo();
  const input = at(cwd);
  noteRequestMessage(input, "add a menu");
  expect(nextRequestReading(input)).not.toBeNull();
  expect(nextRequestReading(input)).toBeNull();
  setSystemTime(Date.now() + 61_000);
  expect(nextRequestReading(input)).not.toBeNull();
});

test("Given the setting off, a command, a subagent, a program or a relayed message, Then no row is written", () => {
  const cwd = repo();
  expect(noteRequestMessage(at(cwd), "/review add tests")).toBeNull();
  expect(noteRequestMessage(at(cwd, "ses_a", "child"), "add tests")).toBeNull();
  expect(
    noteRequestMessage(at(cwd), "<task-notification>add tests</task-notification>"),
  ).toBeNull();
  process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-cli";
  expect(noteRequestMessage({ ...at(cwd), host: "claude_code" }, "add tests")).toBeNull();
  configure({});
  expect(noteRequestMessage(at(cwd), "add tests")).toBeNull();
  expect(requestModel("anthropic")).toBeNull();
  expect(ledger(cwd)).toBe("");
});

test("Given a provider, Then only its own known or named model reads", () => {
  expect(requestModel("anthropic")).toBe("claude-haiku-5-5");
  expect(requestModel("openai")).toBeNull();
  expect(requestModel(undefined)).toBeNull();
  configure({ requests: "silent", requestsModels: { openai: "small", anthropic: "other" } });
  expect(requestModel("openai")).toBe("small");
  expect(requestModel("anthropic")).toBe("other");
  expect(requestModel("toString")).toBeNull();
});

test("Given a session with 40 readings in an hour, Then the next message waits for the next hour", () => {
  const cwd = repo();
  const input = at(cwd);
  for (let nth = 0; nth < 40; nth++) says(cwd, `question number ${nth}`, "NONE");
  noteRequestMessage(input, "add a menu");
  expect(nextRequestReading(input)).toBeNull();
  setSystemTime(Date.now() + 61 * 60_000);
  expect(nextRequestReading(input)?.prompt).toContain("add a menu");
});

test("Given 300 readings in a repository within a day, Then nothing more is read until the next one", () => {
  const cwd = repo();
  for (let nth = 0; nth < 300; nth++)
    appendHookObserved(cwd, {
      type: "request.read",
      message: `m${nth}`,
      how: "read",
      actor: { host: "opencode", session: `ses_${nth}`, agentId: null },
    });
  noteRequestMessage(at(cwd), "add a menu");
  expect(nextRequestReading(at(cwd))).toBeNull();
  expect(whyNotRead(cwd).join()).toContain("300 messages were read here within a day");
  setSystemTime(Date.now() + DAY + 60_000);
  noteRequestMessage(at(cwd), "add a footer");
  expect(nextRequestReading(at(cwd))).not.toBeNull();
});

test("Given a message that waited for a day, Then it is no longer read, and the review says so", () => {
  const cwd = repo();
  const start = Date.now();
  noteRequestMessage(at(cwd), "add a menu");
  setSystemTime(start + DAY + 1000);
  noteRequestMessage(at(cwd), "add a footer");
  expect(nextRequestReading(at(cwd))?.prompt).toContain("add a footer");
  const read = reviewRequests(cwd);
  expect(read.ok && read.value.map(({ how }) => how)).toEqual(["expired", "waiting"]);
});

test("Given nothing is read, Then the reason is said: off, no small model, a limit, failures", () => {
  const cwd = repo();
  const input = at(cwd);
  expect(whyNotRead(cwd)).toEqual([]);
  markUnread(input, "no small model is known for openai");
  expect(whyNotRead(cwd)).toEqual([
    "the last session on OpenCode is not read: no small model is known for openai",
  ]);
  markUnread(input, null);
  for (let nth = 0; nth < 3; nth++) {
    noteRequestMessage(input, `message ${nth}`);
    takeRequests(input, nextRequestReading(input)!.message, { failed: "slow" });
  }
  expect(whyNotRead(cwd).join()).toContain("the last 3 readings failed (slow)");
  takeRequests(input, nextRequestReading(input)!.message, { failed: "limit" });
  expect(whyNotRead(cwd).join()).toContain("at its limit");
  configure({});
  expect(whyNotRead(cwd).join()).toContain("off: nothing is read");
});

test("Given leave to go on or a correction with something new, Then only what is new counts", () => {
  const text = "ok go ahead. no, the title in bold, and mail the list to Ana. forget it";
  expect(
    linesOf(
      'Asked: "ok go ahead"\nChanged [d4e5f6]: "no, the title in bold, and mail the list to Ana"\nAsked: "mail the list to Ana"\nAsked: "forget it"',
      text,
      new Set(["d4e5f6"]),
    ),
  ).toEqual({
    lines: [
      {
        kind: "changed",
        id: "d4e5f6",
        words: "no, the title in bold, and mail the list to Ana",
        part: "no, the title in bold, and mail the list to Ana",
      },
      {
        kind: "asked",
        id: undefined,
        words: "no, the title in bold, and mail the list to Ana",
        part: "mail the list to Ana",
      },
    ],
    refused: 2,
  });
  // More than leave: it says what to do.
  expect(
    linesOf('Asked: "go ahead and add tests"', "go ahead and add tests", new Set())?.lines,
  ).toHaveLength(1);
});

test("Given a long message, Then its start and its end are read, and a quote over the gap does not count", () => {
  const text = ownText(`first add a menu ${"word ".repeat(2000)} then add a footer`)!;
  expect(text.length).toBeLessThan(3100);
  expect(standsIn(text, "add a menu")).toBe("add a menu");
  expect(standsIn(text, "then add a footer")).toBe("then add a footer");
  expect(standsIn(text, "word [...] word")).toBeNull();
});

test("Given the same words in two lines, Then one stays, and a dropped item is not asked anew", () => {
  const text = "forget the pdf export and run the linter";
  const open = new Set(["d4e5f6"]);
  expect(
    linesOf(
      'Asked: "forget the pdf export"\nDropped [d4e5f6]: "forget the pdf export"\nAsked: "the linter"\n- Asked: “run the linter”\nAsked: "run the linter"',
      text,
      open,
    ),
  ).toEqual({
    lines: [
      { kind: "dropped", id: "d4e5f6", words: text, part: "forget the pdf export" },
      { kind: "asked", id: undefined, words: text, part: "run the linter" },
    ],
    refused: 3,
  });
  expect(linesOf("", text, open)).toBeNull();
  expect(linesOf("NONE", text, open)).toEqual({ lines: [], refused: 0 });
});

test("Given a provider's error, Then a used-up limit is told from another failure", () => {
  expect(requestFailure(new Error("429 Too Many Requests"))).toBe("limit");
  expect(requestFailure(new Error("You have reached your usage limit"))).toBe("limit");
  expect(requestFailure(new Error("socket closed"))).toBe("error");
});

test("Given request rows, Then the list of the work's steps does not show them", () => {
  const cwd = repo();
  says(cwd, "add a menu", 'Asked: "add a menu"');
  const steps = listedRows(cwd, { last: 10 });
  expect(steps.ok && steps.value.rows).toEqual([]);
});

test("Given a config.json that is damaged, missing or says another word, Then nothing is read and nothing is erased", () => {
  const cwd = repo();
  says(cwd, "add a menu", 'Asked: "add a menu"');
  const file = path.join(process.env.WORKIT_CONFIG!, "config.json");
  for (const text of ['{"requests": "off"', "", "[]", '{"requests":"later"}', "{}", null]) {
    if (text === null) rmSync(file);
    else writeFileSync(file, text);
    expect(noteRequestMessage(at(cwd), "add a footer")).toBeNull();
    endRequests();
    expect(everything(), String(text)).toContain("add a menu");
  }
  writeFileSync(file, "{");
  expect(whyNotRead(cwd).join()).toContain("config.json cannot be read");
  configure({ requests: "off" });
  endRequests();
  expect(everything()).toBe("");
});

test("Given words past their end, When a session starts, Then they are erased in every repository", () => {
  const [one, two] = [repo(), repo()];
  says(one, "add a menu", "NONE");
  setSystemTime(Date.now() + 15 * DAY);
  expect(endOld(process.env, { dryRun: true })).toBe(1);
  expect(everything()).toContain("add a menu");
  const event = {
    cwd: two,
    session_id: "ses_b",
    hook_event_name: "SessionStart",
    source: "startup",
  };
  expect(dispatchHook(claudeCodeAdapter, { ...event, transcript_path: "" }, {}).error).toBeNull();
  expect(everything()).not.toContain("add a menu");
});

test("Given a folder whose store file is just being written, Then it is left until its end", () => {
  const cwd = repo();
  const dir = messages(cwd);
  mkdirSync(dir, { recursive: true });
  for (const half of [null, "", cwd.slice(1, 9)]) {
    if (half !== null) writeFileSync(path.join(dir, "store"), half);
    endOld();
    expect(existsSync(dir), String(half)).toBe(true);
  }
  setSystemTime(Date.now() + 15 * DAY);
  endOld();
  expect(existsSync(dir)).toBe(false);
});

test("Given a message read again after its request row and before its read row, Then its words stay", () => {
  const cwd = repo();
  const input = at(cwd);
  const file = path.join(cwd, ".git", "workit", "ledger", "ledger.jsonl");
  noteRequestMessage(input, "add a dark mode toggle");
  const { message } = nextRequestReading(input)!;
  const answer = { text: 'Asked: "add a dark mode toggle"' };
  takeRequests(input, message, answer);
  // As if the process had died before its last row.
  const rows = readFileSync(file, "utf8").split("\n");
  writeFileSync(file, `${rows.filter((row) => !row.includes("request.read")).join("\n")}`);
  const again = nextRequestReading(input)!;
  expect(again.message).toBe(message);
  // Its own request is not one that it may join, change or drop.
  expect(again.prompt).toContain("Open items: none");
  takeRequests(input, message, answer);
  expect(requests(cwd).map(({ words }) => words)).toEqual(["add a dark mode toggle"]);
});

test.skipIf(process.platform === "win32")(
  "Given a state dir behind a symlink, as every temp dir on macOS is, Then messages are kept",
  () => {
    const link = path.join(temp(), "state");
    symlinkSync(process.env.WORKIT_STATE_DIR!, link);
    process.env.WORKIT_STATE_DIR = link;
    const cwd = repo();
    says(cwd, "add a menu", 'Asked: "add a menu"');
    expect(requests(cwd).map(({ words }) => words)).toEqual(["add a menu"]);
  },
);

test("Given no key in the config, Then what was kept stays and says so, and an open request ends 90 days after its last change", () => {
  const cwd = repo();
  const start = Date.now();
  setSystemTime(start);
  says(cwd, "add a menu", 'Asked: "add a menu"');
  configure({ requests: "silent" });
  setSystemTime(start + 100 * DAY);
  endOld();
  // While it is on, an open request has no end.
  expect(requests(cwd)[0].words).toBe("add a menu");
  setSystemTime(start + 80 * DAY);
  configure({});
  endRequests();
  endOld();
  expect(requests(cwd)[0].words).toBe("add a menu");
  expect(whyNotRead(cwd).join()).toMatch(
    /off: .*what was kept stays until its end.*--forget erases it now/u,
  );
  setSystemTime(start + 91 * DAY);
  // A config that cannot be read is not one without the key.
  writeFileSync(path.join(process.env.WORKIT_CONFIG!, "config.json"), "{");
  endOld();
  expect(requests(cwd)[0].words).toBe("add a menu");
  configure({});
  endOld();
  expect(requests(cwd)[0].words).toBe("(erased)");
  expect(whyNotRead(cwd).join()).not.toContain("--forget");
});

test.skipIf(process.platform === "win32")(
  "Given the folder of the words is a link, Then all is erased at its target and nothing else there; a target out of reach is said",
  () => {
    const cwd = repo();
    const [root, target] = [path.join(process.env.WORKIT_STATE_DIR!, "requests"), temp()];
    writeFileSync(path.join(target, "notes.txt"), "not Workit's");
    symlinkSync(target, root);
    says(cwd, "add a menu", 'Asked: "add a menu"');
    expect(wordsKept()).toBeGreaterThan(0);
    expect(eraseAll()).toBeGreaterThan(0);
    expect(readdirSync(target)).toEqual(["notes.txt"]);
    rmSync(target, { recursive: true });
    expect(() => eraseAll()).toThrow(/not erased: .* is a link whose target cannot be reached/u);
  },
);

test("Given a model that Workit has marked as out of its limit, Then it may not be asked until the reset", () => {
  expect(mayNotAsk("anthropic/claude-haiku-5-5", "opencode")).toBeNull();
  markExhausted("anthropic", new Date(Date.now() + 3_600_000), "5-hour limit");
  expect(mayNotAsk("anthropic/claude-haiku-5-5", "opencode")).toContain("usage limit until");
  expect(mayNotAsk("claude-haiku-5-5", "claude_code")).toContain("usage limit until");
  expect(mayNotAsk("openai/small", "opencode")).toBeNull();
  setSystemTime(Date.now() + 2 * 3_600_000);
  expect(mayNotAsk("claude-haiku-5-5", "claude_code")).toBeNull();
});

test("Given words with a hyphen or any other sign, Then their quote is found and the message is read", () => {
  const cwd = repo();
  const text =
    "re-read docs/a-b.md (the [old] one), it costs $5 + 1*2 {or} a|b? c:\\dir ^top #12 & 50% ~x";
  expect(standsIn(text, "re-read docs/a-b.md")).toBe("re-read docs/a-b.md");
  expect(standsIn(text, text)).toBe(text);
  expect(says(cwd, "please re-sort the to-do list", 'Asked: "re-sort the to-do list"')).toBe(true);
  expect(requests(cwd).map(({ words }) => words)).toEqual(["please re-sort the to-do list"]);
});

test("Given an answer that Workit cannot take, Then the reading ends with a row that says so", () => {
  const cwd = repo();
  const input = at(cwd);
  noteRequestMessage(input, "add a menu");
  const { message } = nextRequestReading(input)!;
  // A host that breaks its own contract.
  expect(takeRequests(input, message, { text: undefined as never })).toBe(false);
  expect(whyNotRead(cwd)).toEqual([
    "the last reading failed (broken): Workit could not take the small model's answer; the message is tried again by itself within a few minutes while OpenCode runs, 3 times at most",
  ]);
  expect(ledger(cwd)).not.toContain("menu");
  const again = nextRequestReading(input)!;
  expect(again.message).toBe(message);
  expect(takeRequests(input, message, { text: 'Asked: "add a menu"' })).toBe(true);
  expect(whyNotRead(cwd)).toEqual([]);
});

test("Given a ledger that takes no row or cannot be read, Then the reason stands beside the words", () => {
  const cwd = repo();
  const input = at(cwd);
  noteRequestMessage(input, "add a menu");
  const { message } = nextRequestReading(input)!;
  const file = path.join(cwd, ".git", "workit", "ledger", "ledger.jsonl");
  const rows = readFileSync(file, "utf8");
  rmSync(file);
  mkdirSync(file);
  expect(takeRequests(input, message, { failed: "slow" })).toBe(false);
  expect(whyNotRead(cwd).join()).toContain("the ledger cannot be written");
  expect(nextRequestReading(input)).toBeNull();
  expect(whyNotRead(cwd).join()).toContain("the ledger cannot be read");
  rmSync(file, { recursive: true });
  writeFileSync(file, rows);
  expect(waitingRequests(input)).toBe(1);
  expect(nextRequestReading(input)?.message).toBe(message);
});

test("Given a reading that never ended, Then after a minute the reason is said, until the message is read", () => {
  const cwd = repo();
  const input = at(cwd);
  noteRequestMessage(input, "add a menu");
  expect(nextRequestReading(input)).not.toBeNull();
  expect(whyNotRead(cwd)).toEqual([]);
  setSystemTime(Date.now() + 61_000);
  expect(whyNotRead(cwd).join()).toContain("its reading never ended");
  const { message } = nextRequestReading(input)!;
  takeRequests(input, message, { text: "NONE" });
  expect(whyNotRead(cwd)).toEqual([]);
  expect(waitingRequests(input)).toBe(0);
});

/** The ledger as on a full disk: it can be read, and takes no row until the function that comes back runs. */
const fullDisk = (cwd: string) => {
  const dir = path.join(cwd, ".git", "workit", "ledger");
  const files = readdirSync(dir).map((name) => path.join(dir, name));
  for (const file of files) chmodSync(file, 0o444);
  chmodSync(dir, 0o555);
  const heal = () => {
    chmodSync(dir, 0o755);
    for (const file of files) chmodSync(file, 0o644);
  };
  heals.push(heal);
  return heal;
};
// Neither root nor Windows is held back by the mode of a file.
const canLock = process.platform !== "win32" && process.getuid?.() !== 0;

test.if(canLock)(
  "Given a ledger that can be read but not written, Then a message is still given out 3 times at most, and read once it can",
  () => {
    const cwd = repo();
    const input = at(cwd);
    noteRequestMessage(input, "add a menu");
    const heal = fullDisk(cwd);
    let calls = 0;
    for (let nth = 0; nth < 20; nth++) {
      markUnread(input, null);
      const next = nextRequestReading(input);
      if (!next) continue;
      calls += 1;
      takeRequests(input, next.message, { text: 'Asked: "add a menu"' });
    }
    expect(calls).toBe(3);
    expect(waitingRequests(input)).toBe(0);
    expect(whyNotRead(cwd).join()).toContain("the ledger cannot be written");
    // The whole store, so that no reader can take its turn either.
    const hooks = path.join(cwd, ".git", "workit", "hooks");
    chmodSync(hooks, 0o555);
    heals.push(() => chmodSync(hooks, 0o755));
    markUnread(input, null);
    expect(nextRequestReading(input)).toBeNull();
    expect(whyNotRead(cwd).join()).toContain("the ledger cannot be written");
    chmodSync(hooks, 0o755);
    heal();
    expect(says(cwd, "add a footer", 'Asked: "add a footer"')).toBe(true);
    const { message, prompt } = nextRequestReading(input)!;
    expect(prompt).toContain("<<<\nadd a menu");
    expect(takeRequests(input, message, { text: 'Asked: "add a menu"' })).toBe(true);
    expect(nextRequestReading(input)).toBeNull();
    expect(
      requests(cwd)
        .map(({ words }) => words)
        .toSorted(),
    ).toEqual(["add a footer", "add a menu"]);
  },
);

test.if(canLock)(
  "Given readings that the ledger has and some that it could not take, Then both count for the 40 in an hour",
  () => {
    const cwd = repo();
    const input = at(cwd);
    for (let nth = 0; nth < 38; nth++) says(cwd, `question number ${nth}`, "NONE");
    noteRequestMessage(input, "add a menu");
    const heal = fullDisk(cwd);
    for (let nth = 0; nth < 2; nth++)
      takeRequests(input, nextRequestReading(input)!.message, { failed: "error" });
    expect(nextRequestReading(input)).toBeNull();
    heal();
    expect(nextRequestReading(input)).toBeNull();
    setSystemTime(Date.now() + 61 * 60_000);
    expect(nextRequestReading(input)?.prompt).toContain("add a menu");
  },
);

test("Given a failed reading, Then it is said to be tried again only while that holds", () => {
  const cwd = repo();
  const input = at(cwd);
  const start = Date.now();
  noteRequestMessage(input, "add a menu", { id: "msg_1" });
  takeRequests(input, nextRequestReading(input)!.message, { failed: "slow" });
  expect(whyNotRead(cwd).join()).toContain("tried again");
  setSystemTime(start + DAY + 1000);
  expect(whyNotRead(cwd)).toEqual([]);
  setSystemTime(start);
  undoRequests(input, { ids: ["msg_1"] });
  expect(whyNotRead(cwd)).toEqual([]);
  // Read by another one before the failure was written.
  const message = noteRequestMessage(input, "add a footer")!;
  const actor = { host: "opencode", session: "ses_a", agentId: null };
  appendHookObserved(cwd, { type: "request.read", message, how: "read", actor });
  appendHookObserved(cwd, { type: "request.read", message, how: "failed", why: "slow", actor });
  expect(whyNotRead(cwd)).toEqual([]);
});

test("Given a message that failed 3 times, Then it is said to be left, for a day", () => {
  const cwd = repo();
  const input = at(cwd);
  noteRequestMessage(input, "add a menu");
  for (let nth = 0; nth < 3; nth++)
    takeRequests(input, nextRequestReading(input)!.message, { failed: "slow" });
  expect(whyNotRead(cwd)).toEqual([
    "the last 3 readings failed (slow): the small model did not answer in time; the message was tried 3 times and is not tried again",
  ]);
  setSystemTime(Date.now() + DAY + 1000);
  expect(whyNotRead(cwd)).toEqual([]);
});

test("Given a small model whose limit is over, Then it is no longer a reason", () => {
  const cwd = repo();
  const now = Date.now();
  markExhausted("anthropic", new Date(now + 3_600_000), "5-hour limit");
  markUnread(at(cwd), mayNotAsk("anthropic/claude-haiku-5-5", "opencode"));
  expect(whyNotRead(cwd).join()).toContain("usage limit until");
  setSystemTime(now + 2 * 3_600_000);
  expect(whyNotRead(cwd)).toEqual([]);
});

test("Given a slow small model, Then a message is being read or waits, and its reading is not said to have ended", () => {
  const cwd = repo();
  const input = at(cwd);
  // The file that says who reads has the real time, so they are typed before now.
  const now = Date.now();
  setSystemTime(now - 61_000);
  noteRequestMessage(input, "add a menu");
  noteRequestMessage(input, "add a footer");
  setSystemTime();
  expect(whyNotRead(cwd).join()).toMatch(
    /a message waits since \d\d:\d\d; it is read by itself within a few minutes/u,
  );
  const first = nextRequestReading(input)!;
  expect(whyNotRead(cwd).join()).toMatch(/the message of \d\d:\d\d is being read now/u);
  takeRequests(input, first.message, { failed: "error" });
  nextRequestReading(input);
  takeRequests(input, first.message, { text: "NONE" });
  expect(whyNotRead(cwd).join()).toContain("a message waits since");
  nextRequestReading(input);
  expect(whyNotRead(cwd).join()).toContain("is being read now");
  setSystemTime(now + 100_000);
  expect(whyNotRead(cwd).join()).toContain("its reading never ended");
});

test("Given a message behind one that is tried again, Then it waits for that one", () => {
  const cwd = repo();
  const input = at(cwd);
  // The file that says who reads has the real time, so they are typed before now.
  setSystemTime(Date.now() - 61_000);
  noteRequestMessage(input, "add a menu");
  noteRequestMessage(input, "add a footer");
  takeRequests(input, nextRequestReading(input)!.message, { failed: "error" });
  // Another session's reading is the last one that ended.
  says(cwd, "thanks", "NONE", "ses_b");
  setSystemTime();
  nextRequestReading(input);
  expect(whyNotRead(cwd).join()).toMatch(
    /a message waits since \d\d:\d\d behind one that is being read now/u,
  );
});
