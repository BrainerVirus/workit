import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

// Two `changelog apply` processes on one file. The first is held between its
// read and its write by a `git` stub (the roll asks git after the read).

setDefaultTimeout(60_000);

const CORE = path.resolve(import.meta.dir, "../../packages/workit-core/src/core");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The stub is a shell script, which Windows does not run as `git`.
test.skipIf(process.platform === "win32")(
  "Given two changelog writers at once, When the first writes after the second read, Then both entries are in",
  async () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-changelog-race-")));
    dirs.push(dir);
    const work = path.join(dir, "work");
    const bin = path.join(dir, "bin");
    mkdirSync(work);
    mkdirSync(bin);
    writeFileSync(path.join(work, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n");
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\n: > "${dir}/read"\nwhile [ ! -e "${dir}/go" ]; do sleep 0.02; done\nexit 1\n`,
    );
    chmodSync(path.join(bin, "git"), 0o755);
    const script = path.join(dir, "apply.ts");
    writeFileSync(
      script,
      `import { changelogApply } from ${JSON.stringify(path.join(CORE, "changelog.ts"))};
import { setDefaultLockTimeout } from ${JSON.stringify(path.join(CORE, "store-lock.ts"))};
setDefaultLockTimeout(20_000);
const [root, entry] = process.argv.slice(2);
const out = changelogApply({ workspace_root: root, entries: { Fixed: [entry] } });
if (out.error) { console.error(out.error); process.exit(1); }
`,
    );
    const apply = (entry: string, env: NodeJS.ProcessEnv): Promise<number | null> => {
      const child = spawn(process.execPath, [script, work, entry], {
        env,
        stdio: ["ignore", "ignore", "inherit"],
      });
      return new Promise((resolve) => child.on("close", resolve));
    };

    const first = apply("first entry", {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    });
    for (const until = Date.now() + 30_000; !existsSync(path.join(dir, "read"));)
      if (Date.now() > until) throw new Error("the first writer never read the changelog");
      else await Bun.sleep(10);
    const second = apply("second entry", process.env);
    // Without a lock the second one ends here, before the first writes.
    await Promise.race([second, Bun.sleep(1_500)]);
    writeFileSync(path.join(dir, "go"), "");

    expect(await Promise.all([first, second])).toEqual([0, 0]);
    const text = readFileSync(path.join(work, "CHANGELOG.md"), "utf8");
    expect(text).toContain("- first entry\n");
    expect(text).toContain("- second entry\n");
    expect(readdirSync(work)).toEqual(["CHANGELOG.md"]);
  },
);
