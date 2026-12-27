// Runs `.tla.ts` model checks and source-to-model drift verification.
// Resolves `tla` dynamically from the target repo (or Workit's workspace) and
// runs each search in an isolated child process with a hard SIGKILL timeout so
// an unbounded model never hangs the CLI and `tla` is never bundled into dist/.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  checkModelDrift,
  loadMachinesManifest,
  machinesForFiles,
  type MachineBugSpec,
  type MachineDriftResult,
  type MachineEntry,
} from "./manifest";

export const DEFAULT_SEARCH_LIMIT_MS = 90_000;

export type MachineStep = { call: string; changed: string[] };
export type MachineViolation = { invariant: string; trace: MachineStep[] };

export type MachineExploreOutcome = {
  invariants: string[];
  states: number;
  violations: MachineViolation[];
};

export type MachinePartResult = {
  label: string;
  ok: boolean;
  states: number;
  invariants: string[];
  violations: MachineViolation[];
  error?: string;
};

export type MachineBugResult = {
  name: string;
  ok: boolean;
  states: number;
  missed: string[];
  found: string[];
  error?: string;
};

export type MachineCheckEntryResult = {
  id: string;
  file: string;
  status: "ok" | "failed" | "drifted" | "unavailable";
  drift: MachineDriftResult;
  parts: MachinePartResult[];
  bugs: MachineBugResult[];
  errors: string[];
  durationMs: number;
};

export type MachineCheckReport = {
  status: "ok" | "failed" | "unavailable";
  mode: "changed" | "all" | "targets";
  matched: number;
  skipped: string[];
  results: MachineCheckEntryResult[];
  errors: string[];
  durationMs: number;
};

const lf = (text: string): string => text.replace(/\r\n?/gu, "\n");

/** Whether `source` loads external modules (needs host FS instead of TLA-ts's virtual FS). */
const hasModuleImports = (source: string): boolean =>
  /(?:^|\n)\s*import\s+[\s\S]*?\bfrom\s+["'`]|(?:^|\n)\s*import\s+["'`]|\brequire\s*\(/u.test(
    source,
  );

/** Sets model constants in `source`; throws if a constant or literal value is not declared. */
export function withModelConstants(source: string, set: Record<string, string>): string {
  let out = lf(source);
  for (const [name, value] of Object.entries(set)) {
    const declared = new RegExp(`^(const ${name} = )"[^"]*"( as\\s[^;]+;)$`, "mu");
    if (!declared.exec(out)?.[2].includes(`"${value}"`))
      throw new Error(`the model has no constant ${name} that can be "${value}"`);
    out = out.replace(declared, `$1"${value}"$2`);
  }
  return out;
}

/** Resolves the `tla` package from `repoRoot` first, then from Workit's module path and cwd. */
function resolveTlaEntry(repoRoot: string): string | null {
  const candidates = [
    path.join(repoRoot, "package.json"),
    import.meta.url,
    path.join(process.cwd(), "package.json"),
  ];
  for (const base of candidates) {
    try {
      const req = createRequire(base);
      return req.resolve("tla");
    } catch {
      // try next
    }
  }
  return null;
}

/**
 * Self-contained worker script run in a child process (works on both Bun and
 * Node 24+ across macOS, Linux and Windows). Reads `{ tlaUrl, source, fileName,
 * virtual, only }` asynchronously from stdin and writes JSON `MachineExploreOutcome`
 * to stdout.
 */
const EXPLORE_WORKER_SCRIPT = `
(async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { tlaUrl, source, fileName, virtual, only } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const tla = await import(tlaUrl);
  const spec = await tla.compile({ source, fileName, ...(virtual ? { files: new Map() } : {}) });
  if (!Array.isArray(spec.notes)) throw new Error("this TLA-ts version does not report skipped items");
  if (spec.notes.length > 0) throw new Error("TLA-ts left something out:\\n" + spec.notes.join("\\n"));
  const config = tla.parseConfig(spec.config);
  const invariants = [...config.invariants];
  if (invariants.length === 0) throw new Error("the model has no invariant");
  const lost = (only ?? []).filter((inv) => !invariants.includes(inv));
  if (lost.length > 0) throw new Error("the model has no invariant " + lost.join(", "));
  config.invariants = [...(only ?? invariants)];
  const stepsOf = (trace) => {
    let before = {};
    return trace.map(({ label, state }) => {
      const now = Object.fromEntries(
        Object.entries(state).map(([name, value]) => [name, tla.formatValue(value)]),
      );
      const changed = Object.keys(now)
        .filter((name) => now[name] !== before[name])
        .map((name) => name + " = " + now[name]);
      before = now;
      return { call: label ? label.replace(/ line \\d.*$/su, "") : "start", changed };
    });
  };
  const violations = [];
  for (;;) {
    const printed = [];
    const result = await tla.check({
      ...spec,
      config,
      onPrint: (line) => void printed.push(line),
    });
    const states = result.distinctStates;
    if (result.status === "invariant-violation" && result.violation) {
      const { name, trace } = result.violation;
      violations.push({ invariant: name, trace: stepsOf(trace) });
      config.invariants = config.invariants.filter((inv) => inv !== name);
      if (config.invariants.length === 0) {
        process.stdout.write(JSON.stringify({ invariants, states, violations }));
        return;
      }
      continue;
    }
    if (result.status !== "success" || result.queuedStates > 0)
      throw new Error("the check stopped: " + result.status + "\\n" + printed.slice(-20).join("\\n"));
    if (states < 2) throw new Error("the check explored " + states + " states: no step ran");
    process.stdout.write(JSON.stringify({ invariants, states, violations }));
    return;
  }
})().catch((err) => {
  process.stderr.write(err && err.message ? String(err.message) : String(err));
  process.exitCode = 1;
});
`;

/**
 * Runs one TLA-ts search in a child process bounded by `limitMs` (SIGKILL on
 * timeout), so a non-terminating search can never hang the CLI.
 *
 * Self-contained models (no `import`/`require`) use TLA-ts's virtual POSIX FS
 * (`files: new Map()`), avoiding a Windows drive-root recursion bug in
 * `tla@0.0.24`'s host-FS package.json lookup when a model lives outside a
 * Node package (e.g. `C:\Users\...\Temp`).
 */
export function exploreModelWithin(
  tlaUrl: string,
  source: string,
  fileName: string,
  only?: readonly string[],
  limitMs: number = DEFAULT_SEARCH_LIMIT_MS,
  virtual: boolean = !hasModuleImports(source),
): Promise<MachineExploreOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", EXPLORE_WORKER_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, limitMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut || signal === "SIGKILL") {
        reject(new Error(`the search did not end within ${limitMs / 1000} s`));
        return;
      }
      if (code !== 0) {
        reject(new Error(stderr.trim() || `exit ${code ?? "unknown"}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as MachineExploreOutcome);
      } catch (err) {
        reject(new Error(`cannot parse TLA-ts result: ${(err as Error).message}`));
      }
    });
    child.stdin.end(JSON.stringify({ tlaUrl, source, fileName, virtual, only }));
  });
}

function driftErrors(drift: MachineDriftResult): string[] {
  const errors: string[] = [];
  if (drift.missingFiles.length) errors.push(`missing file(s): ${drift.missingFiles.join(", ")}`);
  if (drift.missingSymbols.length)
    errors.push(`Code: symbols no longer declared in sources: ${drift.missingSymbols.join(", ")}`);
  if (drift.unmappedExports.length)
    errors.push(
      `exports neither invariant nor mapped with Code:: ${drift.unmappedExports.join(", ")}`,
    );
  if (drift.missingAwaits.length)
    errors.push(`unmodeled await(s) in sources: ${drift.missingAwaits.join(", ")}`);
  if (drift.extraAwaits.length)
    errors.push(`stale await(s) in model table: ${drift.extraAwaits.join(", ")}`);
  return errors;
}

/** Runs drift verification and bounded TLA-ts exploration for a single manifest entry. */
export async function runMachineEntry(
  repoRoot: string,
  entry: MachineEntry,
  tlaUrl: string | null,
  limitMs: number = DEFAULT_SEARCH_LIMIT_MS,
): Promise<MachineCheckEntryResult> {
  const started = performance.now();
  const drift = checkModelDrift(repoRoot, entry);
  if (drift.status !== "ok") {
    return {
      id: entry.id,
      file: entry.file,
      status: "drifted",
      drift,
      parts: [],
      bugs: [],
      errors: driftErrors(drift),
      durationMs: Math.round(performance.now() - started),
    };
  }
  if (!tlaUrl) {
    return {
      id: entry.id,
      file: entry.file,
      status: "unavailable",
      drift,
      parts: [],
      bugs: [],
      errors: ["tla package is not installed; install `tla` to run model exploration"],
      durationMs: Math.round(performance.now() - started),
    };
  }
  const filePath = path.resolve(repoRoot, entry.file);
  const source = lf(readFileSync(filePath, "utf8"));
  const virtual = !hasModuleImports(source);
  const compileFileName = virtual
    ? `/${toPosix(entry.file).replace(/^\/+/u, "")}`
    : toPosix(filePath);
  const errors: string[] = [];
  const parts: MachinePartResult[] = [];
  const bugs: MachineBugResult[] = [];

  const partValues = entry.parts?.values ?? [undefined];
  for (const part of partValues) {
    const label =
      entry.parts && part !== undefined
        ? `${entry.id} (${entry.parts.constant}: ${part})`
        : entry.id;
    try {
      const set = entry.parts && part !== undefined ? { [entry.parts.constant]: part } : {};
      const outcome = await exploreModelWithin(
        tlaUrl,
        withModelConstants(source, set),
        compileFileName,
        undefined,
        limitMs,
        virtual,
      );
      const lost = entry.invariants.filter((inv) => !outcome.invariants.includes(inv));
      if (lost.length > 0) {
        const msg = `${label}: TLA-ts did not check ${lost.join(", ")}`;
        errors.push(msg);
        parts.push({
          label,
          ok: false,
          states: outcome.states,
          invariants: outcome.invariants,
          violations: outcome.violations,
          error: msg,
        });
      } else if (outcome.violations.length > 0) {
        for (const v of outcome.violations)
          errors.push(`${label}: invariant ${v.invariant} violated`);
        parts.push({
          label,
          ok: false,
          states: outcome.states,
          invariants: outcome.invariants,
          violations: outcome.violations,
        });
      } else {
        parts.push({
          label,
          ok: true,
          states: outcome.states,
          invariants: outcome.invariants,
          violations: [],
        });
      }
    } catch (error) {
      const msg = `${label}: ${(error as Error).message}`;
      errors.push(msg);
      parts.push({
        label,
        ok: false,
        states: 0,
        invariants: [],
        violations: [],
        error: msg,
      });
    }
  }

  for (const bug of entry.bugs ?? ([] as MachineBugSpec[])) {
    try {
      const outcome = await exploreModelWithin(
        tlaUrl,
        withModelConstants(source, bug.set),
        compileFileName,
        bug.breaks,
        limitMs,
        virtual,
      );
      const found = outcome.violations.map((v) => v.invariant);
      const missed = bug.breaks.filter((inv) => !found.includes(inv));
      if (missed.length > 0) {
        errors.push(
          `${entry.id}: planted bug "${bug.name}" did not fail ${missed.join(", ")} (${outcome.states} states)`,
        );
      }
      bugs.push({ name: bug.name, ok: missed.length === 0, states: outcome.states, missed, found });
    } catch (error) {
      const msg = `${entry.id}: planted bug "${bug.name}": ${(error as Error).message}`;
      errors.push(msg);
      bugs.push({
        name: bug.name,
        ok: false,
        states: 0,
        missed: [...bug.breaks],
        found: [],
        error: msg,
      });
    }
  }

  return {
    id: entry.id,
    file: entry.file,
    status: errors.length > 0 ? "failed" : "ok",
    drift,
    parts,
    bugs,
    errors,
    durationMs: Math.round(performance.now() - started),
  };
}

const toPosix = (file: string): string => file.replaceAll("\\", "/").replace(/^\.\//u, "");

/**
 * Checks `.workit/machines.json` models (or explicit `.tla.ts` files).
 * Under `changed: true`, returns immediately (0 ms) when no changed file
 * touches a registered model or its sources.
 */
export async function checkMachines(
  repoRoot: string,
  options: {
    targets?: readonly string[];
    all?: boolean;
    changed?: boolean;
    changedFiles?: readonly string[];
    limitMs?: number;
  } = {},
): Promise<MachineCheckReport> {
  const started = performance.now();
  const mode: MachineCheckReport["mode"] = options.changed
    ? "changed"
    : options.targets && options.targets.length > 0
      ? "targets"
      : "all";

  const loaded = loadMachinesManifest(repoRoot);
  if (!loaded.ok) {
    return {
      status: "failed",
      mode,
      matched: 0,
      skipped: [],
      results: [],
      errors: [loaded.error],
      durationMs: Math.round(performance.now() - started),
    };
  }
  const manifest = loaded.manifest;
  const allEntries = manifest?.machines ?? [];

  let selected: MachineEntry[] = [];
  if (mode === "changed") {
    if (!manifest || !options.changedFiles || options.changedFiles.length === 0) {
      return {
        status: "ok",
        mode,
        matched: 0,
        skipped: allEntries.map((entry) => entry.id),
        results: [],
        errors: [],
        durationMs: 0,
      };
    }
    selected = machinesForFiles(manifest, options.changedFiles);
    if (selected.length === 0) {
      return {
        status: "ok",
        mode,
        matched: 0,
        skipped: allEntries.map((entry) => entry.id),
        results: [],
        errors: [],
        durationMs: 0,
      };
    }
  } else if (mode === "targets") {
    const errors: string[] = [];
    for (const target of options.targets ?? []) {
      const normalized = toPosix(target);
      const byManifest = allEntries.find(
        (entry) => entry.id === target || entry.file === normalized,
      );
      if (byManifest) {
        if (!selected.some((item) => item.id === byManifest.id)) selected.push(byManifest);
        continue;
      }
      const abs = path.resolve(repoRoot, target);
      if (existsSync(abs) && target.endsWith(".tla.ts")) {
        const rel = toPosix(path.relative(repoRoot, abs));
        selected.push({
          id: path.basename(rel, ".tla.ts"),
          file: rel,
          sources: [],
          invariants: [],
        });
      } else {
        errors.push(`unknown machine id or model file: ${target}`);
      }
    }
    if (errors.length > 0) {
      return {
        status: "failed",
        mode,
        matched: selected.length,
        skipped: allEntries.filter((e) => !selected.some((s) => s.id === e.id)).map((e) => e.id),
        results: [],
        errors,
        durationMs: Math.round(performance.now() - started),
      };
    }
  } else {
    selected = [...allEntries];
  }

  const skipped = allEntries
    .filter((entry) => !selected.some((item) => item.id === entry.id))
    .map((entry) => entry.id);

  if (selected.length === 0) {
    return {
      status: "ok",
      mode,
      matched: 0,
      skipped,
      results: [],
      errors: [],
      durationMs: Math.round(performance.now() - started),
    };
  }

  const resolved = resolveTlaEntry(repoRoot);
  const tlaUrl = resolved ? pathToFileURL(resolved).href : null;
  const limitMs = options.limitMs ?? DEFAULT_SEARCH_LIMIT_MS;
  const results: MachineCheckEntryResult[] = [];
  for (const entry of selected) {
    results.push(await runMachineEntry(repoRoot, entry, tlaUrl, limitMs));
  }

  const errors = results.flatMap((res) => res.errors);
  const status: MachineCheckReport["status"] = results.some(
    (res) => res.status === "failed" || res.status === "drifted",
  )
    ? "failed"
    : results.some((res) => res.status === "unavailable")
      ? "unavailable"
      : "ok";

  return {
    status,
    mode,
    matched: selected.length,
    skipped,
    results,
    errors,
    durationMs: Math.round(performance.now() - started),
  };
}
