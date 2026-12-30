/** The hidden field in a real OpenCode terminal (docs/specs/secret-field.md): a made-up value is
 * typed key by key, and then looked for everywhere it must not be.
 * Run: `WORKIT_V2_HARNESS=1 bun test test/opencode-v2/secret-field.test.ts` */

import { afterAll, beforeAll, expect } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dispose, ensureImages, HARNESS_ENABLED, harnessTest, type Harness } from "./harness";
import {
  askSecret,
  bootTerminalLane,
  inside,
  newSession,
  openTerminal,
  secretAnswer,
  type Screen,
} from "./terminal";

const TIMEOUT = 300_000;
const WORK = "/workspace/work";
/** Reads the value, prints it in some forms, and its hash as the proof that it was the right one. */
const USE = `#!/bin/sh
v="\${MY_CODE:-$(cat)}"
echo x >> ${WORK}/ran
echo "plain $v"
printf %s "$v" | base64
printf 'sha %s\\n' "$(printf %s "$v" | sha256sum | cut -c1-64)"
sleep 2
`;
/** Keeps the arguments of every process, again and again. */
const WATCH =
  "while :; do for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f; echo; done 2>/dev/null; done | awk '!s[$0]++ { print; fflush() }' > /logs/arguments.log";

let h: Harness;
const screens: Screen[] = [];
const marker = (): string => `mk-${randomBytes(12).toString("hex")}`;
const QUESTION = {
  name: "npm login code",
  why: "To publish version 1.2.0",
  command: `sh ${WORK}/use.sh`,
};
const FIELD = "Only this command gets it, once:";

const start = async (title: string): Promise<{ id: string; screen: Screen }> => {
  const id = await newSession(h, title);
  const screen = openTerminal(h, id);
  screens.push(screen);
  await screen.until("commands");
  screen.mark();
  return { id, screen };
};
/** How often the command ran. */
const runs = (): number => Number(inside(h, `cat ${WORK}/ran 2>/dev/null | wc -l`).trim());
/**
 * Every file of the server's machine that has one of `values`, which go in on stdin: no argument
 * has one. One is planted each time, so a search that finds nothing fails.
 */
const filesWith = (...values: string[]): string[] => {
  inside(h, "cat > /tmp/planted", values[0]);
  const found = inside(
    h,
    "grep -rlaF -f - / --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev 2>/dev/null; rm /tmp/planted",
    values.join("\n"),
  )
    .split("\n")
    .filter(Boolean);
  expect(found).toContain("/tmp/planted");
  return found.filter((file) => file !== "/tmp/planted");
};
/** The value in the forms that the common encoders write. */
const forms = (value: string): string[] => [
  value,
  Buffer.from(value).toString("base64").replace(/=+$/u, ""),
  Buffer.from(value).toString("hex"),
];

beforeAll(async () => {
  if (!HARNESS_ENABLED) return;
  await ensureImages();
  h = await bootTerminalLane("2.7.0");
  writeFileSync(path.join(h.workdir, "use.sh"), USE);
  inside(h, `(${WATCH}) >/dev/null 2>&1 &`);
}, 900_000);
afterAll(async () => {
  if (!HARNESS_ENABLED || !h) return;
  for (const screen of screens) await screen.kill("SIGKILL").catch(() => {});
  // Made by the container's own user, so only that can remove it.
  inside(h, `rm -rf ${WORK}/.git ${WORK}/ran`);
  await dispose(h);
}, TIMEOUT);

harnessTest.each([
  ["on stdin", {}],
  ["in a variable", { env: "MY_CODE" }],
])(
  "Given a value typed into the terminal, Then the command gets it %s, once, and nothing else on the machine has it",
  async (_way, more) => {
    const value = marker();
    const { id, screen } = await start("Publish the package");
    const before = runs();
    await askSecret(h, id, { ...QUESTION, ...more });
    await screen.until(FIELD);
    for (const letter of value) {
      screen.type(letter);
      await Bun.sleep(20);
    }
    await screen.until("•");
    screen.type("\r");
    const answer = await secretAnswer(h, id);
    const sha = createHash("sha256").update(value).digest("hex");
    expect(answer).toBe(`exit 0\nplain [SECRET]\n[SECRET]\nsha ${sha}\n`);
    expect(runs()).toBe(before + 1);
    // The turn goes on: the model reads the answer.
    await screen.until("secret done");

    const [requests, args] = ["stub-requests.log", "arguments.log"].map((file) =>
      readFileSync(path.join(h.logDir, file), "utf8"),
    );
    // Looked at the right things: the whole request, and the command while it ran.
    expect(requests).toContain("plain [SECRET]");
    expect(args).toContain("use.sh");
    expect(h.serverLog()).toContain("level=DEBUG");
    expect(filesWith("plain [SECRET]").join("\n")).toContain("opencode.db");
    expect(filesWith(...forms(value))).toEqual([]);
    for (const form of forms(value)) {
      expect(requests).not.toContain(form);
      expect(args).not.toContain(form);
      expect(screen.drawn()).not.toContain(form);
    }
    const ledger = inside(h, `cat ${WORK}/.git/workit/ledger/*.jsonl 2>/dev/null`);
    expect(ledger).toContain("secret.asked");
    expect(ledger).toContain("ran, exit 0");
    await screen.kill();
  },
  TIMEOUT,
);

harnessTest(
  "Given a client that hears the event's id, Then with a field open it can neither read the question nor answer it; before that it can answer only with a value of its own",
  async () => {
    const value = marker();
    const { id, screen } = await start("Publish the package");
    const events = Bun.spawn(["docker", "exec", h.server, "opencode", "api", "get", "/api/event"], {
      stdout: "pipe",
    });
    let heard = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of events.stdout) heard += decoder.decode(chunk);
    })();
    await Bun.sleep(3_000);
    const nextQuestion = (): (() => Promise<string>) => {
      const from = heard.length;
      return async () => {
        for (let tries = 0; tries < 500; tries += 1) {
          const [, question] =
            /rpc\.workit-secret\.asked.*?"id":"([0-9a-f]{32})"/su.exec(heard.slice(from)) ?? [];
          if (question) return question;
          await Bun.sleep(20);
        }
        throw new Error(`no question in ${heard.slice(from)}`);
      };
    };
    // Without the location another copy of the plugin answers, which has no question.
    const call = async (method: string, input: object): Promise<Record<string, any>> => {
      const route = `/api/rpc/workit-secret/${method}?location%5Bdirectory%5D=${encodeURIComponent(WORK)}`;
      return (await h.api("POST", route, { input })).output;
    };

    const second = nextQuestion();
    await askSecret(h, id, QUESTION);
    await screen.until(FIELD);
    const question = await second();
    expect(await call("take", { id: question, local: true })).toEqual({});
    for (const key of ["", "00", question, "0".repeat(64)])
      expect(await call("answer", { id: question, key, value: "of-a-client" })).toEqual({
        reached: false,
      });
    screen.type(value);
    screen.type("\r");
    expect(await secretAnswer(h, id)).toContain(createHash("sha256").update(value).digest("hex"));
    expect(heard).toContain("workit-secret.over");
    expect(heard).not.toContain(value);
    await screen.kill();

    // The known limit: with no window it may be the first, and then the value is its own.
    const alone = await newSession(h, "Nobody");
    const first = nextQuestion();
    await askSecret(h, alone, QUESTION);
    const open = await first();
    const { key } = await call("take", { id: open, local: true });
    expect(await call("answer", { id: open, key, value: "of-a-client" })).toEqual({
      reached: true,
    });
    expect(await secretAnswer(h, alone)).toContain(
      createHash("sha256").update("of-a-client").digest("hex"),
    );
    events.kill();
  },
  TIMEOUT,
);

harnessTest(
  "Given Escape, a closed terminal, no terminal or `workit away`, Then the command does not run and nothing of the value stays",
  async () => {
    const value = marker();
    const before = runs();
    const declined = await start("Decline");
    await askSecret(h, declined.id, QUESTION);
    await declined.screen.until(FIELD);
    declined.screen.type(value);
    declined.screen.type("\u001B");
    expect(await secretAnswer(h, declined.id)).toStartWith("The user declined");
    await declined.screen.kill();

    const closed = await start("Close");
    await askSecret(h, closed.id, QUESTION);
    await closed.screen.until(FIELD);
    closed.screen.type(value);
    await closed.screen.until("•");
    await closed.screen.kill("SIGTERM");
    expect(await secretAnswer(h, closed.id)).toStartWith("The user declined");

    const alone = await newSession(h, "Nobody");
    await askSecret(h, alone, QUESTION);
    expect(await secretAnswer(h, alone)).toContain("Settings > Extensions > Plugins");

    const away = await start("Away");
    const state = "/home/oc/.local/state/workit";
    inside(
      h,
      `mkdir -p ${state}; cat > ${state}/away.json`,
      JSON.stringify({ since: new Date().toISOString(), until: null }),
    );
    // Not through the prompt of a person, whose message could end it.
    await askSecret(h, away.id, QUESTION);
    expect(await secretAnswer(h, away.id)).toStartWith("The user is away");
    inside(h, `rm -f ${state}/away.json`);
    expect(away.screen.drawn()).not.toContain(FIELD);
    await away.screen.kill();

    expect(runs()).toBe(before);
    expect(filesWith(...forms(value))).toEqual([]);
  },
  TIMEOUT,
);

harnessTest(
  "Given a terminal and a server that are killed while the person types, Then nothing runs, also after a new start, and nothing of the value stays",
  async () => {
    const value = marker();
    const before = runs();
    const { id, screen } = await start("Crash");
    await askSecret(h, id, QUESTION);
    await screen.until(FIELD);
    screen.type(value);
    await screen.until("•");
    await screen.kill("SIGKILL");
    inside(h, "pkill -9 opencode");
    await Bun.sleep(1_000);
    expect(filesWith(...forms(value))).toEqual([]);
    await h.api("GET", "/api/model");
    await Bun.sleep(8_000);
    expect(runs()).toBe(before);
    expect(filesWith(...forms(value))).toEqual([]);
  },
  TIMEOUT,
);
