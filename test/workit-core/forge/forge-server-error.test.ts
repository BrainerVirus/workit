import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  apiJson,
  apiWrite,
  rateLimitDeps,
  runLimited,
  splitHttpHead,
  systemRunner,
  type CliRun,
  type ForgeRunner,
} from "@/packages/workit-core/src/forge/exec";

// #1167: gh and glab parse an error body before they name its status, so an
// empty 500 read as "unexpected end of JSON input". The status and request id
// are read from the headers first; a read is retried, a write never is.

const original = { ...rateLimitDeps };
const dirs: string[] = [];
afterEach(() => {
  Object.assign(rateLimitDeps, original);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sleeps = (): number[] => {
  const waited: number[] = [];
  Object.assign(rateLimitDeps, { sleep: (ms: number) => void waited.push(ms), now: () => 0 });
  return waited;
};

/** The real runner over a stub CLI that prints `replies` in turn and logs each call's argv. */
const stubCli = (
  bin: "gh" | "glab",
  replies: Array<{ stdout: string; stderr?: string; status?: number }>,
) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-server-error-"));
  dirs.push(dir);
  for (const [index, reply] of replies.entries()) {
    writeFileSync(path.join(dir, `out-${index + 1}`), reply.stdout);
    writeFileSync(path.join(dir, `err-${index + 1}`), reply.stderr ?? "");
    writeFileSync(path.join(dir, `code-${index + 1}`), String(reply.status ?? 0));
  }
  const log = path.join(dir, "calls");
  writeFileSync(log, "");
  writeFileSync(
    path.join(dir, bin),
    `#!/bin/sh\necho "$*" >> "${log}"\nn=$(($(wc -l < "${log}")))\n[ -f "${dir}/out-$n" ] || n=${replies.length}\ncat "${dir}/out-$n"\ncat "${dir}/err-$n" >&2\nexit "$(cat "${dir}/code-$n")"\n`,
    { mode: 0o755 },
  );
  const runner = systemRunner(bin === "gh" ? "github" : "gitlab", "forge.example", {
    ...process.env,
    PATH: `${dir}:/usr/bin:/bin`,
  });
  return { runner, calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
};

const empty500 = (header: string) => ({
  stdout: `HTTP/2.0 500 Internal Server Error\nContent-Type: application/json\r\n${header}: AB12:34\r\n\r\n`,
  stderr: "unexpected end of JSON input\n",
  status: 1,
});
const answer = (body: string) => ({ stdout: `HTTP/2.0 200 OK\nServer: x\r\n\r\n${body}` });

const posix = test.skipIf(process.platform === "win32");

for (const [bin, header] of [
  ["gh", "X-Github-Request-Id"],
  ["glab", "X-Request-Id"],
] as const) {
  posix(
    `Given ${bin} answers a read with an empty 500 every time, Then it is tried three times with backoff and the error has the status and request id`,
    () => {
      const waited = sleeps();
      const { runner, calls } = stubCli(bin, [empty500(header)]);
      const result = apiJson(runner, bin, "forge.example", ["api", "user"], "user");
      expect(calls()).toEqual(Array(3).fill("api user --include"));
      expect(waited).toEqual([500, 1500]);
      expect(result).toMatchObject({
        ok: false,
        code: "unavailable",
        error: `${bin} api user failed: forge.example answered with HTTP 500, request id AB12:34, 3 attempts`,
      });
    },
  );

  posix(
    `Given ${bin} answers a write with an empty 500, Then it is sent once and marked unsure`,
    () => {
      const waited = sleeps();
      const { runner, calls } = stubCli(bin, [empty500(header)]);
      const result = apiWrite(runner, bin, "forge.example", ["api", "-X", "POST", "x"], "thing");
      expect(calls()).toHaveLength(1);
      expect(waited).toEqual([]);
      expect(result).toMatchObject({
        ok: false,
        code: "unavailable",
        unsure: { resend: true, remainingMs: null },
      });
    },
  );
}

posix(
  "Given a 500 and then an answer, Then the read returns the answer's body without its headers",
  () => {
    sleeps();
    const { runner } = stubCli("gh", [empty500("X-Github-Request-Id"), answer('{"login":"octo"}')]);
    expect(apiJson(runner, "gh", "forge.example", ["api", "user"], "user")).toEqual({
      ok: true,
      data: { login: "octo" },
    });
  },
);

const reply = (over: Partial<CliRun>): CliRun => ({
  status: 1,
  stdout: "",
  stderr: "",
  timedOut: false,
  missing: false,
  ...over,
});
const counted = (run: CliRun) => {
  let calls = 0;
  const runner: ForgeRunner = () => {
    calls += 1;
    return run;
  };
  return { runner, calls: () => calls };
};

test("Given a POST sent through a read helper (a CI rerun) and a 5xx, Then it is not repeated", () => {
  sleeps();
  const { runner, calls } = counted(reply({ stderr: "gh: HTTP 502" }));
  runLimited(runner, "gh", ["api", "-X", "POST", "rerun"], { timeoutMs: 1 });
  expect(calls()).toBe(1);
});

test("Given less of the verb's time limit left than the backoff, Then a 5xx is not retried", () => {
  const waited = sleeps();
  const { runner, calls } = counted(reply({ stderr: "gh: HTTP 502", remainingMs: 400 }));
  runLimited(runner, "gh", ["api", "user"], { timeoutMs: 1 });
  expect(calls()).toBe(1);
  expect(waited).toEqual([]);
});

test("Given a 429 known only by its status, Then Retry-After sets the wait and the error names the request id", () => {
  const waited = sleeps();
  const { runner } = counted(
    reply({
      stderr: "unexpected end of JSON input",
      http: { status: 429, headers: { "retry-after": "3", "x-request-id": "r-1" } },
    }),
  );
  const result = apiJson(runner, "glab", "gitlab.com", ["api", "user"], "user");
  expect(waited).toEqual([3000]);
  expect(result.ok || result.error).toStartWith("rate_limited:");
  expect(result.ok || result.error).toContain("HTTP 429, request id r-1");
});

test("Given a body that only looks like it has headers, Then nothing is cut from it", () => {
  const body = "job log\n\nHTTP/1.1 500 in the log\n\nend";
  expect(splitHttpHead(body)).toEqual({ body });
});
