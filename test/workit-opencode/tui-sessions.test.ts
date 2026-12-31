// The OpenCode TUI plugin (dist/tui.js): `/sessions` lists Workit sessions
// from `workit sessions list --json`, and loading the plugin runs no CLI.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import plugin from "@/packages/workit-opencode/src/tui";
import {
  age,
  displayWidth,
  loadSessionOptions,
  showSessions,
  TITLE_COLUMNS,
} from "@/packages/workit-opencode/src/tui/sessions";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY_MS = 24 * HOUR;

const PKG = path.resolve(import.meta.dir, "../../packages/workit-opencode");

const ROW = {
  host: "opencode",
  id: "ses_0123456789abcdef",
  lead: null,
  subagent: false,
  startedMs: Date.UTC(2026, 11, 8, 9, 0),
  updatedMs: Date.UTC(2026, 11, 8, 10, 30),
  model: "gpt-5",
  cwd: "/repo/app",
  branch: "feature/x",
  tokens: { total: 1200 },
};
const listing = (sessions: unknown[]) =>
  JSON.stringify({ ok: true, code: "ok", data: { sessions, total: sessions.length, sync: [] } });

type Layer = {
  commands: {
    id: string;
    palette?: true;
    slash?: { name: string; aliases?: string[] };
    run: () => unknown;
  }[];
};

const fakeContext = () => {
  const layers: Layer[] = [];
  const slots: { append: string; render: () => unknown }[] = [];
  return {
    layers,
    slots,
    context: {
      keymap: { layer: (factory: () => Layer) => void layers.push(factory()) },
      ui: { slot: (claim: { append: string; render: () => unknown }) => void slots.push(claim) },
    },
  };
};

test("loading the plugin registers /wk-sessions, which its old name still finds, and spawns no CLI", async () => {
  const { context, layers, slots } = fakeContext();
  expect(plugin.id).toBe("workit.tui");
  await plugin.setup(context as never);
  // OpenCode keeps a keymap layer only while the component that made it lives.
  expect(layers).toEqual([]);
  expect(slots.map((slot) => [slot.append, slot.render()])).toEqual([["app", null]]);
  const commands = layers.flatMap((layer) => layer.commands);
  expect(commands.map((command) => [command.id, command.slash, command.palette])).toEqual([
    ["workit.sessions", { name: "wk-sessions", aliases: ["workit-sessions"] }, true],
    ["workit.next-model", undefined, true],
  ]);
});

test("the palette's next model runs the server's command in the open session, and nothing without one", async () => {
  const { context, layers, slots } = fakeContext();
  const calls: unknown[] = [];
  let route: object = { type: "home" };
  Object.assign(context, {
    client: { session: { command: async (call: unknown) => void calls.push(call) } },
  });
  Object.assign(context.ui, { router: { current: () => route } });
  await plugin.setup(context as never);
  slots[0].render();
  const { run } = layers[0].commands.find(({ id }) => id === "workit.next-model")!;
  await run();
  route = { type: "session", sessionID: "ses_a" };
  await run();
  expect(calls).toEqual([{ sessionID: "ses_a", name: "wk-next-model", text: "" }]);
});

test("/wk-sessions lists the CLI's sessions, newest first, grouped by host", async () => {
  const calls: (readonly string[])[] = [];
  const options = await loadSessionOptions(
    async (args) => {
      calls.push(args);
      return listing([
        ROW,
        { ...ROW, host: "claude-code", id: "abc", subagent: true, cwd: null, branch: null },
      ]);
    },
    ROW.updatedMs + 2 * HOUR,
  );
  expect(calls).toEqual([["sessions", "list", "--json", "--limit", "50"]]);
  expect(options).toEqual([
    {
      title: "app  feature/x  2h  ses_0123",
      value: ROW.id,
      description: `2026-12-08 10:30 · feature/x · gpt-5 · ${ROW.id}`,
      category: "opencode",
      resume: `cd /repo/app && opencode --session ${ROW.id}`,
    },
    {
      title: "?  2h  abc",
      value: "abc",
      description: "2026-12-08 10:30 · gpt-5 · subagent · abc",
      category: "claude-code",
      resume: "claude --resume abc",
    },
  ]);
});

test("a long cwd and branch keep the repo, the branch and the id inside the dialog's width", async () => {
  const cwd = "/home/someone/Documents/projects/personal/a-repository-with-a-long-name";
  const branch = "feature/a-branch-whose-name-runs-on-well-past-the-dialog-edge";
  const [option] = await loadSessionOptions(
    async () => listing([{ ...ROW, cwd, branch }]),
    ROW.updatedMs + 30 * DAY_MS,
  );
  expect(option.title.length).toBeLessThanOrEqual(TITLE_COLUMNS);
  expect(option.title).toBe("a-reposit…ong-name  feature/…og-edge  4w  ses_0123");
  expect(option.title).not.toContain("/home");
  expect(option.description).toContain(branch);
});

test("an empty or blank cwd shows ? instead of a title that starts with spaces", async () => {
  const options = await loadSessionOptions(
    async () =>
      listing([
        { ...ROW, cwd: "" },
        { ...ROW, cwd: "  " },
      ]),
    ROW.updatedMs,
  );
  expect(options.map((option) => option.title)).toEqual([
    "?  feature/x  now  ses_0123",
    "?  feature/x  now  ses_0123",
  ]);
});

test("wide scripts and emoji count two cells and are never cut mid-character", async () => {
  const cwd = "/home/u/项目管理系统后端服务模块代码仓库";
  const branch = "feat/🚀🚀🚀-launch-👩‍💻-pairing-and-the-rest-of-a-long-name";
  const [option] = await loadSessionOptions(
    async () => listing([{ ...ROW, cwd, branch }]),
    ROW.updatedMs,
  );
  expect(displayWidth(option.title)).toBeLessThanOrEqual(TITLE_COLUMNS);
  expect(option.title).toStartWith("项目管理…代码仓库  ");
  expect(option.title).not.toContain("�");
  // Each grapheme survives whole: no lone surrogate half of an emoji.
  expect(option.title).not.toMatch(LONE_SURROGATE);
  expect(displayWidth("项目")).toBe(4);
  expect(displayWidth("👩‍💻")).toBe(2);
  expect(displayWidth("abc")).toBe(3);
});

test("the age is a few columns, from now to years", () => {
  const at = ROW.updatedMs;
  const sinces = [0, 5 * MINUTE, 2 * HOUR, 30 * HOUR, 4 * DAY_MS, 23 * DAY_MS, 150 * DAY_MS];
  expect([...sinces, 800 * DAY_MS].map((since) => age(at, at + since))).toEqual([
    "now",
    "5m",
    "2h",
    "yesterday",
    "4d",
    "3w",
    "5mo",
    "2y",
  ]);
});

test("a CLI refusal surfaces its error instead of an empty list", async () => {
  const refusal = JSON.stringify({ ok: false, code: "invalid_input", error: "index.db locked" });
  await expect(loadSessionOptions(async () => refusal)).rejects.toThrow("index.db locked");
});

test("the dialog selects a session and names its resume command", async () => {
  const shown: { kind: string; value: unknown }[] = [];
  const ui = {
    dialog: {
      select: async (options: { options: readonly { value: string }[] }) => {
        shown.push({ kind: "select", value: options.options.map((option) => option.value) });
        return options.options[0]?.value;
      },
      alert: async (options: { title: string; message: string }) =>
        void shown.push({ kind: "alert", value: options }),
    },
  };
  await showSessions(ui, async () => loadSessionOptions(async () => listing([ROW])));
  expect(shown).toEqual([
    { kind: "select", value: [ROW.id] },
    {
      kind: "alert",
      value: {
        title: ROW.id,
        message: `Resume it from a terminal:\ncd /repo/app && opencode --session ${ROW.id}`,
      },
    },
  ]);
});

test("a subagent resumes by its lead, and a host Workit does not know names no command", async () => {
  const options = await loadSessionOptions(async () =>
    listing([
      { ...ROW, host: "codex", id: "child", lead: "lead-1", subagent: true },
      { ...ROW, host: "cursor" },
    ]),
  );
  expect(options.map(({ resume }) => resume)).toEqual([
    "cd /repo/app && codex resume lead-1",
    null,
  ]);
});

test("a failed load or an empty index shows an alert, not an empty picker", async () => {
  const alerts: string[] = [];
  const ui = {
    dialog: {
      select: async () => {
        throw new Error("no picker expected");
      },
      alert: async (options: { message: string }) => void alerts.push(options.message),
    },
  };
  await showSessions(ui, async () => {
    throw new Error("workit not found");
  });
  await showSessions(ui, async () => []);
  expect(alerts).toEqual([
    "workit not found",
    "No sessions yet: workit sessions list syncs them from each host's store.",
  ]);
});

test("the build ships dist/tui.js as the package's ./tui export, free of host imports", () => {
  const out = mkdtempSync(path.join(os.tmpdir(), "wk-oc-tui-"));
  try {
    const build = spawnSync("bun", [path.join(PKG, "scripts/build.ts"), out], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
    expect(build.status, build.stderr).toBe(0);
    const pkg = JSON.parse(readFileSync(path.join(PKG, "package.json"), "utf8"));
    expect(pkg.exports["./tui"]).toBe("./dist/tui.js");
    const tui = readFileSync(path.join(out, "dist/tui.js"), "utf8");
    // OpenCode gives plugins only its own effect and @opencode/plugin modules.
    expect(tui).not.toMatch(/from\s+["'](?:@opencode|effect|solid-js|@opentui)/);
    expect(tui).toContain('name: "wk-sessions"');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
