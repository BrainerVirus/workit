// The PATH of a new terminal, asked of a real Windows; the rest of login-path.ts is in
// test/workit-cli/upgrade-login-path.test.ts.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { loginPath } from "@/packages/workit-cli/src/install/login-path";

test.skipIf(process.platform !== "win32")(
  "On Windows the real machine and user PATH answers",
  () => {
    const dirs = loginPath(process.env);
    expect(dirs?.some((dir) => /\\system32\\?$/iu.test(dir))).toBe(true);
  },
);

test.skipIf(process.platform !== "win32")(
  "On Windows reg.exe alone answers what PowerShell does",
  () => {
    const ask = (isRefused: (file: string) => boolean) =>
      loginPath(process.env, "win32", (file, args, env) => {
        if (isRefused(file)) return { status: null, stdout: "" };
        // A busy runner needs more for PowerShell than a person waits for.
        const done = spawnSync(file, args, { env, encoding: "utf8", timeout: 60_000 });
        return { status: done.status, stdout: done.stdout };
      });
    const short = ask((file) => file.endsWith("powershell.exe"));
    expect(short).not.toBeNull();
    expect(short).toEqual(ask((file) => file.endsWith("reg.exe")));
  },
  90_000,
);
