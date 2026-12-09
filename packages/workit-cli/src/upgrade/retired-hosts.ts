// Workit 3 dropped Cursor and Pi. `workit upgrade` removes what an older
// Workit installed for them through uninstall's own plan and apply, so the
// same guards hold: only Workit's entries leave a host file (a foreign MCP
// server or setting stays), the plugin directory goes only at its exact
// canonical path, and the user's own files (~/.cursor/rules, …) are never
// touched. A host file that cannot be read is reported and left as it is; it
// never fails the upgrade.
import {
  applyUninstall,
  planUninstall,
  type UninstallAction,
  type UninstallPaths,
} from "../admin/uninstall";
import { type HostOutcome } from "./shared";

/** The hosts Workit no longer supports, with what their row says once cleaned. */
export const RETIRED_HOSTS = {
  cursor:
    "Cursor support ended in Workit 3; its plugin, hooks, MCP entry and permission block were removed",
  pi: "Pi support ended in Workit 3; its package entry, extension and settings were removed",
} as const;

type RetiredHost = keyof typeof RETIRED_HOSTS;

const isRetired = (host: string): host is RetiredHost => Object.hasOwn(RETIRED_HOSTS, host);

const BLOCKED = new Set<UninstallAction["kind"]>(["unreadable", "missing-executable"]);

/** Rows for each retired host that had a Workit install here; none when there was none. */
export function retireHosts(paths: UninstallPaths): HostOutcome[] {
  const rows: HostOutcome[] = [];
  for (const plan of planUninstall(paths).hosts) {
    const host = plan.host;
    if (!isRetired(host)) continue;
    const work = plan.actions.filter((action) => action.kind !== "keep-foreign");
    if (work.length === 0) continue;
    const blocked = work.filter((action) => BLOCKED.has(action.kind));
    if (blocked.length > 0) {
      rows.push({
        host,
        status: "skipped",
        reason: `${blocked.map((action) => `${action.path}: ${action.detail}`).join("; ")}; nothing of ${host}'s was removed`,
        fix: `fix or remove ${blocked.map((action) => action.path).join(", ")}, then workit uninstall --hosts=${host}`,
      });
      continue;
    }
    const result = applyUninstall({ hosts: [plan] }, paths);
    const failed = result.entries.filter((entry) => entry.status === "failed");
    rows.push(
      failed.length > 0
        ? {
            host,
            status: "failed",
            reason: `could not remove Workit's ${host} install: ${failed.map((entry) => `${entry.path}: ${entry.detail ?? "failed"}`).join("; ")}`,
            fix: `workit uninstall --hosts=${host}`,
          }
        : { host, status: "removed", reason: RETIRED_HOSTS[host] },
    );
  }
  return rows;
}
