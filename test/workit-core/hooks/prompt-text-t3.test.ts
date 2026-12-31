// What T3 Code sends for an agent, a scheduled task, a tool or its own server is not the person's
// (test/fixtures/t3-code/not-the-person.json has the texts of its source).
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { readAway, setAway } from "@/packages/workit-core/src/catch-up-away";
import { relayedMessage, typedText } from "@/packages/workit-core/src/hooks/prompt-text";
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
    "Continue where you left off.",
  ]) {
    expect(relayedMessage(text), text).toBe(false);
    expect(typedText(text), text).toBe(text);
  }
});
