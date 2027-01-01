/**
 * How long a hook of Claude Code takes to start on Windows, form by form: on a CI machine alone,
 * since it moves Git away. `bun scripts/measure-windows-hooks.ts <the form that goes first>`.
 */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

if (process.platform !== "win32" || process.env.CI !== "true") {
  console.error("this measures on a Windows CI machine alone");
  process.exit(1);
}

const first = process.argv[2] ?? "node";
const base = path.resolve("measure");
const plugin = path.resolve("packages/workit-claude-code");
const published = path.join(base, "published", "package");
const claude = path.join(base, "claude", "package", "claude.exe");
const git = path.join(process.env.ProgramFiles, "Git");
const bash = path.join(git, "bin", "bash.exe");
const node = Bun.which("node")!;
const project = path.join(base, "project");
mkdirSync(project, { recursive: true });
Bun.spawnSync(["git", "init", "-q", "-b", "feature/x", project]);

type Form = { root: string; file: string; args: string[] };
const hooksOf = (root: string) =>
  JSON.parse(readFileSync(path.join(root, "hooks", "hooks.json"), "utf8"));
const line = String(hooksOf(plugin).hooks.PreToolUse[0].hooks[0].command);
const script = path.join(plugin, "bin", "workit-hook.mjs");
const launcher = path.join(base, "launch.exe");
const ps = ["-NoProfile", "-NonInteractive", "-Command"];
const FORMS: Record<string, Form> = {
  "5.1.0": { root: published, file: node, args: [path.join(published, "bin", "workit-hook.mjs")] },
  node: { root: plugin, file: node, args: [script] },
  bash: { root: plugin, file: bash, args: ["-c", line] },
  powershell: { root: plugin, file: "powershell.exe", args: [...ps, line] },
  "powershell alone": { root: plugin, file: "powershell.exe", args: [...ps, "exit 0"] },
  exe: { root: plugin, file: launcher, args: [script] },
};
const payload = JSON.stringify({
  session_id: "measure",
  cwd: project,
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "ls" },
  permission_mode: "default",
});

const say = (row: string) => {
  console.log(row);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${row}\n`);
};

const start = (
  env: NodeJS.ProcessEnv,
  file: string,
  args: string[],
  input: string,
): Promise<{ ms: number; out: string; code: number | null }> =>
  new Promise((resolve) => {
    const began = performance.now();
    const child = spawn(file, args, { cwd: project, env, windowsHide: true });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const timer = setTimeout(() => child.kill(), 180_000);
    child.on("error", (error) => resolve({ ms: -1, out: String(error), code: -1 }));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ms: Math.round(performance.now() - began), out, code });
    });
  });

let homes = 0;
/** An account that was never used, or the machine's own. */
const account = (fresh: boolean): NodeJS.ProcessEnv => {
  const home = path.join(base, `home${++homes}`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKIT_STATE_DIR: path.join(home, "state"),
    WORKIT_CLAUDE_RUNTIME: "dist",
  };
  for (const key of Object.keys(env)) if (/^(?:CLAUDE|GITHUB_|CI$)/.test(key)) delete env[key];
  const local = path.join(home, "AppData", "Local");
  mkdirSync(path.join(local, "Temp"), { recursive: true });
  mkdirSync(path.join(home, "AppData", "Roaming"), { recursive: true });
  if (!fresh) return env;
  return {
    ...env,
    USERPROFILE: home,
    LOCALAPPDATA: local,
    APPDATA: path.join(home, "AppData", "Roaming"),
  };
};

const names = [first, ...Object.keys(FORMS).filter((name) => name !== first)];
say(`\n### ${process.arch}, ${first} goes first\n`);
say("| account | form | first call, ms | next 20: median | most | answer |");
say("| :- | :- | -: | -: | -: | :- |");
for (const fresh of [true, false])
  for (const name of names) {
    const { root, file, args } = FORMS[name];
    const env = { ...account(fresh), CLAUDE_PLUGIN_ROOT: root };
    const all = [];
    for (let at = 0; at < 21; at += 1) all.push(await start(env, file, args, payload));
    const rest = all
      .slice(1)
      .map(({ ms }) => ms)
      .toSorted((a, b) => a - b);
    const answer = `${all[0].code} ${all[0].out.trim().slice(0, 60)}`.replaceAll("|", "/");
    say(
      `| ${fresh ? "never used" : "used"} | ${name} | ${all[0].ms} | ${rest[10]} | ${rest[19]} | ${answer} |`,
    );
  }

// --- The real Claude Code, with a scripted model: its own log says how long each hook took. ------
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (!request.url.includes("/messages")) return Response.json({});
    if (request.url.includes("count_tokens")) return Response.json({ input_tokens: 10 });
    const body = (await request.json()) as {
      model: string;
      tools?: { name: string }[];
      messages: { content: unknown }[];
    };
    const ran = JSON.stringify(body.messages).includes('"tool_result"');
    const tool = body.tools?.find(({ name }) => name === "Bash" || name === "PowerShell")?.name;
    const block =
      ran || !tool
        ? { type: "text", text: "" }
        : { type: "tool_use", id: "toolu_1", name: tool, input: {} };
    const delta =
      ran || !tool
        ? { type: "text_delta", text: tool ? `RESULT with ${tool}` : "no shell tool" }
        : {
            type: "input_json_delta",
            partial_json: '{"command":"echo it-ran","description":"x"}',
          };
    const usage = { input_tokens: 10, output_tokens: 10 };
    const events = [
      {
        type: "message_start",
        message: {
          id: "m",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage,
        },
      },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: ran || !tool ? "end_turn" : "tool_use", stop_sequence: null },
        usage,
      },
      { type: "message_stop" },
    ];
    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});

type Entry = { command: string; args?: string[] };
/** A copy of the plugin whose hooks start in another way. */
const variant = (name: string, change: (entry: Entry) => void): string => {
  const root = path.join(base, `plugin-${name}`);
  cpSync(plugin, root, {
    recursive: true,
    filter: (from) => !/[\\/](?:node_modules|src|test)$/.test(from),
  });
  const file = hooksOf(root);
  for (const groups of Object.values(file.hooks) as { hooks: Entry[] }[][])
    for (const group of groups) group.hooks.forEach(change);
  writeFileSync(path.join(root, "hooks", "hooks.json"), JSON.stringify(file));
  return root;
};
const args = ["${CLAUDE_PLUGIN_ROOT}/bin/workit-hook.mjs"];
const VARIANTS: Record<string, string> = {
  "5.1.0": published,
  node: variant("node", (entry) => Object.assign(entry, { command: "node", args })),
  "one line": variant("line", () => {}),
  "exe beside a shell file": variant("exe", (entry) =>
    Object.assign(entry, { command: "${CLAUDE_PLUGIN_ROOT}/bin/launch", args }),
  ),
};
const exe = path.join(base, "plugin-exe", "bin");
writeFileSync(path.join(exe, "launch"), "#!/bin/sh\nexit 3\n");
cpSync(launcher, path.join(exe, "launch.exe"));

say("\n| shell | plugin | account | tool call: each hook, ms | other events, ms | said |");
say("| :- | :- | :- | :- | :- | :- |");
const away = `${git}-away`;
for (const withGit of [true, false]) {
  if (!withGit) renameSync(git, away);
  for (const [name, root] of Object.entries(VARIANTS)) {
    const env: NodeJS.ProcessEnv = {
      ...account(true),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`,
      ANTHROPIC_API_KEY: "sk-none",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
    };
    env.CLAUDE_CONFIG_DIR = path.join(env.USERPROFILE, "claude");
    for (const turn of ["first", "second", "third"]) {
      const log = path.join(base, `debug-${withGit}-${name.replaceAll(" ", "-")}-${turn}.log`);
      const argv = ["-p", "go", "--model", "claude-haiku-5-5", "--dangerously-skip-permissions"];
      const ran = await start(
        env,
        claude,
        [...argv, "--plugin-dir", root, "--debug-file", log],
        "",
      );
      const text = existsSync(log) ? readFileSync(log, "utf8") : "";
      const took: Record<string, string[]> = { tool: [], other: [] };
      for (const [, event, how, ms] of text.matchAll(
        /Hooks: (\w+)[^\n]*?\(plugin workit[^)]*\) (finished with status \d+|[^\n(]*?) ?\((\d+)ms\)/g,
      ))
        took[/^P\w+ToolUse/.test(event) ? "tool" : "other"].push(
          `${event} ${ms}${how.endsWith("status 0") ? "" : ` (${how})`}`,
        );
      const faults = [...text.matchAll(/\[ERROR\][^\n]*[Hh]ook[^\n]*/g)].map(([fault]) => fault);
      say(
        `| ${withGit ? "Git Bash" : "no Git"} | ${name} | ${turn} session | ${took.tool.join(", ")} | ${took.other.join(", ")} | ${[ran.out.trim().slice(-160), ...faults.slice(0, 2)].join(" · ").replaceAll("|", "/").replaceAll("\n", " ").slice(0, 500)} |`,
      );
    }
  }
}
renameSync(away, git);
await model.stop(true);
process.exit(0);
