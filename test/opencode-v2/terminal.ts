/** A real OpenCode terminal in the harness, with the packed Workit plugin: a
 * pseudo terminal on this side of `docker exec -it`, so a test can type and
 * read what is drawn. Used by secret-field.test.ts. */

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installPackedPackage, packWorkspacePackages } from "@/test/shared/helpers/packages";
import { bootLane, type Harness } from "./harness";
import { v2Image } from "./image";

const OPENCODE = "@workit-dev/opencode";
const MODEL = "stub-secret";

/** Runs in the server's container; `input` goes in on stdin, so no argument has it. */
export const inside = (h: Harness, script: string, input = ""): string => {
  const ran = spawnSync("docker", ["exec", "-i", h.server, "sh", "-c", script], {
    input,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return ran.stdout;
};

/** What the person's rules say in this lane; every other command runs without a question. */
const RULES = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "shell", resource: "rm *", effect: "deny" },
  { action: "shell", resource: "git push *", effect: "deny" },
  { action: "shell", resource: "touch *", effect: "ask" },
  { action: "external_directory", resource: "*", effect: "deny" },
];

/** A server of OpenCode `version` at log level DEBUG, whose work folder is a repository that Workit manages. */
export const bootTerminalLane = async (version: string): Promise<Harness> => {
  const root = mkdtempSync(path.join(tmpdir(), "workit-terminal-"));
  const [home, work, logDir] = ["home", "work", "logs"].map((name) => path.join(root, name));
  const config = path.join(home, ".config", "opencode");
  const plugin = path.join(work, "plugins", "workit");
  for (const dir of [config, path.dirname(plugin), logDir]) mkdirSync(dir, { recursive: true });
  const tarball = packWorkspacePackages().find(({ packageName }) => packageName === OPENCODE)!;
  installPackedPackage(path.join(work, "node_modules"), tarball);
  cpSync(path.join(work, "node_modules", OPENCODE), plugin, { recursive: true });
  const capabilities = { tools: true, input: ["text"], output: ["text"] };
  const models = Object.fromEntries(
    ["stub-model", MODEL].map((name) => [
      name,
      { name, capabilities, limit: { context: 64000, output: 4096 } },
    ]),
  );
  writeFileSync(
    path.join(config, "opencode.json"),
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      model: `stub/${MODEL}`,
      providers: {
        stub: {
          name: "Stub",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "http://stub:8000/v1" },
          models,
        },
      },
      plugins: ["/workspace/work/plugins/workit"],
      permissions: RULES,
    }),
  );
  const h = await bootLane({
    image: v2Image(version),
    root,
    home,
    work,
    logDir,
    env: { OPENCODE_LOG_LEVEL: "DEBUG" },
  });
  // The image has no git and a small grep, and Workit's ledger lives in a repository.
  inside(
    h,
    "apk add --no-cache git grep >/dev/null 2>&1; cd /workspace/work && git init -q && mkdir .git/workit",
  );
  return h;
};

export type Screen = {
  /** All that the app drew, without its control sequences. */
  drawn: () => string;
  /** The bytes as they came, to draw them again. */
  raw: () => Uint8Array;
  type: (text: string) => void;
  resize: (cols: number, rows: number) => void;
  /** Until `text` is drawn after the last `mark`. */
  until: (text: string) => Promise<void>;
  mark: () => void;
  kill: (signal?: NodeJS.Signals) => Promise<void>;
};

/** Opens the terminal app on a session; on its home screen for an empty one. */
export const openTerminal = (h: Harness, session: string, cols = 100, rows = 32): Screen => {
  const chunks: Uint8Array[] = [];
  let from = 0;
  const terminal = new Bun.Terminal({
    cols,
    rows,
    data: (_terminal, data) => void chunks.push(Uint8Array.from(data)),
  });
  const args = ["exec", "-it", "-e", "TERM=xterm-256color", "-e", "COLORTERM=truecolor"];
  const app = Bun.spawn(
    [
      "docker",
      ...args,
      "-w",
      "/workspace/work",
      h.server,
      "opencode",
      ...(session ? ["--session", session] : []),
    ],
    { terminal, env: { ...process.env, PATH: process.env.PATH } },
  );
  const text = (since: number): string =>
    Buffer.concat(chunks.slice(since))
      .toString("utf8")
      // oxlint-disable-next-line no-control-regex -- the control sequences are what it removes
      .replace(/\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|.)/gu, "");
  return {
    drawn: () => text(0),
    raw: () => Buffer.concat(chunks),
    type: (typed) => void terminal.write(typed),
    resize: (width, height) => terminal.resize(width, height),
    mark: () => {
      from = chunks.length;
    },
    until: async (wanted) => {
      const end = Date.now() + 60_000;
      while (!text(from).includes(wanted)) {
        if (Date.now() > end)
          throw new Error(`never drawn: ${wanted}\n${text(from).slice(-2_000)}`);
        await Bun.sleep(100);
      }
    },
    kill: async (signal = "SIGTERM") => {
      // The client of docker does not hand a SIGKILL on.
      inside(h, `pkill -${signal.slice(3)} -f 'opencode --session' || true`);
      app.kill();
      await app.exited;
      terminal.close();
    },
  };
};

/** A session on the scripted model. */
export const newSession = async (h: Harness, title: string, parentID?: string): Promise<string> => {
  const { data } = await h.api("POST", "/api/session", {
    title,
    parentID,
    location: { directory: "/workspace/work" },
  });
  return data.id as string;
};

/** Has the scripted model call a tool, `times` times in its turn. */
export const askSecret = (
  h: Harness,
  session: string,
  args: object,
  { tool = "workit_secret", times = 1, together = false } = {},
): Promise<unknown> =>
  h.api("POST", `/api/session/${session}/prompt`, {
    text: `secret:${Buffer.from(JSON.stringify({ tool, args, times, together })).toString("base64")}`,
  });

/** What the tool answered to the last call of the session, once it is over. */
export const secretAnswer = async (
  h: Harness,
  session: string,
  tool = "workit_secret",
): Promise<string> => {
  const end = Date.now() + 90_000;
  for (;;) {
    const { data } = await h.api("GET", `/api/session/${session}/context`);
    const last = (data as any[]).findLast(({ content }) =>
      content?.some?.((part: any) => part.name === tool),
    );
    const { state } = last?.content.find((part: any) => part.name === tool) ?? {};
    if (state?.status === "completed")
      return state.content.map((part: any) => part.text ?? "").join("");
    if (state?.status === "error") return `error: ${JSON.stringify(state.error)}`;
    if (Date.now() > end) throw new Error(`no answer in ${session}: ${JSON.stringify(state)}`);
    await Bun.sleep(500);
  }
};
