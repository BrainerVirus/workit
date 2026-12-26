// Skill routing at the moment it matters. The session-start contract names a
// trigger for each skill, but in a long or compacted session that table loses
// weight and agents act without loading the skill. Three deterministic aids,
// inside a Workit workspace only:
//   - a prompt that asks for a skill's work in so many words gets one
//     advisory line naming the skill;
//   - a delivery command (push, PR create or merge, CI wait) gets one line
//     naming workit-ship;
//   - each skill load is recorded as a `skill.loaded` ledger row, so a nudge
//     stops once the skill is loaded and workit-retro can count skill use.
// A session is nudged about one skill at most once (a marker per session
// in the workspace store), never in a subagent, never once it loaded the skill.
// Every failure answers "no nudge": hooks fail open.
import {
  skillLoadWording,
  WORKIT_METHOD_SKILLS,
  WORKIT_SKILL_ALIASES,
  type SkillHost,
  type WorkitSkill,
} from "../core/skill-manifests";
import { appendHookObserved } from "../ledger";
import type { HookDecision, HookInput, HostId } from "./protocol";
import { inWorkitWorkspace, rawDelivery, rawGitPre, workitInvocations } from "./raw-git";
import { readSessionMarker, sessionMarkerFile, updateSessionMarker } from "./session-marker";
import { segmentsOf, type ShellDialect } from "./shell-words";
import { loadedSkills } from "../ledger-queries";

/** Skills the user starts; a nudge says to offer them, never to load them. */
const USER_INVOKED: ReadonlySet<WorkitSkill> = new Set(["workit-retro", "workit-architecture"]);

const SKILL_HOST: Record<HostId, SkillHost> = {
  claude_code: "claude-code",
  opencode: "opencode",
  codex_cli: "codex",
  codex_desktop: "codex",
  antigravity_cli: "antigravity",
  antigravity_t3: "antigravity",
};

/**
 * Prompt phrasings that ask for a skill's work. The contract's single-word
 * triggers (plan, build, merge, CI) are for the model's judgment; a hook
 * cannot tell "plan the cache" from "what's in the plan?", so it matches
 * phrases only. Ordered by precedence: a broken thing is debug work before
 * it is a feature or a plan.
 */
const PROMPT_INTENTS = (
  [
    [
      "debug",
      /\b(flaky|regressed|(is|introduced) a regression|regression (in|after|since|from)|(is|are|got|looks) broken|debug (this|it|the|why)|fix (the|this|a) bug)\b/i,
    ],
    [
      "continue",
      /\b(pick up where|where (were|did) we|resume (the|this|my|our|work|where)|hand ?off)\b/i,
    ],
    [
      "review",
      /\b(blast radius|code review|review (the|this|my|PR|pr|#\d+|branch|diff|changes))\b/i,
    ],
    [
      "ship",
      /\b(ship (it|this|the)|babysit|open (a|the) (PR|pr|MR|mr)(?=\s*$|\s+(for|to|on|with|and|against|into|from|after|once)\b|[.!,;])|merge (the|this|my) (PR|pr|MR|mr|branch)|(get|until|make) CI (is )?green)\b/i,
    ],
    ["bdd", /\b(BDD|TDD|acceptance criteria|Given\/When\/Then)(?![\w/])/],
    ["test-audit", /\b(test audit|audit the tests|tautolog\w*|weak tests)\b/i],
    ["deslop", /\b(deslop|slop|dead code)\b/i],
    ["fanout", /\b(fan( |-)?out|parallelize|parallel agents|agent swarm|swarm of agents)\b/i],
    ["verify-app", /\b(verify the app|smoke test|prove it works)\b/i],
    ["retro", /\b((a|the) retro(?![-\w]|\.\w)|retrospective)/i],
    ["architecture", /\b(deepen (the )?modules|architecture (review|pass|audit))\b/i],
    [
      "shape",
      /\b(brainstorm\w*|grill me|should we|let'?s plan|plan (out|how|the|a|for)|(write|draft) (a|the) spec)\b/i,
    ],
    [
      "implement",
      /\b(implement (the|this|a|it)|add (a|the) feature|build (a|an|the) (new )?(feature|command|verb|page|endpoint|component|cli|tool))\b/i,
    ],
  ] as const
).map(([name, pattern]): [WorkitSkill, RegExp] => [`workit-${name}`, pattern]);

/** The workit skill a loaded name refers to (`workit:shape`, `workit-shape`, `wk-shape`). */
export const workitSkillOf = (name: string): WorkitSkill | null => {
  const bare = name.trim().replace(/^\//, "").toLowerCase();
  const alias = (WORKIT_SKILL_ALIASES as Record<string, WorkitSkill>)[bare];
  if (alias) return alias;
  const skill = bare.replace(/^workit:/, "workit-");
  return (WORKIT_METHOD_SKILLS as readonly string[]).includes(skill)
    ? (skill as WorkitSkill)
    : null;
};

/** Quoted text: a code block, `code`, "…", “…” or a 'word' (not an apostrophe). */
const QUOTED = /```[\s\S]*?```|["`“][^"`”\n]*["`”]|\B'[^'\n]*'\B/g;

/** A clause about the agent's own conduct, up to the next clause: it names a trigger, never asks. */
const COMPLAINT = /\b(why \w+ you|you keep|stop \w+ing)\b.*?(?=\b(and|but)\b|[?.,;\n]|$)/gi;

/** The skill a prompt asks for, by precedence, with the phrase that did. */
export const promptTrigger = (prompt: string): { skill: WorkitSkill; trigger: string } | null => {
  // Quoted words are mentioned, not asked with; a complaint about asking is no shape request (#792).
  let asking = false;
  const text = prompt
    .slice(0, 4000)
    .replace(QUOTED, " ")
    .replace(COMPLAINT, (clause) => ((asking ||= /ask|quest/i.test(clause)), " "));
  for (const [skill, pattern] of PROMPT_INTENTS) {
    const match = !(asking && skill === "workit-shape") && pattern.exec(text);
    if (match) return { skill, trigger: match[1] ?? match[0] };
  }
  return null;
};

const SKILL_FILE = /(?:^|[\\/])(workit-[a-z-]+)[\\/]SKILL\.md$/;

/** The workit skill whose SKILL.md a path names (a host's read tool). */
export const skillFileIn = (file: string): string | null => SKILL_FILE.exec(file)?.[1] ?? null;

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
    // Fail open: a lost row only means a later nudge or a retro miscount.
  }
}

/** The nudge for `skill` once per session: null when it was nudged or loaded. */
const nudgeOnce = (
  input: HookInput,
  session: string,
  skill: WorkitSkill,
  line: string,
): string | null => {
  const file = sessionMarkerFile(input, session);
  if (!file) return null;
  const marker = readSessionMarker(file);
  if (marker.nudged.includes(skill) || marker.loaded.includes(skill)) return null;
  if (loadedSkills(input.cwd, session).has(skill)) return null;
  let mine = false;
  updateSessionMarker(file, (fresh) => {
    mine = !fresh.nudged.includes(skill) && !fresh.loaded.includes(skill);
    return mine ? { ...fresh, nudged: [...fresh.nudged, skill] } : fresh;
  });
  return mine ? line : null;
};

const nudgeText = (input: HookInput, skill: WorkitSkill, why: string): string =>
  `Workit: ${why} looks like ${skill} work${
    USER_INVOKED.has(skill)
      ? `, which the user starts; offer it (/${skill.replace(/^workit-/, "wk-")}) rather than loading it.`
      : `; if it is, ${skillLoadWording(SKILL_HOST[input.host], skill)} first.`
  }`;

/** A skill the prompt already loads: `/wk-shape`, `/workit:shape`, Pi's expanded
 * `/skill:` block, or OpenCode's rewritten `/wk-*` command. */
const promptLoads = (prompt: string): string | null =>
  /^\s*\/(?:skill:)?([\w:-]+)/.exec(prompt)?.[1] ??
  /^\s*<skill name="([\w:-]+)"/.exec(prompt)?.[1] ??
  /^\s*Load the (workit-[a-z-]+) skill with the skill tool\b/.exec(prompt)?.[1] ??
  null;

/**
 * A prompt that relays another agent's words, not the user's: Claude Code
 * delivers subagent hand-backs, teammate messages and background-task
 * notifications through UserPromptSubmit. A reviewer's report that says
 * "regressed" is not a request for workit-debug.
 */
export const relayedMessage = (prompt: string): boolean =>
  /^\s*(Another Claude session sent a message\b|<agent-message\s+from=|\[SYSTEM NOTIFICATION\b|<task-notification>)/.test(
    prompt,
  );

/**
 * What the person wrote themselves: Claude Code (2.1.358) puts pasted text in
 * `<pasted_content id="…">` blocks. Only the tag with the same id closes one,
 * so a pasted page cannot; one without an end goes on to the end.
 */
export const ownWords = (prompt: string): string =>
  prompt.replace(/<pasted_content(?=[\s>])([^>]*)>[^]*?(?:<\/pasted_content\1>|$)/g, " ");

/** A main session's prompt in a Workit workspace: one advisory line naming the skill it asks for. */
export function promptNudge(input: HookInput, prompt: string | null | undefined): string | null {
  try {
    const session = input.session.id;
    if (!prompt || !session || input.session.agentId || relayedMessage(prompt)) return null;
    const loads = promptLoads(prompt);
    if (loads) {
      // The prompt already loads its skill; record it, never nudge.
      recordSkillLoad(input, loads, "slash");
      return null;
    }
    const hit = promptTrigger(ownWords(prompt));
    if (!hit || !inWorkitWorkspace(input.cwd)) return null;
    return nudgeOnce(
      input,
      session,
      hit.skill,
      nudgeText(input, hit.skill, `this request ("${hit.trigger}")`),
    );
  } catch {
    return null;
  }
}

const WORKIT_DELIVERY = /^(pr (create|merge)|ci wait|git push)\b/;
/** Does the command run a workit delivery verb (also inside `bash -c '…'`), never help or a dry run? */
const runsWorkitDelivery = (command: string, dialect: ShellDialect): boolean =>
  workitInvocations(command, dialect).some(
    (args) =>
      !args.some((arg) => arg === "--help" || arg === "-h" || arg === "--dry-run") &&
      WORKIT_DELIVERY.test(args.join(" ")),
  );

/**
 * Does the command deliver in a Workit workspace: a push, a PR/MR create or
 * merge, or a CI wait (never help or a dry run)?
 */
export const isDeliveryCommand = (
  cwd: string,
  command: string,
  dialect: ShellDialect = "posix",
): boolean =>
  rawDelivery(cwd, command, dialect) ||
  (runsWorkitDelivery(command, dialect) && inWorkitWorkspace(cwd));

/** A delivery command in a main session that has not loaded workit-ship. */
export function shipNudge(input: HookInput, command: string): string | null {
  try {
    const session = input.session.id;
    if (!session || input.session.agentId) return null;
    const dialect = input.event.kind === "shell.pre" ? (input.event.dialect ?? "posix") : "posix";
    if (!isDeliveryCommand(input.cwd, command, dialect)) return null;
    return nudgeOnce(
      input,
      session,
      "workit-ship",
      nudgeText(input, "workit-ship", "this delivery step"),
    );
  } catch {
    return null;
  }
}

/** `decision` with `line` added: a context grows by a line, `none` becomes one. */
export const withContextLine = (decision: HookDecision, line: string | null): HookDecision => {
  if (!line) return decision;
  if (decision.kind === "none") return { kind: "context", text: line };
  if (decision.kind === "context") return { ...decision, text: `${decision.text}\n${line}` };
  return decision;
};

/** Hosts whose shell nudge rides on the tool result: the raw-git nudge plus the ship line. */
export const shellNudge = (input: HookInput, command: string): HookDecision =>
  withContextLine(rawGitPre(input, command), shipNudge(input, command));
