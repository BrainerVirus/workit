// Descriptor drift guard: a descriptor's events say what workit registers on
// each host, so every event it marks native (or partial) must be registered
// in that host's hooks config or plugin source, and every hook a hook-process
// host registers must be one the descriptor maps. Host features workit leaves
// unregistered are recorded in docs/agents/hosts.md (Host parity), not here.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  CLAUDE_CODE_DESCRIPTOR,
  CODEX_DESCRIPTOR,
  OPENCODE_DESCRIPTOR,
  type HostDescriptor,
} from "@/packages/workit-core/src/hooks/index";

const PACKAGES = path.resolve(import.meta.dir, "../../../packages");
const read = (file: string) => readFileSync(path.join(PACKAGES, file), "utf8");

/** Event names a hooks.json registers (Claude Code and Codex share the `hooks` map shape). */
const hooksConfig = (file: string): Set<string> =>
  new Set(Object.keys((JSON.parse(read(file)) as { hooks: Record<string, unknown> }).hooks));

/** `ctx.<area>.hook("<name>", …)` registrations and `event.type === "<name>"`
 * subscriptions, named as the descriptor names them, plus the event types the
 * lifecycle the plugin hands every event to (`lifecycle.handleEvent`) reads. */
const opencodeHooks = (file: string, lifecycle: string): Set<string> =>
  new Set([
    ...[...read(file).matchAll(/\bctx\.(\w+)\.hook\("([\w.]+)"/g)].map(
      ([, area, name]) => `${area}.hook("${name}")`,
    ),
    ...[...read(file).matchAll(/\bevent\.type === "([\w.]+)"/g)].map(
      ([, name]) => `event("${name}")`,
    ),
    ...(read(file).includes("lifecycle.handleEvent(event)")
      ? [...read(lifecycle).matchAll(/\btype === "([\w.]+)"/g)].map(
          ([, name]) => `event("${name}")`,
        )
      : []),
  ]);

const HOSTS: Array<{
  descriptor: HostDescriptor;
  registered: Set<string>;
  /** Hook-process configs register nothing a descriptor does not map. */
  exhaustive: boolean;
}> = [
  {
    descriptor: CLAUDE_CODE_DESCRIPTOR,
    registered: hooksConfig("workit-claude-code/hooks/hooks.json"),
    exhaustive: true,
  },
  {
    descriptor: CODEX_DESCRIPTOR,
    registered: hooksConfig("workit-codex/hooks/hooks.json"),
    exhaustive: true,
  },
  // In-process plugins also subscribe to bookkeeping events that carry no
  // protocol event.
  {
    descriptor: OPENCODE_DESCRIPTOR,
    registered: opencodeHooks(
      "workit-opencode/src/v2/plugin.ts",
      "workit-opencode/src/v2/lifecycle.ts",
    ),
    exhaustive: false,
  },
];

/** A second hook of an event: a subagent that an API error ends sends `StopFailure` in place of `SubagentStop`. */
const ALSO = new Map([["SubagentStop", "StopFailure"]]);

/** The registered hook a native name refers to: OpenCode qualifies subagent uses with a suffix. */
const hookOf = (native: string) => native.replace(/ subagent$/, "");

test("every host descriptor marks native exactly the events workit registers on that host", () => {
  for (const { descriptor, registered, exhaustive } of HOSTS) {
    expect(registered.size, descriptor.host).toBeGreaterThan(0);
    const mapped = new Set<string>();
    for (const [kind, event] of Object.entries(descriptor.events)) {
      const usable = event.support === "native" || event.support === "partial";
      // A native name without support, or support without a name, is drift too.
      expect(event.native !== null, `${descriptor.host} ${kind}: native name iff usable`).toBe(
        usable,
      );
      if (!usable || event.native === null) continue;
      mapped.add(hookOf(event.native));
      mapped.add(ALSO.get(event.native) ?? event.native);
      expect(
        registered.has(hookOf(event.native)),
        `${descriptor.host} ${kind} → ${event.native} is not registered`,
      ).toBe(true);
    }
    if (exhaustive)
      for (const hook of registered)
        expect(
          mapped.has(hook),
          `${descriptor.host} registers ${hook} but maps no event to it`,
        ).toBe(true);
  }
});
