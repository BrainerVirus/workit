// What T3 Code sends for an agent, a scheduled task, a tool or its own server is not the person's
// (test/fixtures/t3-code/not-the-person.json has the texts of its source).
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { readAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import { keptText, relayedMessage, typedText } from "@/packages/workit-core/src/hooks/prompt-text";
import fixture from "../../fixtures/t3-code/not-the-person.json";
import { HOSTS, MINUTE, ask, clockAt, merged, repo, roots, seen, types } from "./catch-up-fixture";

const NOT_THEIRS = Object.entries({ ...fixture.labels, ...fixture.notices });
const LABEL = fixture.labels["label alone"];

const saved = { ...process.env };
let home: ConfigHome;
beforeEach(() => {
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  home = useConfigHome("workit-t3-home-");
  process.env.WORKIT_STATE_DIR = mkdtempSync(path.join(os.tmpdir(), "workit-t3-state-"));
  roots.push(process.env.WORKIT_STATE_DIR);
  clockAt(12);
});
afterEach(() => {
  setSystemTime();
  home.restore();
  for (const key of ["CLAUDE_CODE_ENTRYPOINT", "WORKIT_STATE_DIR"])
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
});
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("Given a message that T3 Code sent for somebody else", () => {
  for (const [from, text] of NOT_THEIRS)
    test(`When it is from: ${from}, Then away goes on, and the catch-up waits for the person`, () => {
      expect(typedText(text)).toBe("");
      for (const host of HOSTS) {
        const cwd = repo([seen(300), merged(50), ask(50, "Pick a color")]);
        setAway(process.env, null);
        setSystemTime(new Date(Date.now() + 31 * MINUTE));
        const { screen = "" } = types(cwd, "s-a", { prompt: text }, host);
        expect(screen, host.host).not.toContain("Pick a color");
        expect(readAway(), host.host).not.toBeNull();
        expect(types(cwd, "s-a", {}, host).screen, host.host).toContain("Pick a color");
        expect(readAway(), host.host).toBeNull();
      }
    });
});

for (const host of HOSTS)
  for (const isAnnounced of [true, false])
    test(`Given ${host.host} in T3 Code and a question that waits, When the person leaves (${isAnnounced ? "announced" : "unannounced"}) and a delegated task ends 70 minutes later with its result, Then they see the question when they are back`, () => {
      const cwd = repo([seen(75), merged(65), ask(60, "Pick a color")]);
      if (isAnnounced) setAway(process.env, null);
      setSystemTime(new Date(Date.now() + 70 * MINUTE));
      const prompt = fixture.labels["delegated task with its result"];
      expect(types(cwd, "s-a", { prompt }, host).screen ?? "").not.toContain("Pick a color");
      expect(readAway() !== null).toBe(isAnnounced);
      // Under four hours after the task, over four after the person.
      setSystemTime(new Date(Date.now() + 200 * MINUTE));
      expect(types(cwd, "s-a", {}, host).screen).toContain("Pick a color");
      expect(readAway()).toBeNull();
    });

test("Given one prompt that joins the person's words behind another's, Then those are theirs, and it ends the absence", () => {
  for (const label of Object.values(fixture.labels)) {
    const prompt = `${label}\n\nUser message:\nUse blue.\n\nAnd ship it.`;
    expect(relayedMessage(prompt), label).toBe(false);
    expect(typedText(prompt), label).toBe("Use blue.\n\nAnd ship it.");
    expect(relayedMessage(`${label}\n\nUser message:\n`), label).toBe(true);
    // Behind the person's own words the label is no border: nothing of theirs is dropped.
    expect(typedText(`Use blue.\n\n${label}`), label).toBe(`Use blue.\n\n${label}`);
    const cwd = repo([seen(300), merged(50), ask(50, "Pick a color")]);
    setAway(process.env, null);
    setSystemTime(new Date(Date.now() + 31 * MINUTE));
    expect(types(cwd, "s-a", { prompt }).screen, label).toContain("Pick a color");
    expect(readAway(), label).toBeNull();
  }
});

test("Given a message that begins as T3 Code begins another's, When the index keeps it, Then it is whole as a report, and only what is surely the person's is typed", () => {
  for (const label of Object.values(fixture.labels)) {
    const pasted = `${label}\n\nmy words`;
    expect(relayedMessage(pasted), label).toBe(true);
    expect(keptText(pasted), label).toEqual({ kind: "report", text: pasted });
    const theirs = { kind: "typed", text: "Use blue." } as const;
    expect(keptText(`${label}\n\nUser message:\nUse blue.`), label).toEqual(theirs);
    const quoted = `Use blue.\n\n${label}`;
    expect(keptText(quoted), label).toEqual({ kind: "typed", text: quoted });
  }
  for (const notice of Object.values(fixture.notices))
    expect(keptText(notice), notice).toEqual({ kind: "typed", text: "" });
});

test("Given a text of T3 Code's server with a word more, or one that has no fixed form, Then it counts as the person's", () => {
  for (const text of [
    ...Object.values(fixture.notices).map((notice) => `${notice}\n\nWhy did I get this?`),
    ...Object.values(fixture.notices).map((notice) => `See: ${notice}`),
    ...Object.values(fixture.cannotBeTold),
  ])
    expect(relayedMessage(text), text).toBe(false);
});

test("Given the person's own words, When they quote a label or write of delegated tasks, Then the message is theirs", () => {
  for (const text of [
    `Why does it say ${LABEL}?`,
    `Look at this:\n${LABEL}\n\nHi`,
    `> ${LABEL}`,
    "[T3 Code: the window stays black]",
    "Delegated tasks are slow today (again)",
    "Delegated task finished, what is next?",
    "The thread you launched, is it done?",
    "Your steer to thread 4 was right",
    'Delegated task "Fix the parser" [completed] in child thread thread:child (…sk-1): what does it mean?',
    'Delegated task "Fix the parser" is [completed] (…sk-1):\nlook at it',
    'Delegated task "Fix the parser" [running] in child thread thread:child (…sk-1):\nis it stuck?',
    'I read: Delegated task "Fix the parser" [completed] in child thread thread:child (…sk-1):\nDone.',
    "Update on pull request #7: which checks are red?",
    "Pull request #7 was merged into main, so stop watching it.",
  ]) {
    expect(relayedMessage(text), text).toBe(false);
    expect(typedText(text), text).toBe(text);
  }
});
