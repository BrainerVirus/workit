import { existsSync } from "node:fs";
import path from "node:path";
import { type HostId } from "../admin/detect-hosts";
import { CLI_PACKAGE } from "../update-check";
import {
  CODEX_INVENTORY_ARGS,
  CODEX_INVENTORY_KEY,
  codexInventory,
  codexInventorySync,
} from "./codex-inventory";
import { OPENCODE_NOT_READY, waitForOpencodePlugin, type OpencodePlugin } from "./opencode";
import { cliInstalled } from "./cli-version";
import {
  latestsDiffer,
  newerNote,
  packageOf,
  readLatests,
  releaseHistoryArgs,
  releaseTarget,
  type Part,
  type TarballStatus,
} from "./release";
import { withScratch } from "./scratch";
import { hasAntigravityInstall, sources } from "./sources";
import {
  ANTIGRAVITY_PACKAGE,
  CLAUDE_CODE_PACKAGE,
  HOSTS,
  OPENCODE_PACKAGE,
  asyncRunner,
  objectOrNull,
  registryVersion,
  runner,
  upgradePaths,
  type CommandResult,
  type UpgradeDeps,
} from "./shared";

/** How long one planning probe may take before its host reads "could not check". */
const PROBE_TIMEOUT_MS = 20_000;

/** The probe results planning reads, keyed by `command args…`. */
export type ProbeCache = Map<string, CommandResult>;

export const probeKey = (command: string, args: string[]): string => [command, ...args].join(" ");

/** OpenCode logs to its XDG data/state/cache dirs even for --version: point them at a throwaway place. */
export const opencodeScratchEnv = (deps: UpgradeDeps, scratch: string): NodeJS.ProcessEnv => ({
  ...deps.env,
  XDG_DATA_HOME: path.join(scratch, "data"),
  XDG_STATE_HOME: path.join(scratch, "state"),
  XDG_CACHE_HOME: path.join(scratch, "cache"),
});

/** The planning runner: a probe's result when `runProbes` already has it, else the command. */
export const probedRunner = (deps: UpgradeDeps, probes?: ProbeCache): ReturnType<typeof runner> => {
  const run = runner(deps);
  return (command, args) => {
    const key = probeKey(command, args);
    // The merged Codex inventory is no command of its own: unprobed, it is several.
    return (
      probes?.get(key) ??
      (key === CODEX_INVENTORY_KEY ? codexInventorySync(run) : run(command, args))
    );
  };
};

const registry = (name: string): [string, string[]] => ["npm", ["view", name, "version"]];
const tarballLookup = (name: string): [string, string[]] => ["npm", ["view", name, "dist.tarball"]];

const TARBALL_KEY_PREFIX = "tarball:";
const tarballProbeKey = (part: Part): string => `${TARBALL_KEY_PREFIX}${part}`;

/** The tarball reachability reading for one part (from `runProbes`). */
export const tarballStatus = (probes: ProbeCache | undefined, part: Part): TarballStatus => {
  const result = probes?.get(tarballProbeKey(part));
  if (!result) return "unknown";
  if (result.stdout === "ok") return "ok";
  if (result.stdout === "missing") return "missing";
  return "unknown";
};

/** Every probed part's tarball reachability status. */
export const readTarballs = (
  parts: Iterable<Part>,
  probes: ProbeCache | undefined,
): Partial<Record<Part, TarballStatus>> => {
  const map: Partial<Record<Part, TarballStatus>> = {};
  if (!probes) return map;
  for (const part of parts) {
    const status = tarballStatus(probes, part);
    if (status !== "unknown") map[part] = status;
  }
  return map;
};

const parseTarballUrl = (raw: string | undefined): string | null => {
  const trimmed = raw?.trim() ?? "";
  return /^https?:\/\/\S+$/.test(trimmed) ? trimmed : null;
};

const TARBALL_VERSION = /-(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\.tgz(?:[?#].*)?$/;

const defaultCheckTarball =
  (timeoutMs: number) =>
  async (url: string): Promise<number | null> => {
    try {
      const response = await fetch(url, {
        method: "HEAD",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return response.status;
    } catch {
      return null;
    }
  };

/** Marks a plan that covers the CLI too (`runProbes` was asked for it). */
const CLI_PLANNED_KEY = "cli-planned";
export const cliIsPlanned = (probes?: ProbeCache): boolean => probes?.has(CLI_PLANNED_KEY) ?? false;

/** The cache key of OpenCode's readiness reading (see `opencodeReading`). */
const OPENCODE_READY_KEY = "opencode-ready";

/**
 * What the readiness probe learned: the Workit plugin as OpenCode reports it,
 * null when OpenCode never listed it in time, undefined when it was not probed.
 */
export const opencodeReading = (probes?: ProbeCache): OpencodePlugin | null | undefined => {
  const result = probes?.get(OPENCODE_READY_KEY);
  if (!result) return undefined;
  return result.status === 0 ? (JSON.parse(result.stdout) as OpencodePlugin) : null;
};

/** A Workit npm registration in opencode.json (a local checkout has no package to wait for). */
const opencodeRegistersWorkit = (file: string): boolean => {
  const config = objectOrNull(file);
  return [config?.plugins, config?.plugin]
    .flatMap((value: unknown) => (Array.isArray(value) ? value : []))
    .some(
      (pin: unknown) =>
        typeof pin === "string" && /^(?:npm:)?@workit-dev\/opencode(?:@[^/\s]+)?$/.test(pin),
    );
};

type AsyncRun = ReturnType<typeof asyncRunner>;

const settled = (run: AsyncRun, command: string, args: string[]): Promise<CommandResult> =>
  run(command, args).catch((error: unknown): CommandResult => ({
    status: 1,
    stdout: "",
    stderr: error instanceof Error ? error.message : String(error),
  }));

const PARTS: Part[] = ["cli", ...HOSTS];
/** The parts whose `latest` was probed. */
const probedParts = (probes: ProbeCache): Part[] =>
  PARTS.filter((part) => probes.has(probeKey(...registry(packageOf(part)))));

/** Verify each probed package's `dist.tarball` via HTTP HEAD so a 404 tarball counts as still publishing (#1423). */
const probeTarballs = async (
  probes: ProbeCache,
  run: AsyncRun,
  checkTarball: (url: string) => Promise<number | null>,
): Promise<void> => {
  const parts = probedParts(probes);
  const cached = (command: string, args: string[]): CommandResult =>
    probes.get(probeKey(command, args)) ?? { status: 1, stdout: "" };
  await Promise.all(
    parts.map(async (part) => {
      const pkg = packageOf(part);
      const version = registryVersion(cached, pkg);
      if (!version) return;
      const lookup = probes.get(probeKey(...tarballLookup(pkg)));
      let url = lookup?.status === 0 ? parseTarballUrl(lookup.stdout) : null;
      // If `latest` moved between `version` and `dist.tarball`, ask for the exact version's tarball.
      const matched = url ? TARBALL_VERSION.exec(url)?.[1] : undefined;
      if (url && matched && matched !== version) {
        const exact = await settled(run, "npm", ["view", `${pkg}@${version}`, "dist.tarball"]);
        url = exact.status === 0 ? parseTarballUrl(exact.stdout) : null;
      }
      if (!url) {
        probes.delete(tarballProbeKey(part));
        return;
      }
      const status = await checkTarball(url);
      if (status !== null && status >= 200 && status < 300) {
        probes.set(tarballProbeKey(part), { status: 0, stdout: "ok" });
      } else if (status === 404 || status === 410) {
        probes.set(tarballProbeKey(part), { status: 1, stdout: "missing" });
      } else {
        probes.set(tarballProbeKey(part), { status: 1, stdout: "unknown" });
      }
    }),
  );
};

/** When npm gives the parts different versions (or any tarball is 404), every probed part's history, at once. */
const probeHistories = async (probes: ProbeCache, run: AsyncRun): Promise<void> => {
  const parts = probedParts(probes);
  const cached = (command: string, args: string[]): CommandResult =>
    probes.get(probeKey(command, args)) ?? { status: 1, stdout: "" };
  const anyMissing = parts.some((part) => tarballStatus(probes, part) === "missing");
  if (!latestsDiffer(readLatests(parts, cached)) && !anyMissing) return;
  await Promise.all(
    parts.map(async (part) => {
      const args = releaseHistoryArgs(part);
      probes.set(probeKey("npm", args), await settled(run, "npm", args));
    }),
  );
};

/** How long `--wait` waits for a release to be complete, and how often it asks npm. */
const WAIT_TIMEOUT_MS = 20 * 60_000;
const WAIT_INTERVAL_MS = 30_000;

const pollParts = async (
  parts: Iterable<Part>,
  probes: ProbeCache,
  run: AsyncRun,
  checkTarball: (url: string) => Promise<number | null>,
): Promise<void> => {
  const lookups = [...parts].flatMap((part) => {
    const pkg = packageOf(part);
    return [registry(pkg), tarballLookup(pkg)];
  });
  await Promise.all(
    lookups.map(async ([command, args]) => {
      const look = await settled(run, command, args);
      // One look npm did not answer keeps the last reading.
      if (look.status === 0) probes.set(probeKey(command, args), look);
    }),
  );
  await probeTarballs(probes, run, checkTarball);
  await probeHistories(probes, run);
};

/**
 * `workit upgrade --wait`: while a newer version is still being published,
 * read the registry again until every installed part has it (and its tarball
 * is reachable), bounded. The plan then reads what the last look found, whole
 * or not.
 */
const waitForRelease = async (
  hosts: HostId[],
  cli: boolean,
  deps: UpgradeDeps,
  probes: ProbeCache,
  run: AsyncRun,
  checkTarball: (url: string) => Promise<number | null>,
): Promise<void> => {
  const { notice, timeoutMs = WAIT_TIMEOUT_MS, intervalMs = WAIT_INTERVAL_MS } = deps.wait!;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const read = probedRunner(deps, probes);
  const installed = sources(upgradePaths(deps), read, hosts, []).flatMap((source) =>
    source.kind === "floating" || source.kind === "repair" ? [source.host] : [],
  );
  const parts = new Set<Part>([
    ...(cli || installed.length ? (["cli"] as const) : []),
    ...installed,
  ]);
  const deadline = now() + timeoutMs;
  for (let told = false; ; told = true) {
    const newer = releaseTarget(
      parts,
      read,
      now(),
      cliInstalled(deps) ?? undefined,
      readTarballs(parts, probes),
    )?.newer;
    if (!newer || newer.age === "settled" || now() >= deadline) return;
    if (!told)
      notice(
        `${newerNote(newer)}; waiting for it, at most ${Math.round(timeoutMs / 60_000)} minutes\n`,
      );
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- a bounded poll: each look decides whether to wait for the next one.
    await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- a bounded poll: each look decides whether to wait for the next one.
    await pollParts(parts, probes, run, checkTarball);
  }
};

export type ProbeOptions = {
  /** `workit upgrade --check`: versions only, no OpenCode --version/--help probes. */
  check?: boolean;
};

/**
 * Every command planning would run for these hosts (and the CLI), started at
 * once on the async runner, each bounded by its own timeout: planning then
 * takes about as long as the slowest probe, and a probe that hangs becomes a
 * timed-out result (its host's could-not-check row), never a hang.
 */
export const runProbes = async (
  hosts: HostId[],
  cli: boolean,
  deps: UpgradeDeps,
  options: ProbeOptions = {},
): Promise<ProbeCache> => {
  const paths = upgradePaths(deps);
  const timeoutMs = deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const run = asyncRunner(deps, timeoutMs);
  const checkTarball = deps.checkTarball ?? defaultCheckTarball(timeoutMs);
  const probes: [string, string[], ReturnType<typeof asyncRunner>][] = [];
  const add = (command: string, args: string[], runWith = run) =>
    probes.push([command, args, runWith]);
  const addRegistry = (name: string) => {
    add(...registry(name));
    add(...tarballLookup(name));
  };
  const probed = await withScratch("workit-upgrade-opencode-", async (scratch) => {
    if (hosts.includes("opencode") && existsSync(paths.opencodeConfig)) {
      if (!options.check) {
        const opencode = asyncRunner(
          { ...deps, env: opencodeScratchEnv(deps, scratch) },
          timeoutMs,
        );
        add("opencode", ["--version"], opencode);
        add("opencode", ["plugin", "--help"], opencode);
      }
      addRegistry(OPENCODE_PACKAGE);
    }
    if (hosts.includes("claude-code")) addRegistry(CLAUDE_CODE_PACKAGE);
    if (hosts.includes("codex")) {
      // The inventory merges several local commands: one probe, one timeout.
      add("codex", CODEX_INVENTORY_ARGS, () => codexInventory(run));
      addRegistry("@workit-dev/codex");
    }
    if (hosts.includes("antigravity") && hasAntigravityInstall(paths.home, paths.env)) {
      addRegistry(ANTIGRAVITY_PACKAGE);
    }
    // The CLI's version bounds every plugin's (see ./release), planned or not.
    if (cli || hosts.length) addRegistry(CLI_PACKAGE);
    // OpenCode's service: the real env (its plugin commands talk to the running
    // service), and its own readiness bound instead of the one-probe timeout.
    const ready =
      hosts.includes("opencode") && opencodeRegistersWorkit(paths.opencodeConfig)
        ? waitForOpencodePlugin(
            (command, args, where) =>
              run(command, args, where).catch((error: unknown): CommandResult => ({
                status: 1,
                stdout: "",
                stderr: error instanceof Error ? error.message : String(error),
              })),
            paths.home,
            deps.opencodeReady,
          ).then((reading): [string, CommandResult] => [
            OPENCODE_READY_KEY,
            reading
              ? { status: 0, stdout: JSON.stringify(reading) }
              : { status: 1, stdout: "", stderr: OPENCODE_NOT_READY },
          ])
        : undefined;
    const looks = probes.map(async ([command, args, runWith]) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<CommandResult>((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              status: null,
              stdout: "",
              stderr: `\`${probeKey(command, args)}\` timed out after ${Math.round(timeoutMs / 1000)} s`,
              timedOut: true,
            }),
          timeoutMs,
        );
      });
      try {
        const result = await Promise.race([settled(runWith, command, args), timedOut]);
        return [probeKey(command, args), result] as const;
      } finally {
        clearTimeout(timer);
      }
    });
    // Tarball checks and histories follow npm's answers only, beside the hosts' slower ones.
    const histories = Promise.all(looks.filter((_look, at) => probes[at][0] === "npm")).then(
      async (results) => {
        const read: ProbeCache = new Map(results);
        await probeTarballs(read, run, checkTarball);
        await probeHistories(read, run);
        return read;
      },
    );
    const [results, npm, reading] = await Promise.all([Promise.all(looks), histories, ready]);
    const read: ProbeCache = new Map([...results, ...npm]);
    if (reading) read.set(...reading);
    if (cli) read.set(CLI_PLANNED_KEY, { status: 0, stdout: "" });
    return read;
  });
  if (deps.wait && !options.check)
    await waitForRelease(hosts, cli, deps, probed, run, checkTarball);
  return probed;
};
