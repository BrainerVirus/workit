// Record each Workit skill load as a `skill.loaded` ledger row (for workit-retro).
// Every failure answers silently: hooks fail open.
import {
  WORKIT_METHOD_SKILLS,
  WORKIT_SKILL_ALIASES,
  type WorkitSkill,
} from "../core/skill-manifests";
import { appendHookObserved } from "../ledger";
import { loadedSkills } from "../ledger-queries";
import type { HookInput } from "./protocol";
import { inWorkitWorkspace } from "./raw-git";
import { readSessionMarker, sessionMarkerFile, updateSessionMarker } from "./session-marker";
import { segmentsOf, type ShellDialect } from "./shell-words";

/** The workit skill a loaded name refers to (`workit:shape`, `workit-shape`, `wk-shape`). */
const workitSkillOf = (name: string): WorkitSkill | null => {
  const bare = name.trim().replace(/^\//, "").toLowerCase();
  const alias = (WORKIT_SKILL_ALIASES as Record<string, WorkitSkill>)[bare];
  if (alias) return alias;
  const skill = bare.replace(/^workit:/, "workit-");
  return (WORKIT_METHOD_SKILLS as readonly string[]).includes(skill)
    ? (skill as WorkitSkill)
    : null;
};

const SKILL_FILE = /(?:^|[\\/])(workit-[a-z-]+)[\\/]SKILL\.md$/;

/** The workit skill whose SKILL.md a path names (a host's read tool). */
const skillFileIn = (file: string): string | null => SKILL_FILE.exec(file)?.[1] ?? null;

/** Commands that read a file for the agent: a shell-loaded skill is one of these on its SKILL.md. */
const READERS = new Set("cat sed head tail less more bat nl get-content gc type".split(" "));

/** The workit skill whose SKILL.md a shell command reads (Codex); never git, grep or an editor. */
export const skillReadIn = (command: string, dialect: ShellDialect = "posix"): string | null => {
  for (const { words } of segmentsOf(command, dialect)) {
    if (!READERS.has((words[0]?.split(/[\\/]/).at(-1) ?? "").toLowerCase())) continue;
    // `sed -i` edits the file; it does not load it.
    if (words.some((word) => /^(-i(\.\w+)?|--in-place(=.*)?)$/.test(word))) continue;
    for (const word of words.slice(1)) {
      const skill = skillFileIn(word);
      if (skill) return skill;
    }
  }
  return null;
};

/** Record that the session loaded a workit skill (`via`: the tool, a slash command, a file read). */
export function recordSkillLoad(
  input: HookInput,
  name: string,
  via: "tool" | "slash" | "read",
): void {
  try {
    const skill = workitSkillOf(name);
    const session = input.session.id;
    if (!skill || !session) return;
    if (!inWorkitWorkspace(input.cwd)) return;
    const file = sessionMarkerFile(input, session);
    if (!file) return;
    if (readSessionMarker(file).loaded.includes(skill)) return;
    updateSessionMarker(file, (marker) =>
      marker.loaded.includes(skill) ? marker : { ...marker, loaded: [...marker.loaded, skill] },
    );
    if (loadedSkills(input.cwd, session).has(skill)) return;
    appendHookObserved(input.cwd, {
      type: "skill.loaded",
      actor: { host: input.host, session, agentId: input.session.agentId },
      skill,
      via,
    });
  } catch {
    // Fail open.
  }
}
