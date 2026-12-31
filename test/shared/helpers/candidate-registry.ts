// A registry of its own for the @workit-dev packages: what npm serves up to a
// released version, and on top of it the candidate packed from this checkout.
// Every other package is passed on from npm (Claude Code takes a package only
// from the registry npm is set to), and nothing is ever published.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readTarballFile, type PackedPackage } from "./packages";

const NPM = "https://registry.npmjs.org";
const PUBLISHED_AGO_MS = 2 * 60 * 60_000;

/** npm gave no answer: nothing was learned about Workit. */
export class NpmSilent extends Error {
  constructor(what: string, why: string) {
    super(`npm did not answer: ${what} (${why})`);
    this.name = "NpmSilent";
  }
}

type Manifest = { name: string; version: string; dist?: Record<string, unknown> };
type Packument = {
  "dist-tags": Record<string, string>;
  versions: Record<string, Manifest>;
  time: Record<string, string>;
};

type RegistryOptions = {
  packs: PackedPackage[];
  /** The released version served before `release()`; nothing newer from npm is. */
  previous: string;
  fetch?: (url: string, init: { headers: { accept: string } }) => Promise<Response>;
  /** The pause before the next try. */
  sleep?: (ms: number) => Promise<unknown>;
  tries?: number;
};

export type CandidateRegistry = {
  url: string;
  /** What npm did not answer for since the last call. */
  silent: () => string[];
  /** The candidate becomes every package's `latest`. */
  release: () => void;
  stop: () => void;
};

const askNpm = async (
  url: string,
  { fetch: get = fetch, sleep = Bun.sleep, tries = 4 }: RegistryOptions,
  accept = "*/*",
): Promise<Response> => {
  let why = "";
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    if (attempt > 1) await sleep(2000 * attempt);
    try {
      const answer = await get(url, { headers: { accept } });
      // A package that is not there is an answer.
      if (answer.ok || answer.status === 404) return answer;
      why = `HTTP ${answer.status}`;
    } catch (error) {
      why = error instanceof Error ? error.message : String(error);
    }
  }
  throw new NpmSilent(url, `${why}, ${tries} tries`);
};

const bytesOf = async (answer: Response): Promise<Buffer> =>
  Buffer.from(await answer.arrayBuffer());

const released = (
  doc: Packument,
  previous: string,
): Pick<Packument, "versions" | "time"> | null => {
  const manifest = doc.versions?.[previous];
  if (!manifest) return null;
  return { versions: { [previous]: manifest }, time: { [previous]: doc.time[previous] } };
};

/** Reads the released version of every package first, so a silent npm shows before any install. */
export const startCandidateRegistry = async (
  options: RegistryOptions,
): Promise<CandidateRegistry> => {
  const { packs, previous } = options;
  const files = new Map<string, Buffer>();
  const docs = new Map<string, { before: Packument; after: Packument }>();
  let candidate = false;
  let origin = "";
  for (const pack of packs) {
    const short = pack.packageName.split("/")[1];
    const file = (version: string) => `/${pack.packageName}/-/${short}-${version}.tgz`;
    const answer = await askNpm(`${NPM}/${pack.packageName.replace("/", "%2f")}`, options);
    const doc = answer.status === 404 ? null : (JSON.parse(await answer.text()) as Packument);
    const old = doc ? released(doc, previous) : null;
    // Packages introduced after `previous` (absent on npm, placeholder-only, or
    // every published release is strictly newer than `previous`, e.g.
    // @workit-dev/antigravity first shipped at 4.4.1 > 4.1.0) are served only
    // once the candidate is released.
    const realVersions = Object.keys(doc?.versions ?? {}).filter(
      (v) => v !== "0.0.1" && !v.startsWith("0.0.0-"),
    );
    const introducedAfterPrevious =
      !old &&
      (answer.status === 404 || realVersions.every((v) => Bun.semver.order(v, previous) > 0));
    if (!old && !introducedAfterPrevious)
      throw new Error(`npm has no ${pack.packageName}@${previous}`);
    if (old) {
      files.set(
        file(previous),
        await bytesOf(await askNpm(String(old.versions[previous].dist?.tarball), options)),
      );
    }
    const manifest = JSON.parse(readTarballFile(pack.tarball, "package.json")) as Manifest;
    const bytes = readFileSync(pack.tarball);
    files.set(file(manifest.version), bytes);
    const next: Manifest = {
      ...manifest,
      dist: {
        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
        shasum: createHash("sha1").update(bytes).digest("hex"),
      },
    };
    const base = { _id: pack.packageName, name: pack.packageName };
    docs.set(`/${pack.packageName}`, {
      before: old
        ? { ...base, ...old, "dist-tags": { latest: previous } }
        : { ...base, "dist-tags": {}, versions: {}, time: {} },
      after: {
        ...base,
        "dist-tags": { latest: manifest.version },
        versions: { ...old?.versions, [manifest.version]: next },
        time: {
          ...old?.time,
          [manifest.version]: new Date(Date.now() - PUBLISHED_AGO_MS).toISOString(),
        },
      },
    });
  }
  let silent: string[] = [];
  const passOn = async (request: Request): Promise<Response> => {
    const { pathname, search } = new URL(request.url);
    if (request.method !== "GET") return Response.json({ error: "read only" }, { status: 403 });
    try {
      const accept = request.headers.get("accept") ?? undefined;
      const answer = await askNpm(`${NPM}${pathname}${search}`, options, accept);
      const type = answer.headers.get("content-type") ?? "application/octet-stream";
      return new Response(answer.body, {
        status: answer.status,
        headers: { "content-type": type },
      });
    } catch (error) {
      silent.push(error instanceof Error ? error.message : String(error));
      return Response.json({ error: "npm did not answer" }, { status: 503 });
    }
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    // npm's largest packages take a while.
    idleTimeout: 120,
    fetch: (request) => {
      const asked = decodeURIComponent(new URL(request.url).pathname);
      const at = asked.replace(/^(\/@[^/]+\/[^/]+)\/latest$/, "$1");
      const bytes = files.get(at);
      if (bytes) return new Response(new Uint8Array(bytes));
      const doc = docs.get(at)?.[candidate ? "after" : "before"];
      if (!doc) return passOn(request);
      const versions = Object.fromEntries(
        Object.entries(doc.versions).map(([version, manifest]) => [
          version,
          {
            ...manifest,
            dist: {
              ...manifest.dist,
              tarball: `${origin}${at}/-/${at.split("/").at(-1)}-${version}.tgz`,
            },
          },
        ]),
      );
      if (at !== asked) return Response.json(versions[doc["dist-tags"].latest]);
      return Response.json({ ...doc, versions }, { headers: { "cache-control": "no-cache" } });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  return {
    url: `${origin}/`,
    silent: () => {
      const since = silent;
      silent = [];
      return since;
    },
    release: () => {
      candidate = true;
    },
    stop: () => void server.stop(true),
  };
};
