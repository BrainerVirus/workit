// #1546: the words of sessions through the CLI: `workit gc --auto` takes them in, `workit sessions`
// finds, prints and forgets them (docs/specs/session-words.md).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { main } from "@/packages/workit-cli/src/main";
import { autoGcNoticeFile } from "@/packages/workit-core/src/hooks/auto-gc";
import { CLAUDE, makeWorld, START, type World } from "@/test/workit-core/index-db/words-world";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());

const worlds: World[] = [];
afterEach(() => {
  for (const { root } of worlds.splice(0)) rmSync(root, { recursive: true, force: true });
});

const cli = async (w: World, ...argv: string[]) => {
  let out = "";
  const code = await main(argv, {
    cwd: w.repo,
    env: w.env,
    stdout: (text) => void (out += text),
    stderr: (text) => void (out += text),
  });
  return { code, out };
};

/** A Claude Code session with a question and an answer, and a decision of a session no host knows. */
const filled = async (): Promise<World> => {
  const w = makeWorld();
  worlds.push(w);
  writeFileSync(
    w.transcript,
    w.lines([
      w.claude.typed("why does the parser fail?"),
      w.claude.answer(`${"x ".repeat(200)}The Parser dropped a comma.`, START + 1000),
    ]),
  );
  writeFileSync(
    w.ledger,
    w.lines([
      w.decision("keep the parser", { host: "opencode", session: "ses_gone" }, START + 2000),
    ]),
  );
  expect((await cli(w, "gc", "--auto", "--force")).code).toBe(0);
  return w;
};

test("Given a cleanup run in the background, When `workit sessions search` runs, Then it names the date, the session and the text around the word, also when the host no longer has it", async () => {
  const w = await filled();
  rmSync(w.transcript);
  const { code, out } = await cli(w, "sessions", "search", "parser");
  expect(code).toBe(0);
  const day = new Date(START).toISOString().slice(0, 10);
  expect(out).toContain(`${day}`);
  expect(out).toContain(`claude-code  ${CLAUDE}  typed  ${w.repo}\n  why does the parser fail?`);
  expect(out).toMatch(/\n {2}…[x ]+The Parser dropped a comma\.\n/u);
  expect(out).toContain("opencode  ses_gone  decision");

  const { data } = JSON.parse(
    (await cli(w, "sessions", "search", "parser", "--limit", "1", "--json")).out,
  );
  expect(data).toMatchObject({ isMore: true, words: [{ session: "ses_gone", at: START + 2000 }] });
  expect((await cli(w, "sessions", "search", "no such words")).out).toContain("no sessions match");
});

test("Given a kept session, When `workit sessions show --words` runs, Then all of it is printed in order, also one that no host knows", async () => {
  const w = await filled();
  const { out } = await cli(w, "sessions", "show", CLAUDE.slice(0, 6), "--words");
  expect(out.indexOf("why does the parser fail?")).toBeGreaterThan(0);
  expect(out.indexOf("The Parser dropped a comma.")).toBeGreaterThan(out.indexOf("why does"));
  expect((await cli(w, "sessions", "show", "ses_gone", "--words")).out).toContain(
    "keep the parser",
  );
  expect((await cli(w, "sessions", "show", CLAUDE)).out).not.toContain("parser");
});

test("Given kept words, When `workit sessions forget` runs, Then it only counts without --apply, deletes with it, and takes exactly one target", async () => {
  const w = await filled();
  expect((await cli(w, "sessions", "forget", "ses_gone")).out).toContain("1 session(s); --apply");
  expect((await cli(w, "sessions", "show", "ses_gone", "--words")).code).toBe(0);
  expect((await cli(w, "sessions", "forget", "ses_gone", "--apply")).out).toContain(
    "deleted the words of 1",
  );
  expect(w.words("opencode", "ses_gone")).toEqual([]);
  expect(w.words("claude-code", CLAUDE)).toHaveLength(2);
  expect((await cli(w, "sessions", "forget", "--repo", w.repo, "--apply")).out).toContain(
    "deleted the words of 1",
  );
  expect(w.find("").found).toEqual([]);
  for (const wrong of [[], [CLAUDE, "--all"], ["--all", "--repo", w.repo]])
    expect((await cli(w, "sessions", "forget", ...wrong, "--apply")).code).not.toBe(0);
});

test("Given the setting turned off, When the cleanup runs in the background, Then the next session start is told once how to delete what is there", async () => {
  const w = await filled();
  w.config("off");
  await cli(w, "gc", "--auto", "--force");
  expect(readFileSync(autoGcNoticeFile(w.env), "utf8")).toContain(
    "workit sessions forget --all --apply",
  );
  expect(w.words("claude-code", CLAUDE)).toHaveLength(2);
});

test("Given a decision and a finding in a task of Workit, which names no host, When the cleanup runs in the background, Then both are kept with the session that recorded them", async () => {
  const w = await filled();
  execFileSync("git", ["init", "-q", "-b", "feature/x", w.repo], { timeout: 10_000 });
  const decision = JSON.stringify({
    purpose: "design",
    response: "stated",
    presented: "Which store?",
    choice: "One table",
  });
  const finding = JSON.stringify({ claim: "A row is lost", consequence: "The count is wrong" });
  for (const argv of [
    ["task", "start", "fix it"],
    ["decision", "record", "--actor", CLAUDE, "--payload", decision],
    ["finding", "record", "--actor", `${CLAUDE}:ses_gone`, "--payload", finding],
    ["finding", "record", "--payload", finding.replace("row", "BY-HAND")],
  ]) {
    const { code, out } = await cli(w, ...argv);
    expect(code, out).toBe(0);
  }
  w.env.WORKIT_SESSION_ID = CLAUDE;
  const check = await cli(w, "check", "--name", "unit", "--", "git", "--version");
  expect(check.code, check.out).toBe(0);
  await cli(w, "gc", "--auto", "--force");
  expect(w.words("claude-code", CLAUDE).at(-1)).toBe("decision: Which store?\nOne table");
  expect(w.words("opencode", "ses_gone").at(-1)).toBe("finding: A row is lost\nThe count is wrong");
  expect(w.find("BY-HAND").found).toEqual([]);
  // A check's record has a claim too.
  expect(w.find("").found.filter(({ kind }) => kind === "finding")).toHaveLength(1);
});
