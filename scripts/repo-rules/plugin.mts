// Workit's repo rules: recurring mistakes from past PRs, as an oxlint JS
// plugin. Each rule names the fix in its message. `check.mts` runs them against
// a ratchet baseline; see CODING_STANDARDS.md "Enforced by checks".
import path from "node:path";
import { runsOn } from "../system-tests.ts";
import { type Node, type Visitor, child, children, name } from "./ast.mts";
import { onlyOn, systemsOfTests } from "./test-systems.mts";

type Context = {
  cwd: string;
  filename: string;
  report: (problem: { node: Node; message: string }) => void;
};

type RepoRule = {
  /** The past mistake the rule was written from. */
  cited: string;
  fix: string;
  /** Repo-relative POSIX path prefixes the rule covers; every file when absent. */
  only?: readonly string[];
  /** Paths the rule skips inside `only`. */
  skip?: RegExp;
  /** `file` is the repo-relative POSIX path being linted. */
  visit: (report: (node: Node, what: string) => void, file: string) => Visitor;
};

const PACKAGES = ["packages/"];
const BUILD_SCRIPTS = /^packages\/[^/]+\/scripts\//u;
const TESTS = ["test/"];

/** `callee` as `a.b` or `b`, the last two segments of a member chain. */
const calleeName = (call: Node): string | null => {
  const callee = child(call, "callee");
  if (callee === null) return null;
  if (callee.type === "Identifier") return String(callee.name);
  if (callee.type !== "MemberExpression" || callee.computed === true) return null;
  const property = name(child(callee, "property"));
  const object = child(callee, "object");
  const owner = object?.type === "Identifier" ? String(object.name) : null;
  if (property === null) return null;
  return owner === null ? property : `${owner}.${property}`;
};

const lastSegment = (dotted: string): string => dotted.slice(dotted.lastIndexOf(".") + 1);

const isProcessEnv = (node: Node | null): boolean =>
  node?.type === "MemberExpression" &&
  name(child(node, "object")) === "process" &&
  name(child(node, "property")) === "env";

const propertyKey = (property: Node): string | null =>
  property.type === "Property" && property.computed !== true ? name(child(property, "key")) : null;

const hasKey = (object: Node, key: string): boolean =>
  children(object, "properties").some((property) => propertyKey(property) === key);

const hasSpread = (object: Node): boolean =>
  children(object, "properties").some((property) => property.type === "SpreadElement");

const SYNC_SPAWNS = new Set(["spawnSync", "execSync", "execFileSync"]);

/** The options argument of a child_process or Bun spawn call, or null when it has none. */
const spawnOptions = (call: Node, callee: string): Node | null => {
  const args = children(call, "arguments");
  if (callee === "Bun.spawnSync" || callee === "Bun.spawn") {
    if (args[0]?.type === "ObjectExpression") return args[0];
    return args[1] ?? null;
  }
  const verb = lastSegment(callee);
  if (verb === "execSync" || verb === "exec") return args[1] ?? null;
  if (args.length >= 3) return args[2] ?? null;
  return args[1]?.type === "ObjectExpression" ? args[1] : null;
};

const containsNow = (node: Node | null): boolean => {
  if (node === null) return false;
  if (node.type === "CallExpression") {
    const callee = calleeName(node);
    return callee === "performance.now" || callee === "Date.now";
  }
  if (node.type === "BinaryExpression")
    return containsNow(child(node, "left")) || containsNow(child(node, "right"));
  return false;
};

const isElapsed = (node: Node | null): boolean =>
  node?.type === "BinaryExpression" && node.operator === "-" && containsNow(node);

const isFlush = (statement: Node | undefined): boolean => {
  if (statement?.type !== "ExpressionStatement") return false;
  const expression = child(statement, "expression");
  const call = expression?.type === "AwaitExpression" ? child(expression, "argument") : null;
  const callee = call?.type === "CallExpression" ? calleeName(call) : null;
  return callee !== null && /^flush/iu.test(lastSegment(callee));
};

/** Reports each synchronous spawn whose literal options carry no `timeout`. */
const unboundedSyncSpawns = (report: (node: Node, what: string) => void): Visitor => ({
  CallExpression(call) {
    const callee = calleeName(call);
    if (callee === null) return;
    const sync = callee === "Bun.spawnSync" || SYNC_SPAWNS.has(lastSegment(callee));
    if (!sync) return;
    const options = spawnOptions(call, callee);
    if (options === null) {
      report(call, `${callee} without options has no timeout`);
      return;
    }
    if (options.type !== "ObjectExpression") return;
    if (hasKey(options, "timeout") || hasSpread(options)) return;
    report(call, `${callee} options have no timeout`);
  },
});

/**
 * The TEXT columns each Workit SQLite store may keep, by the file holding its
 * migrations. Everything else is a number, an integer enum or a hash, so a
 * store never copies a prompt, a title, a path or a secret. Every store keeps
 * `meta (key, value)`, the version row openSqliteStore writes.
 */
const TEXT_COLUMNS: Record<string, readonly string[]> = {
  "packages/workit-core/src/store/index-db/schema.ts": [
    "sessions.native_id",
    "sessions.cwd",
    "sessions.git_branch",
    "sessions.model",
    // Which workspace a session was in, also once the folder is gone (docs/specs/session-words.md).
    "places.path",
    "places.real",
    "places.top",
    "places.remote",
    "forgotten.place",
  ],
  // threads.db v2: a native session id, a YouTrack issue id and the work item id ytrack returned.
  "packages/workit-core/src/store/threads/store.ts": [
    "session_links.session",
    "session_links.issue",
    "time_entries.session",
    "time_entries.issue",
    "time_entries.remote_id",
  ],
  // CLI state (docs/specs/events-db.md#cli-state): the last failure's verb and
  // output, raw at 0600 as its file under <state>/last-failure/ held them.
  "packages/workit-core/src/store/events/store.ts": ["last_failures.verb", "last_failures.text"],
};
const META_COLUMNS = ["meta.key", "meta.value"];

/** SQLite's TEXT affinity: a declared type containing CHAR, CLOB or TEXT (ANY and no type: textKind). */
const TEXT_AFFINITY = /CHAR|CLOB|TEXT/iu;
const CONSTRAINT = /^(?:PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT)$/iu;
const unquote = (word: string): string => word.replace(/[`"[\]]/gu, "");

/** The comma-separated parts of a column list, outside parentheses and quotes. */
const topLevelParts = (body: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(body.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
};

/** A column-constraint word where a type would be: the column has no declared type. */
const COLUMN_CONSTRAINT =
  /^(?:NOT|NULL|DEFAULT|PRIMARY|UNIQUE|CHECK|REFERENCES|COLLATE|GENERATED|AS|CONSTRAINT)$/iu;

/**
 * How a declared type can hold text, or null when it cannot: TEXT affinity,
 * `ANY` (a STRICT table keeps text in it as text), no type at all (any value,
 * text included), or a type the rule cannot read (`?`, an interpolation).
 */
const textKind = (type: string): string | null => {
  if (type === "" || COLUMN_CONSTRAINT.test(type)) return "untyped";
  if (type.includes("?")) return "unread-type";
  if (/^ANY$/iu.test(type)) return "ANY";
  return TEXT_AFFINITY.test(type) ? "TEXT" : null;
};

/** `table.column` and how it holds text, for each column a SQL text creates or adds that can. */
const textColumns = (sql: string): { column: string; kind: string }[] => {
  const found: { column: string; kind: string }[] = [];
  for (const match of sql.matchAll(
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\w?]+)\s*\(/giu,
  )) {
    const table = unquote(match[1] ?? "");
    let depth = 1;
    let end = (match.index ?? 0) + match[0].length;
    const start = end;
    for (; end < sql.length && depth > 0; end += 1)
      if (sql[end] === "(") depth += 1;
      else if (sql[end] === ")") depth -= 1;
    for (const part of topLevelParts(sql.slice(start, end - 1))) {
      const [column = "", type = ""] = part.trim().split(/\s+/u);
      if (column === "" || CONSTRAINT.test(column)) continue;
      const kind = textKind(type);
      if (kind !== null) found.push({ column: `${table}.${unquote(column)}`, kind });
    }
  }
  for (const match of sql.matchAll(
    /ALTER\s+TABLE\s+([`"\w?]+)\s+ADD\s+(?:COLUMN\s+)?([`"\w?]+)(?:\s+([\w?]+))?/giu,
  )) {
    const kind = textKind(match[3] ?? "");
    if (kind !== null)
      found.push({ column: `${unquote(match[1] ?? "")}.${unquote(match[2] ?? "")}`, kind });
  }
  return found;
};

const cooked = (quasi: Node): string => {
  const value = quasi.value as { cooked?: string; raw?: string } | undefined;
  return value?.cooked ?? value?.raw ?? "";
};

/**
 * The text a string expression builds: literals, templates and `+` joins, a
 * same-file `const` read through its initializer; `?` for any other value.
 */
const stringText = (node: Node, consts: ReadonlyMap<string, Node>, depth = 0): string => {
  if (depth > 16) return "?";
  const next = (inner: Node | null): string =>
    inner === null ? "?" : stringText(inner, consts, depth + 1);
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" ? node.value : "?";
    case "TemplateLiteral": {
      const expressions = children(node, "expressions");
      return children(node, "quasis")
        .map(
          (quasi, index) =>
            cooked(quasi) + (index < expressions.length ? next(expressions[index]) : ""),
        )
        .join("");
    }
    case "BinaryExpression":
      return node.operator === "+" ? next(child(node, "left")) + next(child(node, "right")) : "?";
    case "Identifier": {
      const init = consts.get(String(node.name));
      return init === undefined ? "?" : next(init);
    }
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
      return next(child(node, "expression"));
    default:
      return "?";
  }
};

/** Whether a string piece is read as part of a larger one: a `+` operand or a template's interpolation. */
const isPiece = (node: Node): boolean => {
  const parent = child(node, "parent");
  return (
    (parent?.type === "BinaryExpression" && parent.operator === "+") ||
    parent?.type === "TemplateLiteral"
  );
};

/** What reads the ledger file rather than asking it a question (ledger-file.ts). */
const LEDGER_READERS: ReadonlySet<string> = new Set([
  "readLedger",
  "ledgerKeys",
  "readLedgerAt",
  "selectRows",
  "newestRows",
]);
/** Calls that read a file's bytes. */
const FILE_READS = /^(?:readFile(?:Sync)?|open(?:Sync)?|createReadStream)$/u;
/** The readers that need every row, and how many times each may read them. */
const WHOLE_LEDGER_READERS: Readonly<Record<string, number>> = {
  // `verify-integrity` reports on every row; it and `check` compare each with store.db's copy.
  "packages/workit-cli/src/verbs/ledger.ts": 2,
  // `gc --store`: any row may name a blob that must stay.
  "packages/workit-cli/src/verbs/gc.ts": 1,
};

export const RULES: Record<string, RepoRule> = {
  "spawn-timeout": {
    cited: "#644/#660: pr create hung past the host timeout on an unbounded spawnSync",
    fix: "pass `timeout` (and `killSignal`) in the options, as `bounded()` in core/pr-create.ts does; a synchronous child without one blocks the event loop until the host kills the call",
    only: ["packages/", "scripts/"],
    visit: unboundedSyncSpawns,
  },
  "test-spawn-timeout": {
    cited:
      "test-hang-guards: a test's synchronous child blocks bun's event loop, so the per-test timeout cannot end it; one `npm view` against a closed port spends 70 s in npm's fetch retries",
    fix: 'pass `timeout:` in the options, with `stdio: ["ignore", "pipe", "pipe"]` so the child cannot wait on the runner\'s stdin',
    only: TESTS,
    visit: unboundedSyncSpawns,
  },
  "spawn-env-path": {
    cited:
      "c8b30bd4: gh/glab spawned with { ...process.env, GH_TOKEN } failed with ENOENT on Windows",
    fix: 're-declare `PATH: process.env.PATH ?? ""` in the object; bun\'s Windows spawn ignores a PATH that arrives only through a spread',
    only: PACKAGES,
    skip: BUILD_SCRIPTS,
    visit: (report) => ({
      ObjectExpression(object) {
        const properties = children(object, "properties");
        const spreadsEnv = properties.some(
          (property) =>
            property.type === "SpreadElement" && isProcessEnv(child(property, "argument")),
        );
        const spreads = properties.filter((property) => property.type === "SpreadElement").length;
        if (!spreadsEnv || spreads > 1) return;
        if (!properties.some((property) => property.type === "Property")) return;
        if (hasKey(object, "PATH")) return;
        report(object, "a child env spreads process.env without its own PATH key");
      },
    }),
  },
  "no-wall-clock-assert": {
    cited:
      "#176/#497: revision-retry asserted `elapsed < 2_000` and failed on slow Windows runners",
    fix: "assert what bounds the work (attempt counts, an injected clock, the result), never runner wall time",
    only: TESTS,
    visit: (report) => {
      const elapsed = new Set<string>();
      return {
        VariableDeclarator(declarator) {
          const id = name(child(declarator, "id"));
          if (id !== null && isElapsed(child(declarator, "init"))) elapsed.add(id);
        },
        CallExpression(call) {
          const matcher = calleeName(call);
          if (matcher === null || !/^toBeLessThan(?:OrEqual)?$/u.test(lastSegment(matcher))) return;
          const member = child(call, "callee");
          const subject = member === null ? null : child(member, "object");
          if (subject?.type !== "CallExpression" || name(child(subject, "callee")) !== "expect")
            return;
          const actual = children(subject, "arguments")[0] ?? null;
          const measured =
            isElapsed(actual) ||
            (actual?.type === "Identifier" && elapsed.has(String(actual.name)));
          if (measured) report(call, "a test bounds runner wall time");
        },
      };
    },
  },
  "no-fixed-date-clock": {
    cited:
      "#785: lease-wake and resources-queue started a fake clock at a fixed 2026 date; lease staleness ages tickets against real Date.now(), so the tests broke days later",
    fix: "start an advancing fake clock at Date.now(), or pass the fixed time to the code under test explicitly (a const NOW handed to a `now` parameter)",
    only: TESTS,
    visit: (report) => ({
      VariableDeclaration(declaration) {
        if (declaration.kind !== "let") return;
        for (const declarator of children(declaration, "declarations")) {
          const init = child(declarator, "init");
          if (init?.type !== "CallExpression" || calleeName(init) !== "Date.parse") continue;
          const arg = children(init, "arguments")[0] ?? null;
          if (arg?.type === "Literal" && typeof arg.value === "string")
            report(declarator, "an advancing test clock starts at a fixed date");
        }
      },
    }),
  },
  "test-own-state": {
    cited:
      "#787: confine-shapes ran `fanout worktree create` from a cwd where bun skipped the bunfig preload, and left worktrees in the real ~/.local/state/workit",
    fix: 'add `import "@/test/shared/state-isolation";` first, so the file has its own WORKIT_STATE_DIR even without the preload',
    only: TESTS,
    skip: /^test\/shared\//u,
    visit: (report) => {
      let isolated = false;
      return {
        ImportDeclaration(declaration) {
          const source = child(declaration, "source")?.value;
          if (typeof source === "string" && source.endsWith("shared/state-isolation"))
            isolated = true;
        },
        ArrayExpression(array) {
          if (isolated) return;
          const words = children(array, "elements").map((element) =>
            element.type === "Literal" ? element.value : null,
          );
          const at = words.indexOf("worktree");
          if (at >= 0 && words[at + 1] === "create")
            report(array, "a test makes a Workit worktree without importing its own state dir");
        },
      };
    },
  },
  "test-on-its-system": {
    cited:
      "#1555: the macOS and Windows jobs run part of test/, so a test for one of them elsewhere never ran and the green job hid it, three times in a week",
    fix: "move it to test/workit-core/ or test/artifacts/, which the jobs of both systems run (scripts/system-tests.ts)",
    only: TESTS,
    visit: (report, file) =>
      file.endsWith(".test.ts") || file.endsWith(".test.tsx")
        ? systemsOfTests((node, systems) => {
            const missing = onlyOn(systems).filter((leg) => !runsOn(leg, file));
            if (missing.length > 0)
              report(
                node,
                `a test only for ${missing.join(" and ")} is in no ${missing.join(" or ")} job`,
              );
          })
        : {},
  },
  "sqlite-text-column": {
    cited:
      "#1047 step 0: index.db and workit.db hold numbers only; a title, prompt or path column would copy transcript text and secrets into a per-user store",
    fix: "store a number, an integer enum or a keyed hash instead; a TEXT column the store truly needs goes on TEXT_COLUMNS for its file in scripts/repo-rules/plugin.mts, reviewed as a privacy change",
    only: PACKAGES,
    visit: (report, file) => {
      const allowed = new Set([...META_COLUMNS, ...(TEXT_COLUMNS[file] ?? [])]);
      // Whole string expressions, read once every same-file `const` is known.
      const roots: Node[] = [];
      const consts = new Map<string, Node>();
      const collect = (node: Node): void => {
        if (!isPiece(node)) roots.push(node);
      };
      return {
        Literal: collect,
        TemplateLiteral: collect,
        BinaryExpression(node) {
          if (node.operator === "+") collect(node);
        },
        VariableDeclarator(declarator) {
          const id = child(declarator, "id");
          const init = child(declarator, "init");
          if (
            id?.type === "Identifier" &&
            init !== null &&
            child(declarator, "parent")?.kind === "const"
          )
            consts.set(String(id.name), init);
        },
        "Program:exit"() {
          const reported = new Set<string>();
          for (const node of roots) {
            const sql = stringText(node, consts);
            if (!/CREATE\s+TABLE|ADD\s+COLUMN|ALTER\s+TABLE/iu.test(sql)) continue;
            for (const { column, kind } of textColumns(sql)) {
              if (allowed.has(column) || reported.has(column)) continue;
              reported.add(column);
              report(
                node,
                `${kind} column ${column} is not on this file's allow-list (it can hold text)`,
              );
            }
          }
        },
      };
    },
  },
  "ledger-queries": {
    cited:
      "storage slice 1: about 58 callers each parsed the whole ledger (37 MB, 300 MB of memory) to find a few rows",
    fix: "ask a named query of packages/workit-core/src/ledger-queries.ts, or add one named by what you want to know",
    only: PACKAGES,
    skip: /^packages\/workit-core\/src\/ledger-(?:file|queries)\.ts$/u,
    visit: (report, file) => {
      let left = WHOLE_LEDGER_READERS[file] ?? 0;
      /** Variables that hold `ledgerPath(...)`. */
      const paths = new Set<string>();
      return {
        ImportSpecifier(specifier) {
          const imported = name(child(specifier, "imported")) ?? "";
          if (LEDGER_READERS.has(imported) && name(child(specifier, "local")) !== imported)
            report(specifier, `${imported} is imported under another name`);
        },
        VariableDeclarator(declarator) {
          const init = child(declarator, "init");
          const id = name(child(declarator, "id"));
          if (init && id && calleeName(init)?.split(".").at(-1) === "ledgerPath") paths.add(id);
        },
        CallExpression(call) {
          const called = calleeName(call)?.split(".").at(-1) ?? "";
          if (FILE_READS.test(called)) {
            const [first] = children(call, "arguments");
            const at =
              first?.type === "MemberExpression" ? child(first, "object") : (first ?? null);
            if (paths.has(name(at) ?? "")) report(call, `${called} on the ledger's path`);
          }
          if (!LEDGER_READERS.has(called)) return;
          if (/^(?:readLedger|ledgerKeys)$/u.test(called) && left-- > 0) return;
          report(call, `${called} reads the ledger file itself`);
        },
      };
    },
  },
  "exit-after-flush": {
    cited: "#535: `process.exit(await main(...))` cut off output piped to the host",
    fix: "`await flushStreams()` (packages/workit-cli/src/output.ts) right before process.exit, or set process.exitCode and return",
    only: PACKAGES,
    skip: BUILD_SCRIPTS,
    visit: (report) => ({
      CallExpression(call) {
        if (calleeName(call) !== "process.exit") return;
        const statement = child(call, "parent");
        const block = statement?.type === "ExpressionStatement" ? child(statement, "parent") : null;
        const siblings =
          block === null
            ? []
            : children(block, block.type === "SwitchCase" ? "consequent" : "body");
        const index = statement === null ? -1 : siblings.indexOf(statement);
        if (index > 0 && isFlush(siblings[index - 1])) return;
        report(call, "process.exit without draining stdout and stderr first");
      },
    }),
  },
};

const posix = (file: string): string => file.split(path.sep).join("/");

const covers = (rule: RepoRule, file: string): boolean =>
  (rule.only === undefined || rule.only.some((prefix) => file.startsWith(prefix))) &&
  !(rule.skip?.test(file) ?? false);

const plugin = {
  meta: { name: "workit" },
  rules: Object.fromEntries(
    Object.entries(RULES).map(([id, rule]) => [
      id,
      {
        meta: { type: "problem", docs: { description: rule.cited } },
        create(context: Context): Visitor {
          const file = posix(path.relative(context.cwd, context.filename));
          if (!covers(rule, file)) return {};
          return rule.visit(
            (node, what) =>
              context.report({ node, message: `${what}. Fix: ${rule.fix}. (${rule.cited})` }),
            file,
          );
        },
      },
    ]),
  ),
};

/** @public `bun lint` loads it from oxlintrc.json `jsPlugins`. */
export default plugin;
