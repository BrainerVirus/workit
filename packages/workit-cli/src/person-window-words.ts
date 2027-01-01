// What the window (person-window.ts) says of a change, in plain words. A value
// with no words here is shown as it is written, never left out: a yes is to all of it.
import path from "node:path";
import type { ApprovalRequest } from "@workit-dev/core/src/approvals/store";
import {
  DEFAULT_ENDPOINT,
  DEFAULT_GRANTS,
  DEFAULT_VERIFICATION,
  isGrantKind,
  type GrantKind,
} from "@workit-dev/core/src/autonomy";
import { canonical, type SealChange } from "@workit-dev/core/src/core/grant-seal";
import type { UninstallPlan } from "./admin/uninstall";
import type { WindowAsk } from "./person-window";

type Said = Pick<WindowAsk, "title" | "change">;

/** What a grant lets an agent do: as a question, and before its two values. */
export const GRANT_WORDS: Record<GrantKind, readonly [string, string]> = {
  push: ["pushing", "Pushing"],
  pr: ["opening pull requests", "Opening pull requests"],
  merge: ["merging", "Merging"],
  release: ["releasing", "Releasing"],
  rerun: ["running CI again", "Running CI again"],
};
const ON_OFF: Record<string, string> = {
  true: "allowed",
  false: "not allowed",
  verified: "allowed after an independent check",
};
const ASKS: Record<string, string> = { ask: "asks you", auto: "allowed", allow: "allowed" };
/** Each setting's name in words, and the words of its values. */
const SETTINGS: Record<string, readonly [string, Record<string, string>]> = {
  ...Object.fromEntries(
    Object.entries(GRANT_WORDS).map(([kind, [, name]]) => [kind, [name, ON_OFF] as const]),
  ),
  defaultEndpoint: [
    "Where agents stop",
    {
      commit: "at a local commit",
      pr: "at an open pull request",
      green: "at a pull request that is ready to merge",
      merged: "at a merged pull request",
    },
  ],
  verification: [
    "Who checks a change",
    {
      independent: "always somebody else",
      proportional: "it depends on the change",
      self: "the agent itself",
    },
  ],
  writes: ["Posting to YouTrack", ASKS],
  autoHosts: ["YouTrack sites where it may post without asking", {}],
  unreportedChecks: ["Merging a pull request whose CI never reported", ASKS],
  releaseNotes: [
    "Release notes",
    { review: "need your approval", auto: "written without your approval", off: "off" },
  ],
  glob: ["Used for", {}],
  vcs: ["Account", {}],
  remotes: ["Repositories it covers", {}],
  externalRepos: ["Other repositories whose issues agents may write to", {}],
  additiveRiskPaths: ["CI files where an added command skips the review", {}],
  autoApprove: ["What agents may do (older setting)", {}],
  releaseTagPrefix: ["What release tags start with", {}],
  branchPolicy: ["Branch rules for release tags", {}],
  profiles: ["Profiles, for release tags", {}],
  defaultProfile: ["Profile in use", {}],
  releaseTracks: ["Release lines", {}],
  releasePackages: ["Packages released on their own", {}],
};
/** What counts where a setting is not written down. */
const UNSET: Record<string, unknown> = {
  ...DEFAULT_GRANTS,
  defaultEndpoint: DEFAULT_ENDPOINT,
  verification: DEFAULT_VERIFICATION,
  writes: "ask",
  unreportedChecks: "ask",
  remotes: [],
  externalRepos: [],
  additiveRiskPaths: [],
  autoHosts: [],
};
const FORGES: Record<string, string> = { github: "GitHub", gitlab: "GitLab" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** `on GitHub as octo`, with anything else it names as written. */
const account = (vcs: Record<string, unknown>): string => {
  const { provider, account: name, host, ...rest } = vcs;
  return [
    ...(provider === undefined && host === undefined
      ? []
      : [`on ${FORGES[String(provider)] ?? String(host ?? provider)}`]),
    ...(host !== undefined && FORGES[String(provider)] ? [`(${String(host)})`] : []),
    ...(name === undefined ? [] : [`as ${String(name)}`]),
    ...Object.entries(rest).map(([key, value]) => `${key} ${String(value)}`),
  ].join(" ");
};

/** `isLegacy`: an older setting may say what is not written here, so it is not the default. */
const valueWords = (key: string, given: unknown, isLegacy = false): string => {
  const value =
    given === undefined && Object.hasOwn(UNSET, key) && !(isLegacy && isGrantKind(key))
      ? UNSET[key]
      : given;
  if (value === undefined) return "not set";
  if (key === "vcs" && isRecord(value)) return account(value);
  if (Array.isArray(value) && value.every((item) => typeof item === "string"))
    return value.length ? value.join(", ") : "none";
  if (typeof value === "object") return JSON.stringify(value);
  const words = SETTINGS[key]?.[1] ?? {};
  return Object.hasOwn(words, String(value)) ? (words[String(value)] ?? "") : String(value);
};

export const settingName = (key: string): string => SETTINGS[key]?.[0] ?? key;

/** `Merging: not allowed → allowed`. */
const settingChange = (key: string, from: unknown, to: unknown, isLegacy?: boolean): string => {
  const [was, now] = [valueWords(key, from, isLegacy), valueWords(key, to, isLegacy)];
  return `${settingName(key)}: ${was === now ? `${now}, as before` : `${was} \u2192 ${now}`}`;
};

/** The settings that hold others, one by one. */
const parts = (key: string, value: unknown): [string, unknown][] =>
  (key === "autonomy" || key === "youtrack") && isRecord(value) && Object.keys(value).length
    ? Object.entries(value)
    : [[key, value]];

/**
 * What a yes accepts, one line per setting that changes: the one place that
 * says it, for a seal and for every write. `subject`: the workspace that the
 * question names already.
 */
export const sealWords = (changes: readonly SealChange[], subject?: string): string[] =>
  changes.flatMap((change): string[] => {
    if (change.what === "order") return ["The order of the workspaces changed."];
    if (change.what === "removed") return [`${change.name}: removed`];
    if (change.what === "added") {
      const { glob, vcs, ...rest } = change.fields;
      const at = [
        ...(glob === undefined ? [] : [`used for ${valueWords("glob", glob)}`]),
        ...(vcs === undefined ? [] : [valueWords("vcs", vcs)]),
      ];
      return [
        `${change.name}: ${at.join(", ") || "added"}`,
        ...Object.entries(rest)
          .flatMap(([key, value]) => parts(key, value))
          .map(([key, value]) => `   ${SETTINGS[key]?.[0] ?? key}: ${valueWords(key, value)}`),
      ];
    }
    const { name, key, from, to, legacy } = change;
    const at = name === subject ? "" : `${name}: `;
    if (change.fresh)
      return parts(key, to).map(
        ([part, value]) => `${at}${settingName(part)}: ${valueWords(part, value)}`,
      );
    const nested = [from, to].some((side) => isRecord(side));
    const before = new Map(from === undefined && nested ? [] : parts(key, from));
    const after = new Map(to === undefined && nested ? [] : parts(key, to));
    return [...new Set([...before.keys(), ...after.keys()])]
      .filter((part) => canonical(before.get(part)) !== canonical(after.get(part)))
      .map((part) => `${at}${settingChange(part, before.get(part), after.get(part), legacy)}`);
  });

const HOSTS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  cursor: "Cursor",
  pi: "Pi",
};
export const hostWords = (hosts: readonly string[]): string =>
  hosts.map((host) => HOSTS[host] ?? host).join(", ");

/** `file` as the person writes it: `~` for their home. */
export const fileWords = (file: string, home: string | undefined): string =>
  home && file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;

/** What an uninstall does to each host; a part it leaves alone is not listed. */
export const uninstallWords = (plan: UninstallPlan, home: string | undefined): string[] =>
  plan.hosts.flatMap(({ host, actions }) =>
    actions.flatMap((action) => {
      const file = fileWords(action.path, home);
      switch (action.kind) {
        case "keep-foreign":
        case "unreadable":
        case "missing-executable":
        case "forget-ownership":
          return [];
        case "edit-json-remove":
        case "remove-rules":
          return [`${hostWords([host])}: take Workit's entries out of ${file}`];
        case "host-command":
          return [`${hostWords([host])}: run ${[action.command, ...action.args].join(" ")}`];
        default:
          return [`${hostWords([host])}: delete ${file}`];
      }
    }),
  );

const VERBS: Record<string, string> = {
  posts: "post",
  logs: "log",
  creates: "create",
  attaches: "attach",
  applies: "apply",
};
const imperative = (effect: string): string =>
  effect.replace(
    /(^|, then | and )(posts|logs|creates|attaches|applies)\b/gu,
    (_all, before: string, verb: string) => `${before}${VERBS[verb]}`,
  );
const upper = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** What one request does and where, then the text itself: no id, no hash, no clock. */
const requestWords = (request: ApprovalRequest): Said => {
  const { effect, target, subject } = request;
  const steps = /^on (\S+) at (.+?), in order: (.*)$/su.exec(effect);
  const known = !steps && imperative(effect) !== effect;
  const inEffect = (text: string): boolean => effect.includes(text);
  const { tracker } = target;
  const site = tracker?.startsWith("http") ? ` at ${new URL(tracker).host}` : "";
  const body = Object.entries(subject).flatMap(([key, value]): string[] => {
    const text = Array.isArray(value)
      ? value.map(String).join(", ")
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
    // The minutes and the day are in the sentence already.
    if (/^(?:minutes|date|time|commands)$/u.test(key) && inEffect(text)) return [];
    const shown = key === "attachments" ? text.replaceAll(/, sha256 [0-9a-f]+/gu, "") : text;
    const lines = shown.trimEnd().split(/\r?\n/u);
    return key === "comment" || key === "text" || key === "description"
      ? ["", ...lines]
      : [`${upper(key)}: ${lines[0]}`, ...lines.slice(1)];
  });
  if (steps)
    return {
      title: `change ${steps[1]} at ${steps[2]}?`,
      change: [...(steps[3] ?? "").split(/; (?=\d+\. )/u), ...body],
    };
  if (known) return { title: `${imperative(effect)}${site}?`, change: body };
  return { title: "allow this?", change: [request.action, upper(effect), ...body] };
};

/** What the person approves, from the stored requests. */
export const approvalWords = (requests: readonly ApprovalRequest[]): Said => {
  const said = requests.map(requestWords);
  const [only] = said;
  if (said.length === 1 && only) {
    const first = only.change.findIndex((line) => line !== "");
    return { ...only, change: only.change.slice(Math.max(first, 0)) };
  }
  return {
    title: `allow these ${said.length}?`,
    change: said.flatMap(({ title, change }, at) => [
      ...(at ? [""] : []),
      `${at + 1}. ${upper(title.slice(0, -1))}`,
      ...change,
    ]),
  };
};
