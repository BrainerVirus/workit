// The server of the Claude Code plugin: only the card, and only in T3 Code (bin/card-mcp.mjs starts it there).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { cardsFor } from "./card";

export const serveCard = async (
  env: NodeJS.ProcessEnv = process.env,
  transport: Transport = new StdioServerTransport(),
): Promise<Server> => {
  const cards = cardsFor("claude_code", env);
  const server = new Server(
    { name: "workit", version: "1.0.0" },
    { capabilities: { tools: {}, resources: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: cards.tools(server.getClientCapabilities()),
  }));
  server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [cards.resource] }));
  server.setRequestHandler(ReadResourceRequestSchema, ({ params }) => {
    const page = cards.read(params.uri);
    if (!page) throw new Error("unknown Workit page");
    return page;
  });
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    if (!cards.has(params.name)) throw new Error("unknown Workit tool");
    return cards.call(
      params.name,
      params.arguments,
      env.CLAUDE_CODE_SESSION_ID ?? "",
      env.CLAUDE_PROJECT_DIR || process.cwd(),
    );
  });
  await server.connect(transport);
  return server;
};
