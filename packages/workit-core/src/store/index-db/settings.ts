// Index settings stored in index.db's `meta` table: the hosts whose stores
// syncIndex skips, and how many days an indexed session is kept after its
// last update.
import type { ThreadsStore } from "../threads/store";
import { HOSTS, type HostName } from "./schema";

type IndexSettings = {
  /** Hosts syncIndex does not read; their rows already indexed stay. */
  disabledHosts: HostName[];
  /** Sessions not updated in this many days leave the index; null keeps every one. */
  retentionDays: number | null;
};

/** The longest retention a person can set: ten years. */
const MAX_RETENTION_DAYS = 3650;

const DISABLED = "disabled_hosts";
const RETENTION = "retention_days";

const metaValue = (store: ThreadsStore, key: string): string | null => {
  const found = store.db.get("SELECT value FROM meta WHERE key = $key", { key });
  return found ? String(found.value) : null;
};

export const readIndexSettings = (store: ThreadsStore): IndexSettings => {
  const disabled = (metaValue(store, DISABLED) ?? "").split(",");
  const days = Number(metaValue(store, RETENTION) ?? Number.NaN);
  return {
    disabledHosts: HOSTS.filter((host) => disabled.includes(host)),
    retentionDays: Number.isInteger(days) && days > 0 && days <= MAX_RETENTION_DAYS ? days : null,
  };
};
