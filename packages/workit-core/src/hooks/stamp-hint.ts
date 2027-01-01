// Agent stamps' file layout (agent-stamp.ts, #883) and the Codex launcher's
// cheap pre-checks and post-tool cleanup for them (#994), free of the runtime
// so the launcher's quiet path can load it: a stamp dir per calling session, a tag per tool
// call. The Claude Code launcher (bin/workit-hook.mjs) holds copies.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "../core/workit-paths.mjs";
import { unquoted } from "./ytrack-word";

export const stampHash = (text: string): string =>
  createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Where the stamps of one calling session (on Codex, one thread) are filed. */
export const stampDir = (env: NodeJS.ProcessEnv, session: string): string =>
  path.join(stateDir(env), "agent-stamps", stampHash(session));

/** The tool call a stamp belongs to, in its file name. */
export const callTag = (toolUseId: string): string => stampHash(toolUseId).slice(0, 8);

/** A command that backgrounds part of itself (`&`): its `workit` may still be running. */
export const backgrounds = (command: string): boolean => /(?:^|[^&<>])&(?![&>])/u.test(command);

/** Removes the stamps one finished tool call left under `session`. */
export const dropCallStamps = (
  env: NodeJS.ProcessEnv,
  session: string,
  toolUseId: string,
): void => {
  try {
    const dir = stampDir(env, session);
    const tag = `.${callTag(toolUseId)}-`;
    for (const name of fs.readdirSync(dir))
      if (name.includes(tag)) fs.rmSync(path.join(dir, name), { force: true });
  } catch {
    // No stamp dir: nothing to drop.
  }
};

/**
 * Text that may run `workit`: the runtime stamps the call with its calling thread. A slash before
 * the word is enough, as every path starts somewhere: looking for that start reads it again from
 * each sign on the way.
 */
export const mayRunWorkit = (text: string): boolean =>
  [text, unquoted(text)].some((form) => /(?:^|[\s;&|(\\/])workit(?:\s|$)/u.test(form));

/**
 * The Codex and Antigravity launchers' PostToolUse: a finished `workit` call's
 * unclaimed stamps go, filed under the calling thread (agent_id, else
 * session_id / conversationId); a backgrounded `&` call may still claim its
 * own, so it keeps them.
 */
export const dropPostToolStamps = (env: NodeJS.ProcessEnv, payload: string): void => {
  try {
    const value = JSON.parse(payload) as {
      hook_event_name?: unknown;
      hookEventName?: unknown;
      session_id?: unknown;
      conversationId?: unknown;
      agent_id?: unknown;
      tool_use_id?: unknown;
      tool_input?: { command?: unknown };
      toolCall?: {
        id?: unknown;
        args?: { CommandLine?: unknown; commandLine?: unknown; command?: unknown };
      };
    };
    const event = value.hook_event_name ?? value.hookEventName;
    const command =
      value.tool_input?.command ??
      value.toolCall?.args?.CommandLine ??
      value.toolCall?.args?.commandLine ??
      value.toolCall?.args?.command;
    const text = Array.isArray(command) ? command.join(" ") : String(command ?? "");
    const thread =
      typeof value.agent_id === "string" && value.agent_id.trim()
        ? value.agent_id
        : typeof value.session_id === "string" && value.session_id.trim()
          ? value.session_id
          : value.conversationId;
    const toolUseId =
      typeof value.tool_use_id === "string" && value.tool_use_id
        ? value.tool_use_id
        : value.toolCall?.id;
    if (
      event === "PostToolUse" &&
      typeof thread === "string" &&
      thread &&
      typeof toolUseId === "string" &&
      toolUseId &&
      mayRunWorkit(text) &&
      !backgrounds(text)
    )
      dropCallStamps(env, thread, toolUseId);
  } catch {
    // An unreadable payload drops nothing.
  }
};
