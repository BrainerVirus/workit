import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..", "..");

const requestServer = async (entry: string, args: string[] = []) => {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: ROOT,
    env: { ...process.env, WORKIT_WORKSPACE_ROOT: ROOT },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let buffer = "";
  const pending = new Map<number, (value: any) => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (const line of buffer.split("\n").slice(0, -1)) {
      if (!line.trim()) continue;
      output += line;
      try {
        const value = JSON.parse(line);
        const id = Number(value.id);
        pending.get(id)?.(value);
        pending.delete(id);
      } catch {
        // MCP may emit no non-JSON stdout; protocol failures reject below.
      }
    }
    buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
  });
  // Every request is bounded and its timer cleared, so a silent server fails the test.
  const call = (method: string, params: unknown, id: number) =>
    new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}\n${output}`));
      }, 5000);
      pending.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  try {
    const initialized = await call(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
      1,
    );
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
    );
    const listed = await call("tools/list", {}, 2);
    child.stdin.end();
    return { initialized, listed, output };
  } finally {
    child.kill();
  }
};

test("run-server <workspace> from an unrelated cwd defaults omitted roots to the launcher workspace", async () => {
  const result = await requestServer("packages/workit-cursor/mcp/run-server.ts", [ROOT]);
  expect(result.initialized.result.serverInfo.name).toBe("workit");
  expect(result.listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
    "workit_task",
    "workit_policy",
    "workit_state",
    "sessions_list",
    "sessions_show",
  ]);
});

test("WORKIT_WORKSPACE_ROOT env beats the process cwd for omitted tool roots", async () => {
  const result = await requestServer("packages/workit-cursor/mcp/run-server.ts");
  expect(result.initialized.result.serverInfo.name).toBe("workit");
  expect(result.output).not.toContain("[WORKSPACE_ROOT]");
});
