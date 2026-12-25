// The mod's engine test for typed messages, run by
// test/workit-claude-code/requests.test.ts through `claude plugin test`, as
// sessions-pane.tsx is.
import { expect, test } from "claude-code/testing";

type World = { steps: Record<string, unknown>[]; asked: string[] };

/** The world beneath the mod: its own process, the config file, the transcript and the small model. */
const world = (on: never, requests: string): World => {
  const steps: Record<string, unknown>[] = [];
  const asked: string[] = [];
  const hook = on as (event: string, handler: (_: unknown, e: any) => unknown) => void;
  hook("prompt.submit", (_, e) => ({ text: e.text }));
  hook("process.hookEnv", () => ({ value: { CLAUDE_PLUGIN_ROOT: "/plugin" } }));
  hook("session.id", () => ({ value: "s-a" }));
  hook("session.cwd", () => ({ value: "/repo" }));
  hook("session.model", () => ({ value: "claude-opus-5-6" }));
  hook("session.messages", () => ({ value: [] }));
  hook("fs.read", () => ({ value: JSON.stringify({ requests }) }));
  hook("process.run", (_, e) => {
    const payload = JSON.parse(e.stdin ?? e.init?.stdin);
    steps.push(payload);
    const reply =
      payload.step === "where"
        ? { config: "/c/config.json" }
        : payload.step === "note"
          ? { message: "m1", noted: "m1", model: "claude-haiku-5-5", system: "s", prompt: "p" }
          : {};
    return {
      value: {
        exitCode: 0,
        stdout: JSON.stringify(reply),
        stderr: "",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  hook("model.complete", (_, e) => {
    asked.push(e.model);
    return { value: { isAnswered: true, text: "NONE", usage: {} } };
  });
  return { steps, asked };
};
const typed = (kind: string) => ({ text: "add a menu", wait: false, origin: { kind } }) as never;
/** A program's prompts do nothing in the mod, and take their turns with what it began. */
const settle = async ($: { prompt: { submit(prompt: never): Promise<unknown> } }) => {
  for (let nth = 0; nth < 40; nth++) await $.prompt.submit(typed("sdk"));
};

test("a typed message is kept and read by the small model", async ($, on) => {
  const { steps, asked } = world(on as never, "silent");
  await $.prompt.submit(typed("composer"));
  await settle($);
  expect(steps.map(({ step }) => step)).toEqual(["where", "note", "answer"]);
  expect(asked).toEqual(["claude-haiku-5-5"]);
});

test("off reads nothing", async ($, on) => {
  const { steps, asked } = world(on as never, "off");
  await $.prompt.submit(typed("composer"));
  await settle($);
  expect(steps.map(({ step }) => step)).toEqual(["where"]);
  expect(asked).toEqual([]);
});

test("a program's prompt is not heard", async ($, on) => {
  const { steps } = world(on as never, "silent");
  await $.prompt.submit(typed("sdk"));
  await settle($);
  expect(steps).toEqual([]);
});
