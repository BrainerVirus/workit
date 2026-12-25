// What the mod's band asks (hooks/catch-up-flow.ts): the catch-up as of now. This
// process, run as `bin/workit-hook.mjs` with an event of our own, reads it; the mod
// cannot, and the prompt does not wait for it. Its own file in dist/: src/hook.ts
// loads it for that event alone.
import type { BandAbsence } from "@workit-dev/core/src/catch-up-band";
import { bandData, type BandData } from "@workit-dev/core/src/catch-up-band-tabs";
import { catchUpMode } from "@workit-dev/core/src/core/config";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * `last`: what the mod got before, to stay with the same absence; empty when it cannot be told.
 * A band that stands there (`isStanding`) ends with the setting; what the person asks for does not.
 */
export const catchUpStep = (
  payload: Record<string, unknown>,
): BandData | { isOff: true } | Record<string, never> => {
  try {
    if (payload.isStanding === true && catchUpMode() === "off") return { isOff: true };
    const last = (payload.last ?? null) as BandAbsence | null;
    const isStanding = payload.isStanding === true;
    return bandData(text(payload.cwd), text(payload.session_id), last, isStanding) ?? {};
  } catch {
    return {};
  }
};
