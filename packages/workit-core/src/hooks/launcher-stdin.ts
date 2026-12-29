// Bounded stdin reader for hook launchers (Codex, Antigravity). Dependency-light
// so each launcher's quiet path stays tiny and never loads the hook runtime.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { stateDir } from "../core/workit-paths.mjs";

/**
 * Timeout (ms) for reading a hook launcher's stdin before failing open.
 * Values below 100 ms (used by deadline tests so start-up exhausts the
 * dispatch budget) still allow 500 ms for an already-piped payload to arrive.
 */
export const launcherStdinTimeoutMs = (env: NodeJS.ProcessEnv, defaultMs: number): number => {
  const value = Number(env.WORKIT_HOOK_DEADLINE_MS);
  if (Number.isFinite(value) && value > 0) return value < 100 ? 500 : value;
  return defaultMs;
};

/**
 * Reads stdin up to the host deadline; returns null when stdin stalls past the
 * timeout, destroys the stream so the process can exit, and records a skip row.
 */
export async function readLauncherStdin(
  stdin: AsyncIterable<unknown> & { destroy?: () => void },
  options: { host: string; defaultMs: number; env?: NodeJS.ProcessEnv },
): Promise<string | null> {
  const env = options.env ?? process.env;
  const timeoutMs = launcherStdinTimeoutMs(env, options.defaultMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, timeoutMs));
    timer.unref?.();
  });
  const read = (async () => {
    let text = "";
    for await (const chunk of stdin) text += String(chunk);
    return text;
  })().catch(() => "");
  const result = await Promise.race([read, expired]);
  clearTimeout(timer);
  if (result !== null) return result;
  stdin.destroy?.();
  try {
    const dir = stateDir(env);
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      path.join(dir, "hook-skips.jsonl"),
      `${JSON.stringify({
        at: new Date().toISOString(),
        host: options.host,
        event: null,
        outcome: "skip",
        stage: "input",
        elapsedMs: Math.round(timeoutMs),
      })}\n`,
    );
  } catch {
    // Best effort: fail open without blocking stdout.
  }
  process.stderr.write(
    `[workit] workit context skipped: host under load (past the ${timeoutMs} ms hook deadline)\n`,
  );
  return null;
}
