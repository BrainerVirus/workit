import {
  antigravityDescriptor,
  capabilitiesFor,
  createAntigravityAdapter,
  detectAntigravitySurface,
  dispatchHook,
  runAdapterHook,
  type AntigravityHost,
} from "@workit-dev/core/hooks";
import { PROCESS_START } from "@workit-dev/core/src/hooks/deadline";
import { listT3ActiveSubagents, readT3ThreadLineage } from "@workit-dev/core/src/hooks/t3-state";

export {
  detectAntigravitySurface,
  parseAntigravityHookInput,
  type AntigravityHookEvent,
  type AntigravityHookInput,
  type AntigravityHost,
} from "@workit-dev/core/hooks";

const adapter = createAntigravityAdapter({
  readLineage: readT3ThreadLineage,
  listActiveSubagents: listT3ActiveSubagents,
});

type Availability = Partial<Record<"sessionStart" | "preToolUse", boolean>>;

/** Engine capabilities from the Antigravity descriptor. */
export const antigravityCapabilities = (host: AntigravityHost, availability: Availability = {}) =>
  capabilitiesFor(antigravityDescriptor(host), {
    "session.start": availability.sessionStart,
    "shell.pre": availability.preToolUse,
  });

export const handleAntigravityHook = (raw: unknown): Record<string, unknown> =>
  dispatchHook(adapter, raw, process.env).json;

export const runAntigravityHook = async (
  stdin: AsyncIterable<unknown> | Iterable<unknown> = process.stdin,
): Promise<void> => {
  process.exitCode = await runAdapterHook(
    adapter,
    stdin,
    process.stdout,
    process.stderr,
    process.env,
    { startedAt: PROCESS_START },
    detectAntigravitySurface(process.env),
  );
};

if (import.meta.main) {
  await runAntigravityHook();
  // A payload that never ended must not keep the process alive past its answer.
  process.stdin.destroy();
}
