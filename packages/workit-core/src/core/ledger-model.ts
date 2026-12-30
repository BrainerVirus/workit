// Which model a session runs on, as its host itself keeps it, for the verdict
// rows (#1515): OpenCode's last answer or session, Claude Code's transcript,
// Codex's thread. Read-only. What the host does not say stays out: nothing is
// taken from the configuration, or from the lead for its helper.
import fs from "node:fs";
import path from "node:path";
import type { AgentFrom } from "../agent-stamp";
import { agentMeta, transcriptModel } from "../hooks/model-limit";
import type { LedgerActor } from "../ledger";
import { claudeProjectsDir } from "../store/index-db/claude-code";
import { codexDir, newestState } from "../store/index-db/codex";
import { opencodeDataDir } from "../store/index-db/opencode";
import { columnsOf, openReadOnly } from "../store/index-db/read-only";
import { ranOn, refRanOn, roleRan, type RanOn } from "./ran-on";
import { hostFamily } from "./workspaces";

const CLAUDE_ID = /^[\w-]+$/u;

const inDb = <T>(file: string | undefined, read: (db: ReturnType<typeof openReadOnly>) => T) => {
  if (!file || !fs.existsSync(file)) return null;
  const db = openReadOnly(file);
  try {
    return read(db);
  } finally {
    db.close();
  }
};

const parsed = (value: unknown): unknown => (typeof value === "string" ? JSON.parse(value) : null);

const onOpencode = (env: NodeJS.ProcessEnv, id: string): RanOn | null =>
  inDb(path.join(opencodeDataDir(env), "opencode.db"), (db) => {
    const [session] = db.all("SELECT agent, model FROM session_v2 WHERE id = $id", { id });
    if (!session) return null;
    const [answer] = columnsOf(db, "session_message").has("seq")
      ? db.all(
          `SELECT json_extract(data, '$.model') AS model FROM session_message
           WHERE session_id = $id AND type = 'assistant' ORDER BY seq DESC LIMIT 1`,
          { id },
        )
      : [];
    return {
      ...roleRan(session.agent),
      ...(refRanOn(parsed(answer?.model)) ?? refRanOn(parsed(session.model))),
    };
  });

const onCodex = (env: NodeJS.ProcessEnv, id: string): RanOn | null =>
  inDb(newestState(codexDir(env)), (db) => {
    const columns = columnsOf(db, "threads");
    const pick = (name: string) => (columns.has(name) ? name : `NULL AS ${name}`);
    const [thread] = db.all(
      `SELECT ${["agent_role", "model", "reasoning_effort"].map(pick).join(", ")} FROM threads WHERE id = $id`,
      { id },
    );
    return thread
      ? { ...roleRan(thread.agent_role), ...ranOn(thread.model, thread.reasoning_effort) }
      : null;
  });

const onClaude = (env: NodeJS.ProcessEnv, lead: string, agent: string | null): RanOn | null => {
  if (!CLAUDE_ID.test(lead) || (agent && !CLAUDE_ID.test(agent))) return null;
  const root = claudeProjectsDir(env);
  const name = agent ? path.join(lead, "subagents", `agent-${agent}.jsonl`) : `${lead}.jsonl`;
  const file = fs
    .readdirSync(root)
    .map((project) => path.join(root, project, name))
    .find((one) => fs.existsSync(one));
  return file
    ? { ...(agent ? roleRan(agentMeta(file, "agentType")) : {}), ...transcriptModel(file) }
    : null;
};

/**
 * The role, model and effort of the session that `actor` is; empty where its
 * host does not say. `agentFrom`: Claude Code's shell names the lead for its
 * subagents too, so there an unstamped call is nobody's. Never throws.
 */
export const sessionRanOn = (
  env: NodeJS.ProcessEnv,
  actor: LedgerActor,
  agentFrom?: AgentFrom,
): RanOn => {
  const [lead, ...rest] = (actor.session ?? "").split(":");
  const leaf = rest.at(-1) ?? null;
  if (!lead) return {};
  try {
    switch (hostFamily(actor.host)) {
      case "opencode":
        return onOpencode(env, leaf ?? lead) ?? {};
      case "codex":
        return onCodex(env, leaf ?? lead) ?? {};
      case "claude_code": {
        const agent = leaf ?? actor.agentId;
        return agent || agentFrom === "stamp" ? (onClaude(env, lead, agent) ?? {}) : {};
      }
      default:
        return {};
    }
  } catch {
    // A store of another version, or one that is locked: unknown.
    return {};
  }
};
