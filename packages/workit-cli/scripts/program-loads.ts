// Finds the module loads that `bun compile` cannot follow (docs/agents/compiled.md):
// a computed path in import(), require() or process.getBuiltinModule(), a path made of
// `import.meta.url`, and any require() made by createRequire. In the compiled program
// each of them throws, or finds nothing, unless the program holds the module under a
// name of its own (COMPILED_PARTS). Bun warns of some, not of all.
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "@babel/parser";

const packages = path.resolve(import.meta.dir, "../..");

export type Load = { file: string; line: number; text: string };

/** The loads that were looked at, by file, each with what the program does instead. */
export const KNOWN: Record<string, Record<string, string>> = {
  "workit-claude-code/bin/workit-hook.mjs": {
    "import(pathToFileURL(dist).href)": "COMPILED_PARTS: workit-hook.js",
  },
  "workit-claude-code/src/hook.ts": { "import(file)": "COMPILED_PARTS: catch-up.js" },
  "workit-core/src/hooks/ytrack-loader.ts": {
    "import(href)": "COMPILED_PARTS: ytrack-guard.js, or the call is refused",
    "createRequire(import.meta.url)": "COMPILED_PARTS: ytrack-guard.js, or the call is refused",
  },
  "workit-core/src/core/native-bin.ts": {
    "createRequire(anchor ?? ownFile(import.meta.url))": "finds a package's folder, loads nothing",
  },
  "workit-cli/src/admin/setup.ts": {
    'createRequire(path.join(packageRoot(), "package.json"))':
      "finds a package's folder, loads nothing",
  },
  "workit-cli/src/program.ts": {
    "createRequire(process.execPath)": "for `-e` scripts, which load built-in modules alone",
  },
  "workit-core/src/store/index-db/read-only.ts": {
    "(process.getBuiltinModule as (id: string) => unknown)(id)":
      "bun:sqlite or node:sqlite, both built in",
  },
  "workit-core/src/store/threads/sqlite.ts": {
    "(process.getBuiltinModule as (id: string) => unknown)(id)":
      "bun:sqlite or node:sqlite, both built in",
  },
};

type Node = { type: string; start: number; end: number; loc: { start: { line: number } } } & Record<
  string,
  unknown
>;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as Node).type === "string";

/** The callee without the casts and brackets around it. */
const bare = (node: Node): Node =>
  /^(?:TSAsExpression|TSNonNullExpression|ParenthesizedExpression)$/.test(node.type)
    ? bare(node.expression as Node)
    : node;

const isConstant = (node: Node | undefined): boolean =>
  node?.type === "StringLiteral" ||
  (node?.type === "TemplateLiteral" && (node.expressions as unknown[]).length === 0);

const loads = (call: Node): boolean => {
  const callee = bare(call.callee as Node);
  const [first] = call.arguments as Node[];
  if (callee.type === "Import") return !isConstant(first);
  if (callee.type === "Identifier")
    return callee.name === "createRequire" || (callee.name === "require" && !isConstant(first));
  return (
    callee.type === "MemberExpression" &&
    (callee.property as Node).name === "getBuiltinModule" &&
    !isConstant(first)
  );
};

/** Every load in one source file that the compiler cannot follow. */
export const computedLoads = (file: string, source: string): Load[] => {
  const found: Load[] = [];
  const visit = (node: Node): void => {
    if (/^(?:CallExpression|OptionalCallExpression|ImportExpression)$/.test(node.type)) {
      const call =
        node.type === "ImportExpression"
          ? ({ ...node, callee: { type: "Import" }, arguments: [node.source] } as unknown as Node)
          : node;
      if (loads(call))
        found.push({
          file,
          line: node.loc.start.line,
          text: source.slice(node.start, node.end).replace(/\s+/g, " "),
        });
    }
    for (const value of Object.values(node))
      for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) visit(child);
  };
  visit(
    parse(source, {
      sourceType: "module",
      plugins: ["typescript", ...(file.endsWith(".tsx") ? (["jsx"] as const) : [])],
    }).program as unknown as Node,
  );
  return found;
};

/** Workit's own loads among `files` that KNOWN does not explain. */
export const unknownLoads = (files: Iterable<string>): Load[] =>
  [...files].flatMap((file) => {
    const name = path.relative(packages, path.resolve(file)).split(path.sep).join("/");
    if (name.startsWith("..") || name.includes("node_modules/") || !/\.(?:tsx?|m?js)$/.test(name))
      return [];
    return computedLoads(name, readFileSync(file, "utf8")).filter(
      ({ text }) => !KNOWN[name]?.[text],
    );
  });

/** Every module that goes into the program, by a plain bundle of its entry (nothing is written). */
export const programModules = async (): Promise<string[]> => {
  const bundle = await Bun.build({
    entrypoints: [path.join(packages, "workit-cli/src/program.ts")],
    target: "bun",
    metafile: true,
    throw: true,
  });
  return Object.keys(bundle.metafile!.inputs).map((input) => path.resolve(input));
};
