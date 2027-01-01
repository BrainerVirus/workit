// The catch-up as a card in a thread of T3 Code (docs/specs/catch-up.md#the-card-in-t3-code): a tool
// whose page that app draws (MCP Apps). The tool returns only that the card is shown, since a model
// repeats whatever it gets back. The page asks for the newest state itself, by a tool that no model
// sees, and that is what counts as told. Its first content comes in the page, of which the app keeps a
// copy for each call: so a card still draws after the process of its thread ended.
import type { CallToolResult, ClientCapabilities, Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  cardFetched,
  cardToShow,
  keepSaid,
  type Said,
} from "@workit-dev/core/src/hooks/catch-up-thread-page";
import {
  CARD_TOOL,
  inThread,
  noteDraws,
  type ThreadCard,
} from "@workit-dev/core/src/hooks/catch-up-thread";
import { pageHtml } from "./page" with { type: "macro" };

const UI = "io.modelcontextprotocol/ui";
const MIME = "text/html;profile=mcp-app";
const URI = "ui://workit/catch-up";
const DATA_TOOL = "workit_card_data";
const HTML = pageHtml();
/** Where the page has its first content. */
const EMPTY = /(<script id="data" type="application\/json">)\s*null\s*(<\/script>)/u;

const CARD_TOOLS: Tool[] = [
  {
    name: CARD_TOOL,
    title: "Show the catch-up",
    description:
      "Draws the Workit catch-up card on the user's screen. Call it when a Workit line asks for it, or when the user wants to see their catch-up again.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "Show the catch-up", readOnlyHint: true, openWorldHint: false },
    _meta: { "anthropic/alwaysLoad": true, ui: { resourceUri: URI }, "ui/resourceUri": URI },
  },
  // Marked as one that only reads, or T3 Code would ask the person at each pause in their typing. All
  // that it writes is Workit's own record of this card: that they have it, and their own words on it.
  {
    name: DATA_TOOL,
    title: "Read the catch-up",
    description: "Only for the page of the card.",
    inputSchema: {
      type: "object",
      properties: { card: { type: "string" }, said: { type: "object" } },
    },
    annotations: { title: "Read the catch-up", readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } },
  },
];

const say = (text: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError } : {}),
});
/** What the page needs; no folder and no session. */
const forPage = (
  { id, card, items, words }: ThreadCard,
  { over = [], said = {} }: { over?: string[]; said?: Said } = {},
) => JSON.stringify({ id, card, items, over, words, said });

type CardHost = Parameters<typeof inThread>[0];
export type Cards = ReturnType<typeof cardsFor>;
/** The card of one server process. `session` and `root` are of the call: a server may serve several threads. */
export const cardsFor = (host: CardHost, env: NodeJS.ProcessEnv) => {
  /** The app reads the page right after the call. */
  let last: ThreadCard | null = null;
  return {
    /** The tools, in a thread whose app draws pages; none elsewhere. */
    tools: (client: ClientCapabilities | undefined): Tool[] => {
      if (!inThread(host, env) || client?.extensions?.[UI] === undefined) return [];
      noteDraws(host);
      return CARD_TOOLS;
    },
    has: (name: string): boolean => CARD_TOOLS.some((tool) => tool.name === name),
    call: (
      name: string,
      args: Record<string, unknown> | undefined,
      session: string,
      root: string | null,
    ): CallToolResult => {
      if (name === DATA_TOOL) {
        const id = String(args?.card ?? "");
        if (args?.said !== undefined)
          return say(JSON.stringify({ isKept: keepSaid(id, args.said) }));
        const { card, ...rest } = cardFetched(id);
        return say(card ? forPage(card, rest) : JSON.stringify(rest));
      }
      last = cardToShow(host, session, root);
      return last
        ? say("The card is on the user's screen. Nothing in it is for you to repeat.")
        : say("There is no catch-up to show in this folder.", true);
    },
    resource: { uri: URI, name: "Catch-up", mimeType: MIME },
    /** Null for another address. */
    read: (uri: string) => {
      if (uri !== URI) return null;
      // No text may end the element that it stands in.
      const data = last ? forPage(last).replaceAll("<", "\\u003c") : "null";
      const text = HTML.replace(EMPTY, (_all, open, close) => `${open}${data}${close}`);
      return { contents: [{ uri, mimeType: MIME, text, _meta: { ui: { prefersBorder: true } } }] };
    },
  };
};
