// What a ledger row says of the model behind a piece of work (#1515), from
// what a host names. A part that the host does not name is left out.
import { MODEL_ROLES, roleForAgentType } from "./role-models";

export type RanOn = { role?: string; tier?: string; model?: string; effort?: string };

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/** `default` stands for no effort that somebody chose: which one that is, no host says. */
export const ranOn = (model: unknown, effort: unknown): RanOn | null => {
  const [name, level] = [text(model), text(effort)];
  return name ? { model: name, ...(level && level !== "default" ? { effort: level } : {}) } : null;
};

/** OpenCode's `{ providerID, id, variant }`. */
export const refRanOn = (ref: unknown): RanOn | null => {
  const { providerID, id, variant } = (ref ?? {}) as Record<string, unknown>;
  return text(id) && text(providerID) ? ranOn(`${text(providerID)}/${text(id)}`, variant) : null;
};

/** The role of an agent, and the tier that its prompt names itself. */
export const roleRan = (agent: unknown, prompt?: string | null): RanOn => {
  if (!text(agent)) return {};
  const selector = roleForAgentType(agent, prompt ?? "");
  if (!selector) return {};
  const said = /^[ \t]*TIER:/mu.test(prompt ?? "") && selector.tier;
  return { role: selector.role, ...(said ? { tier: said } : {}) };
};

/** A row's own words, for a reader: an older row, or one of another version, may have none. */
export const ranOf = (row: Record<string, unknown>) => ({
  role: (MODEL_ROLES as readonly string[]).includes(String(row.role)) ? String(row.role) : null,
  model: text(row.model),
  effort: text(row.effort),
});
