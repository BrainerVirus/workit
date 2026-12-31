// A lead session whose person left five hours ago; meanwhile a PR merged and the agent asked something.
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LEAD, standingRepo } from "../workit-core/hooks/standing-fixture";
import { fakeHost } from "./fake-host";

export const MODEL = { providerID: "openai", id: "gpt-6" };

/** Needs `WORKIT_STATE_DIR` in a folder of the test's own. */
export const awayHost = async (
  time?: { created: number; updated: number; busy?: number; idle?: number },
  model: Record<string, unknown> = MODEL,
  windows?: Parameters<typeof fakeHost>[4],
) => {
  const { root } = standingRepo();
  const store = path.join(root, ".git", "workit");
  const at = (ago: number) => new Date(Date.now() - ago * 60_000);
  const row = (ago: number, type: string, more = {}) =>
    `${JSON.stringify({
      v: 1,
      id: `${type}-${ago}`,
      at: at(ago).toISOString(),
      type,
      actor: { host: "opencode", session: LEAD, agentId: null },
      branch: null,
      head: null,
      observer: "workit_cli",
      ...more,
    })}\n`;
  for (const each of ["ledger", "hooks"]) mkdirSync(path.join(store, each), { recursive: true });
  writeFileSync(
    path.join(store, "ledger", "ledger.jsonl"),
    [
      row(300, "person.seen"),
      row(90, "pr.merged", { pr: 7, title: "fix(report): the last day counts" }),
      row(60, "needs.asked", {
        item: "a1b2c3d4e5f6",
        text: "Pick a color",
        recommend: "blue",
        via: "list",
      }),
    ].join(""),
  );
  mkdirSync(process.env.WORKIT_STATE_DIR!, { recursive: true });
  for (const each of [path.join(store, "hooks"), process.env.WORKIT_STATE_DIR!]) {
    writeFileSync(path.join(each, "person.seen"), "");
    utimesSync(path.join(each, "person.seen"), at(300), at(300));
  }
  const host = await fakeHost(root, LEAD, model, time ? { time } : {}, windows);
  // Without it the server names no model, and the plugin takes the way of the other providers.
  if (model !== MODEL) host.state.chosen = model;
  return { root, host };
};
