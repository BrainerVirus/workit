// A worker binding: which worker a delegated session is, on which task, in
// which repository, launched by which lead (#1205). A brief carries it as one
// `BINDING: <base64url json>` line; the line is a claim, the ledger row and
// the store's own repository identity are the authority (core/lineage.ts).
import { workerBindingSchema, type WorkerBinding } from "./task-contract";

export type { WorkerBinding };

export const BINDING_PREFIX = "BINDING: ";

/** The binding as its brief line's payload: base64url of its JSON. */
export const encodeBinding = (binding: WorkerBinding): string =>
  Buffer.from(JSON.stringify(binding), "utf8").toString("base64url");

/** A payload `encodeBinding` wrote, or null for anything else. */
export function decodeBinding(payload: string): WorkerBinding | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(payload)) return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const parsed = workerBindingSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const bindingLine = (binding: WorkerBinding): string =>
  `${BINDING_PREFIX}${encodeBinding(binding)}`;

const WORKTREE_LINE = /^[ \t]*WORKTREE:[ \t]*(\S.*?)[ \t]*$/gmu;

/** The line a worker's assignment keeps in its scope description: the one worktree it works in. */
export const worktreeLine = (worktree: string): string => `WORKTREE: ${worktree}`;

/**
 * The path of a text's `WORKTREE:` line (a spawn prompt, a brief with its
 * `(made by …)` note, or a stored scope description); null when it has none,
 * or two that differ.
 */
export function parseWorktreeLine(text: string): string | null {
  const paths = new Set(
    [...text.matchAll(WORKTREE_LINE)].map((match) =>
      match[1].replace(/[ \t]+\((?:made by|not made yet).*$/u, "").replace(/^`(.*)`$/u, "$1"),
    ),
  );
  return paths.size === 1 ? [...paths][0] : null;
}
