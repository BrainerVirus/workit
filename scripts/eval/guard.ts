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
import type { World } from "./scaffold";

/** What the plugin writes, one JSON line each. `model` is `<provider>/<id>`. */
type ContextLine = { type: "context"; session: string; text: string[] };
type RequestLine = { type: "request"; kind: string; model: string; refused: boolean };

const plugin = (allowed: string[], file: string): string => `// workit-eval guard
import { appendFileSync } from "node:fs";
import zlib from "node:zlib";
const ALLOWED = ${JSON.stringify(allowed)};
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
      const refused = !ALLOWED.includes(model) || !same;
      if (refused)
        event.response = Response.json(
          { error: { type: "workit_eval_guard", message: "refused by the bench: " + model } },
          { status: 403 },
        );
      write({ type: "request", kind: event.kind, model: same ? model : model + " as " + wire, refused });
    });
    // A socket has no answer to give: it is pointed at a closed local port.
    await ctx.session.hook("experimental.ws.handshake", (event) => {
      const refused = !ALLOWED.includes(idOf(event));
      if (refused) event.url = "ws://127.0.0.1:9/";
      write({ type: "request", kind: event.kind, model: idOf(event), refused });
    });
  },
};
`;

/** Write the guard into the world, outside its repo: it lets through only `allowed`. */
export const writeGuard = (world: World, allowed: string[]): { plugin: string; file: string } => {
  const dir = path.join(world.dir, "guard");
  const file = path.join(world.dir, "requests.jsonl");
  mkdirSync(dir);
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "guard", version: "1.0.0", type: "module", main: "index.js" }),
  );
  writeFileSync(path.join(dir, "index.js"), plugin(allowed, file));
  return { plugin: dir, file };
};

/** What the guard saw; `cut` when a line is not whole (the host was killed while it wrote). */
export type Seen = { contexts: ContextLine[]; requests: RequestLine[]; cut: boolean };

export const seenBy = (file: string): Seen => {
  const seen: Seen = { contexts: [], requests: [], cut: false };
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  for (const line of text.split("\n").filter(Boolean))
    try {
      const each = JSON.parse(line) as ContextLine | RequestLine;
      if (each.type === "context") seen.contexts.push(each);
      else seen.requests.push(each);
    } catch {
      seen.cut = true;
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

/** Every cost the host's events report, of any session. */
const reportedCost = (transcript: string): number =>
  [...transcript.matchAll(/"type":"step-finish"[^\n]*?"cost":([\d.eE+-]+)/gu)].reduce(
    (sum, match) => sum + Number(match[1]),
    0,
  );

/** Why the bench must stop: a refused id, or (`free`) a run that cost something. Null when neither. */
export const paidReason = (
  seen: Seen,
  transcript: string,
  home: string,
  free: boolean,
): string | null => {
  const refused = seen.requests.filter((each) => each.refused);
  if (refused.length > 0) {
    const names = new Set(refused.map((each) => `${each.model} (${each.kind})`));
    return `OpenCode asked for a model this run may not call; it was refused before it left: ${[...names].join(", ")}`;
  }
  if (!free) return null;
  try {
    const cost = Math.max(reportedCost(transcript), databaseCost(home));
    return cost > 0 ? `a run on a free model reported a cost of $${cost}` : null;
  } catch (error) {
    return `what the run cost cannot be read: ${(error as Error).message}`;
  }
};
