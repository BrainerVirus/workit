// JSON Schemas for the hand-edited config files (#614), generated from the
// zod schemas Workit validates with so the editor schema cannot drift from
// what Workit enforces. Fields Workit reads leniently on purpose (D17: an
// older Workit tolerates a newer value) stay z.unknown() at runtime and get
// an editor-only definition here, so completion offers their allowed values.
// The editor schemas are stricter than the readers: an unknown key or a bad
// value is underlined, while Workit itself still warns and falls back.
// `bun run write:schemas` writes packages/workit-core/schemas/; a test fails
// when a committed schema is stale.
import { z } from "zod";
import { DEFAULT_ENDPOINTS } from "../autonomy";
import { BREAK_MODES } from "../breaks";
import { SECRET_FIELD_MODES } from "./secret/setting";
import { CATCH_UP_MODES, COMMIT_PRESETS, LOCALE_RE, PRESETS, UPDATES_MODES } from "./config";
import { IDLE_MODES } from "./procs-idle";
import { MODEL_ROLES, MODEL_TIERS, REVIEW_TIERS, WHEN_USED_UP } from "./role-models";
import {
  CHANGELOG_MODES,
  CLEANUP_MODES,
  DELEGATION_MODES,
  DOCS_MODES,
  FANOUT_DEPS_MODES,
  MODEL_HOST_KEYS,
  PR_TEMPLATE_MODES,
  RELEASE_NOTES_MODES,
  TRUNK_CI_MODES,
  UNREPORTED_CHECKS_MODES,
  branchPreset,
  commitPreset,
  modelRoles,
  nonBlank,
  releaseTrackSchema,
} from "./workspaces";
import { MODEL_ROLES_DESCRIPTION, describedWorkspacesFileSchema } from "./workspace-descriptions";
import { described } from "./zod-mini";

export const CONFIG_SCHEMA_FILES = [
  "workspaces.json",
  "config.json",
  "vcs.json",
  "youtrack.json",
] as const;
export type ConfigSchemaFile = (typeof CONFIG_SCHEMA_FILES)[number];

export const CONFIG_SCHEMA_BASE_URL = "https://unpkg.com/@workit-dev/core/schemas/";

/** The published URL of a config file's schema, what `"$schema"` points at. */
export const configSchemaUrl = (file: ConfigSchemaFile): string =>
  `${CONFIG_SCHEMA_BASE_URL}${file}`;

export const isConfigSchemaFile = (name: string): name is ConfigSchemaFile =>
  (CONFIG_SCHEMA_FILES as readonly string[]).includes(name);

/**
 * `document` with `"$schema"` as its first key: the user's own value when it
 * has one, else the published schema of `file`.
 */
export const withSchemaRef = <T extends Record<string, unknown>>(
  file: ConfigSchemaFile,
  document: T,
): T & { $schema: unknown } => {
  const { $schema, ...rest } = document;
  return {
    $schema: $schema === undefined ? configSchemaUrl(file) : $schema,
    ...rest,
  } as unknown as T & {
    $schema: unknown;
  };
};

type JsonSchema = Record<string, unknown>;

const NO_REQUESTS = "the verb `requests` is gone since 5.1";

/** Settings that nothing reads any more, by the end of their path, and why. */
const REMOVED_SETTINGS: Partial<Record<ConfigSchemaFile, Record<string, string>>> = {
  "workspaces.json": {
    requests: NO_REQUESTS,
    "models.enforce": "a model named on a spawn always wins",
    "models.allowLeadOverride": "a model named on a spawn always wins",
    "fanout.tierModels": "models.roles.implementer.<tier> names a tier's model",
  },
  "config.json": {
    requests: NO_REQUESTS,
    requestsModels: NO_REQUESTS,
  },
};

/** The removed setting that writing `value` at `keyPath` of `file` would set, or null. */
export const removedSetting = (
  file: ConfigSchemaFile,
  keyPath: readonly string[],
  value: unknown,
): { key: string; why: string } | null => {
  for (const [key, why] of Object.entries(REMOVED_SETTINGS[file] ?? {})) {
    const parts = key.split(".");
    if (!keyPath.slice(0, parts.length).every((part, at) => part === parts[at])) continue;
    let inner = value;
    for (const part of parts.slice(keyPath.length))
      inner =
        inner && typeof inner === "object" && Object.hasOwn(inner, part)
          ? (inner as Record<string, unknown>)[part]
          : null;
    if (inner !== null) return { key, why };
  }
  return null;
};

/** The removed settings of `file` directly under `parent`, for an editor to strike through. */
const removedUnder = (file: ConfigSchemaFile, parent: string): Record<string, JsonSchema> =>
  Object.fromEntries(
    Object.entries(REMOVED_SETTINGS[file] ?? {}).flatMap(([key, why]) => {
      const parts = key.split(".");
      const name = parts.pop() ?? key;
      return parts.join(".") === parent
        ? [[name, { deprecated: true, description: `No longer read, ignored: ${why}.` }]]
        : [];
    }),
  );

const string = (description?: string): JsonSchema => ({
  type: "string",
  ...(description ? { description } : {}),
});
const enumOf = (values: readonly string[]): JsonSchema => ({
  type: "string",
  enum: [...values],
});
const closed = (properties: Record<string, JsonSchema>, required?: string[]): JsonSchema => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});

/** A repo-relative path or glob: not absolute, no drive letter, no `..` segment. */
const REPO_PATH = String.raw`^(?![\\/]|[A-Za-z]:)(?!(?:.*[\\/])?\.\.(?:[\\/]|$)).*\S`;
const repoPath = (description: string, suffix = ""): JsonSchema => ({
  type: "string",
  pattern: suffix ? `${REPO_PATH}.*${suffix}$` : REPO_PATH,
  description,
});
const nonBlankString: JsonSchema = { type: "string", pattern: String.raw`\S` };

const perHost = (leaf: JsonSchema): JsonSchema =>
  closed(Object.fromEntries(MODEL_HOST_KEYS.map((host) => [host, leaf])));
const perTier = (value: JsonSchema): JsonSchema =>
  closed(Object.fromEntries(MODEL_TIERS.map((tier) => [tier, value])));
const perJudgeTier = (value: JsonSchema): JsonSchema =>
  closed(Object.fromEntries(REVIEW_TIERS.map((tier) => [tier, value])));
const ref = (name: string): JsonSchema => ({ $ref: `#/definitions/${name}` });

/** Shared editor fragments, referenced by `$ref` so the schema stays small. */
const DEFINITIONS: Record<string, JsonSchema> = {
  modelLeaf: {
    anyOf: [
      { ...nonBlankString, description: "A model name." },
      closed(
        {
          model: string("The model name."),
          effort: string("The reasoning effort; on OpenCode the model's variant."),
        },
        ["model"],
      ),
    ],
  },
  modelList: {
    type: "array",
    minItems: 1,
    items: ref("modelLeaf"),
    description:
      "Models in fallback order: the first whose provider has not hit its usage limit runs.",
  },
  roleModel: {
    anyOf: [
      ref("modelLeaf"),
      ref("modelList"),
      perHost({ anyOf: [ref("modelLeaf"), ref("modelList")] }),
      {
        type: "array",
        minItems: 1,
        items: { anyOf: [ref("modelLeaf"), perHost(ref("modelLeaf"))] },
        description:
          "Models in fallback order, each for every host or per host: the first whose provider has not hit its usage limit runs.",
      },
    ],
  },
};

// The workspaces schemas with their editor descriptions (core/workspace-descriptions.ts).
const workspacesFileSchema = describedWorkspacesFileSchema();
const entryObject = workspacesFileSchema.shape.workspaces._zod.def.innerType._zod.def.element;
const entry = entryObject.shape;

/** `models`: the roles (from `modelRoles`), the lead's own model and what a usage limit does. */
const ROLES_EDITOR = closed(
  Object.fromEntries(
    MODEL_ROLES.map((role) => [
      role,
      role === "implementer"
        ? perTier(ref("roleModel"))
        : role === "verifier" || role === "reviewer"
          ? { anyOf: [ref("roleModel"), perJudgeTier(ref("roleModel"))] }
          : ref("roleModel"),
    ]),
  ),
);
const MODELS_EDITOR = closed({
  roles: { ...ROLES_EDITOR, description: MODEL_ROLES_DESCRIPTION },
  lead: {
    ...ref("roleModel"),
    description:
      "The lead's own model per host, or a list in fallback order; advisory: Workit starts no session on it. At a usage limit it names the next one, and on OpenCode `whenUsedUp` lets the session go on with it.",
  },
  whenUsedUp: {
    enum: [...WHEN_USED_UP],
    description:
      "OpenCode, when the session's subscription is nearly used up or at its limit: ask (default) shows one line; auto tidies the session up while it still can, goes on with the next model of `lead` that has room and comes back after the reset. The whole conversation then goes to that model's provider, and a model that is paid per use costs money: name only those you want for both. off does nothing, and on every host Workit's notes, `workit models show` and `workit doctor` then advise no other model.",
  },
  limitWindow: {
    anyOf: [
      { type: "string", pattern: String.raw`^\s*(\d+(\.\d+)?\s*[dhms]\s*)+$` },
      { type: "number", exclusiveMinimum: 0 },
    ],
    description:
      "How long a provider stays exhausted after a usage limit that names no reset time: a duration (5h, 1d 12h) or hours (default 5h).",
  },
  ...removedUnder("workspaces.json", "models"),
});

/** Editor-only definitions for the leniently read fields, keyed by their zod def. */
const EDITOR_DEFINITIONS = new Map<unknown, JsonSchema>([
  [entry.defaultEndpoint, enumOf(DEFAULT_ENDPOINTS)],
  [entry.delegation, enumOf(DELEGATION_MODES)],
  [entry.cleanup, enumOf(CLEANUP_MODES)],
  [
    entry.feedback,
    {
      anyOf: [
        enumOf(["on", "off"]),
        closed({ account: string("The GitHub login `workit feedback --post` uses.") }),
      ],
    },
  ],
  [entry.changelog, enumOf(CHANGELOG_MODES)],
  [entry.docs, enumOf(DOCS_MODES)],
  [
    entry.docsPaths,
    {
      anyOf: [
        repoPath("A repo-relative user documentation path or glob."),
        {
          type: "array",
          minItems: 1,
          items: repoPath("A repo-relative user documentation path or glob."),
        },
      ],
    },
  ],
  [
    entry.changelogPath,
    {
      anyOf: [
        repoPath("A repo-relative changelog path or glob."),
        {
          type: "array",
          minItems: 1,
          items: repoPath("A repo-relative changelog path or glob."),
        },
      ],
    },
  ],
  [
    entry.prTemplate,
    {
      anyOf: [
        enumOf(PR_TEMPLATE_MODES),
        repoPath("A repo-relative path to one .md template.", String.raw`\.[mM][dD]`),
      ],
    },
  ],
  [entry.releaseNotes, enumOf(RELEASE_NOTES_MODES)],
  [entry.releaseNotesLocale, { type: "string", pattern: LOCALE_RE.source }],
  [entry.trunkCi, enumOf(TRUNK_CI_MODES)],
  [entry.unreportedChecks, enumOf(UNREPORTED_CHECKS_MODES)],
  [
    entry.releasePackages,
    {
      type: "object",
      propertyNames: { pattern: String.raw`^\S(.*\S)?$` },
      additionalProperties: closed({
        tagNamespace: {
          type: "string",
          pattern: String.raw`^[A-Za-z@]([\w.@/+-]*[A-Za-z_.@/+-])?$`,
          description:
            "This package's tag prefix (default `<name>@`): its tags are `<tagNamespace><version>`.",
        },
        changelogPath: repoPath("This package's changelog, repo-relative."),
      }),
    },
  ],
  [releaseTrackSchema.shape.releaseNotes, enumOf(RELEASE_NOTES_MODES)],
  [entry.vcs._zod.def.innerType.shape.host, nonBlankString],
  [entry.issues._zod.def.innerType.shape.relation, enumOf(["closes", "refs"])],
  [entry.issues._zod.def.innerType.shape.repo, string("owner/name")],
  [entry.issues._zod.def.innerType.shape.host, nonBlankString],
  [entry.fanout._zod.def.innerType.shape.deps, enumOf(FANOUT_DEPS_MODES)],
  [
    entry.fanout._zod.def.innerType.shape.installTimeout,
    {
      type: "string",
      // What parseDuration (duration.ts) reads: `90s`, `10m`, `1h30m`, `45 minutes`, bare seconds.
      pattern: String.raw`^\s*(?:\d+(?:\.\d+)?\s*|(?:\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\s*)+)$`,
    },
  ],
  [modelRoles, ROLES_EDITOR],
  ...[entry.models._zod.def.innerType, workspacesFileSchema.shape.models._zod.def.innerType].map(
    (models): [unknown, JsonSchema] => [models, MODELS_EDITOR],
  ),
  [
    entry.resources,
    closed({
      slots: {
        type: "integer",
        minimum: 1,
        maximum: 64,
        description: "How many heavy checks may run at once on this machine.",
      },
      scope: {
        type: "boolean",
        description: "False turns the systemd scope off (the lease still applies).",
      },
      heavy: {
        type: "array",
        items: { type: "string" },
        description: "Named checks that are heavy.",
      },
      light: {
        type: "array",
        items: { type: "string" },
        description: "Named checks that never take the lease.",
      },
      memoryMax: {
        type: ["string", "number"],
        description:
          'MemoryMax of a heavy check\'s scope: a percent of RAM ("40%") or a size ("8G").',
      },
      cpuQuota: {
        type: ["string", "number"],
        description: "CPUQuota of a heavy check's scope.",
      },
      wait: {
        type: ["number", "string"],
        description: "How long a heavy check waits for the lease (seconds, or a duration).",
      },
    }),
  ],
]);

const configFileSchema = z
  .object({
    locale: z
      .string()
      .regex(LOCALE_RE)
      .optional()
      .describe("The language of Workit's prompts and drafts, e.g. en or es-419."),
    localeOptions: z.array(z.string()).optional().describe("The locales the setup wizard offers."),
    branchPolicy: z
      .object({
        preset: described(
          branchPreset,
          "The branch model: gitflow, github-flow, trunk-based or custom.",
        ),
        allowed: z
          .array(z.string())
          .optional()
          .describe("Branch name globs a new branch must match."),
        protected: z.array(z.string()).optional().describe("Branches nobody commits to directly."),
      })
      .strict()
      .optional()
      .describe("The global branch policy; a workspace's `branchPolicy` overrides it."),
    commitPolicy: z
      .object({
        preset: described(commitPreset, "The commit message flavor, e.g. conventional."),
        pattern: z
          .string()
          .optional()
          .describe("A regular expression every commit subject must match."),
      })
      .strict()
      .optional()
      .describe("The global commit policy; a workspace's `commitPolicy` overrides it."),
    updates: z
      .enum(UPDATES_MODES as [string, ...string[]])
      .optional()
      .describe(
        "How an interactive launch handles a newer release: prompt (default), auto or off. Set with `workit upgrade --set-updates`.",
      ),
    catchUp: z
      .enum(CATCH_UP_MODES)
      .optional()
      .describe(
        "Whether the overview of `workit catch-up` shows by itself: auto (default) at your first message after 30 minutes away in which the agent worked 20 or more, a PR merged, a release came out or it asked you something, off never. Set with `workit catch-up --set`.",
      ),
    breaks: z
      .union([
        z.enum(BREAK_MODES),
        z
          .object({
            default: z.enum(BREAK_MODES).optional().describe("The mode of every other workspace."),
            workspaces: z
              .record(z.string(), z.enum(BREAK_MODES))
              .describe("The mode of a workspace, by its name in workspaces.json."),
          })
          .strict(),
      ])
      .optional()
      .describe(
        "What happens in a long OpenCode session at a good moment to compact it: auto (default) compacts it, ask shows one line, off does nothing. Set with `workit breaks --set`.",
      ),
    breaksSetAt: z
      .string()
      .optional()
      .describe(
        "When `workit breaks --set` last ran; it writes this. A session where Workit stopped after two failed compactions tries again after it.",
      ),
    secretField: z
      .enum(SECRET_FIELD_MODES)
      .optional()
      .describe(
        "Whether an agent in OpenCode may ask you to type a password, token or login code for one command into a hidden field: on (default) or off, where it gives you the command to run yourself.",
      ),
    idleServers: z
      .enum(IDLE_MODES)
      .optional()
      .describe(
        "What happens to a server or stack of an agent's session that nobody used for 2 hours, its session idle too: report (default) names it, on stops it, off does not look.",
      ),
    delegation: z
      .object({
        maxDepth: z
          .union([z.literal(1), z.literal(2)])
          .optional()
          .describe(
            "Maximum subagent delegation depth: 2 (default: a worker may start helpers within its worktree and scope; a verifier's or reviewer's helper only reads) or 1 (opt out: direct children of the lead only).",
          ),
      })
      .strict()
      .optional()
      .describe("Nested subagent delegation settings (default maxDepth 2; opt out with 1)."),
    telemetry: z
      .object({
        dir: z
          .string()
          .regex(/\S/u)
          .optional()
          .describe("Local folder destination for anonymous daily rollup files (`dir:<path>`)."),
        github: z
          .string()
          .regex(/\S/u)
          .optional()
          .describe(
            "GitHub repository (`<owner>/<repo>`) for anonymous daily rollup files (`github:<owner>/<repo>`).",
          ),
        account: z
          .string()
          .regex(/\S/u)
          .optional()
          .describe("GitHub login required when syncing rollups to `telemetry.github`."),
      })
      .strict()
      .optional()
      .describe(
        "Optional cross-machine anonymous counter sync settings (`workit stats sync --setup`). Off when unset.",
      ),
  })
  .strict();

// vcs.json and youtrack.json predate Workit's typed readers and are read key
// by key, so their editor schemas leave unknown keys alone.
const forgeHost = (kind: string) =>
  z
    .object({
      host: z.string().optional().describe(`The ${kind} host, for a self-hosted server.`),
      apiUrl: z.string().optional().describe(`The ${kind} API URL.`),
      tokenFile: z.string().optional().describe(`A file holding the ${kind} token.`),
    })
    .passthrough()
    .optional();
const vcsFileSchema = z
  .object({
    provider: z
      .enum(["github", "gitlab"])
      .optional()
      .describe("The forge when no workspace or remote names one."),
    defaultTargetBranch: z
      .string()
      .optional()
      .describe(
        "The branch PRs target when neither the workspace nor its branch preset names one.",
      ),
    github: forgeHost("GitHub").describe("GitHub settings."),
    gitlab: forgeHost("GitLab").describe("GitLab settings."),
    pr: z
      .object({
        squashOnMerge: z.boolean().optional(),
        removeSourceBranch: z.boolean().optional(),
        pushBranch: z.boolean().optional(),
        confirmSkip: z.boolean().optional(),
      })
      .passthrough()
      .optional()
      .describe("PR style defaults."),
  })
  .passthrough();
const youtrackFileSchema = z
  .object({
    baseUrl: z.string().optional().describe("The YouTrack URL (required to use YouTrack)."),
    tokenFile: z
      .string()
      .optional()
      .describe("Obsolete: Workit reaches YouTrack only through ytrack and ignores this key."),
    locale: z.string().optional().describe("The language of issue updates."),
    timezone: z
      .string()
      .optional()
      .describe("The IANA timezone that decides a work item's day; default the process timezone."),
    meetingIssue: z.string().optional().describe("The issue meeting time is logged on."),
    meetingIssues: z
      .record(
        z.string(),
        z
          .object({
            issue: z.string().optional(),
            label: z.string().optional(),
            workItemText: z.string().optional(),
            url: z.string().optional(),
          })
          .passthrough(),
      )
      .optional()
      .describe("Named meetings, each with its issue, label, work item text and URL."),
    meetingWorkItemText: z
      .string()
      .optional()
      .describe("The work item text for meeting time (default Meetings)."),
    tokenDefaults: z
      .object({
        name: z.string().optional(),
        description: z.string().optional(),
        scopes: z.array(z.string()).optional(),
        profileTab: z.string().optional(),
      })
      .passthrough()
      .optional()
      .describe("Obsolete: Workit no longer creates YouTrack tokens and ignores this key."),
  })
  .passthrough();

/** Objects whose unknown keys stay allowed in the closed files' editor schemas. */
const OPEN_OBJECTS = new Set<unknown>([
  entry.branchPolicy._zod.def.innerType.shape.prefixes._zod.def.innerType._zod.def,
  releaseTrackSchema.shape.naming._zod.def.innerType._zod.def,
]);

const SOURCES: Record<ConfigSchemaFile, { schema: z.core.$ZodType; title: string; open?: true }> = {
  "workspaces.json": {
    schema: workspacesFileSchema,
    title: "Workit workspaces (workspaces.json in the Workit config dir)",
  },
  "config.json": {
    schema: configFileSchema,
    title: "Workit config (config.json in the Workit config dir)",
  },
  "vcs.json": {
    schema: vcsFileSchema,
    title: "Workit forge settings (vcs.json in the Workit config dir)",
    open: true,
  },
  "youtrack.json": {
    schema: youtrackFileSchema,
    title: "Workit YouTrack settings (youtrack.json in the Workit config dir)",
    open: true,
  },
};

const PRESET_ENUMS = new Map<unknown, readonly string[]>([
  [branchPreset._zod.def, Object.keys(PRESETS)],
  [commitPreset._zod.def, COMMIT_PRESETS],
]);
const EDITOR_BY_DEF = new Map(
  [...EDITOR_DEFINITIONS].map(([schema, json]) => [(schema as z.core.$ZodType)._zod.def, json]),
);

const replace = (target: JsonSchema, next: JsonSchema): void => {
  const description = target.description;
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, next, description === undefined ? {} : { description });
};

/** The JSON Schema of one config file, as published. */
export const configJsonSchema = (file: ConfigSchemaFile): JsonSchema => {
  const { schema, title, open } = SOURCES[file];
  const generated = z.toJSONSchema(schema, {
    target: "draft-7",
    io: "input",
    unrepresentable: "any",
    override: ({ zodSchema, jsonSchema }) => {
      const def = zodSchema._zod.def;
      const editor = EDITOR_BY_DEF.get(def);
      if (editor) return replace(jsonSchema, editor);
      const presets = PRESET_ENUMS.get(def);
      if (presets) return replace(jsonSchema, enumOf(presets));
      if (def === nonBlank._zod.def) Object.assign(jsonSchema, { pattern: String.raw`\S` });
      if (def.type === "object" && !open && !OPEN_OBJECTS.has(def))
        jsonSchema.additionalProperties = false;
      if (def === entryObject._zod.def)
        Object.assign(jsonSchema.properties ?? {}, removedUnder("workspaces.json", ""));
      if (def === entry.fanout._zod.def.innerType._zod.def)
        Object.assign(jsonSchema.properties ?? {}, removedUnder("workspaces.json", "fanout"));
    },
  }) as JsonSchema;
  const { $schema, definitions, ...body } = generated;
  const all: Record<string, JsonSchema> = {
    ...(definitions as Record<string, JsonSchema>),
  };
  for (let grew = true; grew;) {
    const text = JSON.stringify([body, all]);
    const missing = Object.keys(DEFINITIONS).filter(
      (name) => !all[name] && text.includes(`"#/definitions/${name}"`),
    );
    for (const name of missing) all[name] = DEFINITIONS[name];
    grew = missing.length > 0;
  }
  return {
    $schema,
    $id: configSchemaUrl(file),
    title,
    ...body,
    properties: {
      $schema: string("The JSON Schema this file follows; Workit writes it and keeps your value."),
      ...(body.properties as Record<string, JsonSchema>),
      ...removedUnder(file, ""),
    },
    ...(Object.keys(all).length ? { definitions: all } : {}),
  };
};

const PRINT_WIDTH = 100;

/** JSON in the repository formatter's layout: objects expanded, scalar lists on one line when they fit. */
const printJson = (value: unknown, indent: string, prefix: number): string => {
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every((item) => item === null || typeof item !== "object")) {
      const flat = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
      if (prefix + flat.length + 1 <= PRINT_WIDTH) return flat;
    }
    const items = value.map((item) => `${inner}${printJson(item, inner, inner.length)}`);
    return `[\n${items.join(",\n")}\n${indent}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    const lines = entries.map(([key, item]) => {
      const head = `${inner}${JSON.stringify(key)}: `;
      return `${head}${printJson(item, inner, head.length)}`;
    });
    return `{\n${lines.join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
};

/** The committed text of one schema file. */
export const renderConfigSchema = (file: ConfigSchemaFile): string =>
  `${printJson(configJsonSchema(file), "", 0)}\n`;

/** `ignored`: a removed setting, harmless where it stands. */
export type SchemaIssue = { path: string; message: string; ignored?: true };

/** The JSON Schema keywords validateConfigSchema understands; annotations are ignored. */
export const SCHEMA_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$ref",
  "definitions",
  "title",
  "description",
  "deprecated",
  "default",
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "propertyNames",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "anyOf",
  "oneOf",
]);

const typeOf = (value: unknown): string =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : Number.isInteger(value)
        ? "integer"
        : typeof value;

const typeMatches = (expected: unknown, value: unknown): boolean => {
  const actual = typeOf(value);
  return (Array.isArray(expected) ? expected : [expected]).some(
    (type) => type === actual || (type === "number" && actual === "integer"),
  );
};

const childPath = (base: string, key: string | number): string =>
  typeof key === "number"
    ? `${base}[${key}]`
    : /^[A-Za-z_$][\w$-]*$/u.test(key)
      ? base
        ? `${base}.${key}`
        : key
      : `${base}[${JSON.stringify(key)}]`;

const describeForm = (schema: JsonSchema): string => {
  if (Array.isArray(schema.enum)) return schema.enum.join("|");
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (typeof schema.description === "string")
    return schema.description
      .replace(/^\p{Lu}/u, (first) => first.toLowerCase())
      .replace(/\.$/u, "");
  if (Array.isArray(schema.anyOf))
    return (schema.anyOf as JsonSchema[]).map(describeForm).join(", ");
  const type = Array.isArray(schema.type) ? schema.type.join(" or ") : String(schema.type ?? "any");
  const form = `${/^[aeiou]/u.test(type) ? "an" : "a"} ${type}`;
  return schema.pattern ? `${form} matching ${String(schema.pattern)}` : form;
};

const check = (
  root: JsonSchema,
  schema: JsonSchema,
  value: unknown,
  at: string,
  out: SchemaIssue[],
): void => {
  if (typeof schema.$ref === "string") {
    const name = schema.$ref.replace(/^#\/definitions\//u, "");
    const target = (root.definitions as Record<string, JsonSchema> | undefined)?.[name];
    if (!target) throw new Error(`unresolved $ref ${schema.$ref}`);
    return check(root, target, value, at, out);
  }
  const issue = (message: string): void => {
    out.push({ path: at || "(root)", message });
  };
  if (schema.deprecated === true) {
    out.push({ path: at, message: String(schema.description), ignored: true });
    return;
  }
  const branches = (schema.anyOf ?? schema.oneOf) as JsonSchema[] | undefined;
  if (branches) {
    const results = branches.map((branch) => {
      const found: SchemaIssue[] = [];
      check(root, branch, value, at, found);
      return { branch, found };
    });
    if (results.some((result) => result.found.length === 0)) return;
    const sameType = results.filter(
      (result) => result.branch.type !== undefined && typeMatches(result.branch.type, value),
    );
    if (sameType.length === 1 && ["object", "array"].includes(typeOf(value)))
      out.push(...sameType[0].found);
    else issue(`${JSON.stringify(value)} is not ${describeForm({ anyOf: branches })}`);
    return;
  }
  if (schema.type !== undefined && !typeMatches(schema.type, value))
    return issue(`expected ${describeForm({ type: schema.type })}, got ${typeOf(value)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value))
    return issue(`${JSON.stringify(value)} is not one of ${schema.enum.join("|")}`);
  if (schema.const !== undefined && schema.const !== value)
    return issue(`${JSON.stringify(value)} is not ${JSON.stringify(schema.const)}`);
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength)
      issue(`must have at least ${schema.minLength} characters`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength)
      issue(`must have at most ${schema.maxLength} characters`);
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value))
      issue(
        typeof schema.description === "string"
          ? `${JSON.stringify(value)} is not ${describeForm(schema)}`
          : `${JSON.stringify(value)} does not match ${schema.pattern}`,
      );
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum)
      issue(`must be at least ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum)
      issue(`must be at most ${schema.maximum}`);
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum)
      issue(`must be above ${schema.exclusiveMinimum}`);
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum)
      issue(`must be below ${schema.exclusiveMaximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems)
      issue(`must have at least ${schema.minItems} entries`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems)
      issue(`must have at most ${schema.maxItems} entries`);
    if (schema.items && typeof schema.items === "object")
      value.forEach((item, index) =>
        check(root, schema.items as JsonSchema, item, childPath(at, index), out),
      );
  }
  if (typeOf(value) === "object") {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
    for (const key of (schema.required ?? []) as string[])
      if (!Object.hasOwn(record, key)) issue(`missing required key ${JSON.stringify(key)}`);
    for (const [key, child] of Object.entries(record)) {
      const where = childPath(at, key);
      if (schema.propertyNames) check(root, schema.propertyNames as JsonSchema, key, where, out);
      if (Object.hasOwn(properties, key)) check(root, properties[key], child, where, out);
      else if (schema.additionalProperties === false)
        out.push({
          path: where,
          message: `unknown key ${JSON.stringify(key)}`,
        });
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object")
        check(root, schema.additionalProperties as JsonSchema, child, where, out);
    }
  }
};

/** Where `value` breaks `schema`: each bad value's JSON path and why. */
export const validateConfigSchema = (schema: JsonSchema, value: unknown): SchemaIssue[] => {
  const out: SchemaIssue[] = [];
  check(schema, schema, value, "", out);
  return out;
};

/** Where a parsed config file breaks its published schema. */
export const configSchemaIssues = (file: ConfigSchemaFile, value: unknown): SchemaIssue[] =>
  validateConfigSchema(configJsonSchema(file), value);
