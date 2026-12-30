// The Workit OpenCode TUI plugin (dist/tui.js, the package's `./tui` export).
// Loading it registers commands and listens for a question for a password
// (secret.ts) and for a catch-up (catch-up.ts); `/wk-sessions` loads the picker and runs the workit CLI when
// it fires. The keymap layer lives inside an `app` slot render, as OpenCode's own `/btw` does: a layer made outside a component
// is disposed at once. Types are a local slice of @opencode/plugin/tui, whose
// JSX types need Solid, which Workit does not ship.
import { watchCatchUps, type CatchUpContext } from "./catch-up";
import { watchSecrets, type SecretContext } from "./secret";
import type { SessionsDialog } from "./sessions";

interface KeymapLayer {
  readonly mode: "global";
  readonly commands: readonly {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly group: string;
    readonly palette: true;
    readonly slash?: { readonly name: string; readonly aliases?: string[] };
    readonly run: () => Promise<void>;
  }[];
}

interface TuiContext {
  readonly client: {
    readonly session: {
      command(input: {
        readonly sessionID: string;
        readonly name: string;
        readonly text: string;
      }): Promise<unknown>;
    };
  };
  readonly keymap: { layer(factory: () => KeymapLayer): void };
  readonly ui: {
    readonly dialog: SessionsDialog;
    readonly router: { current(): { readonly type: string; readonly sessionID?: string } };
    slot(claim: { readonly append: "app"; readonly render: () => null }): () => void;
  };
}

export default {
  id: "workit.tui",
  setup(
    context: TuiContext & ((SecretContext & CatchUpContext) | { client?: undefined }),
  ): () => void {
    context.ui.slot({
      append: "app",
      render: () => {
        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "workit.sessions",
              title: "Workit sessions",
              description: "List Claude Code, Codex and OpenCode sessions from Workit's index",
              group: "Workit",
              palette: true,
              // The name up to 5.0.1; a row shows it only to someone who types it.
              slash: { name: "wk-sessions", aliases: ["workit-sessions"] },
              run: async () => (await import("./sessions")).showSessions(context.ui),
            },
            {
              // Its slash is the server's own command, which every app of OpenCode lists.
              id: "workit.next-model",
              title: "Workit: go on with the next model",
              description:
                "At a usage limit: the next model of models.lead goes on, and its provider gets the whole conversation",
              group: "Workit",
              palette: true,
              run: async () => {
                const { sessionID } = context.ui.router.current();
                if (sessionID)
                  await context.client.session.command({
                    sessionID,
                    name: "wk-next-model",
                    text: "",
                  });
              },
            },
          ],
        }));
        return null;
      },
    });
    // An older host has no RPC, and its server part no tool that asks.
    if (typeof context.client?.rpc !== "function") return () => {};
    const stops = [watchSecrets(context), watchCatchUps(context)];
    return () => stops.forEach((stop) => stop());
  },
};
