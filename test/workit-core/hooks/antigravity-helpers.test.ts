// A helper's start on Antigravity (#1563). The payloads are in test/fixtures/antigravity:
// `agy-1.6.7/` came from the real app, `documented/` is written from the vendor's page.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleAntigravityHook } from "@/packages/workit-antigravity/hooks/workit-hook";
import { useConfigHome, type ConfigHome } from "../../shared/grant-home";

const FIXTURES = path.resolve(import.meta.dir, "../../fixtures/antigravity");
const REAL = "agy-1.6.7/pre-tool-use-invoke-subagent";
const DOCUMENTED = "documented/pre-tool-use-invoke-subagent-list";
const WORKTREE = "WORKTREE: /w/slice\nBuild the login form.";

let configHome: ConfigHome;
let cwd: string;
beforeAll(() => {
  configHome = useConfigHome("wk-agy-helpers-");
  cwd = path.join(realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-agy-helpers-"))), "repo");
  mkdirSync(cwd);
  const made = spawnSync("git", ["init", "-q", "-b", "main"], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (made.status !== 0) throw new Error(made.stderr);
});
afterAll(() => {
  configHome.restore();
  rmSync(path.dirname(cwd), { recursive: true, force: true });
});

type Payload = { toolCall: { args: Record<string, unknown> } } & Record<string, unknown>;
const payload = (name: string): Payload =>
  JSON.parse(
    readFileSync(path.join(FIXTURES, `${name}.json`), "utf8")
      .replaceAll("__CWD__", JSON.stringify(cwd).slice(1, -1))
      .replaceAll("__HOME__", "/home/someone"),
  ) as Payload;

/** What the registered hook answers for the payload `name`, its arguments replaced by `args`. */
const answer = (name: string, args?: Record<string, unknown>): Record<string, unknown> => {
  const call = payload(name);
  if (args) call.toolCall.args = args;
  return handleAntigravityHook(call);
};
const list = (...entries: unknown[]) => answer(DOCUMENTED, { Subagents: entries });
const builder = (Prompt: string) => ({ TypeName: "self", Role: "workit-implementer", Prompt });
const reader = { TypeName: "self", Role: "Reviewer", Prompt: "Read the login form." };

describe("one helper a call, as agy 1.6.7 sends it", () => {
  test("G an implementer with no worktree, W it is started, T the call is refused with the command for one", () => {
    const out = answer(REAL);
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain("workit fanout worktree create");
    expect(out.reason).not.toContain("Subagents");
  });

  test("G an implementer whose prompt names its worktree, W it is started, T the call runs", () => {
    expect(answer(REAL, { ...payload(REAL).toolCall.args, Prompt: WORKTREE })).toEqual({});
  });
});

describe("a list of helpers, as the vendor documents it", () => {
  test("G an implementer with no worktree beside a reader, W the call comes, T it is refused, naming the implementer", () => {
    const out = answer(DOCUMENTED);
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain("Subagents[0] (workit-implementer)");
    expect(out.reason).toContain("workit fanout worktree create");
    expect(out.reason).not.toContain("Subagents[1]");
  });

  test("G the implementer is the second entry, W the call comes, T the second is named", () => {
    const out = list(reader, builder("Build the login form."));
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain("Subagents[1] (workit-implementer)");
    expect(out.reason).not.toContain("Subagents[0]");
  });

  test("G two implementers and one worktree, W the call comes, T only the one without is named", () => {
    const out = list(builder(WORKTREE), builder("Build the logout button."));
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain("Subagents[1]");
    expect(out.reason).not.toContain("Subagents[0]");
  });

  test("G two implementers without one, W the call comes, T one answer names both", () => {
    const out = list(builder("Build the login form."), builder("Build the logout button."));
    expect(out.reason).toContain("Subagents[0]");
    expect(out.reason).toContain("Subagents[1]");
  });

  test("G every implementer names its worktree, W the call comes, T it runs", () => {
    expect(list(builder(WORKTREE), reader)).toEqual({});
  });

  test("G an entry that names the role in its prompt only, W the call comes, T it is judged too", () => {
    const out = list({ TypeName: "self", Prompt: "You are workit-implementer. Build it." });
    expect(out.decision).toBe("deny");
    expect(out.reason).toContain("Subagents[0]");
  });
});

test("G a shape that nobody documents, W the call comes, T it runs as before", () => {
  for (const args of [
    {},
    { Subagents: [] },
    { Subagents: "workit-implementer" },
    { Subagents: ["workit-implementer", null, 3] },
    { Subagents: { Role: "workit-implementer" } },
    { subagents: [null, "workit-implementer"] },
    { Helpers: [builder("Build the login form.")] },
  ])
    expect(answer(DOCUMENTED, args), JSON.stringify(args)).toEqual({});
});
