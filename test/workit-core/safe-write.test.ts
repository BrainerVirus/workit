import { describe, expect, spyOn, test } from "bun:test";
import fs, {
  chmodSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "@/packages/workit-core/src/core/safe-write";

describe("writeFileAtomic", () => {
  test("replaces a regular file and preserves its mode", () => {
    const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), "workit-safe-write-"));
    try {
      const file = path.join(root, "config.json");
      writeFileSync(file, "before");
      chmodSync(file, 0o640);

      writeFileAtomic(file, "after\n");

      expect(readFileSync(file, "utf8")).toBe("after\n");
      if (process.platform !== "win32") expect(lstatSync(file).mode & 0o777).toBe(0o640);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses symlink targets and ancestors without changing their referents", () => {
    const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), "workit-safe-write-"));
    try {
      const outside = path.join(root, "outside.json");
      const targetLink = path.join(root, "target-link.json");
      const dirLink = path.join(root, "dir-link");
      writeFileSync(outside, "preserved\n");
      symlinkSync(outside, targetLink);
      symlinkSync(root, dirLink);

      expect(() => writeFileAtomic(targetLink, "changed\n")).toThrow(/non-regular file/);
      expect(() => writeFileAtomic(path.join(dirLink, "child.json"), "changed\n")).toThrow(
        /symlinked write path/,
      );
      expect(readFileSync(outside, "utf8")).toBe("preserved\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "Given mode 0o600 or an existing 0o600 file, When writeFileAtomic runs, Then the temp file is created with 0o600 from the start (no world-readable window)",
    () => {
      const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), "workit-safe-write-mode-"));
      try {
        const openedModes: Array<{ file: string; mode: number | undefined }> = [];
        const realOpen = fs.openSync;
        const openSpy = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
          openedModes.push({
            file: String(target),
            mode: typeof mode === "number" ? mode : undefined,
          });
          return realOpen(target, flags, mode);
        });
        try {
          const fresh = path.join(root, "secret.json");
          writeFileAtomic(fresh, "token-1\n", 0o600);
          expect(lstatSync(fresh).mode & 0o777).toBe(0o600);
          // Replacing an existing 0o600 file without explicit mode still opens the temp file with 0o600.
          writeFileAtomic(fresh, "token-2\n");
          expect(lstatSync(fresh).mode & 0o777).toBe(0o600);
          // Replacing a wider existing file with explicit mode 0o600 narrows it to 0o600 from temp creation.
          const widened = path.join(root, "narrow.json");
          writeFileSync(widened, "old\n");
          chmodSync(widened, 0o644);
          writeFileAtomic(widened, "secret\n", 0o600);
          expect(lstatSync(widened).mode & 0o777).toBe(0o600);
          // Explicitly widening an existing 0o600 file to 0o640 honors the requested mode.
          writeFileAtomic(widened, "shared\n", 0o640);
          expect(lstatSync(widened).mode & 0o777).toBe(0o640);
        } finally {
          openSpy.mockRestore();
        }
        const tmpOpens = openedModes.filter((entry) => entry.file.endsWith(".tmp"));
        expect(tmpOpens.length).toBe(4);
        for (const entry of tmpOpens.slice(0, 3)) {
          expect(entry.mode).toBe(0o600);
        }
        expect(tmpOpens[3]?.mode).toBe(0o640);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
