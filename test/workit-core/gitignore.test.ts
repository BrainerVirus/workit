import { expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureProjectGitignore } from "@/packages/workit-core/src/core/gitignore";

test("creates .gitignore with common entries when missing", () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wf-gitignore-")));
  try {
    const result = ensureProjectGitignore(dir);
    expect(result.added).toContain("docs/*/sdd/");
    expect(result.added).toContain(".DS_Store");
    const content = readFileSync(path.join(dir, ".gitignore"), "utf8");
    expect(content).toContain("docs/*/sdd/");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appends only missing entries, preserves existing", () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wf-gitignore-keep-")));
  try {
    writeFileSync(path.join(dir, ".gitignore"), "# custom\nmy-secret.txt\n", "utf8");
    const result = ensureProjectGitignore(dir);
    expect(result.added).toContain("docs/*/sdd/");
    expect(result.added).not.toContain("my-secret.txt");
    const content = readFileSync(path.join(dir, ".gitignore"), "utf8");
    expect(content).toContain("# custom");
    expect(content).toContain("my-secret.txt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("existing file without trailing newline appends cleanly", () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wf-gitignore-nl-")));
  try {
    writeFileSync(path.join(dir, ".gitignore"), "node_modules/", "utf8");
    const result = ensureProjectGitignore(dir);
    expect(result.added).toContain("docs/*/sdd/");
    expect(result.added).not.toContain("node_modules/");
    const content = readFileSync(path.join(dir, ".gitignore"), "utf8");
    expect(content).toContain("node_modules/");
    expect(content).toContain("docs/*/sdd/");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idempotent re-run adds nothing", () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wf-gitignore-idem-")));
  try {
    ensureProjectGitignore(dir);
    const again = ensureProjectGitignore(dir);
    expect(again.added).toHaveLength(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Given a symlinked .gitignore or custom mode, When ensureProjectGitignore runs, Then it uses atomic replacement (refuses symlinks and preserves mode)", () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wf-gitignore-atomic-")));
  try {
    const outside = path.join(dir, "outside.txt");
    writeFileSync(outside, "keep\n", "utf8");
    symlinkSync(outside, path.join(dir, ".gitignore"));
    expect(() => ensureProjectGitignore(dir)).toThrow(/non-regular file/);
    expect(readFileSync(outside, "utf8")).toBe("keep\n");

    rmSync(path.join(dir, ".gitignore"));
    const ignore = path.join(dir, ".gitignore");
    writeFileSync(ignore, "custom/\n", "utf8");
    if (process.platform !== "win32") chmodSync(ignore, 0o640);
    ensureProjectGitignore(dir);
    expect(readFileSync(ignore, "utf8")).toContain("docs/*/sdd/");
    if (process.platform !== "win32") expect(lstatSync(ignore).mode & 0o777).toBe(0o640);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
