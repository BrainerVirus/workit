// Which GitHub Actions workflows run for a PR or a branch push (#1003), read
// from the workflow's `on:` key. A reader for the YAML GitHub accepts there,
// not a general YAML parser: plain and quoted scalars, flow and block
// sequences, block and flow mappings, quoted keys, comments. Anything else
// (anchors, aliases, tags, block scalars) is unreadable, and an unreadable
// workflow counts as running (fail closed).

type Yaml = string | null | Yaml[] | { [key: string]: Yaml };

class Unreadable extends Error {}

type Line = { indent: number; text: string };

/** A quote opens a scalar only at a token start. */
const OPENS_QUOTE = /[\s[{,:-]/u;

/** Index of the quote closing the one at `start`, or -1. */
function closingQuote(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i += 1) {
    if (quote === '"' && text[i] === "\\") i += 1;
    else if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") i += 1;
      else return i;
    }
  }
  return -1;
}

/** The line without its comment: a `#` at the start or after a blank, outside quotes. */
function stripComment(line: string): string {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if ((ch === '"' || ch === "'") && (i === 0 || OPENS_QUOTE.test(line[i - 1] ?? ""))) {
      const end = closingQuote(line, i);
      if (end < 0) return line;
      i = end;
    } else if (ch === "#" && (i === 0 || /\s/u.test(line[i - 1] ?? ""))) return line.slice(0, i);
  }
  return line;
}

function unquote(text: string): string {
  const body = text.slice(1, -1);
  if (text.startsWith("'")) return body.replaceAll("''", "'");
  return body.replace(/\\(.)/gu, (_, ch: string) =>
    ch === "n" ? "\n" : ch === "t" ? "\t" : ch === "0" ? "\0" : ch,
  );
}

/** A scalar on its own: quoted, or plain (`~`, `null` and empty read as null). */
function scalar(raw: string): Yaml {
  const text = raw.trim();
  if (text.startsWith('"') || text.startsWith("'")) {
    if (closingQuote(text, 0) !== text.length - 1) throw new Unreadable(text);
    return unquote(text);
  }
  if (/^[&*!|>%@`]/u.test(text)) throw new Unreadable(text);
  return text === "" || text === "~" || /^(null|Null|NULL)$/u.test(text) ? null : text;
}

const isSeqItem = (text: string): boolean => text === "-" || text.startsWith("- ");

/** `key: rest` for a block mapping entry, or null when `text` is not one. */
function keyValue(text: string): [string, string] | null {
  if (text.startsWith('"') || text.startsWith("'")) {
    const end = closingQuote(text, 0);
    if (end < 0) return null;
    const after = text.slice(end + 1).trimStart();
    if (!after.startsWith(":") || (after.length > 1 && !/^:\s/u.test(after))) return null;
    return [unquote(text.slice(0, end + 1)), after.slice(1).trim()];
  }
  if (/^([[\]{},#&*!|>%@`?]|- |-$)/u.test(text)) return null;
  for (let i = 0; i < text.length; i += 1)
    if (text[i] === ":" && (i + 1 === text.length || /\s/u.test(text[i + 1] ?? "")))
      return [text.slice(0, i).trim(), text.slice(i + 1).trim()];
  return null;
}

/** A flow collection (`[…]`, `{…}`) or scalar, consumed whole. */
function parseFlow(text: string): Yaml {
  let pos = 0;
  const blank = (): void => {
    while (pos < text.length && /\s/u.test(text[pos] ?? "")) pos += 1;
  };
  const plain = (): string => {
    const start = pos;
    while (pos < text.length) {
      const ch = text[pos] ?? "";
      if (",[]{}".includes(ch)) break;
      if (ch === ":" && (pos + 1 === text.length || /[\s,[\]{}]/u.test(text[pos + 1] ?? ""))) break;
      pos += 1;
    }
    return text.slice(start, pos).trim();
  };
  const atom = (): Yaml => {
    blank();
    const ch = text[pos];
    if (ch === "[" || ch === "{") return collection();
    if (ch === '"' || ch === "'") {
      const end = closingQuote(text, pos);
      if (end < 0) throw new Unreadable(text);
      const value = unquote(text.slice(pos, end + 1));
      pos = end + 1;
      return value;
    }
    return scalar(plain());
  };
  const collection = (): Yaml => {
    const open = text[pos];
    const close = open === "[" ? "]" : "}";
    pos += 1;
    const list: Yaml[] = [];
    const map: { [key: string]: Yaml } = {};
    for (;;) {
      blank();
      if (text[pos] === close) {
        pos += 1;
        return open === "[" ? list : map;
      }
      const item = atom();
      blank();
      let value: Yaml = null;
      let pair = false;
      if (text[pos] === ":") {
        pos += 1;
        pair = true;
        blank();
        value = text[pos] === "," || text[pos] === close ? null : atom();
        blank();
      }
      if (open === "[") list.push(pair ? { [String(item)]: value } : item);
      else if (typeof item === "string") map[item] = value;
      else throw new Unreadable(text);
      if (text[pos] === ",") pos += 1;
      else if (text[pos] !== close) throw new Unreadable(text);
    }
  };
  const value = atom();
  blank();
  if (pos !== text.length) throw new Unreadable(text);
  return value;
}

/** Bracket depth of `text` outside quotes (a flow collection spanning lines). */
function flowDepth(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = closingQuote(text, i);
      if (end < 0) return depth;
      i = end;
    } else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
  }
  return depth;
}

/** The inline value `rest` at line `at`, continuing an open flow onto the next lines. */
function inline(lines: Line[], at: number, rest: string): [Yaml, number] {
  let text = rest;
  let next = at + 1;
  if (text.startsWith("[") || text.startsWith("{"))
    while (flowDepth(text) > 0 && next < lines.length) {
      text += ` ${lines[next]?.text}`;
      next += 1;
    }
  return [parseFlow(text), next];
}

function parseBlock(lines: Line[], at: number): [Yaml, number] {
  const line = lines[at];
  if (!line) return [null, at];
  if (isSeqItem(line.text)) return parseSeq(lines, at, line.indent);
  if (keyValue(line.text)) return parseMap(lines, at, line.indent);
  return inline(lines, at, line.text);
}

function parseSeq(lines: Line[], start: number, indent: number): [Yaml, number] {
  const items: Yaml[] = [];
  let at = start;
  for (let line = lines[at]; line && line.indent === indent && isSeqItem(line.text);) {
    const rest = line.text.slice(1).trimStart();
    let item: Yaml;
    if (rest === "") {
      const child = lines[at + 1];
      [item, at] = child && child.indent > indent ? parseBlock(lines, at + 1) : [null, at + 1];
    } else if (keyValue(rest) || isSeqItem(rest)) {
      // `- key: value`: a nested block whose column is where `rest` starts.
      lines[at] = { indent: indent + line.text.length - rest.length, text: rest };
      [item, at] = parseBlock(lines, at);
    } else [item, at] = inline(lines, at, rest);
    items.push(item);
    line = lines[at];
  }
  if ((lines[at]?.indent ?? -1) > indent) throw new Unreadable(lines[at]?.text);
  return [items, at];
}

function parseMap(lines: Line[], start: number, indent: number): [Yaml, number] {
  const map: { [key: string]: Yaml } = {};
  let at = start;
  for (let line = lines[at]; line && line.indent === indent; line = lines[at]) {
    const entry = keyValue(line.text);
    if (!entry) break;
    const [key, rest] = entry;
    let value: Yaml;
    if (rest === "") {
      const child = lines[at + 1];
      const nested =
        child && (child.indent > indent || (child.indent === indent && isSeqItem(child.text)));
      [value, at] = nested ? parseBlock(lines, at + 1) : [null, at + 1];
    } else [value, at] = inline(lines, at, rest);
    map[key] = value;
  }
  if ((lines[at]?.indent ?? -1) > indent) throw new Unreadable(lines[at]?.text);
  return [map, at];
}

/** The workflow's `on:` value, or undefined when it cannot be read. */
function onValue(text: string): Yaml | undefined {
  const lines: Line[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    const stripped = stripComment(raw).trimEnd();
    const body = stripped.trimStart();
    if (!body || body === "---" || body === "..." || body.startsWith("%")) continue;
    const lead = stripped.slice(0, stripped.length - body.length);
    if (lead.includes("\t")) return undefined;
    lines.push({ indent: lead.length, text: body });
  }
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at];
    if (line?.indent !== 0) continue;
    const entry = keyValue(line.text);
    if (entry?.[0] !== "on") continue;
    // Only the `on:` block: a top-level line after it ends the block, unless
    // it closes a flow collection still open.
    let end = at + 1;
    let depth = flowDepth(entry[1]);
    for (let next = lines[end]; next; next = lines[end]) {
      if (depth <= 0 && next.indent === 0 && !isSeqItem(next.text)) break;
      depth += flowDepth(next.text);
      end += 1;
    }
    const block = lines.slice(at, end);
    try {
      const [doc] = parseMap(block, 0, 0);
      return doc !== null && typeof doc === "object" && !Array.isArray(doc) ? doc.on : undefined;
    } catch (error) {
      if (error instanceof Unreadable) return undefined;
      throw error;
    }
  }
  return undefined;
}

/** Event name → its filters (null: none), or null when `on:` cannot be read. */
export function workflowEvents(text: string): Map<string, Yaml> | null {
  const on = onValue(text);
  if (typeof on === "string") return new Map([[on, null]]);
  if (Array.isArray(on))
    return on.every((event) => typeof event === "string")
      ? new Map(on.map((event) => [event, null]))
      : null;
  if (on && typeof on === "object") return new Map(Object.entries(on));
  return null;
}

/** GitHub filter glob: `**` any run, `*` no `/`, `?`/`+` on the char before, `[…]`, `\` escape. */
function globRegex(pattern: string): RegExp | null {
  let out = "";
  let atom = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? "";
    if (ch === "\\" && i + 1 < pattern.length) {
      out += (pattern[i + 1] ?? "").replace(/[.*+?^${}()|[\]\\/-]/gu, "\\$&");
      i += 1;
      atom = true;
    } else if (ch === "*") {
      const any = pattern[i + 1] === "*";
      out += any ? ".*" : "[^/]*";
      if (any) i += 1;
      atom = false;
    } else if ((ch === "?" || ch === "+") && atom) {
      out += ch;
      atom = false;
    } else if (ch === "[" && pattern.indexOf("]", i + 2) > i) {
      const end = pattern.indexOf("]", i + 2);
      out += `[${pattern.slice(i + 1, end).replace(/[\\^[]/gu, "\\$&")}]`;
      i = end;
      atom = true;
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\/-]/gu, "\\$&");
      atom = true;
    }
  }
  try {
    return new RegExp(`^${out}$`, "u");
  } catch {
    return null;
  }
}

/** The last pattern matching `value` decides (`!` excludes); none matching excludes. */
function listed(patterns: string[], value: string): boolean {
  let hit = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    const regex = globRegex(negated ? pattern.slice(1) : pattern);
    // An unreadable pattern matches (the workflow counts as running).
    if (regex === null || regex.test(value)) hit = !negated;
  }
  return hit;
}

/** A filter's patterns; undefined when absent, null when not a string list. */
function strings(value: Yaml | undefined): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  return null;
}

/** The PR activity types that run a workflow for a new head. */
const HEAD_TYPES = new Set(["opened", "synchronize", "reopened"]);

type RunAnswer = { runs: true } | { runs: false; why: string };
const RUNS: RunAnswer = { runs: true };

/** Whether one event's filters admit `ref` (a branch) and the changed files. */
function eventRuns(
  config: Yaml,
  event: "pull_request" | "push",
  ref: string,
  changed: string[] | null,
): RunAnswer {
  if (config === null) return RUNS;
  if (typeof config !== "object" || Array.isArray(config)) return RUNS;
  if (event === "pull_request" && config.types !== undefined) {
    const types = strings(config.types);
    if (types && !types.some((type) => HEAD_TYPES.has(type)))
      return { runs: false, why: "types filter" };
  }
  const branches = strings(config.branches);
  const ignored = strings(config["branches-ignore"]);
  if (
    event === "push" &&
    branches === undefined &&
    ignored === undefined &&
    (config.tags !== undefined || config["tags-ignore"] !== undefined)
  )
    return { runs: false, why: "tag pushes only" };
  if (branches !== undefined && ignored !== undefined) return RUNS;
  if (branches === null || ignored === null) return RUNS;
  if (branches && !listed(branches, ref)) return { runs: false, why: "branches filter" };
  if (ignored && listed(ignored, ref)) return { runs: false, why: "branches filter" };
  const paths = strings(config.paths);
  const pathsIgnore = strings(config["paths-ignore"]);
  if (changed === null || (paths !== undefined && pathsIgnore !== undefined)) return RUNS;
  if (paths === null || pathsIgnore === null) return RUNS;
  if (paths && !changed.some((file) => listed(paths, file)))
    return { runs: false, why: "paths filter" };
  if (pathsIgnore && changed.every((file) => listed(pathsIgnore, file)))
    return { runs: false, why: "paths filter" };
  return RUNS;
}

/**
 * What a workflow would run on: a PR into `base` from `head` (its
 * pull_request and pull_request_target triggers, and push to the head
 * branch), or a push to `branch`. `changed` null means the changed files are
 * unknown, so a paths filter admits.
 */
export type RunTarget =
  | { event: "pull_request"; base: string; head: string; changed: string[] | null }
  | { event: "push"; branch: string; changed: string[] | null };

/** Whether the workflow in `text` runs for `target`, and why not. Unreadable runs. */
export function workflowRuns(text: string, target: RunTarget): RunAnswer {
  const events = workflowEvents(text);
  if (events === null) return RUNS;
  const checks: Array<[Yaml, "pull_request" | "push", string]> = [];
  if (target.event === "pull_request") {
    for (const event of ["pull_request", "pull_request_target"])
      if (events.has(event)) checks.push([events.get(event) ?? null, "pull_request", target.base]);
  }
  const branch = target.event === "push" ? target.branch : target.head;
  if (events.has("push")) checks.push([events.get("push") ?? null, "push", branch]);
  if (checks.length === 0)
    return {
      runs: false,
      why: target.event === "push" ? "no push trigger" : "no pull_request or push trigger",
    };
  const whys: string[] = [];
  for (const [config, event, ref] of checks) {
    const answer = eventRuns(config, event, ref, target.changed);
    if (answer.runs) return RUNS;
    if (!whys.includes(answer.why)) whys.push(answer.why);
  }
  return { runs: false, why: whys.join(", ") };
}
