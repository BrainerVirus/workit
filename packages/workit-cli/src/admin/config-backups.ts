import { readdirSync } from "node:fs";
import path from "node:path";
import { rmSync } from "./guarded-fs";

const KEEP = 3;
const MAX_AGE_MS = 90 * 86_400_000;

/**
 * Drop old folders of `<state>/upgrades/`, which hold copies of host settings:
 * the newest three of upgrade's (`<time>`) and of uninstall's
 * (`<time>-uninstall`) stay, none past 90 days. Any other name is left.
 */
export const pruneBackups = (dir: string): void => {
  try {
    const names = readdirSync(dir).toSorted().toReversed();
    for (const kind of [/^(\d{4}-\d\d-\d\d)T[\d.-]+Z$/u, /^(\d{4}-\d\d-\d\d)T[\d.-]+Z-uninstall$/u])
      for (const [index, name] of names.filter((one) => kind.test(one)).entries())
        if (index >= KEEP || Date.now() - Date.parse(name.slice(0, 10)) > MAX_AGE_MS)
          rmSync(path.join(dir, name), { recursive: true, force: true });
  } catch {
    // No folder yet, or one that cannot go: the next run tries again.
  }
};
