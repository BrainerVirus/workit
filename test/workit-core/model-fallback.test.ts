import { LIMIT_TEXTS, PLAN_TEXTS } from "../shared/host-limits";
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { ledgerLock } from "@/packages/workit-core/src/ledger";
import {
  claimRedispatch,
  claimTry,
  clearExhausted,
  exhaustedProviders,
  exhaustionFor,
  firstSighting,
  liftExhausted,
  LIMITS_FILE,
  markExhausted,
  promptKey,
  providerOf,
  shortTime,
} from "@/packages/workit-core/src/core/model-fallback";
import {
  chooseSpawnModel,
  leadSwitchNotice,
  rememberSessionModel,
  resolveAvailableRoleModel,
  resolveRoleModel,
  roleModelIssues,
} from "@/packages/workit-core/src/core/role-models";
import {
  parseUsageLimit,
  recordUsageLimit,
  redispatchNote,
} from "@/packages/workit-core/src/hooks/model-limit";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// #655: a role's ordered model list falls back past a provider whose usage
// limit is exhausted, until its reset; the limit text names the reset.

// `main` loads the whole CLI, which takes seconds on a busy machine.
setDefaultTimeout(60_000);

let configHome: ConfigHome;
let state: string;
const previousState = process.env.WORKIT_STATE_DIR;
beforeAll(() => {
  configHome = useConfigHome("wk-model-fallback-");
});
afterAll(() => {
  configHome.restore();
  if (previousState === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = previousState;
});

const dirs: string[] = [];
const temp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
const freshState = (): void => {
  state = temp("wk-model-fallback-state-");
  process.env.WORKIT_STATE_DIR = state;
};
freshState();
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(path.join(configHome.configDir, "workspaces.json"), { force: true });
  freshState();
});

const config = (document: unknown): void =>
  writeFileSync(path.join(configHome.configDir, "workspaces.json"), JSON.stringify(document));

/** What OpenCode's subagent tool takes: `providerID/modelID`. */
const opencodeSubagentModel = (model: string): string | null =>
  model.includes("/") ? model : null;

const NOW = new Date("2026-11-03T15:00:00.000Z");
const HOUR = 3_600_000;

test("G Claude Code's real weekly-limit text, W it is parsed at noon in Santiago, T the reset is 7pm Santiago that day", () => {
  const limit = parseUsageLimit(
    "You've hit your weekly limit · resets 7pm (America/Santiago)",
    NOW,
  );
  expect(limit).not.toBeNull();
  expect(limit?.resetAt?.toISOString()).toBe("2026-11-03T22:00:00.000Z");
});

test("G the same text after 7pm Santiago, W it is parsed, T the reset is 7pm the next day", () => {
  const late = new Date("2026-11-03T23:30:00.000Z");
  expect(
    parseUsageLimit(
      "You've hit your weekly limit · resets 7pm (America/Santiago)",
      late,
    )?.resetAt?.toISOString(),
  ).toBe("2026-11-04T22:00:00.000Z");
});

test("G an Anthropic 5-hour limit, an Opus limit and a dated reset, W parsed, T each is a limit with its reset", () => {
  expect(
    parseUsageLimit("5-hour limit reached ∙ resets 3:30am (UTC)", NOW)?.resetAt?.toISOString(),
  ).toBe("2026-11-04T03:30:00.000Z");
  const opus = parseUsageLimit("You've hit your Opus limit · resets Nov 5, 9am (UTC)", NOW);
  expect(opus?.family).toBe("opus");
  expect(opus?.resetAt?.toISOString()).toBe("2026-11-05T09:00:00.000Z");
  expect(
    parseUsageLimit("Claude AI usage limit reached|1793750400", NOW)?.resetAt?.toISOString(),
  ).toBe(new Date(1_793_750_400_000).toISOString());
});

test("G OpenAI's usage limit and a 429 quota, W parsed, T both are limits; the OpenAI one resets after the named span", () => {
  const openai = parseUsageLimit(
    "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/pricing) or try again in 2 days 3 hours 5 minutes.",
    NOW,
  );
  expect(openai?.provider).toBe("openai");
  expect(openai?.resetAt?.getTime()).toBe(NOW.getTime() + (2 * 24 + 3) * HOUR + 5 * 60_000);
  const quota = parseUsageLimit(
    '429 {"error":{"type":"insufficient_quota","message":"You exceeded your current quota"}}',
    NOW,
  );
  expect(quota).not.toBeNull();
  expect(quota?.resetAt).toBeNull();
  expect(
    parseUsageLimit("rate_limit_error (429): retry-after: 7200", NOW)?.resetAt?.getTime(),
  ).toBe(NOW.getTime() + 2 * HOUR);
});

test("G a short 429 rate limit or unrelated text, W parsed, T it is no usage limit", () => {
  expect(
    parseUsageLimit(
      "429 Rate limit reached for gpt-5 in organization org-x. Please try again in 20s.",
      NOW,
    ),
  ).toBeNull();
  expect(parseUsageLimit("Error: ENOENT no such file", NOW)).toBeNull();
});

test("G a worker's prose about limits, W parsed, T it is no usage limit (a banner sentence marked Anthropic exhausted for 5h)", () => {
  expect(
    parseUsageLimit("Done: I added a usage limit banner to the settings page.", NOW),
  ).toBeNull();
  expect(
    parseUsageLimit(
      "Done: the client now handles a 429 from the API and honours retry-after: 3600 before retrying.",
      NOW,
    ),
  ).toBeNull();
  expect(parseUsageLimit("Users who hit your quota limit see a dialog.", NOW)).toBeNull();
});

test("G models of each subscription, W providerOf runs, T Anthropic, OpenAI and OpenCode Go are told apart", () => {
  expect(providerOf("opus")).toBe("anthropic");
  expect(providerOf("claude-sonnet-5-5")).toBe("anthropic");
  expect(providerOf("gpt-5.5")).toBe("openai");
  expect(providerOf("anthropic/claude-opus-5")).toBe("anthropic");
  expect(providerOf("opencode-go/kimi-k2")).toBe("opencode-go");
  expect(providerOf("mystery")).toBeNull();
  expect(providerOf("mystery", "codex_cli")).toBe("openai");
});

const VERIFIER_LIST = {
  models: {
    roles: { verifier: { opencode: ["anthropic/claude-sonnet-5", "openai/gpt-5.5"] } },
  },
};

test("G a verifier list and Anthropic marked exhausted, W the next verifier spawn runs, T the second model is applied", () => {
  config(VERIFIER_LIST);
  const cwd = temp("wk-model-fallback-cwd-");
  expect(
    chooseSpawnModel(cwd, { role: "verifier" }, "opencode", {}, opencodeSubagentModel).model,
  ).toBe("anthropic/claude-sonnet-5");
  recordUsageLimit("You've hit your weekly limit · resets 7pm (America/Santiago)", {
    cwd,
    host: "opencode",
    model: "anthropic/claude-sonnet-5",
  });
  const choice = chooseSpawnModel(cwd, { role: "verifier" }, "opencode", {}, opencodeSubagentModel);
  expect(choice.model).toBe("openai/gpt-5.5");
  expect(choice.note).toContain("fell back past anthropic/claude-sonnet-5");
});

test("G Anthropic exhausted until a reset, W the reset has passed, T the primary model is used again", () => {
  config(VERIFIER_LIST);
  const cwd = temp("wk-model-fallback-cwd-");
  markExhausted("anthropic", new Date(NOW.getTime() + HOUR), "weekly limit", NOW);
  expect(resolveAvailableRoleModel(cwd, { role: "verifier" }, "opencode", NOW)?.model).toBe(
    "openai/gpt-5.5",
  );
  const later = new Date(NOW.getTime() + 2 * HOUR);
  expect(resolveAvailableRoleModel(cwd, { role: "verifier" }, "opencode", later)?.model).toBe(
    "anthropic/claude-sonnet-5",
  );
});

test("G a limit text with no reset and models.limitWindow 2h, W recorded, T the provider is exhausted for 2h, stored in the user's state dir", () => {
  config({ models: { limitWindow: "2h" } });
  const cwd = temp("wk-model-fallback-cwd-");
  const seen = recordUsageLimit("You exceeded your current quota (insufficient_quota)", {
    cwd,
    host: "codex_cli",
    now: NOW,
  });
  expect(seen?.provider).toBe("openai");
  expect(seen?.until).toBe(new Date(NOW.getTime() + 2 * HOUR).toISOString());
  expect(existsSync(path.join(state, LIMITS_FILE))).toBe(true);
  expect(exhaustedProviders(NOW).map((one) => one.provider)).toEqual(["openai"]);
});

test("G no limitWindow, W a limit with no reset is recorded, T the default window is 5h", () => {
  const cwd = temp("wk-model-fallback-cwd-");
  const seen = recordUsageLimit("Claude usage limit reached.", {
    cwd,
    host: "claude_code",
    now: NOW,
  });
  expect(seen?.until).toBe(new Date(NOW.getTime() + 5 * HOUR).toISOString());
});

test("G every model in the list exhausted, W the spawn runs, T the primary runs and the note names the fix", () => {
  config(VERIFIER_LIST);
  const cwd = temp("wk-model-fallback-cwd-");
  const until = new Date(Date.now() + HOUR);
  markExhausted("anthropic", until, "limit");
  markExhausted("openai", until, "limit");
  const choice = chooseSpawnModel(cwd, { role: "verifier" }, "opencode", {}, opencodeSubagentModel);
  expect(choice.model).toBe("anthropic/claude-sonnet-5");
  expect(choice.note).toContain("Add a model of another provider");
});

test("G a list naming models a host cannot take, W Claude Code resolves the spawn, T the Claude model is chosen past the others", () => {
  config({ models: { roles: { verifier: ["openai/gpt-5.5", "sonnet"] } } });
  const cwd = temp("wk-model-fallback-cwd-");
  const choice = chooseSpawnModel(cwd, { role: "verifier" }, "claude_code", {}, (model) =>
    ["sonnet", "opus"].includes(model) ? model : null,
  );
  expect(choice.model).toBe("sonnet");
  expect(resolveRoleModel(cwd, { role: "verifier" }, "opencode")?.model).toBe("openai/gpt-5.5");
});

test("G an Opus limit, W a Sonnet verifier spawns on Claude Code, T only the Opus family counts as exhausted", () => {
  const cwd = temp("wk-model-fallback-cwd-");
  recordUsageLimit("You've hit your Opus limit · resets 7pm (UTC)", { cwd, host: "claude_code" });
  expect(exhaustedProviders().map((one) => one.provider)).toEqual(["anthropic/opus"]);
  expect(resolveAvailableRoleModel(cwd, { role: "verifier" }, "claude_code")?.skipped).toEqual([]);
  expect(
    resolveAvailableRoleModel(cwd, { role: "implementer", tier: "hard" }, "claude_code")
      ?.allExhausted,
  ).toBe(true);
});

test("G a worker that died on a limit and a role with another model, W the note is built twice for the same prompt, T it says re-dispatch once, then not again", () => {
  config({ models: { roles: { default: ["anthropic/claude-sonnet-5", "openai/gpt-5.5"] } } });
  const cwd = temp("wk-model-fallback-cwd-");
  const seen = recordUsageLimit("You've hit your weekly limit · resets 7pm (UTC)", {
    cwd,
    host: "claude_code",
  });
  if (!seen) throw new Error("no limit recorded");
  const worker = { label: "worker w1", prompt: "GOAL: x\nWORKTREE: /w" };
  const opening = `Workit: worker w1 died on a usage limit (You've hit your weekly limit · resets 7pm (UTC)); anthropic is marked exhausted until ${shortTime(seen.until)}.`;
  expect(redispatchNote(seen, worker)).toBe(
    `${opening} Re-dispatch it once with the same prompt: its role now runs on the next model in its list (\`workit models show\` names it).`,
  );
  expect(redispatchNote(seen, worker)).toBe(
    `${opening} It was already re-dispatched once after a limit: do not re-dispatch it again; check \`workit models show\` and wait for the reset or add a model of another provider to its role.`,
  );
});

test("G a lead list and the lead's provider exhausted, W the switch notice is built, T it names the next lead model and the host's switch command", () => {
  config({ models: { lead: { opencode: ["anthropic/claude-opus-5", "openai/gpt-5.5"] } } });
  const cwd = temp("wk-model-fallback-cwd-");
  expect(leadSwitchNotice(cwd, "opencode", null)).toBeNull();
  markExhausted("anthropic", new Date(Date.now() + HOUR), "limit");
  expect(leadSwitchNotice(cwd, "opencode", null)).toContain(
    "Switch the lead to openai/gpt-5.5 with /models",
  );
  expect(leadSwitchNotice(cwd, "claude_code", "opus")).toContain("Add one to models.lead");
});

/** Any word that sends the reader to another provider. */
const ELSEWHERE = /another provider|another host|models\.lead|openai|OpenCode Go model/iu;

test("G a spent provider, W whenUsedUp is unset, ask or auto, T the texts are those of before; W it is off, T they name the limit, its reset and the command that ends it", () => {
  const cwd = temp("wk-model-fallback-cwd-");
  const mark = markExhausted("anthropic", new Date(Date.now() + HOUR), "limit");
  const until = `exhausted until ${shortTime(mark.until)}`;
  const texts = (whenUsedUp?: string, lead = ["anthropic/claude-opus-5"]) => {
    const roles = { verifier: { opencode: "anthropic/claude-sonnet-5" } };
    config({ models: { lead: { opencode: lead }, roles, whenUsedUp } });
    const choice = chooseSpawnModel(
      cwd,
      { role: "verifier" },
      "opencode",
      {},
      opencodeSubagentModel,
      { session: `${whenUsedUp} ${lead.length}` },
    );
    return [leadSwitchNotice(cwd, "opencode", null), choice.note];
  };
  const spawned =
    "Workit set anthropic/claude-sonnet-5 on this spawn: role verifier, models.roles in the global default. Role verifier every model configured for it is exhausted: " +
    `anthropic/claude-sonnet-5 (anthropic ${until}); it runs on anthropic/claude-sonnet-5 anyway.`;
  const clear = "Is a limit over already? `workit models clear anthropic`";
  for (const mode of [undefined, "ask", "auto"])
    expect(texts(mode), mode).toEqual([
      `This session's model is past its usage limit: anthropic is ${until}, and models.lead names no model of another provider. Add one to models.lead in workspaces.json, then run \`workit models show\`.`,
      `${spawned} Add a model of another provider to the list in workspaces.json, then run \`workit models show\`. ${clear}`,
    ]);
  expect(texts("off")).toEqual([null, `${spawned} ${clear}`]);
  expect(texts("off", ["anthropic/claude-opus-5", "openai/gpt-5.5"])[0]).toBeNull();
});

test("G off and a second model that the person named for a role, W its first is spent, T the helper runs on the second as with ask", () => {
  const cwd = temp("wk-model-fallback-cwd-");
  markExhausted("anthropic", new Date(Date.now() + HOUR), "limit");
  const [ask, off] = ["ask", "off"].map((whenUsedUp) => {
    config({ models: { ...VERIFIER_LIST.models, whenUsedUp } });
    return chooseSpawnModel(cwd, { role: "verifier" }, "opencode", {}, opencodeSubagentModel, {
      session: whenUsedUp,
    });
  });
  expect(off.model).toBe("openai/gpt-5.5");
  expect(off).toEqual(ask);
});

test("G a role with one model, or whose others are spent too, W its worker dies of the limit, T in every mode the note says to send it again after the reset, and the one re-dispatch is still there", () => {
  const cwd = temp("wk-model-fallback-cwd-");
  const both = ["anthropic/claude-sonnet-5", "openai/gpt-5.5"];
  const set = (verifier: string[], whenUsedUp?: string) =>
    config({ models: { roles: { verifier }, whenUsedUp } });
  for (const mode of [undefined, "ask", "auto", "off"])
    for (const list of [both.slice(0, 1), both]) {
      freshState();
      set(list, mode);
      markExhausted("openai", new Date(Date.now() + HOUR), "limit");
      const seen = recordUsageLimit("You've hit your weekly limit", {
        cwd,
        host: "opencode",
        model: both[0],
      })!;
      const worker = { label: "subagent workit-verifier", prompt: "Verify PR 12." };
      for (let death = 0; death < 2; death += 1) {
        const note = redispatchNote(seen, worker);
        expect(note).toContain("send it again after the reset, with the same prompt.");
        expect(note).toContain("`workit models clear anthropic`");
        expect(note).not.toMatch(/next model|another provider/u);
      }
      clearExhausted("openai");
      set(both, mode);
      expect(redispatchNote(seen, worker)).toContain("Re-dispatch it once with the same prompt");
    }
});

test("G off, W a worker dies of a limit again after its re-dispatch, or as the one try, T the note says to wait for the reset and how to end the mark", () => {
  config({ models: { whenUsedUp: "off" } });
  const cwd = temp("wk-model-fallback-cwd-");
  const seen = recordUsageLimit("You've hit your weekly limit · resets 7pm (UTC)", {
    cwd,
    host: "claude_code",
  })!;
  const worker = { label: "worker w1", prompt: "GOAL: x" };
  claimRedispatch(promptKey(worker.prompt));
  const notes = [seen, { ...seen, tried: true }].map((one) => redispatchNote(one, worker));
  expect(notes[0]).toContain("do not re-dispatch it again; wait for the reset.");
  expect(notes[1]).toContain("Send it again after the reset");
  for (const note of notes) {
    expect(note).not.toMatch(ELSEWHERE);
    expect(note).toContain("`workit models clear anthropic`");
  }
});

test("G off and marks with every field, with none, and of an older Workit, W models clear runs, T each is said in our words from what is known", async () => {
  config({ models: { whenUsedUp: "off" } });
  const until = new Date(Date.now() + HOUR);
  const mark = (key: string, scope: object) =>
    markExhausted(key, until, "Switch models now", undefined, undefined, scope);
  mark("claude-agent", { covers: "account", window: "week" });
  mark("opencode/free", { covers: "free", lasting: true });
  mark("opencode/paid", { covers: "paid", window: "month" });
  mark("mistral", {});
  const row = {
    kind: "exhausted",
    id: "old",
    until: until.toISOString(),
    since: at(0).toISOString(),
  };
  appendFileSync(
    path.join(state, LIMITS_FILE),
    `${JSON.stringify({ ...row, reason: "Switch" })}\n`,
  );
  let stdout = "";
  const io = {
    cwd: state,
    env: process.env,
    stdout: (text: string) => void (stdout += text),
    stderr: () => {},
  };
  expect(await main(["models", "clear", "nobody", "--json"], io)).toBe(0);
  const { exhausted } = JSON.parse(stdout).data as {
    exhausted: Array<{ provider: string; reason: string }>;
  };
  expect(Object.fromEntries(exhausted.map((one) => [one.provider, one.reason]))).toEqual({
    "claude-agent": "the weekly usage limit of claude-agent is reached",
    "opencode/free": "the free models of opencode cannot be used on this account for now",
    "opencode/paid": "the monthly usage limit of the paid models of opencode is reached",
    mistral: "the usage limit of mistral is reached",
    old: "the usage limit of old is reached",
  });
});

test("G lists in models.roles and a bad limitWindow, W issues are read, T lists are accepted and the window is reported", () => {
  config({
    models: {
      limitWindow: "soon",
      roles: { verifier: ["sonnet", { claude_code: ["opus"] }], reviewer: [] },
    },
  });
  const cwd = temp("wk-model-fallback-cwd-");
  expect(roleModelIssues(cwd)).toEqual([
    'global default models.limitWindow: not a duration such as "5h" or "1d 12h"; read as 5h',
    "global default models.roles.reviewer: an empty list; ignored",
  ]);
});

test("G Anthropic exhausted, W workit models show runs, T it lists the provider with its reset and the role's fallback", async () => {
  config(VERIFIER_LIST);
  const root = temp("wk-model-fallback-cwd-");
  const cwd = path.join(root, "app");
  mkdirSync(cwd);
  markExhausted("anthropic", new Date(Date.now() + HOUR), "You've hit your weekly limit");
  let stdout = "";
  const io = {
    cwd,
    env: { ...process.env, WORKIT_HOST: "", WORKIT_SESSION_ID: "" },
    stdout: (text: string) => void (stdout += text),
    stderr: () => {},
  };
  expect(await main(["models", "show", "--host", "opencode"], io)).toBe(0);
  expect(stdout).toContain("exhausted providers (usage limit):");
  expect(stdout).toMatch(
    /anthropic: until \d{4}-\d{2}-\d{2} \d{2}:\d{2} {2}\[You've hit your weekly limit\]/u,
  );
  expect(stdout).toContain("verifier: openai/gpt-5.5");
  stdout = "";
  await main(["models", "show", "--host", "opencode", "--json"], io);
  const data = JSON.parse(stdout).data;
  expect(data.exhausted[0].provider).toBe("anthropic");
  expect(data.roles.verifier.fallback).toContain("fell back past anthropic/claude-sonnet-5");
});

// The store is shared by every hook process of the machine, and a usage limit
// makes many of them write at the same moment.
const STORE_MODULE = path.join(
  import.meta.dir,
  "../../packages/workit-core/src/core/model-fallback.ts",
);

/** Start `count` real processes on `body` (it sees `store` and `me`), all released at once; their outputs. */
const race = async (count: number, body: string): Promise<string[]> => {
  const gate = temp("wk-model-fallback-gate-");
  const script = `
    import * as store from ${JSON.stringify(STORE_MODULE)};
    import { existsSync, writeFileSync } from "node:fs";
    const [gate, me] = process.argv.slice(-2);
    writeFileSync(gate + "/ready-" + me, "");
    while (!existsSync(gate + "/go")) {}
    ${body}
  `;
  const runs = Array.from(
    { length: count },
    (_, me) =>
      new Promise<string>((done, fail) => {
        const child = spawn(process.execPath, ["-e", script, gate, String(me)], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.stderr.on("data", (chunk) => (err += chunk));
        child.on("close", (code) => (code === 0 ? done(out) : fail(new Error(err))));
      }),
  );
  const ready = (async () => {
    while (readdirSync(gate).length < count) await Bun.sleep(5);
    writeFileSync(path.join(gate, "go"), "");
  })();
  const [outputs] = await Promise.all([Promise.all(runs), ready]);
  return outputs;
};

test("G ten processes, W each records other limits at the same moment, T every mark is there", async () => {
  await race(
    10,
    `for (let i = 0; i < 10; i++)
      store.markExhausted("p" + me + "-" + i, new Date(Date.now() + 3_600_000), "limit");`,
  );
  const expected = Array.from({ length: 100 }, (_, n) => `p${Math.floor(n / 10)}-${n % 10}`);
  expect(
    exhaustedProviders()
      .map((one) => one.provider)
      .toSorted(),
  ).toEqual(expected);
}, 60_000);

test("G ten processes that see the same deaths, W each claims the sighting and the re-dispatch, T each claim is given once", async () => {
  const outputs = await race(
    10,
    `const won = [];
    for (let i = 0; i < 20; i++) {
      if (store.firstSighting("death-" + i)) won.push("seen-" + i);
      if (store.claimRedispatch("prompt-" + i)) won.push("again-" + i);
    }
    process.stdout.write(JSON.stringify(won));`,
  );
  const won = outputs.flatMap((out) => JSON.parse(out) as string[]);
  expect(won).toHaveLength(40);
  expect(new Set(won).size).toBe(40);
}, 60_000);

test("G a process killed while it records limits, W the store is read and written again, T every mark it reported is there and so is the next", async () => {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `import { markExhausted } from ${JSON.stringify(STORE_MODULE)};
      import { writeSync } from "node:fs";
      for (let i = 0; ; i++) {
        markExhausted("k" + i, new Date(Date.now() + 3_600_000), "limit");
        writeSync(1, "k" + i + "\\n");
      }`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
    if (out.split("\n").length > 20) child.kill("SIGKILL");
  });
  await new Promise((done) => child.on("close", done));
  const reported = out.split("\n").slice(0, -1);
  expect(reported.length).toBeGreaterThanOrEqual(20);
  markExhausted("next", new Date(Date.now() + HOUR), "limit");
  const kept = new Set(exhaustedProviders().map((one) => one.provider));
  expect([...reported, "next"].filter((key) => !kept.has(key))).toEqual([]);
}, 60_000);

test("G a write cut in the middle, W the next limit is recorded, T the marks before and after it are there", () => {
  const until = new Date(Date.now() + HOUR);
  markExhausted("anthropic", until, "limit");
  appendFileSync(path.join(state, LIMITS_FILE), '\n{"kind":"exhausted","id":"open');
  markExhausted("openai", until, "limit");
  expect(
    exhaustedProviders()
      .map((one) => one.provider)
      .toSorted(),
  ).toEqual(["anthropic", "openai"]);
});

test("G limits an older Workit recorded in model-limits.json, W this one reads the store, T the marks and the claims still count", () => {
  const at = new Date().toISOString();
  writeFileSync(
    path.join(state, "model-limits.json"),
    JSON.stringify({
      exhausted: {
        openai: { until: new Date(Date.now() + HOUR).toISOString(), since: at, reason: "limit" },
      },
      seen: { "death-1": at },
      redispatched: { "prompt-1": at },
    }),
  );
  expect(exhaustedProviders().map((one) => one.provider)).toEqual(["openai"]);
  expect([firstSighting("death-1"), claimRedispatch("prompt-1")]).toEqual([false, false]);
  expect([firstSighting("death-2"), claimRedispatch("prompt-2")]).toEqual([true, true]);
});

test("G a store grown past its size, W more limits are recorded, T it is set aside once, nothing young is lost, and an old set-aside file gives way", () => {
  const file = path.join(state, LIMITS_FILE);
  const filler = `\n${"x".repeat(1000)}`.repeat(300);
  const until = new Date(Date.now() + HOUR);
  markExhausted("anthropic", until, "limit");
  appendFileSync(file, filler);
  markExhausted("openai", until, "limit");
  expect(existsSync(`${file}.old`)).toBe(true);
  appendFileSync(file, filler);
  markExhausted("google", until, "limit");
  const providers = () =>
    exhaustedProviders()
      .map((one) => one.provider)
      .toSorted();
  // The set-aside file is young: replacing it would lose its marks.
  expect(providers()).toEqual(["anthropic", "google", "openai"]);
  const old = new Date(Date.now() - 40 * 24 * HOUR);
  utimesSync(`${file}.old`, old, old);
  markExhausted("mistral", until, "limit");
  expect(providers()).toEqual(["google", "mistral"]);
});

const at = (hours: number): Date => new Date(NOW.getTime() + hours * HOUR);
const marked = (now: Date): string[] =>
  exhaustedProviders(now)
    .map((one) => one.provider)
    .toSorted();

test("G a provider exhausted for 5 days, W a turn that began after the mark succeeds, T the mark is gone; one that began before it changes nothing", () => {
  markExhausted("anthropic", at(120), "weekly limit", at(0));
  liftExhausted("anthropic/claude-opus-5", "opencode", at(-1), at(1));
  expect(marked(at(1))).toEqual(["anthropic"]);
  liftExhausted("anthropic/claude-opus-5", "opencode", at(1), at(1));
  expect(marked(at(1))).toEqual([]);
  // The limit is hit again: a new mark counts.
  markExhausted("anthropic", at(120), "weekly limit", at(2));
  expect(marked(at(2))).toEqual(["anthropic"]);
});

test("G marks of a provider and of its Opus models, W Sonnet and another provider answer, T the Opus mark stays until Opus answers", () => {
  markExhausted("anthropic", at(5), "5-hour limit", at(0));
  markExhausted("anthropic/opus", at(120), "Opus limit", at(0));
  liftExhausted("openai/gpt-5.5", "opencode", at(1), at(1));
  liftExhausted("claude-agent/opus", "opencode", at(1), at(1));
  expect(marked(at(1))).toEqual(["anthropic", "anthropic/opus"]);
  liftExhausted("sonnet", "claude_code", at(1), at(1));
  expect(marked(at(1))).toEqual(["anthropic/opus"]);
  liftExhausted("claude-opus-5-6", "claude_code", at(1), at(1));
  expect(marked(at(1))).toEqual([]);
});

test("G two sessions that hit limits hours apart, W a turn that began between them succeeds, T only the older mark ends, whatever its reset", () => {
  markExhausted("anthropic", at(120), "weekly limit", at(0));
  expect(markExhausted("anthropic", at(7), "5-hour limit", at(2)).until).toBe(
    at(120).toISOString(),
  );
  liftExhausted("anthropic/claude-sonnet-5", "opencode", at(1), at(3));
  expect(exhaustedProviders(at(3))).toMatchObject([
    {
      provider: "anthropic",
      until: at(7).toISOString(),
      since: at(2).toISOString(),
      reason: "5-hour limit",
    },
  ]);
});

test("G a limit that is over, W many turns succeed, T the store is written once", () => {
  markExhausted("anthropic", at(120), "weekly limit", at(0));
  for (let turn = 1; turn < 20; turn++)
    liftExhausted("anthropic/claude-opus-5", "opencode", at(turn), at(turn));
  const text = readFileSync(path.join(state, LIMITS_FILE), "utf8");
  expect(text.match(/"answered"/gu)).toHaveLength(1);
});

test("G every model of a role exhausted, W the lead spawns it again and again, T the limit is named once, and once more after a new one", () => {
  config(VERIFIER_LIST);
  const cwd = temp("wk-model-fallback-cwd-");
  const until = new Date(Date.now() + HOUR);
  const note = () =>
    chooseSpawnModel(cwd, { role: "verifier" }, "opencode", {}, opencodeSubagentModel).note;
  markExhausted("anthropic", until, "limit");
  markExhausted("openai", until, "limit");
  expect(note()).toContain("every model configured for it is exhausted");
  // Another worker dies of the same limit: nothing new to say.
  markExhausted("openai", new Date(until.getTime() + 1000), "limit");
  expect(note()).not.toContain("exhausted");
  expect(note()).toContain("Workit set anthropic/claude-sonnet-5");
  clearExhausted("anthropic");
  clearExhausted("openai");
  markExhausted("anthropic", until, "limit", new Date(Date.now() + 10));
  expect(note()).toContain("fell back past anthropic/claude-sonnet-5");
});

test("G limits marked on two providers and one model, W workit models clear names a provider, a model and a stranger, T those marks end and the rest is listed", async () => {
  const until = new Date(Date.now() + HOUR);
  const cwd = temp("wk-model-fallback-cwd-");
  for (const key of ["anthropic", "anthropic/opus", "openai", "claude-agent/sonnet"])
    markExhausted(key, until, "limit");
  const clear = async (...argv: string[]) => {
    let stdout = "";
    const code = await main(["models", "clear", ...argv], {
      cwd,
      env: { ...process.env, WORKIT_HOST: "", WORKIT_SESSION_ID: "" },
      stdout: (text: string) => void (stdout += text),
      stderr: () => {},
    });
    return { code, stdout };
  };
  const none = await clear("mistral");
  expect(none.code).toBe(0);
  expect(none.stdout).toContain("nothing to clear: no usage limit is marked for mistral");
  expect(marked(new Date())).toHaveLength(4);
  expect((await clear("openai/gpt-5.5")).stdout).toContain(
    "cleared (usage limit):\n  openai: until",
  );
  await clear("claude-agent/sonnet");
  expect(marked(new Date())).toEqual(["anthropic", "anthropic/opus"]);
  await clear("anthropic");
  expect(marked(new Date())).toEqual([]);
  expect((await clear()).code).toBe(2);
});

/** A limit as a host reports it: its text and the model that ran. */
const hit = (text: string, model: string, hours: number, host = "opencode") =>
  recordUsageLimit(text, { cwd: state, host, model, said: {}, now: at(hours) });
const runs = (model: string, hours: number) => exhaustionFor(model, "opencode", at(hours)) === null;
const QUOTA = "You exceeded your current quota. Try again in 5 days.";

test("G a quota of gemini-3-pro whose text does not say what it covers, W gemini-3-flash answers, T pro stays marked and flash runs; an answer of pro ends it", () => {
  hit(QUOTA, "google/gemini-3-pro", 0);
  expect([runs("google/gemini-3-pro", 1), runs("google/gemini-3-flash", 1)]).toEqual([
    false,
    false,
  ]);
  liftExhausted("google/gemini-3-flash", "opencode", at(1), at(1));
  expect([runs("google/gemini-3-pro", 2), runs("google/gemini-3-flash", 2)]).toEqual([false, true]);
  // Pro is tried and refused again: that says nothing about flash.
  hit(QUOTA, "google/gemini-3-pro", 3);
  expect(runs("google/gemini-3-flash", 4)).toBe(true);
  liftExhausted("google/gemini-3-pro", "opencode", at(4), at(4));
  expect(marked(at(4))).toEqual([]);
});

test("G limit texts of hosts and providers, W each is recorded, T the row says what is covered, by which window, and masks a secret", () => {
  for (const [text, model, provider, covers, window] of LIMIT_TEXTS) {
    freshState();
    hit(text, model, 0);
    expect(exhaustedProviders(at(0)), text).toMatchObject([{ provider, model, covers, window }]);
  }
  freshState();
  hit("Quota spent for jane@example.com", "openai/gpt-5.5", 0);
  expect(readFileSync(path.join(state, LIMITS_FILE), "utf8")).not.toContain("jane@");
});

test("G rows of an older Workit, W the store is read, T a text that says the account is ended by any answer, one that says nothing by none", () => {
  const row = (id: string, reason: string) =>
    `${JSON.stringify({ kind: "exhausted", id, until: at(120).toISOString(), since: at(0).toISOString(), reason })}\n`;
  writeFileSync(
    path.join(state, LIMITS_FILE),
    row("claude-agent", "You've hit your weekly limit") +
      row("openai", "quota") +
      row("anthropic", "Opus weekly limit reached"),
  );
  expect([runs("openai/gpt-5.5", 1), runs("anthropic/opus", 1)]).toEqual([false, false]);
  liftExhausted("claude-agent/sonnet", "opencode", at(1), at(1));
  liftExhausted("openai/gpt-5-mini", "opencode", at(1), at(1));
  liftExhausted("anthropic/sonnet", "opencode", at(1), at(1));
  expect(marked(at(2))).toEqual(["anthropic/opus", "openai"]);
});

test("G a mark nobody ends, W spawns come each hour for days, T one tries the model after 12 hours, then daily, and after 3 hours too when no reset is known", () => {
  const triesOf = (text: string): number[] => {
    freshState();
    const tries: number[] = [];
    hit(text, "openai/gpt-5.5", 0);
    for (let hour = 0; hour < 90; hour++) {
      const [mark] = exhaustedProviders(at(hour));
      // Two sessions spawn in the same hour, and a refused try marks the model again.
      const got = [claimTry(mark, at(hour)), claimTry(mark, at(hour))];
      expect(got[1]).toBe(false);
      if (!got[0]) continue;
      tries.push(hour);
      hit(text, "openai/gpt-5.5", hour);
    }
    return tries;
  };
  config({ models: { limitWindow: "10d" } });
  expect(triesOf(QUOTA)).toEqual([12, 36, 60, 84]);
  expect(triesOf("You exceeded your current quota.")).toEqual([3, 12, 36, 60, 84]);
});

/** A verifier spawn of `session` on OpenCode, and the primary's limit hit `ago` ms before now. */
const tryBench = () => {
  config(VERIFIER_LIST);
  const cwd = temp("wk-model-fallback-cwd-");
  return {
    limit: (ago: number) =>
      recordUsageLimit("You exceeded your current quota. Try again in 3 days.", {
        cwd,
        host: "opencode",
        model: "anthropic/claude-sonnet-5",
        now: new Date(Date.now() - ago),
      })!,
    choose: (session: string) =>
      chooseSpawnModel(cwd, { role: "verifier" }, "opencode", {}, opencodeSubagentModel, {
        session,
      }),
  };
};

test("G the primary marked 13 hours ago, W leads on that provider, on an unknown and on another one spawn, T only the last one's spawn tries it", () => {
  const { limit, choose } = tryBench();
  limit(13 * HOUR);
  rememberSessionModel("same", "anthropic/claude-opus-5");
  rememberSessionModel("other", "openai/gpt-5.5");
  const models = ["same", "unheard", "other", "other"].map((session) => choose(session).model);
  const next = "openai/gpt-5.5";
  expect(models).toEqual([next, next, "anthropic/claude-sonnet-5", next]);
});

test("G a try that hits the limit again, W its worker died, T the lead gets the spawn to send on the next model, though that prompt was sent again before; with no room left it hears when", () => {
  const { limit, choose } = tryBench();
  rememberSessionModel("lead", "mistral/large");
  const worker = { label: "subagent workit-verifier", prompt: "Verify PR 12.\nMore." };
  expect(redispatchNote(limit(13 * HOUR), worker)).toContain("Re-dispatch it once");
  expect(choose("lead").model).toBe("anthropic/claude-sonnet-5");
  const note = redispatchNote(limit(0), worker);
  expect(note).toContain(
    'Send it again now: subagent with agent: "workit-verifier", model: "openai/gpt-5.5" and the same description and prompt (it begins "Verify PR 12.")',
  );
  // The next death is no try.
  expect(redispatchNote(limit(0), worker)).toContain("do not re-dispatch it again");
  // The limit is named once, not again after the failed try.
  expect(choose("lead").note).toContain("fell back past");
  expect(choose("lead").note).not.toContain("fell back past");
  const lost = { ...limit(0), tried: true };
  markExhausted("openai", new Date(Date.now() + HOUR), "limit");
  expect(redispatchNote(lost, worker)).toContain("Send it again after the reset");
});

test("G two leads in one checkout and a limit, W each spawns the role twice, T each hears of the limit once", () => {
  config(VERIFIER_LIST);
  const cwd = temp("wk-model-fallback-cwd-");
  markExhausted("anthropic", new Date(Date.now() + HOUR), "limit");
  const hears = (session: string) =>
    chooseSpawnModel(cwd, { role: "verifier" }, "opencode", {}, opencodeSubagentModel, {
      session,
    }).note?.includes("fell back past");
  expect(["a", "b", "a", "b"].map(hears)).toEqual([true, true, false, false]);
});

test("G a clock that ran two days ahead, W it is set right, T clear ends the mark of that time, and neither that clear nor an answer of that time hides a new mark", () => {
  markExhausted("openai", at(72), "You've hit your weekly limit", at(48));
  expect(clearExhausted("openai", at(0)).map((one) => one.provider)).toEqual(["openai"]);
  expect(marked(at(0))).toEqual([]);
  markExhausted("openai", at(72), "You've hit your weekly limit", at(48));
  liftExhausted("openai/gpt-5.5", "opencode", at(49), at(49));
  expect(marked(at(0))).toEqual([]);
  markExhausted("openai", at(5), "You've hit your weekly limit", at(0));
  expect(marked(at(1))).toEqual(["openai"]);
});

test("G marks on claude-agent, one of its families and anthropic, W models clear claude-agent runs, T its two are gone, anthropic is left, and the output names both", async () => {
  const until = new Date(Date.now() + HOUR);
  const clear = async () => {
    let stdout = "";
    await main(["models", "clear", "claude-agent"], {
      cwd: state,
      env: { ...process.env, WORKIT_HOST: "", WORKIT_SESSION_ID: "" },
      stdout: (text: string) => void (stdout += text),
      stderr: () => {},
    });
    return stdout.split("still exhausted");
  };
  for (const key of ["claude-agent", "claude-agent/opus", "anthropic"])
    markExhausted(key, until, "limit");
  const [gone, left] = await clear();
  expect(gone).toContain("  claude-agent: until");
  expect(gone).toContain("  claude-agent/opus: until");
  expect(gone).not.toContain("anthropic");
  expect(left).toContain("  anthropic: until");
  // Nothing of that name is marked any more: another provider's mark is not taken for it.
  expect((await clear())[0]).toContain("nothing to clear");
  expect(marked(new Date())).toEqual(["anthropic"]);
});

test("G Claude Code's and other plans' texts for a spent plan, W each is read, T it is a limit with its reset and what it covers; a sentence about one is none", () => {
  for (const [text, model, key, until] of PLAN_TEXTS) {
    freshState();
    const seen = recordUsageLimit(text, { cwd: state, host: "claude_code", model, now: NOW });
    expect(seen?.key, text).toBe(key);
    const [mark] = exhaustedProviders(NOW);
    expect(mark.resetKnown, text).toBe(until !== null);
    if (until) expect(mark.until, text).toBe(until);
  }
  expect(
    parseUsageLimit("The page says you're out of extra usage when the plan is spent.", NOW),
  ).toBeNull();
});

test("G a try whose mark an answer or the person ended, W the provider's next limit is hit, T it is an ordinary one; before that it is the try", () => {
  const { limit, choose } = tryBench();
  rememberSessionModel("lead", "mistral/large");
  // Each one another limit, so its try is not the last one's.
  let hours = 13;
  const tryIt = () => {
    limit(++hours * HOUR);
    expect(choose("lead").model).toBe("anthropic/claude-sonnet-5");
  };
  tryIt();
  liftExhausted("anthropic/claude-sonnet-5", "opencode", new Date());
  expect(limit(0).tried).toBe(false);
  clearExhausted("anthropic");
  tryIt();
  clearExhausted("anthropic");
  expect(limit(0).tried).toBe(false);
  clearExhausted("anthropic");
  tryIt();
  expect(limit(0).tried).toBe(true);
});

test("G a list with a model that the host cannot take, W a try fails, T the note names the one that the spawn would get", () => {
  config({
    models: { roles: { verifier: { opencode: ["claude-agent/opus", "opus", "openai/gpt-5.5"] } } },
  });
  const seen = recordUsageLimit("You've hit your weekly limit", {
    cwd: temp("wk-model-fallback-cwd-"),
    host: "opencode",
    model: "claude-agent/opus",
  })!;
  const worker = { label: "subagent workit-verifier", prompt: "x", accept: opencodeSubagentModel };
  expect(redispatchNote({ ...seen, tried: true }, worker)).toContain('model: "openai/gpt-5.5"');
});

test("G marks on a provider and on its Opus models, W models show runs, T each names its way out, and the one of Opus ends only that", async () => {
  const until = new Date(Date.now() + HOUR);
  markExhausted("anthropic", until, "You've hit your weekly limit");
  markExhausted("anthropic/opus", until, "Opus weekly limit reached");
  let stdout = "";
  await main(["models", "show", "--host", "opencode"], {
    cwd: state,
    env: { ...process.env, WORKIT_HOST: "", WORKIT_SESSION_ID: "" },
    stdout: (text: string) => void (stdout += text),
    stderr: () => {},
  });
  const ways = [...stdout.matchAll(/over already\? workit models clear (\S+)/gu)].map(
    (one) => one[1],
  );
  expect(ways.toSorted()).toEqual(["anthropic", "anthropic/opus"]);
  clearExhausted("anthropic/opus");
  expect(marked(new Date())).toEqual(["anthropic"]);
});

test("G a limits log past its rotate size, W one claimant writes while rotation and a second claimant run, T the claim is granted only once", async () => {
  const file = path.join(state, LIMITS_FILE);
  const filler = `\n${"x".repeat(1000)}`.repeat(270);
  writeFileSync(file, filler);
  const gate = temp("wk-claim-rotate-");
  const childB = path.join(gate, "b.ts");
  const childA = path.join(gate, "a.ts");
  // Process A tries to claim the same id after rotation has been triggered.
  writeFileSync(
    childA,
    `import { firstSighting } from ${JSON.stringify(STORE_MODULE)};
process.stdout.write(JSON.stringify(firstSighting("race-claim", new Date(), ${JSON.stringify(state)})));
`,
  );
  // Process B starts claiming `race-claim`, intercepts its own append to open the pre-rotation inode,
  // triggers a rotation attempt (via markExhausted) and launches Process A, then writes to the opened fd.
  // Without serializing claim and rotation, B's write lands in `.old` after A wins on the new live file,
  // and both A and B return true.
  writeFileSync(
    childB,
    `import fs from "node:fs";
import { spawn } from "node:child_process";
import { firstSighting, markExhausted } from ${JSON.stringify(STORE_MODULE)};
const target = ${JSON.stringify(file)};
let hooked = false;
let rival: ReturnType<typeof spawn> | null = null;
let rivalOut = "";
const realAppend = fs.appendFileSync;
fs.appendFileSync = ((p: fs.PathOrFileDescriptor, data: string | Uint8Array, opts?: fs.WriteFileOptions) => {
  if (!hooked && String(p) === target && String(data).includes("race-claim")) {
    hooked = true;
    const fd = fs.openSync(target, "a");
    try {
      // Trigger a rotation attempt while B has the file open for append.
      markExhausted("trigger-rot", new Date(Date.now() + 3_600_000), "limit", new Date(), ${JSON.stringify(state)});
      rival = spawn(process.execPath, [${JSON.stringify(childA)}], {
        env: { ...process.env, PATH: process.env.PATH ?? "" },
        stdio: ["ignore", "pipe", "inherit"],
      });
      rival.stdout?.on("data", (chunk) => { rivalOut += String(chunk); });
      // Give the rival process time to race if not blocked by the lock.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      fs.writeSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
    return;
  }
  return realAppend(p, data, opts);
}) as typeof fs.appendFileSync;
const wonB = firstSighting("race-claim", new Date(), ${JSON.stringify(state)});
const wonA = await new Promise<boolean>((resolve, reject) => {
  if (!rival) return resolve(false);
  rival.on("close", (code) =>
    code === 0 ? resolve(JSON.parse(rivalOut)) : reject(new Error("rival exit " + code)),
  );
});
process.stdout.write(JSON.stringify({ hooked, wonA, wonB }));
`,
  );
  const run = await new Promise<{ hooked: boolean; wonA: boolean; wonB: boolean }>(
    (resolve, reject) => {
      const proc = spawn(process.execPath, [childB], {
        env: { ...process.env, PATH: process.env.PATH ?? "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      proc.stdout.on("data", (chunk) => (out += chunk));
      proc.stderr.on("data", (chunk) => (err += chunk));
      proc.on("close", (code) =>
        code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}: ${err}`)),
      );
    },
  );
  expect(run.hooked).toBe(true);
  expect([run.wonA, run.wonB].filter(Boolean)).toHaveLength(1);
}, 30_000);

test("G thousands of exhausted and answered lines in model-limits.jsonl, W exhaustedProviders runs, T replay is linear and accurate", () => {
  const file = path.join(state, LIMITS_FILE);
  const base = Date.now();
  const lines: string[] = [];
  for (let i = 0; i < 4000; i++) {
    lines.push(
      JSON.stringify({
        kind: "exhausted",
        id: `prov-${i % 200}`,
        until: new Date(base + HOUR).toISOString(),
        since: new Date(base - 60_000 + i).toISOString(),
        reason: "usage limit",
      }),
    );
  }
  for (let i = 0; i < 199; i++) {
    lines.push(
      JSON.stringify({ kind: "cleared", id: `prov-${i}`, at: new Date(base).toISOString() }),
    );
  }
  writeFileSync(file, `${lines.join("\n")}\n`);
  const left = exhaustedProviders(new Date(base));
  expect(left.map((mark) => mark.provider)).toEqual(["prov-199"]);
});

test("G a claim whose lock fails, W another process has it meanwhile, T it is not given twice; in a folder that takes no files it is given", () => {
  let other = true;
  const take = spyOn(ledgerLock, "acquire").mockImplementation(() => {
    take.mockRestore();
    if (other) expect(claimRedispatch("prompt-both")).toBe(true);
    throw Object.assign(new Error("refused"), { code: "EPERM" });
  });
  expect(claimRedispatch("prompt-both")).toBe(false);
  other = false;
  spyOn(ledgerLock, "acquire").mockImplementationOnce(() => {
    throw Object.assign(new Error("refused"), { code: "EACCES" });
  });
  expect(claimRedispatch("prompt-alone")).toBe(true);
});
