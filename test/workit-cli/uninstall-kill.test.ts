// `workit uninstall` killed at any filesystem write (audit U1): every host
// config file is whole, old or new, and a second uninstall finishes. The real
// code runs on Node in a temp home with node:fs patched to die at the n-th write.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

setDefaultTimeout(120_000);

const NODE = Bun.which("node") ?? "";
const REPO = path.resolve(import.meta.dir, "../..");
let scratch = "";

beforeAll(async () => {
  scratch = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-uninstall-kill-")));
  const entry = path.join(scratch, "entry.ts");
  const source = path.join(REPO, "packages/workit-cli/src/admin/uninstall.ts");
  writeFileSync(
    entry,
    `import { applyUninstall, planUninstall } from ${JSON.stringify(source)};
export const uninstall = (home) => {
  const paths = { home, env: { HOME: home, USERPROFILE: home }, stateDir: home + "/state" };
  const plan = planUninstall(paths);
  return () => applyUninstall(plan, paths);
};
`,
  );
  const out = await Bun.build({ entrypoints: [entry], target: "node", format: "esm" });
  expect(out.success, out.logs.join("\n")).toBe(true);
  writeFileSync(path.join(scratch, "uninstall.mjs"), await out.outputs[0].text());
  writeFileSync(
    path.join(scratch, "run.mjs"),
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const [home, at] = process.argv.slice(2);
const { uninstall } = await import("./uninstall.mjs");
const apply = uninstall(home);
let left = Number(at);
const die = () => {
  process.kill(process.pid, "SIGKILL");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
};
for (const call of ["writeFileSync", "copyFileSync", "renameSync", "rmSync", "unlinkSync"]) {
  const real = fs[call];
  fs[call] = (...args) => {
    if (--left === 0) {
      // A write dies half way through, as a kill or a full disk leaves it.
      if (call === "writeFileSync") real(args[0], String(args[1]).slice(0, 9));
      fs.writeSync(2, call);
      die();
    }
    return real(...args);
  };
}
syncBuiltinESMExports();
console.log(JSON.stringify(apply()));
`,
  );
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const FILES: Record<string, { before: unknown; after: unknown }> = {
  ".config/opencode/opencode.json": {
    before: { model: "m", plugins: ["@workit-dev/opencode", "@other/pkg"] },
    after: { model: "m", plugins: ["@other/pkg"] },
  },
  ".cursor/settings.json": {
    before: { enabled_plugins: { workit: true, mine: true }, theme: "dark" },
    after: { enabled_plugins: { mine: true }, theme: "dark" },
  },
  ".cursor/mcp.json": {
    before: { mcpServers: { workit: { command: "w" }, mine: { command: "m" } } },
    after: { mcpServers: { mine: { command: "m" } } },
  },
};
const text = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const seed = (name: string) => {
  const home = path.join(scratch, name);
  for (const [file, { before }] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    writeFileSync(path.join(home, file), text(before));
  }
  mkdirSync(path.join(home, ".cursor/plugins/local/workit"), { recursive: true });
  return home;
};

/** The temp files a killed writer left beside the host config files. */
const leftovers = (home: string) =>
  Object.keys(FILES).flatMap((file) => {
    const dir = path.dirname(path.join(home, file));
    return readdirSync(dir)
      .filter((name) => name.endsWith(".tmp"))
      .map((name) => path.join(dir, name));
  });

const run = async (home: string, at: number) => {
  const child = Bun.spawn([NODE, path.join(scratch, "run.mjs"), home, String(at)], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err, at: err.trim() };
};

test("Given an uninstall killed at any write, Then every host config file is whole and a second uninstall finishes", async () => {
  let kills = 0;
  let left = 0;
  for (let at = 1; ; at += 1) {
    const home = seed(`kill-${at}`);
    const first = await run(home, at);
    for (const [file, { before, after }] of Object.entries(FILES))
      expect([text(before), text(after)], `${file} after a kill at write ${at}`).toContain(
        readFileSync(path.join(home, file), "utf8"),
      );
    const finished = first.code === 0;
    if (!finished) {
      expect(first.out, first.err).toBe("");
      kills += 1;
      const temps = leftovers(home);
      left += temps.length;
      if (first.at === "writeFileSync" && process.platform !== "win32")
        for (const file of temps) expect(statSync(file).mode & 0o777).toBe(0o600);
      const second = await run(home, 0);
      expect(second.code, second.err).toBe(0);
      expect(JSON.parse(second.out).ok, second.out).toBe(true);
      expect(leftovers(home)).toEqual([]);
    }
    for (const [file, { after }] of Object.entries(FILES))
      expect(readFileSync(path.join(home, file), "utf8")).toBe(text(after));
    if (finished) break;
  }
  expect(left).toBeGreaterThan(0);
  expect(kills).toBeGreaterThanOrEqual(Object.keys(FILES).length);
});

test("Given an uninstall, Then each host file it rewrote has its old bytes in the state dir's backups", async () => {
  const home = seed("backup");
  const done = await run(home, 0);
  expect(done.code, done.err).toBe(0);
  const root = path.join(home, "state/upgrades");
  const saved = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "utf8"));
  expect(saved.toSorted()).toEqual(
    Object.values(FILES)
      .map(({ before }) => text(before))
      .toSorted(),
  );
});
