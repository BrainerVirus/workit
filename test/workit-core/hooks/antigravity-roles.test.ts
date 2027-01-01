// A helper of agy gets the orders and the limits of the role its lead started it with. The app
// tells the helper's hooks only who the lead is, so the role comes from the lead's call. The
// payloads came from the real app (test/fixtures/antigravity).
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { handleAntigravityHook } from "@/packages/workit-antigravity/hooks/workit-hook";
import { resolveStateDir } from "@/packages/workit-core/src/core/logger";
import { dispatchWithin, hookBudget } from "@/packages/workit-core/src/hooks/deadline";
import { antigravityAdapter } from "@/packages/workit-core/src/hooks/hosts/antigravity";
import { FANOUT_TOKEN_FILE } from "@/packages/workit-core/src/hooks/worktree-confine";
import { useConfigHome, type ConfigHome } from "../../shared/grant-home";
import { antigravityFixture, tempRoot } from "./hook-fixtures";

setDefaultTimeout(60_000);

const LAUNCHER = path.resolve(
  import.meta.dir,
  "../../../packages/workit-antigravity/hooks/launcher.ts",
);

let configHome: ConfigHome;
let root: string;
let lead: string;
let slice: string;
/** One more worktree that Workit made. */
let other: string;

const git = (...args: string[]) => {
  const run = spawnSync("git", args, { cwd: lead, encoding: "utf8", timeout: 30_000 });
  if (run.status !== 0) throw new Error(run.stderr);
};

beforeAll(() => {
  configHome = useConfigHome("wk-agy-roles-");
  root = realpathSync.native(tempRoot("wk-agy-roles-"));
  lead = path.join(root, "app");
  slice = path.join(root, "slice");
  mkdirSync(lead);
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
  git("worktree", "add", "-q", "-b", "feature/slice", slice);
  other = path.join(root, "other");
  git("worktree", "add", "-q", "-b", "feature/other", other);
  for (const name of ["slice", "other"])
    writeFileSync(path.join(lead, ".git", "worktrees", name, FANOUT_TOKEN_FILE), "t");
});
afterAll(() => {
  configHome.restore();
  rmSync(root, { recursive: true, force: true });
});

let talks = 0;
/** A lead's conversation and its helper's; each event is the real payload of that name. */
const conversation = (hook: (payload: Record<string, unknown>) => Record<string, unknown>) => {
  const talk = String(++talks).padStart(4, "0");
  const real = (name: string, extra: Record<string, unknown> = {}) => ({
    ...antigravityFixture(`agy-1.6.7/${name}`, lead, talk),
    ...extra,
  });
  const spawn = (name: string, args: Record<string, unknown>, id: string, extra = {}) => {
    const call = real(name, extra) as ReturnType<typeof antigravityFixture>;
    return hook({ ...call, toolCall: { name: "invoke_subagent", id, args } });
  };
  return {
    payload: real,
    send: (name: string, extra?: Record<string, unknown>) => hook(real(name, extra)),
    nested: (name: string) =>
      hook(
        JSON.parse(
          JSON.stringify(real(name)).replaceAll("/w/slice", JSON.stringify(slice).slice(1, -1)),
        ),
      ),
    calls: (args: Record<string, unknown>, id = "c1") =>
      spawn("pre-tool-use-invoke-subagent", args, id),
    called: (args: Record<string, unknown>, id = "c1", extra = {}) =>
      spawn("post-tool-use-invoke-subagent", args, id, extra),
    writes: (file: string) => {
      const call = real("pre-tool-use-write-file-subagent") as ReturnType<
        typeof antigravityFixture
      >;
      call.toolCall.args.Path = file;
      return hook(call);
    },
  };
};

const told = (out: Record<string, unknown>): string => JSON.stringify(out.injectSteps ?? "");
const builder = () => ({
  TypeName: "self",
  Role: "workit-implementer",
  Prompt: `WORKTREE: ${slice}\nBuild the login form.`,
});
const reviewer = { TypeName: "self", Role: "Reviewer", Prompt: "You are workit-reviewer. Read." };

/** One hook as the app starts it: a process that gets the payload on stdin. */
const launched = (payload: Record<string, unknown>): Record<string, unknown> => {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: process.env.PATH ?? "" };
  delete env.T3CODE_THREAD_ID;
  delete env.ANTIGRAVITY_ROOT_CONVERSATION_ID;
  const run = spawnSync(process.execPath, [LAUNCHER], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as Record<string, unknown>;
};

for (const [how, hook] of [
  ["in the hook", handleAntigravityHook],
  ["through the launcher", launched],
] as const)
  test(`${how}: G a helper started as implementer, W it writes, T its own worktree is open to it and the lead's checkout is refused`, () => {
    const talk = conversation(hook);
    expect(talk.calls(builder())).toEqual({});
    const orders = told(talk.send("session-start-subagent"));
    expect(orders).toContain("WORKER ORDERS");
    expect(orders).toContain("as an implementer");
    talk.called(builder());
    const refused = talk.writes(path.join(lead, "lead.txt"));
    expect(refused.decision).toBe("deny");
    expect(refused.reason).toContain("worktree confinement");
    expect(talk.writes(path.join(slice, "form.ts"))).toEqual({});
    const shell = talk.send("pre-tool-use-write-file-subagent", {
      toolCall: { id: "c9", name: "run_command", args: { CommandLine: "echo x > lead.txt" } },
    });
    expect(shell.decision).toBe("deny");
    // It has its orders already.
    expect(told(talk.send("pre-invocation-subagent"))).not.toContain("WORKER ORDERS");
  });

test("G two helpers with different roles start together, W the app names which is which, T each gets its own orders then, once", () => {
  const talk = conversation(handleAntigravityHook);
  talk.calls(builder(), "c1");
  talk.calls(reviewer, "c2");
  expect(told(talk.send("session-start-subagent"))).not.toContain("WORKER ORDERS");
  talk.called(reviewer, "c2");
  const orders = told(talk.send("pre-invocation-subagent"));
  expect(orders).toContain("WORKER ORDERS");
  expect(orders).toContain("workit ledger verdict");
  expect(orders).not.toContain("as an implementer");
  expect(talk.send("pre-invocation-subagent")).toEqual({});
  // A reviewer writes in its scratch folder only.
  expect(talk.writes(path.join(lead, "lead.txt")).decision).toBe("deny");
});

test("through the launcher: G a role that came late, W the helper's next model call is not its first, T it still gets its orders", () => {
  const talk = conversation(launched);
  talk.calls(builder(), "c1");
  talk.calls(reviewer, "c2");
  talk.send("session-start-subagent");
  talk.called(builder(), "c1");
  expect(told(talk.send("pre-invocation-subagent", { invocationNum: 2 }))).toContain(
    "as an implementer",
  );
});

const plain = { TypeName: "self", Role: "Writer", Prompt: "Write the text." };

for (const [how, hook] of [
  ["in the hook", handleAntigravityHook],
  ["through the launcher", launched],
] as const)
  test(`${how}: G an implementer and a writer started at once, W one writes before the app says which it is, T the lead's checkout is refused to it with "try again", and open to the lead`, () => {
    const talk = conversation(hook);
    talk.calls(plain, "c1");
    talk.calls(builder(), "c2");
    talk.send("session-start-subagent");
    const refused = talk.writes(path.join(lead, "lead.txt"));
    expect(refused.decision).toBe("deny");
    expect(refused.reason).toContain("does not know your role yet");
    expect(refused.reason).toContain("Try the same call again in a few seconds");
    const shell = (name: string) =>
      talk.send(name, {
        toolCall: { id: "c9", name: "run_command", args: { CommandLine: "echo x > lead.txt" } },
      });
    expect(shell("pre-tool-use-write-file-subagent").decision).toBe("deny");
    expect(talk.writes(path.join(slice, "form.ts"))).toEqual({});
    expect(talk.writes(path.join(root, "notes.txt"))).toEqual({});
    // The lead goes on in its own checkout.
    expect(shell("pre-tool-use-run-command")).toEqual({});
    // It was the writer: nothing holds it any more.
    talk.called(plain, "c1");
    expect(talk.writes(path.join(lead, "lead.txt"))).toEqual({});
  });

test("G a reviewer and a writer started at once, W one writes in a worktree, T it is refused until its role is known", () => {
  const talk = conversation(handleAntigravityHook);
  talk.calls(plain, "c1");
  talk.calls(reviewer, "c2");
  expect(talk.writes(path.join(slice, "form.ts")).reason).toContain("a verifier or reviewer");
  talk.called(plain, "c1");
  expect(talk.writes(path.join(slice, "form.ts"))).toEqual({});
});

test("G helpers without a role of Workit started at once, W one writes, T nothing holds it", () => {
  const talk = conversation(handleAntigravityHook);
  talk.calls(plain, "c1");
  talk.calls({ ...plain, Role: "Translator" }, "c2");
  expect(talk.writes(path.join(lead, "text.md"))).toEqual({});
});

test("G a start that the app never confirmed, W time passes and a writer starts, T the lost role does not hold it", () => {
  const talk = conversation(handleAntigravityHook);
  talk.calls(builder(), "c1");
  talk.calls(plain, "c2");
  expect(talk.writes(path.join(lead, "text.md")).decision).toBe("deny");
  const store = path.join(resolveStateDir(), "antigravity-helpers");
  const notes = readdirSync(store, { recursive: true, encoding: "utf8" }).filter((name) =>
    name.endsWith("call-c1"),
  );
  expect(notes.length).toBeGreaterThan(0);
  const old = new Date(Date.now() - 11 * 60_000);
  for (const name of notes) utimesSync(path.join(store, name), old, old);
  expect(talk.writes(path.join(lead, "text.md"))).toEqual({});
});

test("G the deadline is past, W a helper whose role is open writes, T the call is denied like an implementer's", async () => {
  const talk = conversation(handleAntigravityHook);
  talk.calls(plain, "c1");
  talk.calls(builder(), "c2");
  const call = talk.payload("pre-tool-use-write-file-subagent");
  const late = () =>
    dispatchWithin(
      antigravityAdapter,
      call,
      process.env,
      // Ten minutes in: past every limit, also the raised one of the tests.
      hookBudget(process.env, { startedAt: 0, now: () => 600_000 }, "antigravity_cli"),
    );
  const { json } = await late();
  expect(json.decision).toBe("deny");
  expect(json.reason).toContain("this call was not judged");
  talk.called(plain, "c1");
  expect((await late()).json).toEqual({});
});

test("G a helper that itself starts an implementer, W that one writes, T the app names the top lead for both, so the limits hold", () => {
  const talk = conversation(handleAntigravityHook);
  talk.calls(plain);
  talk.called(plain);
  expect(talk.nested("pre-tool-use-invoke-subagent-nested")).toEqual({});
  talk.nested("post-tool-use-invoke-subagent-nested");
  const refused = talk.nested("pre-tool-use-write-file-nested");
  expect(refused.decision).toBe("deny");
  expect(refused.reason).toContain("worktree confinement: implementer");
});

test("G an implementer that wrote in a worktree before its role was known, W it goes on in another one, T only the write after its role was known binds it", () => {
  const talk = conversation(handleAntigravityHook);
  talk.calls(plain, "c1");
  talk.calls(builder(), "c2");
  expect(talk.writes(path.join(slice, "form.ts"))).toEqual({});
  talk.called(builder(), "c2");
  expect(talk.writes(path.join(other, "form.ts"))).toEqual({});
  const refused = talk.writes(path.join(slice, "form.ts"));
  expect(refused.decision).toBe("deny");
  expect(refused.reason).toContain(`is bound to the worktree ${other}`);
});

for (const [when, settle] of [
  ["its role is known", true],
  ["its role is open", false],
] as const)
  test(`G a helper whose folder is gone and ${when}, W it names a relative path, T its limits are read from the named folder`, () => {
    // Two folders are gone: from the nearest one above, each path would lead elsewhere.
    const cwd = path.join(lead, "packages", "one");
    const from = (spec: ReturnType<typeof builder>) => {
      const talk = conversation(handleAntigravityHook);
      talk.calls(spec, "c1");
      talk.calls(plain, "c2");
      if (settle) talk.called(spec, "c1");
      const call = (name: string, args: Record<string, string>) =>
        talk.send("pre-tool-use-write-file-subagent", {
          cwd,
          toolCall: { id: "c9", name, args },
        }).decision;
      return {
        write: (file: string) => call("write_file", { Path: file, Content: "x" }),
        shell: (file: string) => call("run_command", { CommandLine: `echo x > ${file}` }),
      };
    };
    const implementer = from(builder());
    expect(implementer.write("../../lead.txt")).toBe("deny");
    expect(implementer.shell("../../lead.txt")).toBe("deny");
    const judge = from(reviewer);
    expect(judge.write("../../.workit-scratch/note.txt")).toBeUndefined();
    expect(judge.shell("../../.workit-scratch/note.txt")).toBeUndefined();
    expect(judge.write("../../lead.txt")).toBe("deny");
  });

test("G a helper without a role of Workit, W it writes in the lead's checkout, T nothing holds it", () => {
  const talk = conversation(handleAntigravityHook);
  talk.calls(plain);
  talk.send("session-start-subagent");
  talk.called(plain);
  expect(talk.writes(path.join(lead, "text.md"))).toEqual({});
});

test("G a refused start, W the lead starts another helper, T the refused one's role is not given to it", () => {
  const talk = conversation(handleAntigravityHook);
  expect(talk.calls({ ...builder(), Prompt: "Build it." }, "c1").decision).toBe("deny");
  talk.calls(reviewer, "c2");
  expect(told(talk.send("session-start-subagent"))).toContain("workit ledger verdict");
});

test("G a list of helpers, as the vendor documents it, W the app names two conversations, T the roles go by their order", () => {
  const talk = conversation(handleAntigravityHook);
  const both = { Subagents: [reviewer, builder()] };
  talk.calls(both);
  const own = String(antigravityFixture("agy-1.6.7/stop-subagent", lead).conversationId);
  const id = own.replace("-0000-", `-${String(talks).padStart(4, "0")}-`);
  talk.called(both, "c1", {
    result: `{"conversationId": "00000000-another"}\n{"conversationId": "${id}"}`,
  });
  expect(told(talk.send("pre-invocation-subagent"))).toContain("as an implementer");
});
