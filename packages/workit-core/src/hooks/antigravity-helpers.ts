// What a helper of Antigravity was started as. Its own hooks do not say: in agy
// 1.6.7 they carry its conversation and the lead's, no role and no task. The
// lead's `invoke_subagent` call has the role, and its PostToolUse names the
// conversation it became. The helper's SessionStart may come before that one,
// so the call is noted when it is let through, and read until it is settled.
//
//   <state>/antigravity-helpers/<lead>/call-<tool call>   the roles it asks for, one a line
//                                      role-<helper>      the role it has
//                                      told-<helper>      it has read that role's orders
//
// Node builtins only: the hook launcher asks `helperIsDue`. Fails open: a
// helper that nobody can place has no role.
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "../core/workit-paths.mjs";
import { isRecord } from "./hosts/fields";

/** A lead's folder goes so long after its last helper: a conversation can be taken up again. */
const KEEP_MS = 30 * 86_400_000;

const safe = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 100) || "none";
const root = (): string => path.join(stateDir(process.env), "antigravity-helpers");
const file = (lead: string, kind: "call" | "role" | "told", id: string): string =>
  path.join(root(), safe(lead), `${kind}-${safe(id)}`);

const read = (name: string): string | null => {
  try {
    return fs.readFileSync(name, "utf8");
  } catch {
    return null;
  }
};

const write = (name: string, text: string): void => {
  try {
    fs.mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
    fs.writeFileSync(name, text, { mode: 0o600 });
  } catch {
    // Fail open.
  }
};

const dropOld = (): void => {
  try {
    for (const name of fs.readdirSync(root())) {
      const dir = path.join(root(), name);
      if (Date.now() - fs.statSync(dir).mtimeMs > KEEP_MS)
        fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // None yet, or another hook took it.
  }
};

/** The roles of the helpers that a call starts, in its order. */
export const helperRoles = (agentInput: Record<string, unknown>): string[] =>
  (Array.isArray(agentInput.subagents) ? agentInput.subagents.filter(isRecord) : [agentInput]).map(
    ({ subagent_type: type }) => String(type),
  );

/** The lead's call may run: these are the roles of the helpers it starts. */
export const noteHelperCall = (lead: string, call: string, roles: readonly string[]): void => {
  if (!lead) return;
  dropOld();
  write(file(lead, "call", call), roles.join("\n"));
};

/** The call is over: `helpers` are the conversations it started, in the order of its roles. */
export const settleHelperCall = (
  lead: string,
  call: string,
  roles: readonly string[],
  helpers: readonly string[],
): void => {
  if (!lead) return;
  if (helpers.length === roles.length)
    for (const [at, helper] of helpers.entries()) write(file(lead, "role", helper), roles[at]);
  fs.rmSync(file(lead, "call", call), { force: true });
};

/** The role of `helper`; `open` while calls with different roles wait, null when nobody noted it. */
export const helperRole = (lead: string, helper: string): { role: string } | "open" | null => {
  const calls = ((): string[] => {
    try {
      const dir = path.dirname(file(lead, "role", helper));
      return fs
        .readdirSync(dir)
        .flatMap((name) =>
          name.startsWith("call-") ? (read(path.join(dir, name)) ?? "").split("\n") : [],
        );
    } catch {
      return [];
    }
  })();
  // After the calls: the hook that settles one writes the role first.
  const role = read(file(lead, "role", helper));
  if (role !== null) return { role };
  const roles = [...new Set(calls.filter(Boolean))];
  return roles.length > 1 ? "open" : roles.length ? { role: roles[0] } : null;
};

export const helperTold = (lead: string, helper: string): void =>
  write(file(lead, "told", helper), "");

/** Its role is known by now, and it has not read that role's orders. */
export const helperIsDue = (lead: string, helper: string): boolean =>
  !fs.existsSync(file(lead, "told", helper)) && fs.existsSync(file(lead, "role", helper));
