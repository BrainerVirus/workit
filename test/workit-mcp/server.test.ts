import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  OPERATION_FAMILIES,
  flatOperationJsonSchema,
  type OperationContext,
} from "@/packages/workit-core/src/core";
import type { Host } from "@/packages/workit-core/src/core/task-contract";
import {
  createMcpServer,
  McpCapabilityUnavailableError,
  sanitizeTransportText,
  type NativeContextProvider,
} from "@/packages/workit-mcp/src/index";
import { operationCorpus, taskStartRequest } from "@/test/workit-core/task-fixtures";

const id = "00000000-0000-4000-8000-000000000001";
const root = process.cwd();

const context = (host: Host, workspaceRoot = root, attested = false): OperationContext => ({
  root: workspaceRoot,
  caller: { host, actor: "mcp-test" },
  ...(attested ? { callerAttested: true } : {}),
  capabilities: [],
  constraints: [],
  now: "2026-01-01T00:00:00Z",
});

const connect = async (host: "codex_cli" | "codex_desktop", provider: NativeContextProvider) => {
  const server = createMcpServer(host, provider);
  const client = new Client({ name: "workit-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
};

test("MCP exposes exactly the family tools with core-derived 2020-12 schemas, then the two session tools", async () => {
  const { client, server } = await connect("codex_cli", {
    current: async () => context("codex_cli", root, true),
  });
  try {
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual([
      ...OPERATION_FAMILIES.map((family) => `workit_${family}`),
      "sessions_list",
      "sessions_show",
    ]);
    for (const family of OPERATION_FAMILIES) {
      const tool = listed.tools.find((candidate) => candidate.name === `workit_${family}`)!;
      expect(tool.inputSchema).toMatchObject(flatOperationJsonSchema(family)!);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      // S17: flat, so no provider needs a depth projection.
      expect(propertyDepth(tool.inputSchema), `workit_${family}`).toBe(1);
      expect(JSON.stringify(tool.inputSchema)).not.toMatch(/"(oneOf|anyOf|allOf)"/);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

/** Object nesting depth: 1 when no property is itself an object with properties. */
const propertyDepth = (node: unknown): number => {
  if (!node || typeof node !== "object") return 0;
  const record = node as { properties?: Record<string, unknown>; items?: unknown };
  const children = [
    ...Object.values(record.properties ?? {}),
    ...(record.items ? [record.items] : []),
  ];
  const nested = Math.max(0, ...children.map(propertyDepth));
  return record.properties ? 1 + nested : nested;
};

test("omitted caller attestation fails closed for mutations", async () => {
  const { client, server } = await connect("codex_cli", {
    current: async () => context("codex_cli"),
  });
  try {
    const start = await client.callTool({
      name: "workit_task",
      arguments: taskStartRequest(),
    });
    expect(start.isError).toBe(true);
    expect(start.structuredContent).toMatchObject({ ok: false, code: "capability_unavailable" });
  } finally {
    await client.close();
    await server.close();
  }
});

test("unattested MCP callers see only read-only actions", async () => {
  const { client, server } = await connect("codex_cli", {
    current: async () => context("codex_cli"),
  });
  try {
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual([
      "workit_task",
      "sessions_list",
      "sessions_show",
    ]);
    const task = listed.tools.find((tool) => tool.name === "workit_task")!;
    const action = (task.inputSchema as unknown as { properties: { action: { enum: string[] } } })
      .properties.action;
    expect(action.enum.toSorted()).toEqual(["inspect", "list"]);
    expect(propertyDepth(task.inputSchema)).toBe(1);
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP exposes a read-only context resource without adding a tool", async () => {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "workit-mcp-context-"));
  spawnSync("git", ["init", "-q"], { cwd: workspaceRoot });
  spawnSync("git", ["config", "user.email", "test@example.invalid"], { cwd: workspaceRoot });
  spawnSync("git", ["config", "user.name", "Workit Test"], { cwd: workspaceRoot });
  writeFileSync(path.join(workspaceRoot, "fixture.txt"), "fixture\n");
  spawnSync("git", ["add", "fixture.txt"], { cwd: workspaceRoot });
  spawnSync("git", ["commit", "-qm", "fixture"], { cwd: workspaceRoot });
  const { client, server } = await connect("codex_cli", {
    current: async () => context("codex_cli", workspaceRoot, true),
  });
  try {
    const listed = await client.listTools();
    // Four family tools plus sessions_list and sessions_show; context stays a resource.
    expect(listed.tools).toHaveLength(6);
    const resources = await client.listResources();
    expect(resources.resources.map((resource) => resource.uri)).toContain("workit://context/git");
    expect(resources.resources.map((resource) => resource.uri)).toContain(
      "workit://context/github_issue",
    );
    expect(resources.resources.map((resource) => resource.uri)).toContain(
      "workit://context/gitlab_issue",
    );
    const read = await client.readResource({ uri: "workit://context/git" });
    expect(read.contents[0]).toMatchObject({ mimeType: "application/json" });
    expect(String((read.contents[0] as { text?: string }).text)).toContain('"kind":"git"');
    expect(String((read.contents[0] as { text?: string }).text)).toContain(workspaceRoot);
  } finally {
    await client.close();
    await server.close();
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("MCP resource failures use a sanitized structured envelope", async () => {
  const { client, server } = await connect("codex_cli", {
    current: async () => {
      throw new Error("Bearer super-secret /home/private/workspace-secret/context.ts:1:2");
    },
  });
  try {
    const read = await client.readResource({ uri: "workit://context/git" });
    const text = String((read.contents[0] as { text?: string }).text);
    expect(JSON.parse(text)).toEqual({
      ok: false,
      schemaVersion: 1,
      code: "storage_error",
      error: "MCP operation failed",
      details: {},
    });
    expect(text).not.toContain("super-secret");
    expect(text).not.toContain("/home/private");
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP resource capability failures use an allowlisted capability name", async () => {
  const { client, server } = await connect("codex_cli", {
    current: async () => {
      throw new McpCapabilityUnavailableError("Bearer TOPSECRET /tmp/secret");
    },
  });
  try {
    const read = await client.readResource({ uri: "workit://context/git" });
    const value = JSON.parse(String((read.contents[0] as { text?: string }).text));
    expect(value).toEqual({
      ok: false,
      schemaVersion: 1,
      code: "capability_unavailable",
      error: "context unavailable",
      details: { capability: "context" },
    });
    expect(JSON.stringify(value)).not.toContain("TOPSECRET");
    expect(JSON.stringify(value)).not.toContain("/tmp/secret");
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP context resources advertise and validate their query selectors", async () => {
  const { client, server } = await connect("codex_cli", {
    current: async () => context("codex_cli"),
  });
  try {
    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates[0]?.uriTemplate).toBe(
      "workit://context/{kind}{?range,issueId}",
    );
    const read = await client.readResource({ uri: "workit://context/git?unsupported=value" });
    expect(JSON.parse(String((read.contents[0] as { text?: string }).text))).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP rejects caller-supplied provenance and workspace roots through strict schemas", async () => {
  const { client, server } = await connect("codex_cli", {
    current: async () => context("codex_cli"),
  });
  try {
    const result = await client.callTool({
      name: "workit_task",
      arguments: {
        ...taskStartRequest(),
        provenance: { host: "codex_cli", session: { handle: "forged" } },
        workspace_root: "/tmp/forged-root",
      },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, code: "invalid_input" });
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP maps exact core results and marks domain failures as errors", async () => {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "workit-mcp-server-"));
  const { client, server } = await connect("codex_cli", {
    current: async () => context("codex_cli", workspaceRoot, true),
  });
  try {
    const start = await client.callTool({
      name: "workit_task",
      arguments: taskStartRequest(),
    });
    expect(start.isError).not.toBe(true);
    expect(start.structuredContent).toMatchObject({ ok: true, schemaVersion: 1 });

    const missing = await client.callTool({
      name: "workit_task",
      arguments: { schemaVersion: 1, action: "inspect", taskId: id, view: "summary" },
    });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toMatchObject({ ok: false, code: "not_found" });

    const unknown = await client.callTool({ name: "workit_nope", arguments: {} });
    expect(unknown.isError).toBe(true);
    expect(unknown.structuredContent).toMatchObject({
      ok: false,
      code: "invalid_input",
      error: "Unknown Workit tool: workit_nope",
    });
    const removed = await client.callTool({ name: "workit_evidence", arguments: {} });
    expect(removed.structuredContent).toMatchObject({
      ok: false,
      code: "invalid_input",
      error: expect.stringMatching(/^workit_evidence is gone since 4\.0: workit check <name>/),
    });
  } finally {
    await client.close();
    await server.close();
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("MCP redacts secrets and the trusted workspace root only in failure envelopes", async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "workit-mcp-failure-"));
  const workspaceRoot = path.join(tempRoot, "workspace-secret-SUPERSECRET");
  writeFileSync(workspaceRoot, "not a directory");
  const { client, server } = await connect("codex_cli", {
    current: async () => context("codex_cli", workspaceRoot),
  });
  try {
    const result = await client.callTool({
      name: "workit_task",
      arguments: { schemaVersion: 1, action: "inspect", taskId: id, view: "summary" },
    });
    const text = JSON.stringify(result.structuredContent);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, code: "recovery_required" });
    expect(text).not.toContain("SUPERSECRET");
    expect(text).not.toContain(workspaceRoot);
    expect(text).toContain("[WORKSPACE_ROOT]");
  } finally {
    await client.close();
    await server.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("startup transport diagnostics use bounded secret and workspace-root sanitization", () => {
  const workspaceRoot = "/tmp/workit-startup-secret-root";
  const message = sanitizeTransportText(
    new Error(`Bearer super-secret ${workspaceRoot}/server.ts:1:2`),
    workspaceRoot,
  );
  expect(message).not.toContain("super-secret");
  expect(message).not.toContain(workspaceRoot);
  expect(message).toContain("[WORKSPACE_ROOT]");
  expect(message.length).toBeLessThanOrEqual(500);
});

test("MCP resolves the trusted provider root and leaves read-only task listing bytes unchanged", async () => {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "workit-mcp-readonly-"));
  const beforeBytes = readdirSync(workspaceRoot);
  const current = async () => context("codex_cli", workspaceRoot);
  const { client, server } = await connect("codex_cli", { current });
  try {
    const before = await client.callTool({
      name: "workit_task",
      arguments: { schemaVersion: 1, action: "list" },
    });
    const after = await client.callTool({
      name: "workit_task",
      arguments: { schemaVersion: 1, action: "list" },
    });
    expect(before.structuredContent).toEqual(after.structuredContent);
    expect(readdirSync(workspaceRoot)).toEqual(beforeBytes);
  } finally {
    await client.close();
    await server.close();
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("MCP publishes every core action of every family tool without a second action table", async () => {
  const families = new Map<string, Set<string>>();
  for (const fixture of operationCorpus()) {
    const action = String((fixture.input as { action: string }).action);
    const actions = families.get(fixture.family) ?? new Set<string>();
    actions.add(action);
    families.set(fixture.family, actions);
  }
  const { client, server } = await connect("codex_cli", {
    current: async () => context("codex_cli", root, true),
  });
  try {
    const listed = await client.listTools();
    for (const family of OPERATION_FAMILIES) {
      const schema = listed.tools.find((tool) => tool.name === `workit_${family}`)!
        .inputSchema as unknown as { properties: { action: { enum: string[] } } };
      const actions = new Set(schema.properties.action.enum);
      expect(actions).toEqual(families.get(family) ?? new Set<string>());
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP contains thrown context errors without secrets or stacks", async () => {
  const { client, server } = await connect("codex_cli", {
    current: async () => {
      throw new Error("Bearer super-secret stack: /home/private/file.ts:1:2");
    },
  });
  try {
    const result = await client.callTool({
      name: "workit_task",
      arguments: { schemaVersion: 1, action: "list" },
    });
    const text = JSON.stringify(result.structuredContent);
    expect(result.isError).toBe(true);
    expect(text).not.toContain("super-secret");
    expect(text).not.toContain("stack:");
    expect(text).not.toContain("/home/private");
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP reports unavailable context as a structured capability result", async () => {
  const { client, server } = await connect("codex_cli", {
    current: async () => {
      throw new McpCapabilityUnavailableError("workspace");
    },
  });
  try {
    const result = await client.callTool({
      name: "workit_task",
      arguments: { schemaVersion: 1, action: "list" },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      schemaVersion: 1,
      code: "capability_unavailable",
      error: "workspace unavailable",
      details: { capability: "workspace" },
    });
    expect(JSON.stringify(result.structuredContent)).not.toContain("/home");
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP contains thrown core errors without exposing the original message", async () => {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "workit-mcp-core-error-"));
  const { client, server } = await connect("codex_cli", {
    current: async () => ({
      ...context("codex_cli", workspaceRoot),
      now: () => {
        throw new Error("password=secret-value at /home/private/source.ts:9:4");
      },
    }),
  });
  try {
    const result = await client.callTool({
      name: "workit_task",
      arguments: taskStartRequest(),
    });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.structuredContent);
    expect(text).not.toContain("secret-value");
    expect(text).not.toContain("source.ts");
  } finally {
    await client.close();
    await server.close();
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("MCP gives an unattested caller the bounded task summary, and an attested one the full summary", async () => {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "workit-mcp-brief-"));
  let attested = true;
  const { client, server } = await connect("codex_cli", {
    current: async () => context("codex_cli", workspaceRoot, attested),
  });
  try {
    const started = await client.callTool({ name: "workit_task", arguments: taskStartRequest() });
    const taskId = (started.structuredContent as { data: { id: string } }).data.id;
    const progressed = await client.callTool({
      name: "workit_task",
      arguments: {
        schemaVersion: 1,
        action: "progress",
        taskId,
        progress: {
          summary: "s".repeat(3000),
          nextAction: null,
          blockers: Array.from({ length: 20 }, () => ({
            reason: "r".repeat(900),
            dependentAction: "d".repeat(500),
            refs: [],
          })),
        },
      },
    });
    expect(progressed.isError).not.toBe(true);

    const inspect = (view?: string) =>
      client.callTool({
        name: "workit_task",
        arguments: { schemaVersion: 1, action: "inspect", taskId, ...(view ? { view } : {}) },
      });
    const full = await inspect("summary");
    expect(JSON.stringify(full.structuredContent).length).toBeGreaterThan(8000);

    attested = false;
    for (const view of [undefined, "summary"]) {
      const result = await inspect(view);
      const text = (result.content as { text: string }[])[0].text;
      expect(Buffer.byteLength(text)).toBeLessThan(4096);
      expect(JSON.parse(text)).toMatchObject({ ok: true, data: { id: taskId, truncated: true } });
    }
  } finally {
    await client.close();
    await server.close();
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("MCP validates the executable host allowlist", () => {
  expect(() =>
    createMcpServer("workit_cli" as never, { current: async () => context("codex_cli") }),
  ).toThrow(/host/i);
});

test("MCP: a second identical failing call ends with the Same call failed twice line", async () => {
  const { client, server } = await connect("codex_cli", {
    current: async () => context("codex_cli", root, true),
  });
  try {
    const bad = { name: "workit_finding", arguments: { schemaVersion: 1, action: "record" } };
    const first = (await client.callTool(bad)).structuredContent as { error: string };
    expect(first.error).not.toContain("Same call failed twice:");
    const second = (await client.callTool(bad)).structuredContent as { error: string };
    expect(second.error).toContain("\nSame call failed twice: workit_finding {");
  } finally {
    await client.close();
    await server.close();
  }
});
