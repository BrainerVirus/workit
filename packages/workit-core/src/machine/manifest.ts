// `.workit/machines.json` manifest loader and source-to-model drift checker.
// Lenient on unknown keys (D17), strict on required fields so newer schemas
// never break older readers.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const MACHINES_MANIFEST_PATH = ".workit/machines.json";

export type MachineBugSpec = {
  name: string;
  set: Record<string, string>;
  breaks: string[];
  alone?: true;
};

export type MachinePartsSpec = {
  constant: string;
  values: string[];
};

export type MachineEntry = {
  id: string;
  file: string;
  sources: string[];
  invariants: string[];
  parts?: MachinePartsSpec;
  bugs?: MachineBugSpec[];
};

export type MachinesManifest = {
  version?: number;
  machines: MachineEntry[];
};

export type ManifestLoadResult =
  | { ok: true; manifest: MachinesManifest | null; path: string }
  | { ok: false; error: string; path: string };

const toPosix = (file: string): string => file.replaceAll("\\", "/").replace(/^\.\//u, "");
const lf = (text: string): string => text.replace(/\r\n?/gu, "\n");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);

function parseEntry(raw: unknown, index: number): MachineEntry | string {
  if (!isRecord(raw)) return `machines[${index}] must be an object`;
  const { id, file, sources, invariants, parts, bugs } = raw;
  if (typeof id !== "string" || !id.trim())
    return `machines[${index}].id must be a non-empty string`;
  if (typeof file !== "string" || !file.trim())
    return `machines[${index}].file must be a non-empty string`;
  if (!Array.isArray(sources) || !sources.every((item) => typeof item === "string" && item.trim()))
    return `machines[${index}].sources must be an array of non-empty paths`;
  if (
    !Array.isArray(invariants) ||
    !invariants.every((item) => typeof item === "string" && item.trim())
  )
    return `machines[${index}].invariants must be an array of invariant names`;
  let parsedParts: MachinePartsSpec | undefined;
  if (parts !== undefined) {
    if (!isRecord(parts) || typeof parts.constant !== "string" || !isStringArray(parts.values))
      return `machines[${index}].parts must have constant (string) and values (string[])`;
    parsedParts = { constant: parts.constant, values: parts.values };
  }
  let parsedBugs: MachineBugSpec[] | undefined;
  if (bugs !== undefined) {
    if (!Array.isArray(bugs)) return `machines[${index}].bugs must be an array`;
    parsedBugs = [];
    for (let bugIndex = 0; bugIndex < bugs.length; bugIndex += 1) {
      const bug = bugs[bugIndex];
      if (
        !isRecord(bug) ||
        typeof bug.name !== "string" ||
        !bug.name.trim() ||
        !isRecord(bug.set) ||
        !Object.values(bug.set).every((val) => typeof val === "string") ||
        !isStringArray(bug.breaks)
      )
        return `machines[${index}].bugs[${bugIndex}] must have name, set (Record<string,string>), and breaks (string[])`;
      parsedBugs.push({
        name: bug.name,
        set: bug.set as Record<string, string>,
        breaks: bug.breaks,
        ...(bug.alone === true ? { alone: true as const } : {}),
      });
    }
  }
  return {
    id: id.trim(),
    file: toPosix(file.trim()),
    sources: sources.map((item) => toPosix(item.trim())),
    invariants: [...invariants],
    ...(parsedParts ? { parts: parsedParts } : {}),
    ...(parsedBugs ? { bugs: parsedBugs } : {}),
  };
}

/** Loads `.workit/machines.json` from `repoRoot`; returns `manifest: null` when absent. */
export function loadMachinesManifest(repoRoot: string): ManifestLoadResult {
  const manifestPath = path.join(repoRoot, MACHINES_MANIFEST_PATH);
  if (!existsSync(manifestPath)) return { ok: true, manifest: null, path: manifestPath };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      error: `cannot parse ${MACHINES_MANIFEST_PATH}: ${(error as Error).message}`,
      path: manifestPath,
    };
  }
  if (!isRecord(raw) || !Array.isArray(raw.machines))
    return {
      ok: false,
      error: `${MACHINES_MANIFEST_PATH} must be an object with a "machines" array`,
      path: manifestPath,
    };
  const machines: MachineEntry[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.machines.length; index += 1) {
    const entry = parseEntry(raw.machines[index], index);
    if (typeof entry === "string")
      return { ok: false, error: `${MACHINES_MANIFEST_PATH}: ${entry}`, path: manifestPath };
    if (seen.has(entry.id))
      return {
        ok: false,
        error: `${MACHINES_MANIFEST_PATH}: duplicate machine id "${entry.id}"`,
        path: manifestPath,
      };
    seen.add(entry.id);
    machines.push(entry);
  }
  return {
    ok: true,
    manifest: {
      ...(typeof raw.version === "number" ? { version: raw.version } : {}),
      machines,
    },
    path: manifestPath,
  };
}

/** Manifest machines affected by `relFiles` (any source, model file, or the manifest itself). */
export function machinesForFiles(
  manifest: MachinesManifest,
  relFiles: readonly string[],
): MachineEntry[] {
  const changed = new Set(relFiles.map(toPosix));
  if (changed.size === 0) return [];
  if (changed.has(MACHINES_MANIFEST_PATH)) return [...manifest.machines];
  return manifest.machines.filter(
    (entry) =>
      changed.has(entry.file) || entry.sources.some((source) => changed.has(toPosix(source))),
  );
}

// ---------------------------------------------------------------------------
// Source-to-model binding drift verification (shared with test/models/models.test.ts)

export type ModelExport = { name: string; code: string[] };

const codeIn = (comment: string): string[] =>
  comment.includes("Code:") ? [...comment.matchAll(/`(\w+)`/gu)].map(([, name = ""]) => name) : [];

/** Each exported function of a model with the symbols its `Code:` comment names. */
export const exportsOfModel = (model: string): ModelExport[] =>
  [...lf(model).matchAll(/(?:\/\*\*((?:(?!\*\/).)*)\*\/\n)?export const (\w+)/gsu)].map(
    ([, comment = "", name = ""]) => ({ name, code: codeIn(comment) }),
  );

const declaresSymbol = (source: string, name: string): boolean =>
  new RegExp(`^\\s*(?:export )?(?:(?:async )?function ${name}\\b|const ${name} = )`, "mu").test(
    lf(source),
  );

/** Symbols named in a model's `Code:` comments that its sources no longer declare. */
export const missingModelSymbols = (model: string, combinedSource: string): string[] => {
  const normalizedSource = lf(combinedSource);
  return [...lf(model).matchAll(/\/\*\*((?:(?!\*\/).)*)\*\//gsu)]
    .flatMap(([, comment = ""]) => codeIn(comment))
    .filter((name) => !declaresSymbol(normalizedSource, name));
};

/** Each `await` in a top-level or factory function of `source`, as `"fn callee count"`. */
export const awaitsInSource = (source: string): string[] => {
  const counts = new Map<string, number>();
  let owner = "";
  for (const text of lf(source).split("\n")) {
    if (/^\s*(?:\/\/|\/?\*)/u.test(text)) continue;
    const declared =
      /^(?: {2})?(?:export )?(?:(?:async )?function|const) (\w+)(?: = (?:async )?(?:<\w+>)?\(|\()/u.exec(
        text,
      );
    owner = declared?.[1] ?? owner;
    for (const [, callee = "(…)"] of text.matchAll(/\bawait\b(?:\s+(\w+))?/gu)) {
      const key = `${owner} ${callee}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts].map(([key, count]) => `${key} ${count}`);
};

/** Each `await` entry declared in a model's head table. */
export const awaitsListedInModel = (model: string): string[] =>
  [...lf(model).matchAll(/^\/\/ \| (\w+) +\| (\w+ \d+) +\| \S/gmu)].map(
    ([, name = "", awaited = ""]) => `${name} ${awaited}`,
  );

export type MachineDriftResult = {
  status: "ok" | "drifted" | "missing";
  missingFiles: string[];
  missingSymbols: string[];
  unmappedExports: string[];
  missingAwaits: string[];
  extraAwaits: string[];
};

/**
 * Checks whether a registered model's `Code:` symbols and `await` head table
 * still match its declared source files.
 */
export function checkModelDrift(repoRoot: string, entry: MachineEntry): MachineDriftResult {
  const missingFiles: string[] = [];
  const modelPath = path.join(repoRoot, entry.file);
  if (!existsSync(modelPath)) missingFiles.push(entry.file);
  const sourceTexts: string[] = [];
  for (const rel of entry.sources) {
    const full = path.join(repoRoot, rel);
    if (!existsSync(full)) missingFiles.push(rel);
    else sourceTexts.push(readFileSync(full, "utf8"));
  }
  if (missingFiles.length > 0)
    return {
      status: "missing",
      missingFiles,
      missingSymbols: [],
      unmappedExports: [],
      missingAwaits: [],
      extraAwaits: [],
    };
  const modelText = readFileSync(modelPath, "utf8");
  const combinedSource = sourceTexts.join("\n");
  const exported = exportsOfModel(modelText);
  const missingSymbols = [...new Set(missingModelSymbols(modelText, combinedSource))];
  const invariantSet = new Set(entry.invariants);
  const unmappedExports =
    entry.invariants.length > 0
      ? exported
          .filter(({ code, name }) => code.length === 0 && !invariantSet.has(name))
          .map(({ name }) => name)
      : [];
  const listed = awaitsListedInModel(modelText);
  const namedFns = new Set([
    ...exported.flatMap(({ code }) => code),
    ...listed.map((row) => row.split(" ")[0]),
  ]);
  const actual = sourceTexts
    .flatMap((text) => awaitsInSource(text))
    .filter((row) => namedFns.has(row.split(" ")[0]));
  const listedSet = new Set(listed);
  const actualSet = new Set(actual);
  const missingAwaits = actual.filter((row) => !listedSet.has(row)).toSorted();
  const extraAwaits = listed.filter((row) => !actualSet.has(row)).toSorted();
  const drifted =
    missingSymbols.length > 0 ||
    unmappedExports.length > 0 ||
    missingAwaits.length > 0 ||
    extraAwaits.length > 0;
  return {
    status: drifted ? "drifted" : "ok",
    missingFiles: [],
    missingSymbols,
    unmappedExports,
    missingAwaits,
    extraAwaits,
  };
}
