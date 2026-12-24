// The guard of the OpenCode leg (docs/agents/eval.md): a small OpenCode plugin,
// loaded after every other, sees each model request before it leaves. One with
// an id the run may not call is answered on this machine and never sent. It
// also writes what it saw to a file of the world, so the runner can prove which
// contract the model got and stop on a refused id.
//
// OpenCode calls models beside the agent's own: a title for each session, a
// summary when it compacts. Left alone it takes a small paid model of the same
// provider for the title, so the config pins every built-in agent too
// (opencode.ts); the guard does not depend on that.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runErrorOf } from "./grade";
import type { World } from "./scaffold";

/** What the plugin writes, one JSON line each. `model` is `<provider>/<id>`. */
type ContextLine = { type: "context"; session: string; text: string[] };
type RequestLine = {
  type: "request";
  kind: string;
  model: string;
  refused: boolean;
  /** Why a model on the list may still not run: the catalog asks a price for it, or names none. */
  priced?: string;
};

const plugin = (allowed: string[], file: string, free: boolean): string => `// workit-eval guard
import { appendFileSync } from "node:fs";
import zlib from "node:zlib";
const ALLOWED = ${JSON.stringify(allowed)};
const FREE = ${free};
const write = (line) => appendFileSync(${JSON.stringify(file)}, JSON.stringify(line) + "\\n");
const unpack = {
  "": (bytes) => bytes,
  gzip: zlib.gunzipSync,
  deflate: zlib.inflateSync,
  br: zlib.brotliDecompressSync,
  zstd: zlib.zstdDecompressSync,
};
// The id in the body is the one that is billed; one that cannot be read is refused.
const wireOf = async (request) => {
  try {
    const bytes = Buffer.from(await request.clone().arrayBuffer());
    return JSON.parse(unpack[request.headers.get("content-encoding") ?? ""](bytes)).model;
  } catch {
    return null;
  }
};
// A name that says free proves nothing: the catalog's own price must be zero.
const pricedOf = async (ctx, { providerID, id }) => {
  if (!FREE) return undefined;
  try {
    const { data } = await ctx.model.list();
    const { cost } = data.find((each) => each.providerID === providerID && each.id === id);
    const prices = JSON.stringify(cost).match(/[\\d.]+(?:e[+-]?\\d+)?/g) ?? [];
    if (prices.length === 0) return "the catalog names no price for it";
    return prices.some((price) => Number(price) > 0) ? "its catalog price is above zero" : undefined;
  } catch {
    return "its catalog price cannot be read";
  }
};
const idOf = (event) => event.model.providerID + "/" + event.model.id;
export default {
  id: "workit-eval-guard",
  setup: async (ctx) => {
    await ctx.session.hook("context", (event) => {
      const text = event.system.map((part) => part.text);
      text.push(event.options?.claudeCodeInstructions);
      write({ type: "context", session: event.sessionID, text });
    });
    await ctx.session.hook("http.request", async (event) => {
      const model = idOf(event);
      const wire = await wireOf(event.request);
      // A gateway may put the maker before the id: \`maker/name:free\`.
      const same = wire === event.model.id || String(wire).endsWith("/" + event.model.id);
      const priced = await pricedOf(ctx, event.model);
      const refused = !ALLOWED.includes(model) || !same || priced !== undefined;
      if (refused)
        event.response = Response.json(
          { error: { type: "workit_eval_guard", message: "refused by the bench: " + model } },
          { status: 403 },
        );
      write({ type: "request", kind: event.kind, model: same ? model : model + " as " + wire, refused, priced });
    });
    // A socket has no answer to give: it is pointed at a closed local port.
    await ctx.session.hook("experimental.ws.handshake", async (event) => {
      const priced = await pricedOf(ctx, event.model);
      const refused = !ALLOWED.includes(idOf(event)) || priced !== undefined;
      if (refused) event.url = "ws://127.0.0.1:9/";
      write({ type: "request", kind: event.kind, model: idOf(event), refused, priced });
    });
  },
};
`;

/** Write the guard into the world, outside its repo: it lets through only `allowed`, and of those only what costs nothing when `free`. */
export const writeGuard = (
  world: World,
  allowed: string[],
  free: boolean,
): { plugin: string; file: string } => {
  const dir = path.join(world.dir, "guard");
  const file = path.join(world.dir, "requests.jsonl");
  mkdirSync(dir);
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "guard", version: "1.0.0", type: "module", main: "index.js" }),
  );
  writeFileSync(path.join(dir, "index.js"), plugin(allowed, file, free));
  return { plugin: dir, file };
};

/** What the guard saw; `cut` counts the lines that are not whole (the host was killed while it wrote). */
export type Seen = { contexts: ContextLine[]; requests: RequestLine[]; cut: number };

export const seenBy = (file: string): Seen => {
  const seen: Seen = { contexts: [], requests: [], cut: 0 };
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  for (const line of text.split("\n").filter(Boolean))
    try {
      const each = JSON.parse(line) as ContextLine | RequestLine;
      if (each.type === "context") seen.contexts.push(each);
      else seen.requests.push(each);
    } catch {
      seen.cut += 1;
    }
  return seen;
};

/** What the world's OpenCode database says its sessions cost, titles and subagents included. */
const databaseCost = (home: string): number => {
  const file = path.join(home, ".local", "share", "opencode", "opencode.db");
  if (!existsSync(file)) return 0;
  const db = new Database(file);
  try {
    const table = db.query("SELECT 1 FROM sqlite_master WHERE name = 'session_v2'").get();
    if (!table) return 0;
    const row = db
      .query<{ cost: number | null }, []>("SELECT sum(cost) AS cost FROM session_v2")
      .get();
    return row?.cost ?? 0;
  } finally {
    db.close();
  }
};

/**
 * How many model answers of the run the guard never saw a request for. An
 * answer is a finished step, of any session; a line cut in half was a request.
 * A run that ended on an error with no answer may have sent none.
 */
const unseenBy = (seen: Seen, transcript: string): number => {
  const answers = transcript.match(/"type":"step-finish"/gu)?.length ?? 0;
  const sent = seen.requests.filter((each) => each.kind === "primary").length + seen.cut;
  const silent = sent === 0 && runErrorOf(transcript) === null;
  return Math.max(answers - sent, silent ? 1 : 0);
};

/** Every cost the host's events report, of any session. */
const reportedCost = (transcript: string): number =>
  [...transcript.matchAll(/"type":"step-finish"[^\n]*?"cost":([\d.eE+-]+)/gu)].reduce(
    (sum, match) => sum + Number(match[1]),
    0,
  );

/**
 * Why the bench must stop: a refused id, or (`free`) a run that cost something
 * or that the guard did not see whole. Null when neither.
 */
export const paidReason = (
  seen: Seen,
  transcript: string,
  home: string,
  free: boolean,
): string | null => {
  const refused = seen.requests.filter((each) => each.refused);
  if (refused.length > 0) {
    const names = new Set(
      refused.map(
        (each) => `${each.model} (${[each.kind, each.priced].filter(Boolean).join(": ")})`,
      ),
    );
    return `OpenCode asked for a model this run may not call; it was refused before it left: ${[...names].join(", ")}`;
  }
  if (!free) return null;
  const unseen = unseenBy(seen, transcript);
  if (unseen > 0)
    return `at least ${unseen} model request(s) of the run did not go through the guard: what they called, and what it cost, is not known`;
  try {
    const cost = Math.max(reportedCost(transcript), databaseCost(home));
    return cost > 0 ? `a run on a free model reported a cost of $${cost}` : null;
  } catch (error) {
    return `what the run cost cannot be read: ${(error as Error).message}`;
  }
};
