// #1057 step 10: tier-2 hosts (Codex, Cursor) reach the session index through
// the MCP server's read-only `sessions_list` and `sessions_show` tools, which
// return the same rows as `workit sessions list|show --json`.
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { main } from "@/packages/workit-cli/src/main";
import { createMcpServer } from "@/packages/workit-mcp/src/index";

const FIXTURE = path.resolve(import.meta.dir, "../fixtures/index-db/claude-projects");
const OTHER = "22222222-2222-4222-8222-222222222222";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-mcp-sessions-"));
  dirs.push(root);
  const projects = path.join(root, "projects");
  cpSync(FIXTURE, projects, { recursive: true });
  return {
    root,
    env: {
      ...process.env,
      WORKIT_STATE_DIR: path.join(root, "state"),
      WORKIT_CLAUDE_PROJECTS_DIR: projects,
      WORKIT_CODEX_DIR: path.join(root, "no-codex"),
      WORKIT_OPENCODE_DATA_DIR: path.join(root, "no-opencode"),
    },
  };
};

const cliJson = async (root: string, env: NodeJS.ProcessEnv, argv: string[]) => {
  let stdout = "";
  await main(argv, { cwd: root, env, stdout: (text) => void (stdout += text), stderr: () => {} });
  return JSON.parse(stdout) as { ok: boolean; data: Record<string, unknown> };
};

const connect = async (root: string, env: NodeJS.ProcessEnv) => {
  const server = createMcpServer(
    "codex_cli",
    {
      current: async () => ({
        root,
        caller: { host: "codex_cli", actor: "" },
        capabilities: [],
        constraints: [],
        now: "2026-01-01T00:00:00Z",
      }),
    },
    env,
  );
  const client = new Client({ name: "workit-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
};

type Data = { ok: boolean; data: Record<string, unknown>; code?: string };

test("Given the MCP server and an unattested caller, When tools are listed, Then sessions_list and sessions_show are offered", async () => {
  const { root, env } = setup();
  const { client, server } = await connect(root, env);
  try {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("sessions_list");
    expect(names).toContain("sessions_show");
  } finally {
    await client.close();
    await server.close();
  }
});

test("Given the MCP server, When `sessions_list` is called, Then it returns the same rows as `workit sessions list --json`", async () => {
  const { root, env } = setup();
  const cli = await cliJson(root, env, ["sessions", "list", "--limit", "0", "--json"]);
  const { client, server } = await connect(root, env);
  try {
    const called = await client.callTool({ name: "sessions_list", arguments: { limit: 0 } });
    const result = called.structuredContent as Data;
    expect(result.ok).toBe(true);
    expect(result.data.sessions).toEqual(cli.data.sessions);
    expect(result.data.total).toBe(cli.data.total as number);
    expect((result.data.sessions as unknown[]).length).toBeGreaterThan(0);

    const one = await client.callTool({
      name: "sessions_list",
      arguments: { limit: 1, host: "claude-code" },
    });
    expect(((one.structuredContent as Data).data.sessions as unknown[]).length).toBe(1);
  } finally {
    await client.close();
    await server.close();
  }
});

test("Given the MCP server, When `sessions_show` is called with a prefix, Then it returns the session `workit sessions show --json` returns", async () => {
  const { root, env } = setup();
  const cli = await cliJson(root, env, ["sessions", "show", "2222", "--json"]);
  const { client, server } = await connect(root, env);
  try {
    const called = await client.callTool({ name: "sessions_show", arguments: { id: "2222" } });
    const result = called.structuredContent as Data;
    expect(result.ok).toBe(true);
    expect(result.data.session).toEqual(cli.data.session);
    expect((result.data.session as { id: string }).id).toBe(OTHER);

    const missing = await client.callTool({ name: "sessions_show", arguments: { id: "ffff" } });
    expect(missing.isError).toBe(true);
    expect((missing.structuredContent as Data).code).toBe("invalid_input");

    const bad = await client.callTool({ name: "sessions_list", arguments: { host: "emacs" } });
    expect(bad.isError).toBe(true);
  } finally {
    await client.close();
    await server.close();
  }
});
