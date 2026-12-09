// The host session an inline ask's ticket must come from (#864).
import { hostSessionFromEnv, realHostSession } from "../host-session";

/**
 * The host's own shell variable when it belongs to the host WORKIT_HOST
 * names, else the declared WORKIT_SESSION_ID (Claude Code's SessionStart
 * export).
 */
export const inlineAskSession = (env: NodeJS.ProcessEnv): string | null => {
  const real = realHostSession(env);
  const declared = env.WORKIT_HOST?.trim().replace(/_(?:cli|desktop)$/u, "");
  return real.kind === "derived" && (!declared || real.host?.startsWith(declared))
    ? real.session
    : hostSessionFromEnv(env).session;
};
