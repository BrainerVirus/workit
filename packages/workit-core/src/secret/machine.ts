// Whether two processes run on one machine: a value typed for a server
// elsewhere would travel there. An address does not tell, since a tunnel ends on
// the loopback; the name and the start of the system do.
import os from "node:os";

export type Machine = { host: string; boot: number };

/** The time a call takes, and how much the clocks of two processes may differ. */
const SLACK_MS = 10_000;

export const thisMachine = (): Machine => ({
  host: os.hostname(),
  boot: Math.round(Date.now() - os.uptime() * 1000),
});

export const isThisMachine = ({ host, boot }: Machine): boolean => {
  const here = thisMachine();
  return host === here.host && Math.abs(boot - here.boot) < SLACK_MS;
};
