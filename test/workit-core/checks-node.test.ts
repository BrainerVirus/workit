import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { inNodeRange, nodeMismatch } from "@/packages/workit-core/src/check-node";

// The Node a check runs on when the repository pins another one (#1223).

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-node-"));
  dirs.push(dir);
  return dir;
};
/** A `node` in `bin` that only answers --version. */
const fakeNode = (bin: string, version: string) => {
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "node"), `#!/bin/sh\necho v${version}\n`);
  chmodSync(path.join(bin, "node"), 0o755);
};
/** A machine whose active Node is `active`, with `installed` under fnm. */
const machine = (active: string, installed: string[]) => {
  const home = temp();
  fakeNode(path.join(home, "active"), active);
  for (const version of installed)
    fakeNode(
      path.join(home, "fnm", "node-versions", `v${version}`, "installation", "bin"),
      version,
    );
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    FNM_DIR: path.join(home, "fnm"),
    PATH: `${path.join(home, "active")}:/usr/bin:/bin`,
  };
  return env;
};
const pinned = (file: string, text: string): string => {
  const repo = temp();
  writeFileSync(path.join(repo, file), text);
  return repo;
};

test("Given npm-style ranges, When a version is matched, Then partial, caret, tilde, bounds, hyphens and || read as npm reads them", () => {
  const matches = (range: string) =>
    ["18.20.4", "22.12.0", "24.0.0", "24.22.3"].filter((version) =>
      inNodeRange(version.split(".").map(Number), range),
    );
  expect(matches("24")).toEqual(["24.0.0", "24.22.3"]);
  expect(matches("v24.22.3")).toEqual(["24.22.3"]);
  expect(matches("22.x || ^24.1.0")).toEqual(["22.12.0", "24.22.3"]);
  expect(matches("~24.0")).toEqual(["24.0.0"]);
  expect(matches(">= 20 <24")).toEqual(["22.12.0"]);
  expect(matches(">22")).toEqual(["24.0.0", "24.22.3"]);
  expect(matches("18 - 22")).toEqual(["18.20.4", "22.12.0"]);
  expect(inNodeRange([24, 0, 0], "lts/*")).toBeNull();
});

test.skipIf(process.platform === "win32")(
  "Given a repository that pins Node 24 with 22 active, When 24 is installed, Then the environment runs it, from each kind of pin",
  () => {
    const env = machine("22.23.4", ["20.1.0", "24.1.0", "24.9.0", "25.9.0"]);
    for (const [file, text] of [
      [".node-version", "24\n"],
      [".nvmrc", "# team\nv24\n"],
      ["package.json", '{"engines":{"node":">=24"}}'],
    ]) {
      const found = nodeMismatch([pinned(file, text)], env, "linux");
      expect(found).toMatchObject({ active: "22.23.4", version: "24.9.0" });
      expect(found?.env?.PATH).toStartWith(`${env.FNM_DIR}/node-versions/v24.9.0/`);
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Given no matching install, a matching active Node, no readable pin or Windows, Then the environment stays",
  () => {
    const env = machine("22.23.4", ["20.1.0"]);
    expect(nodeMismatch([pinned(".node-version", "24")], env, "linux")).toMatchObject({
      pinned: "24",
      source: ".node-version",
      active: "22.23.4",
      env: null,
    });
    expect(nodeMismatch([pinned(".node-version", "22")], env, "linux")).toBeNull();
    expect(nodeMismatch([pinned(".nvmrc", "lts/*")], env, "linux")).toBeNull();
    expect(nodeMismatch([temp()], env, "linux")).toBeNull();
    expect(nodeMismatch([pinned(".node-version", "20")], env, "win32")).toBeNull();
  },
);
