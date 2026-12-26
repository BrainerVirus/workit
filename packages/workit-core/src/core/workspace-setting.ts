// A setting of config.json that is one value, or a default and one per
// workspace (`breaks`, `secretField`).
import { resolveWorkspace } from "./workspaces";

type Setting = { default?: unknown; workspaces?: Record<string, unknown> };
const settingOf = (value: unknown): Setting =>
  typeof value === "object" && value !== null ? value : { default: value };

/** What holds in `cwd`; undefined when nobody set it. Throws when its workspace cannot be found out and one has its own. */
export const valueHere = (value: unknown, cwd: string): unknown => {
  const { default: general, workspaces } = settingOf(value);
  const own = workspaces && workspaces[resolveWorkspace(cwd)?.name ?? ""];
  return own ?? general;
};

/** `value` with `next` for every session, or for `workspace` alone. */
export const withValue = (value: unknown, next: string, workspace: string | null): unknown => {
  const setting = settingOf(value);
  const workspaces = { ...setting.workspaces, ...(workspace ? { [workspace]: next } : {}) };
  const base = workspace ? setting.default : next;
  return Object.keys(workspaces).length
    ? { ...(base === undefined ? {} : { default: base }), workspaces }
    : base;
};

/** The workspace of `cwd`; null without one. */
export const workspaceNameOf = (cwd: string): string | null => {
  try {
    return resolveWorkspace(cwd)?.name ?? null;
  } catch {
    return null;
  }
};
