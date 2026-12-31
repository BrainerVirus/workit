// A helper of agy gets the orders and the limits of the role its lead started it with. The app
// tells the helper's hooks only who the lead is, so the role comes from the lead's call. The
// payloads came from the real app (test/fixtures/antigravity).
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { handleAntigravityHook } from "@/packages/workit-antigravity/hooks/workit-hook";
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

const git = (...args: string[]) => {
  const run = spawnSync("git", args, { cwd: lead, encoding: "utf8", timeout: 30_000 });
  if (run.status !== 0) throw new Error(run.stderr);
};

beforeAll(() => {
  configHome = useConfigHome("wk-agy-roles-");
  root = realpathSync(tempRoot("wk-agy-roles-"));
  lead = path.join(root, "app");
  slice = path.join(root, "slice");
  mkdirSync(lead);
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
  git("worktree", "add", "-q", "-b", "feature/slice", slice);
  writeFileSync(path.join(lead, ".git", "worktrees", "slice", FANOUT_TOKEN_FILE), "t");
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
    send: (name: string, extra?: Record<string, unknown>) => hook(real(name, extra)),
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

test("G a helper without a role of Workit, W it writes in the lead's checkout, T nothing holds it", () => {
  const talk = conversation(handleAntigravityHook);
  const plain = { TypeName: "self", Role: "Writer", Prompt: "Write the text." };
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
