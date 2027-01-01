// What Workit asks of npm, for a system without it: the compiled program (docs/agents/compiled.md)
// answers `npm view` and `npm install --prefix` itself, in the few forms Workit uses. It installs
// the CLI's package and this system's programs beside it, and none of the CLI's libraries: they
// are compiled in, and only Node would need them. Without the compiled program nothing could run
// that install, so it fails then, and what was installed before stays.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { programPackage, programTarget } from "@workit-dev/core/src/core/program-bin.mjs";
import { cpSync, mkdirSync, rmSync } from "../admin/guarded-fs";

type Manifest = {
  name: string;
  version: string;
  optionalDependencies?: Record<string, string>;
  dist: { tarball: string; integrity?: string };
};
type Packument = {
  "dist-tags": Record<string, string>;
  versions: Record<string, Manifest>;
  time?: Record<string, string>;
};

const LOOKUP_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 280_000;

const registryUrl = (env: NodeJS.ProcessEnv): string =>
  (
    env.npm_config_registry?.trim() ||
    env.NPM_CONFIG_REGISTRY?.trim() ||
    "https://registry.npmjs.org"
  ).replace(/\/+$/, "");

const get = async (url: string, timeoutMs: number): Promise<Response> => {
  const answer = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  // The wording `workit upgrade` knows a release that is still being published by.
  if (answer.status === 404) throw new Error(`E404 404 Not Found - GET ${url}`);
  if (!answer.ok) throw new Error(`HTTP ${answer.status} - GET ${url}`);
  return answer;
};

/** `@scope/name@1.2.3` or `@scope/name`, as npm reads it. */
const parseSpec = (spec: string): { name: string; version: string } => {
  const at = spec.indexOf("@", 1);
  return at < 0
    ? { name: spec, version: "latest" }
    : { name: spec.slice(0, at), version: spec.slice(at + 1) };
};

const lookup = async (spec: string, env: NodeJS.ProcessEnv) => {
  const { name, version } = parseSpec(spec);
  const url = `${registryUrl(env)}/${name.replace("/", "%2f")}`;
  const doc = (await (await get(url, LOOKUP_TIMEOUT_MS)).json()) as Packument;
  const manifest = doc.versions[doc["dist-tags"][version] ?? version];
  if (!manifest) throw new Error(`E404 404 Not Found - ${spec} is not in this registry`);
  return { doc, manifest };
};

const view = async (spec: string, fields: string[], env: NodeJS.ProcessEnv): Promise<string> => {
  const { name, version } = parseSpec(spec);
  // It would be installed from here, whatever the registry has.
  if (fields[0] === "version" && ownPackage(name, version)) return version;
  const { doc, manifest } = await lookup(spec, env);
  if (fields.includes("--json"))
    return JSON.stringify({ versions: Object.keys(doc.versions), time: doc.time ?? {} });
  if (fields[0] === "version") return manifest.version;
  if (fields[0] === "dist.tarball") return manifest.dist.tarball;
  throw new Error(`npm view ${fields.join(" ")} needs npm`);
};

const verify = (bytes: Buffer, { dist, name, version }: Manifest): void => {
  const wanted = /\bsha512-(\S+)/.exec(dist.integrity ?? "")?.[1];
  if (!wanted || createHash("sha512").update(bytes).digest("base64") !== wanted)
    throw new Error(`the file of ${name}@${version} does not match the registry's sha512`);
};

const unpack = (bytes: Buffer, dir: string): void => {
  mkdirSync(dir, { recursive: true });
  const run = spawnSync("tar", ["-xzf", "-", "--strip-components=1"], {
    cwd: dir,
    input: bytes,
    timeout: 120_000,
    windowsHide: true,
  });
  if (run.error || run.status !== 0)
    throw new Error(`tar could not unpack it: ${run.error?.message ?? String(run.stderr).trim()}`);
};

/** The package this program came in, when it is `name` at `version`: no second download of itself. */
const ownPackage = (name: string, version: string): string | null => {
  const root = path.resolve(path.dirname(process.execPath), "..");
  try {
    const own = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    return own.name === name && own.version === version ? root : null;
  } catch {
    return null;
  }
};

const install = async (prefix: string, spec: string, env: NodeJS.ProcessEnv): Promise<void> => {
  const dirOf = (name: string) => path.join(prefix, "node_modules", ...name.split("/"));
  const place = async (one: string): Promise<Manifest> => {
    const { manifest } = await lookup(one, env);
    const dir = dirOf(manifest.name);
    const file = await get(manifest.dist.tarball, DOWNLOAD_TIMEOUT_MS);
    const bytes = Buffer.from(await file.arrayBuffer());
    verify(bytes, manifest);
    try {
      unpack(bytes, dir);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    return manifest;
  };
  const main = await place(spec);
  const mine = Object.entries(main.optionalDependencies ?? {}).filter(([name]) =>
    name.endsWith(`-${programTarget()}`),
  );
  const program = programPackage(programTarget());
  if (!mine.some(([name]) => name === program))
    throw new Error(
      `${main.name}@${main.version} has no compiled program for this system (${programTarget()}): install Node 24 or newer`,
    );
  for (const [name, version] of mine) {
    const own = ownPackage(name, version);
    if (own) {
      cpSync(own, dirOf(name), { recursive: true });
      continue;
    }
    try {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- two large files, one at a time in memory
      await place(`${name}@${version}`);
    } catch (error) {
      if (name === program) throw error;
      // Optional, as in npm: the install stands without it.
      process.stderr.write(`${name}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
};

/** `<program> --npm <args>`: npm's exit code, stdout and stderr for the calls Workit makes. */
export const npmStandIn = async (
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> => {
  try {
    if (args[0] === "view" && args[1])
      process.stdout.write(`${await view(args[1], args.slice(2), env)}\n`);
    else if (args[0] === "install" && args[1] === "--prefix" && args[2])
      await install(args[2], args.at(-1) ?? "", env);
    else throw new Error(`npm ${args[0] ?? ""} needs npm: install Node`);
    return 0;
  } catch (error) {
    process.stderr.write(`npm error ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
};
