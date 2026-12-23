// Writes of the `updates` setting (audit S11): config.json is replaced whole,
// and a change another writer makes meanwhile is never lost.
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeUpdatesMode } from "@/packages/workit-cli/src/update-settings";

// One test builds and spawns a process; a loaded machine needs the room.
setDefaultTimeout(60_000);

const SETTINGS = path.resolve(import.meta.dir, "../../packages/workit-cli/src/update-settings.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const configDir = (config: object) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-update-settings-"));
  dirs.push(dir);
  const file = path.join(dir, "config.json");
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return { dir, file, env: { ...process.env, WORKIT_CONFIG: dir } };
};
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

test("Given a write killed halfway through its bytes, Then config.json is still whole and the next write works", async () => {
  const { dir, file, env } = configDir({ locale: "es-CL" });
  const script = path.join(dir, "kill.mjs");
  writeFileSync(
    script,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const write = fs.writeFileSync;
fs.writeFileSync = (target, data, options) => {
  write(target, String(data).slice(0, 10), options);
  process.kill(process.pid, "SIGKILL");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
};
syncBuiltinESMExports();
const { writeUpdatesMode } = await import("./settings.mjs");
writeUpdatesMode(process.env, "auto");
console.log("not killed");
`,
  );
  // Built for Node, where a patched node:fs reaches every importer.
  const out = await Bun.build({ entrypoints: [SETTINGS], target: "node", format: "esm" });
  writeFileSync(path.join(dir, "settings.mjs"), await out.outputs[0].text());
  const child = Bun.spawn([Bun.which("node") ?? "", script], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  await child.exited;
  const output =
    (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
  expect(output).toBe("");
  expect(read(file)).toEqual({ locale: "es-CL" });
  expect(writeUpdatesMode(env, "auto")).toBeNull();
  expect(read(file)).toEqual({ locale: "es-CL", updates: "auto" });
});

test("Given another writer changes config.json while this one writes, Then this one is refused with a retry and the other's change stays", () => {
  const { file, env } = configDir({ locale: "en" });
  const open = fs.openSync;
  let raced = false;
  const spy = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
    if (!raced && String(target).endsWith(".tmp")) {
      raced = true;
      writeFileSync(file, '{"locale":"es-CL"}\n');
    }
    return open(target, flags, mode);
  });
  let error;
  try {
    error = writeUpdatesMode(env, "off");
  } finally {
    spy.mockRestore();
  }
  expect(raced).toBe(true);
  expect(read(file).locale).toBe("es-CL");
  expect(error).toContain("run it again");
  expect(writeUpdatesMode(env, "off")).toBeNull();
  expect(read(file)).toEqual({ locale: "es-CL", updates: "off" });
  expect(readdirSync(path.dirname(file))).toEqual(["config.json"]);
});

test.skipIf(process.platform === "win32")(
  "Given config.json is a link into a dotfiles folder, When the setting is written, Then the link stays and its target changes",
  () => {
    const { dir, file, env } = configDir({ locale: "en" });
    const target = path.join(dir, "dotfiles", "workit.json");
    mkdirSync(path.dirname(target));
    renameSync(file, target);
    symlinkSync(target, file);
    expect(writeUpdatesMode(env, "off")).toBeNull();
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(read(target)).toEqual({ locale: "en", updates: "off" });
  },
);

test("Given no config dir yet, When the setting is written, Then config.json is made", () => {
  const { dir, env } = configDir({});
  const nested = path.join(dir, "new", "workit");
  expect(writeUpdatesMode({ ...env, WORKIT_CONFIG: nested }, "auto")).toBeNull();
  expect(read(path.join(nested, "config.json"))).toEqual({ updates: "auto" });
  expect(existsSync(path.join(nested, "config.json.lock"))).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "Given config.json is a link whose target does not exist yet, Then the link stays and its target is created",
  () => {
    const { dir, file, env } = configDir({});
    const target = path.join(dir, "dotfiles", "workit.json");
    mkdirSync(path.dirname(target));
    rmSync(file);
    symlinkSync(path.join("dotfiles", "workit.json"), file);
    expect(writeUpdatesMode(env, "off")).toBeNull();
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(read(target)).toEqual({ updates: "off" });
  },
);

/** Make a rename onto `file` fail as it does for a bind-mounted file; `also` runs at that moment. */
const bindMounted = (file: string, also: () => void = () => {}) => {
  const rename = fs.renameSync;
  return spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to) !== file) return rename(from, to);
    also();
    throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
  });
};

test("Given config.json is a bind mount, When the setting is written, Then it is written in place", () => {
  const { dir, file, env } = configDir({ locale: "en" });
  const inode = lstatSync(file).ino;
  const spy = bindMounted(realpathSync(file));
  try {
    expect(writeUpdatesMode(env, "off")).toBeNull();
  } finally {
    spy.mockRestore();
  }
  expect(read(file)).toEqual({ locale: "en", updates: "off" });
  expect(lstatSync(file).ino).toBe(inode);
  expect(readdirSync(dir)).toEqual(["config.json"]);
});

test("Given a bind-mounted config.json another writer changes meanwhile, Then the write is refused and that change stays", () => {
  const { file, env } = configDir({ locale: "en" });
  const spy = bindMounted(realpathSync(file), () => writeFileSync(file, '{"locale":"es-CL"}'));
  try {
    expect(writeUpdatesMode(env, "off")).toContain("run it again");
  } finally {
    spy.mockRestore();
  }
  expect(read(file)).toEqual({ locale: "es-CL" });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given a writable config.json in a read-only folder, When the setting is written, Then it is written in place",
  () => {
    const { dir, file, env } = configDir({ locale: "en" });
    chmodSync(dir, 0o555);
    try {
      expect(writeUpdatesMode(env, "off")).toBeNull();
      expect(read(file)).toEqual({ locale: "en", updates: "off" });
    } finally {
      chmodSync(dir, 0o755);
    }
  },
);
