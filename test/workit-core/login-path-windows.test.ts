// The PATH of a new terminal, asked of a real Windows; the rest of login-path.ts is in
// test/workit-cli/upgrade-login-path.test.ts.
import { expect, test } from "bun:test";
import { loginPath } from "@/packages/workit-cli/src/install/login-path";

test.skipIf(process.platform !== "win32")(
  "On Windows the real machine and user PATH answers",
  () => {
    const dirs = loginPath(process.env);
    expect(dirs?.some((dir) => /\\system32\\?$/iu.test(dir))).toBe(true);
  },
);
