// The Workit OpenCode TUI plugin (dist/tui.js, the package's `./tui` export).
// Loading it only registers a command; `/workit-sessions` loads the picker and
// runs the workit CLI when it fires. The keymap layer lives inside an `app`
// slot render, as OpenCode's own `/btw` does: a layer made outside a component
// is disposed at once. Types are a local slice of @opencode/plugin/tui, whose
// JSX types need Solid, which Workit does not ship.
import type { SessionsDialog } from "./sessions";

interface KeymapLayer {
  readonly mode: "global";
  readonly commands: readonly {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly group: string;
    readonly palette: true;
    readonly slash: { readonly name: string };
    readonly run: () => Promise<void>;
  }[];
}

interface TuiContext {
  readonly keymap: { layer(factory: () => KeymapLayer): void };
  readonly ui: {
    readonly dialog: SessionsDialog;
    slot(claim: { readonly append: "app"; readonly render: () => null }): () => void;
  };
}

export default {
  id: "workit.tui",
  setup(context: TuiContext): void {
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
              slash: { name: "workit-sessions" },
              run: async () => (await import("./sessions")).showSessions(context.ui),
            },
          ],
        }));
        return null;
      },
    });
  },
};
