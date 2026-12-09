// The Workit mod's $.state contract (hooks/register.tsx), self-contained as
// `claude plugin validate` requires; hooks/sessions-view.ts fills it.
export type SessionRow = {
  host: string;
  id: string;
  isSubagent: boolean;
  branch: string | null;
  model: string | null;
  updatedMs: number;
  toolCalls: number;
};

export type SessionsSnapshot = { rows: SessionRow[]; error: string | null };

declare module "claude-code" {
  interface PluginState {
    workit: { sessions: Shaped<SessionsSnapshot> };
  }
}
