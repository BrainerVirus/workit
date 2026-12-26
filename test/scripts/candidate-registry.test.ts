import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startCandidateRegistry } from "@/test/shared/helpers/candidate-registry";

// The install proof (scripts/prove-install.ts) believes this registry: which
// version is out, and whether npm or Workit is to blame for a red step.

const CLI = "@workit-dev/cli";
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const pack = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-registry-"));
  mkdirSync(path.join(dir, "package"));
  writeFileSync(
    path.join(dir, "package", "package.json"),
    JSON.stringify({ name: CLI, version: "9.0.0" }),
  );
  const tar = spawnSync("tar", ["-czf", "cli.tgz", "package"], { cwd: dir, timeout: 30_000 });
  expect(tar.status).toBe(0);
  return { packageName: CLI, tarball: path.join(dir, "cli.tgz"), sha256: "" };
};

/** npm with versions 1.0.0 and 2.0.0 of the CLI, and `ink`. */
const npm = async (url: string): Promise<Response> => {
  if (url.endsWith("/@workit-dev%2fcli"))
    return Response.json({
      "dist-tags": { latest: "2.0.0" },
      time: { "1.0.0": "2026-01-01T00:00:00.000Z", "2.0.0": "2026-02-01T00:00:00.000Z" },
      versions: {
        "1.0.0": { name: CLI, version: "1.0.0", dist: { tarball: "https://npm.test/one.tgz" } },
        "2.0.0": { name: CLI, version: "2.0.0", dist: { tarball: "https://npm.test/two.tgz" } },
      },
    });
  if (url === "https://npm.test/one.tgz") return new Response("one");
  if (url.endsWith("/ink")) return Response.json({ name: "ink" });
  return new Response("", { status: 503 });
};

const start = async (fetch: typeof npm) => {
  const registry = await startCandidateRegistry({
    packs: [pack()],
    previous: "1.0.0",
    fetch,
    sleep: async () => {},
  });
  stops.push(registry.stop);
  return registry;
};

test("Given the candidate is not out, Then only the released version is served; once out, it is latest beside it", async () => {
  const registry = await start(npm);
  const read = async () => (await fetch(`${registry.url}@workit-dev%2fcli`)).json() as any;
  const before = await read();
  expect(before["dist-tags"].latest).toBe("1.0.0");
  expect(Object.keys(before.versions)).toEqual(["1.0.0"]);
  expect(await (await fetch(before.versions["1.0.0"].dist.tarball)).text()).toBe("one");
  registry.release();
  const after = await read();
  expect(after["dist-tags"].latest).toBe("9.0.0");
  expect(Object.keys(after.versions)).toEqual(["1.0.0", "9.0.0"]);
  expect((await fetch(after.versions["9.0.0"].dist.tarball)).status).toBe(200);
});

test("Given npm fails twice and then answers, Then the registry starts", async () => {
  let failures = 2;
  const registry = await start(async (url) => {
    if (failures-- > 0) throw new Error("ECONNRESET");
    return npm(url);
  });
  expect(registry.silent()).toEqual([]);
});

test("Given npm does not answer, Then the start says so", async () => {
  const silent = start(async () => {
    throw new Error("ENOTFOUND registry.npmjs.org");
  });
  await expect(silent).rejects.toThrow(/^npm did not answer: .*ENOTFOUND/);
});

test("Given npm stops answering later, Then the other package's request is named once", async () => {
  const registry = await start(npm);
  expect(await (await fetch(`${registry.url}ink`)).json()).toEqual({ name: "ink" });
  expect((await fetch(`${registry.url}react`)).status).toBe(503);
  expect(registry.silent()).toEqual([
    "npm did not answer: https://registry.npmjs.org/react (HTTP 503, 4 tries)",
  ]);
  expect(registry.silent()).toEqual([]);
});

test("Given a package introduced after previous (only newer versions plus placeholders on npm), Then it is served only after release", async () => {
  const registry = await start(async (url) => {
    if (url.endsWith("/@workit-dev%2fcli"))
      return Response.json({
        "dist-tags": { latest: "4.4.1" },
        time: {
          "0.0.0-stage": "2026-01-01T00:00:00.000Z",
          "0.0.1": "2026-01-02T00:00:00.000Z",
          "4.4.1": "2026-12-26T00:00:00.000Z",
        },
        versions: {
          "0.0.0-stage": { name: CLI, version: "0.0.0-stage" },
          "0.0.1": { name: CLI, version: "0.0.1" },
          "4.4.1": { name: CLI, version: "4.4.1", dist: { tarball: "https://npm.test/441.tgz" } },
        },
      });
    return new Response("", { status: 503 });
  });
  const read = async () => (await fetch(`${registry.url}@workit-dev%2fcli`)).json() as any;
  const before = await read();
  expect(before["dist-tags"]).toEqual({});
  expect(before.versions).toEqual({});
  registry.release();
  const after = await read();
  expect(after["dist-tags"].latest).toBe("9.0.0");
  expect(Object.keys(after.versions)).toEqual(["9.0.0"]);
});

test("Given an older package missing previous, Then starting the registry still rejects", async () => {
  await expect(
    start(async (url) => {
      if (url.endsWith("/@workit-dev%2fcli"))
        return Response.json({
          "dist-tags": { latest: "2.0.0" },
          time: { "0.9.0": "2026-01-01T00:00:00.000Z", "2.0.0": "2026-02-01T00:00:00.000Z" },
          versions: {
            "0.9.0": { name: CLI, version: "0.9.0" },
            "2.0.0": { name: CLI, version: "2.0.0" },
          },
        });
      return new Response("", { status: 503 });
    }),
  ).rejects.toThrow("npm has no @workit-dev/cli@1.0.0");
});
