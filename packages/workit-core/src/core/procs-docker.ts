// The container side of the process registry (#1248): which containers a
// `workit run --bg -- docker …` start made, and how a stop takes them away.
//
//   - What existed before the start is never ours. A container is this start's
//     only by proof: the label Workit puts on a `docker run`, or compose's own
//     labels (project, directory, files) on one that was not there before, in
//     a place (project and service, or container name) that nothing held
//     before: compose replaces a changed service's container, and the new one
//     belongs to whoever had the old one.
//   - What the start found is recorded too, as used: another start's stack
//     stays while this one uses it.
//   - The record closes once the stack is up, so a container added to the
//     project later is not taken for ours.
//   - `compose down --remove-orphans` runs only when this start created every
//     container of the project; else only its own ones are stopped and
//     removed. Never -v, --rmi or prune: volumes and images stay, and the
//     anonymous volumes that lose their container are named.
import fs from "node:fs";
import path from "node:path";
import type { StackMember } from "./procs-idle";

/** Put on what a `docker run` starts, so its container is known by proof. */
export const PROC_LABEL = "dev.workit.proc";
const PROJECT = "com.docker.compose.project";
const WORKING_DIR = "com.docker.compose.project.working_dir";
const CONFIG_FILES = "com.docker.compose.project.config_files";
const SERVICE = "com.docker.compose.service";
const ONE_OFF = "com.docker.compose.oneoff";

export type DockerResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
};
export type DockerOptions = {
  /** The client as the start named it: `docker` unless given. */
  command?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};
export type DockerRunner = (args: string[], options?: DockerOptions) => DockerResult;

type AnonymousVolume = { id: string; at: string; container: string };

/** What a stop needs to know of a container start; kept in the row's JSON file. */
export type DockerStart = {
  /** The engine client and its global flags, for ps, stop and rm. */
  engine: string[];
  /** The compose command up to its verb, without the project name; null for `docker run`. */
  compose: string[] | null;
  /** The variables that choose the stack or the daemon, as the start saw them (null: unset). */
  env: Record<string, string | null>;
  /** The compose project, as the start resolved it. */
  project: string | null;
  /** What was there before the start: each container's place by its id, and the networks (null: unread); dropped once settled. */
  before: { places: Record<string, string>; networks: string[] | null } | null;
  /** Containers of the stack that this start found and did not create: never stopped, never removed. */
  uses: string[];
  /** Networks this start created. */
  networks: string[];
  /** Anonymous volumes of the containers a stop is removing, to name them once those are gone. */
  volumes: AnonymousVolume[];
  /** True once the stack is up: later containers are somebody else's. */
  settled: boolean;
  /** The host ports its containers publish. */
  ports: number[];
};

const ENGINE_VALUES = new Set(
  "-H --host -c --context --config -l --log-level --tlscacert --tlscert --tlskey --connection --url -n --namespace".split(
    " ",
  ),
);
const COMPOSE_VALUES = new Set(
  "-f --file -p --project-name --project-directory --profile --env-file --parallel --progress --ansi -H --host -c --context".split(
    " ",
  ),
);
/** What picks the stack or the daemon besides the command line. */
const START_VARS = (
  "COMPOSE_FILE COMPOSE_PATH_SEPARATOR COMPOSE_PROFILES COMPOSE_PROJECT_NAME COMPOSE_ENV_FILES " +
  "COMPOSE_DISABLE_ENV_FILE DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG DOCKER_TLS_VERIFY " +
  "DOCKER_CERT_PATH CONTAINER_HOST CONTAINER_CONNECTION"
).split(" ");

const clientName = (word = ""): string =>
  (word.split(/[\\/]/u).at(-1) ?? "").toLowerCase().replace(/\.exe$/u, "");

/** Index of the first word from `from` that is no flag (or a flag's value). */
const verbAt = (argv: readonly string[], from: number, values: ReadonlySet<string>): number => {
  let at = from;
  while (at < argv.length && argv[at].startsWith("-")) at += values.has(argv[at]) ? 2 : 1;
  return at;
};

type Parsed = { engine: string[]; compose: string[] | null; verb: string; at: number };

/** The parts of a command that starts containers (`up` or `run`), or null for any other. */
export function parseDocker(argv: readonly string[]): Parsed | null {
  const name = clientName(argv[0]);
  const alone = name === "docker-compose" || name === "podman-compose";
  if (!alone && !["docker", "podman", "nerdctl"].includes(name)) return null;
  let at = alone ? 0 : verbAt(argv, 1, ENGINE_VALUES);
  if (!alone && argv[at] === "container") at += 1;
  const engine = alone ? [name === "podman-compose" ? "podman" : "docker"] : argv.slice(0, at);
  if (!alone && argv[at] !== "compose")
    return argv[at] === "run" ? { engine, compose: null, verb: "run", at } : null;
  const verb = verbAt(argv, at + 1, COMPOSE_VALUES);
  if (argv[verb] !== "up" && argv[verb] !== "run") return null;
  return { engine, compose: argv.slice(0, verb), verb: argv[verb], at: verb };
}

const REMOTE = /^(?:-H|--host|-c|--context|--connection|--url)(?:=|$)/u;
/** `up` flags that make it end by itself with a container's result: a test run, not a server. */
const ENDS_ALONE =
  /^--(?:abort-on-container-(?:exit|failure)|exit-code-from|no-start|help)(?:=|$)/u;
/** `run` flags without a value; any other long flag takes the next word. */
const RUN_SWITCHES = new Set(
  "--detach --interactive --tty --rm --init --privileged --read-only --publish-all --quiet --replace --no-healthcheck --oom-kill-disable --sig-proxy --disable-content-trust --no-hosts --tls-verify --rmi --help".split(
    " ",
  ),
);
const isTrue = (word: string): boolean => !/=(?:false|0)$/iu.test(word);

/** Does `docker run <words>` detach? Only the flags before the image count. */
function runDetaches(words: readonly string[]): boolean {
  let detached = false;
  for (let at = 0; at < words.length && words[at].startsWith("-") && words[at] !== "--"; at += 1) {
    const word = words[at];
    if (word.startsWith("--")) {
      if (/^--detach(?:=|$)/u.test(word)) detached = isTrue(word);
      if (!word.includes("=") && !RUN_SWITCHES.has(word)) at += 1;
      continue;
    }
    // `-dit`, `-dp 80:80`, `-p80:80`: switches, then at most one letter with a value.
    const switches = /^-([ditPq]*)(.?)(.*)$/u.exec(word);
    if (switches?.[1].includes("d")) detached = isTrue(word);
    if (switches?.[2] && switches[2] !== "=" && !switches[3]) at += 1;
  }
  return detached;
}

type StartMode = "attached" | "detached" | null;

/**
 * How `argv` leaves containers running on this machine: `attached` (it never
 * returns) or `detached` (`up -d`, `run -d`); null when it does not, or when
 * its flags name another host or context.
 */
export function dockerStart(argv: readonly string[]): StartMode {
  const at = parseDocker(argv)?.at ?? 0;
  return argv.slice(0, at).some((word) => REMOTE.test(word)) ? null : startMode(argv);
}

/** The same, wherever the daemon is. */
export function startMode(argv: readonly string[]): StartMode {
  const parsed = parseDocker(argv);
  if (!parsed) return null;
  const rest = argv.slice(parsed.at + 1);
  if (parsed.verb === "run") return !parsed.compose && runDetaches(rest) ? "detached" : null;
  if (rest.some((word) => ENDS_ALONE.test(word) || word === "-h")) return null;
  return rest.some((word) => /^(?:-d|--detach|--wait)(?:=|$)/u.test(word) && isTrue(word))
    ? "detached"
    : "attached";
}

/** The command to run: `run` gets the label that names its container ours. */
export function labelled(argv: string[], id: string): string[] {
  const parsed = parseDocker(argv);
  if (parsed?.verb !== "run") return argv;
  return [
    ...argv.slice(0, parsed.at + 1),
    "--label",
    `${PROC_LABEL}=${id}`,
    ...argv.slice(parsed.at + 1),
  ];
}

/** Take the flags `names` with their values out of `words`; returns both. */
const takeFlags = (words: readonly string[], names: string[]): [string[], string[]] => {
  const rest: string[] = [];
  const values: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const joined = names.find((name) =>
      name.startsWith("--")
        ? word.startsWith(`${name}=`)
        : /^-[^-]./u.test(word) && word.startsWith(name),
    );
    if (names.includes(word)) values.push(words[(index += 1)] ?? "");
    else if (joined) values.push(word.slice(joined.length).replace(/^=/u, ""));
    else {
      rest.push(word);
      if (index > 0 && COMPOSE_VALUES.has(word) && index + 1 < words.length)
        rest.push(words[(index += 1)]);
    }
  }
  return [rest, values];
};

const real = (file: string): string => {
  let found = path.resolve(file);
  try {
    found = fs.realpathSync.native(found);
  } catch {
    // Gone (a deleted compose file): compared as written.
  }
  return process.platform === "win32" ? found.toLowerCase() : found;
};

/** `name`'s value in the `.env` of `dir`. */
const dotEnv = (dir: string, name: string): string | undefined => {
  try {
    const text = fs.readFileSync(path.join(dir, ".env"), "utf8");
    const line = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*["']?([^"'\\r\\n#]+)`, "mu");
    return line.exec(text)?.[1].trim() || undefined;
  } catch {
    return undefined;
  }
};

/** Where compose looks for this start's stack: its files when named, and its project directory. */
function stackPlace(
  compose: string[],
  env: Record<string, string | null>,
  cwd: string,
): { files: string[] | null; dir: string | null } {
  let files = takeFlags(compose, ["-f", "--file"])[1];
  const directory = takeFlags(compose, ["--project-directory"])[1].at(-1);
  if (!files.length) {
    let list: string | null | undefined = env.COMPOSE_FILE;
    if (!list) list = dotEnv(cwd, "COMPOSE_FILE");
    files = list?.split(env.COMPOSE_PATH_SEPARATOR || path.delimiter).filter(Boolean) ?? [];
  }
  // `-f -` reads the file from stdin: compose then works in the cwd.
  const named =
    files.length && !files.includes("-") ? files.map((file) => path.resolve(cwd, file)) : null;
  const dir = directory
    ? path.resolve(cwd, directory)
    : named
      ? path.dirname(named[0])
      : files.length
        ? cwd
        : null;
  return { files: named?.map(real) ?? null, dir: dir && real(dir) };
}

type Container = {
  id: string;
  state: string;
  project: string;
  dir: string;
  files: string;
  oneOff: boolean;
  proc: string;
  ports: number[];
  /** What it stands for: its project and service, or its name. Compose and `--replace` put a new container in one. */
  place: string;
};

const call = (
  run: DockerRunner,
  start: Pick<DockerStart, "engine" | "env">,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): DockerResult =>
  run([...start.engine.slice(1), ...args], {
    command: start.engine[0],
    env: startEnv(start, env),
    timeoutMs,
  });

const startEnv = (start: Pick<DockerStart, "env">, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const next = { ...env };
  for (const [key, value] of Object.entries(start.env))
    if (value === null) delete next[key];
    else next[key] = value;
  return next;
};

const FORMAT = [
  "{{.ID}}",
  "{{.State}}",
  ...[PROJECT, WORKING_DIR, CONFIG_FILES, ONE_OFF, PROC_LABEL].map((key) => `{{.Label "${key}"}}`),
  "{{.Ports}}",
  `{{.Label "${SERVICE}"}}`,
  "{{.Names}}",
].join("\t");

/** Every container there is, or null when docker cannot be asked. */
function listContainers(
  run: DockerRunner,
  start: Pick<DockerStart, "engine" | "env">,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): Container[] | null {
  const listed = call(run, start, ["ps", "-a", "--no-trunc", "--format", FORMAT], env, timeoutMs);
  if (listed.status !== 0) return null;
  return listed.stdout
    .split(/\r?\n/u)
    .filter((line) => line.trim())
    .map((line) => {
      const [
        id,
        state = "",
        project = "",
        dir = "",
        files = "",
        oneOff = "",
        proc = "",
        ports = "",
        service = "",
        name = "",
      ] = line.split("\t");
      return {
        id: id.trim(),
        state: state.toLowerCase(),
        project,
        dir,
        files,
        oneOff: oneOff.toLowerCase() === "true",
        proc: proc.trim(),
        ports: [...ports.matchAll(/:(\d+)(?:-\d+)?->/gu)].map((match) => Number(match[1])),
        place:
          project && !/^true$/iu.test(oneOff)
            ? `service ${project}/${service || name}`
            : `name ${name.trim()}`,
      };
    });
}

const COMPOSE_NAMES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];

/**
 * The project name compose gives this start: `-p`, `COMPOSE_PROJECT_NAME`,
 * what `compose config` says, or (an older client, a file it cannot read) the
 * same order by hand: `.env`, the file's `name`, the directory.
 */
function projectOf(
  run: DockerRunner,
  start: DockerStart,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string | null {
  if (!start.compose) return null;
  const named =
    takeFlags(start.compose, ["-p", "--project-name"])[1].at(-1) || start.env.COMPOSE_PROJECT_NAME;
  if (named) return named.toLowerCase();
  const { files, dir } = stackPlace(start.compose, start.env, cwd);
  const config = run([...start.compose.slice(1), "config", "--format", "json"], {
    command: start.compose[0],
    cwd,
    env: startEnv(start, env),
    timeoutMs: 20_000,
  });
  try {
    const { name } = JSON.parse(config.stdout) as { name?: unknown };
    if (config.status === 0 && typeof name === "string" && name) return name;
  } catch {
    // Not one that prints JSON.
  }
  let base = dir ?? real(cwd);
  if (!dir)
    // With no file named, compose takes the nearest one from the cwd up.
    for (let at = base; ; at = path.dirname(at)) {
      if (COMPOSE_NAMES.some((name) => fs.existsSync(path.join(at, name)))) {
        base = at;
        break;
      }
      if (path.dirname(at) === at) break;
    }
  let own: string | undefined;
  const file = files?.[0] ?? COMPOSE_NAMES.map((name) => path.join(base, name)).find(fs.existsSync);
  try {
    if (file)
      own = /^name:\s*["']?([\w-]+)["']?\s*(?:#.*)?$/mu.exec(fs.readFileSync(file, "utf8"))?.[1];
  } catch {
    // Unreadable: compose fails on it too.
  }
  return (dotEnv(cwd, "COMPOSE_PROJECT_NAME") ?? own ?? path.basename(base))
    .toLowerCase()
    .replace(/[^a-z0-9_-]/gu, "")
    .replace(/^[_-]+/u, "");
}

/** Ids of the networks there are (of `project` when given), or null when docker cannot say. */
function listNetworks(
  run: DockerRunner,
  start: Pick<DockerStart, "engine" | "env">,
  env: NodeJS.ProcessEnv,
  project: string | null,
  timeoutMs?: number,
): string[] | null {
  const filter = project === null ? [] : ["--filter", `label=${PROJECT}=${project}`];
  const listed = call(run, start, ["network", "ls", "-q", "--no-trunc", ...filter], env, timeoutMs);
  return listed.status === 0 ? listed.stdout.split(/\s+/u).filter(Boolean) : null;
}

const isRunning = (entry: Container): boolean =>
  /^(?:running|restarting|paused|up)/u.test(entry.state);

/** What tells two starts of one stack in one place: its directory and files, project name and daemon. */
export function stackKey(start: DockerStart, cwd: string): string | null {
  if (!start.compose) return null;
  const { files, dir } = stackPlace(start.compose, start.env, cwd);
  const project = takeFlags(start.compose, ["-p", "--project-name"])[1].at(-1);
  return JSON.stringify([
    files,
    dir ?? real(cwd),
    project ?? start.env.COMPOSE_PROJECT_NAME,
    start.engine,
    start.env.DOCKER_HOST,
  ]);
}

/** The start `argv` describes, before docker was asked anything; null when it starts no container. */
export function describeDocker(argv: string[], env: NodeJS.ProcessEnv): DockerStart | null {
  const parsed = parseDocker(argv);
  return (
    parsed && {
      engine: parsed.engine,
      compose: parsed.compose,
      env: Object.fromEntries(START_VARS.map((key) => [key, env[key] ?? null])),
      project: null,
      before: null,
      uses: [],
      networks: [],
      volumes: [],
      settled: false,
      ports: [],
    }
  );
}

/** The start `argv` describes with its project resolved; nothing of what is there was read yet. */
export function resolveDocker(
  run: DockerRunner,
  argv: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): DockerStart | null {
  const start = describeDocker(argv, env);
  return start && { ...start, project: projectOf(run, start, cwd, env) };
}

/**
 * Read what is there before `argv` starts; null when it starts no container or
 * docker cannot be asked. `earlier.containers` are what the same row made
 * before (the stack is started again): they do not count as there before.
 */
export function beginDocker(
  run: DockerRunner,
  argv: string[],
  env: NodeJS.ProcessEnv,
  earlier: { cwd: string; containers: readonly string[]; networks?: string[] },
): DockerStart | null {
  const start = resolveDocker(run, argv, env, earlier.cwd);
  if (!start) return null;
  const all = listContainers(run, start, env);
  if (all === null) return null;
  const places = all
    .filter((entry) => !earlier.containers.includes(entry.id))
    .map((entry) => [entry.id, entry.place]);
  start.before = {
    places: Object.fromEntries(places),
    networks: start.compose ? listNetworks(run, start, env, null) : [],
  };
  start.networks = earlier.networks ?? [];
  return start;
}

/** Containers that took the place of others: `to` belongs to whoever had all of `from`. */
export type Replaced = { from: string[]; to: string[] };

/**
 * Look again at what `start` made and found. `last` (its command ended, or it
 * is being stopped) closes the record; so does a stack that runs and did not
 * change since the last look. Null when docker cannot be asked now.
 */
export function sampleDocker(
  run: DockerRunner,
  start: DockerStart,
  known: readonly string[],
  at: { id: string; cwd: string; env: NodeJS.ProcessEnv; last?: boolean; timeoutMs?: number },
): { containers: string[]; start: DockerStart; replaced: Replaced[] } | null {
  if (start.settled || start.before === null)
    return { containers: [...known], start, replaced: [] };
  const all = listContainers(run, start, at.env, at.timeoutMs);
  if (all === null) return null;
  const { places, networks } = start.before;
  const taken = new Set(Object.values(places));
  const place = start.compose && stackPlace(start.compose, start.env, at.cwd);
  const cwd = real(at.cwd);
  const ofStack = (entry: Container): boolean => {
    if (!place || entry.oneOff || !entry.project || !entry.dir) return false;
    if (entry.project !== start.project) return false;
    const dir = real(entry.dir);
    if (place.dir ? dir !== place.dir : dir !== cwd && !cwd.startsWith(`${dir}${path.sep}`))
      return false;
    const files = entry.files.split(",").map(real);
    return place.files
      ? files.join(",") === place.files.join(",")
      : !entry.files || /^(?:docker-)?compose\.ya?ml$/u.test(path.basename(files[0]));
  };
  const stack = all.filter((entry) => entry.proc === at.id || ofStack(entry));
  // Only what is still there counts: a container compose replaced is gone.
  const created = all.filter(
    (entry) =>
      known.includes(entry.id) ||
      (stack.includes(entry) && !(entry.id in places) && !taken.has(entry.place)),
  );
  const uses = stack.filter((entry) => !created.includes(entry) && isRunning(entry));
  const there = new Set(all.map((entry) => entry.id));
  const replaced = [...taken].flatMap((name) => {
    const from = Object.keys(places).filter((id) => places[id] === name);
    const to = stack.filter((entry) => entry.place === name && !(entry.id in places));
    return to.length && from.some((id) => !there.has(id))
      ? [{ from, to: to.map((entry) => entry.id) }]
      : [];
  });
  const ids = (entries: Container[]) => entries.map((entry) => entry.id);
  const seen = [...ids(created), ...ids(uses)];
  const last = [...known, ...start.uses];
  const settled =
    at.last === true ||
    (seen.length > 0 &&
      seen.length === last.length &&
      seen.every((id) => last.includes(id)) &&
      created.every((entry) => entry.state !== "created"));
  const made =
    settled && start.compose && networks
      ? (listNetworks(run, start, at.env, start.project, at.timeoutMs) ?? []).filter(
          (id) => !networks.includes(id),
        )
      : [];
  return {
    containers: ids(created),
    replaced,
    start: {
      ...start,
      uses: ids(uses),
      networks: [...new Set([...start.networks, ...made])],
      ports: [...new Set([...created, ...uses].flatMap((entry) => entry.ports))],
      settled,
      before: settled ? null : start.before,
    },
  };
}

/** Which of `ids` are still there, running or not; null when docker cannot be asked. */
export function stillThere(
  run: DockerRunner,
  start: Pick<DockerStart, "engine" | "env">,
  ids: readonly string[],
  env: NodeJS.ProcessEnv,
): string[] | null {
  const all = listContainers(run, start, env, 10_000);
  return all && all.map((entry) => entry.id).filter((id) => ids.includes(id));
}

const MEMBER = [
  "{{.Id}}",
  "{{.State.Running}}",
  "{{.State.Pid}}",
  "{{json .ExecIDs}}",
  "{{json .NetworkSettings.Ports}}",
  "{{json .NetworkSettings.Networks}}",
].join("\t");

/** The running containers of `ids` with their ports and addresses; null when docker cannot say. */
export function runningMembers(
  run: DockerRunner,
  start: Pick<DockerStart, "engine" | "env">,
  ids: readonly string[],
  env: NodeJS.ProcessEnv,
): StackMember[] | null {
  if (!ids.length) return [];
  const args = ["inspect", "--type", "container", "--format", MEMBER, ...ids];
  const shown = call(run, start, args, env, 10_000);
  // One that is gone fails the call, and the others are printed all the same.
  if (shown.status !== 0 && !/no such (?:container|object)/iu.test(shown.stderr)) return null;
  try {
    return shown.stdout
      .split(/\r?\n/u)
      .filter((line) => line.trim())
      .map((line) => line.split("\t"))
      .filter(([, running]) => running !== "false")
      .map(([id, , pid, execs, ports, networks]) => ({
        id,
        pid: Number(pid),
        execs: ((JSON.parse(execs) ?? []) as unknown[]).length,
        ports: Object.entries(
          (JSON.parse(ports) ?? {}) as Record<string, Array<{ HostPort: string }> | null>,
        ).flatMap(([name, bound]) =>
          (bound ?? []).map(({ HostPort }) => ({
            host: Number(HostPort),
            protocol: name.split("/")[1] ?? "tcp",
          })),
        ),
        addresses: Object.values(
          (JSON.parse(networks) ?? {}) as Record<string, { IPAddress?: string }>,
        ).flatMap(({ IPAddress }) => IPAddress || []),
      }));
  } catch {
    return null;
  }
}

export type DockerStop = {
  /** Set when something of ours may still be there: the row stays, listed with its `workit stop <id>`. */
  failed: string | null;
  /** One line each: why the stack was not taken down, or what stays. */
  notes: string[];
  /** Anonymous volumes of containers a failed stop may have removed: named by the try that ends it. */
  volumes: AnonymousVolume[];
};

const firstLine = (result: DockerResult): string =>
  result.timedOut
    ? "no answer in time"
    : (result.stderr || result.stdout).trim().split("\n")[0] || `exit ${result.status}`;

const count = (n: number): string => `${n} container${n === 1 ? "" : "s"}`;

const INSPECT =
  '{{range .Mounts}}{{$.Name}}{{"\\t"}}{{.Name}}{{"\\t"}}{{.Destination}}{{println}}{{end}}';

/** The anonymous volumes of `ids`: docker names them by 64 hex digits. */
const anonymousVolumes = (
  run: DockerRunner,
  start: DockerStart,
  ids: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): AnonymousVolume[] =>
  call(run, start, ["inspect", "--type", "container", "--format", INSPECT, ...ids], env, timeoutMs)
    .stdout.split(/\r?\n/u)
    .map((line) => line.split("\t"))
    .filter(([, id = ""]) => /^[0-9a-f]{64}$/u.test(id))
    .map(([container, id, at = ""]) => ({ id, at, container: container.replace(/^\//u, "") }));

/**
 * Take away what a start made (`containers`), within `timeoutMs` for all the
 * calls together. `remove: false` (a row from before #1248, whose record is a
 * guess) only stops them. The caller has made sure no other start uses them.
 */
export function stopDocker(
  run: DockerRunner,
  start: DockerStart,
  containers: readonly string[],
  at: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; remove: boolean },
): DockerStop {
  const deadline = Date.now() + at.timeoutMs;
  const left = () => Math.max(1, deadline - Date.now());
  const notes: string[] = [];
  let { volumes } = start;
  const failed = (why: string): DockerStop => ({ failed: why, notes, volumes });
  const list = () => listContainers(run, start, at.env, left());
  const mine = new Set(containers);
  let all = list();
  if (all === null) return failed("docker could not be asked for its containers");
  const here = () => (all ?? []).filter((entry) => mine.has(entry.id));

  if (here().length && at.remove) {
    const ids = here().map((entry) => entry.id);
    const named = new Set(volumes.map((volume) => volume.id));
    const found = anonymousVolumes(run, start, ids, at.env, left());
    volumes = [...volumes, ...found.filter((volume) => !named.has(volume.id))];
    // Again, for `down` to follow a list as fresh as can be.
    all = list();
    if (all === null) return failed("docker could not be asked for its containers");
  }
  const { project } = start;
  const foreign = all.filter((entry) => entry.project === project && !mine.has(entry.id));
  if (start.compose && project && here().length) {
    if (!foreign.length && here().every((entry) => entry.project === project)) {
      const prefix = takeFlags(start.compose, ["-p", "--project-name"])[0];
      // The project is the one recorded: a changed file cannot point `down` elsewhere.
      const down = run([...prefix.slice(1), "-p", project, "down", "--remove-orphans"], {
        command: prefix[0],
        cwd: at.cwd,
        env: startEnv(start, at.env),
        timeoutMs: left(),
      });
      if (down.timedOut) return failed("docker compose down did not end in time");
      if (down.status !== 0)
        notes.push(
          `docker compose down failed (${firstLine(down)}): only this start's own containers were removed`,
        );
      all = list();
      if (all === null) return failed("docker could not be asked after docker compose down");
    } else
      notes.push(
        `not taken down: ${count(foreign.length)} of project ${project} ` +
          "not created by this start; only its own were stopped and removed",
      );
  } else if (foreign.some((entry) => start.uses.includes(entry.id)))
    notes.push(
      `not touched: ${count(foreign.length)} of project ${project} there before this start`,
    );

  // `docker run`, a stack that is not all ours, or what `down` left (a changed file).
  const running = here().filter(isRunning);
  if (running.length) {
    const stopped = call(run, start, ["stop", ...running.map((entry) => entry.id)], at.env, left());
    if (stopped.timedOut) return failed("docker stop did not end in time");
    all = list();
    if (all === null) return failed("docker could not be asked after docker stop");
    if (stopped.status !== 0 && here().some(isRunning))
      return failed(`docker stop failed: ${firstLine(stopped)}`);
  }
  if (here().length && at.remove) {
    const ids = here().map((entry) => entry.id);
    const removed = call(run, start, ["rm", ...ids], at.env, left());
    all = list();
    // A `--rm` container goes by itself: only one that is still there is a failure.
    if (all === null || here().length) return failed(`docker rm failed: ${firstLine(removed)}`);
  }
  if (here().length)
    notes.push(
      `${count(here().length)} stopped, not removed: not known to be created by this start`,
    );

  // A `down` that failed leaves the network; one a container still uses stays.
  if (start.networks.length && !all.some((entry) => entry.project === project)) {
    const there = listNetworks(run, start, at.env, project, left());
    if (there === null) return failed("docker could not be asked for its networks");
    for (const id of start.networks.filter((network) => there.includes(network))) {
      const removed = call(run, start, ["network", "rm", id], at.env, left());
      if (removed.status === 0) continue;
      if (!/active endpoints|in use|being used/iu.test(removed.stderr))
        return failed(`docker network rm failed: ${firstLine(removed)}`);
      notes.push(`network ${id.slice(0, 12)} stays: something else uses it`);
    }
  }
  if (volumes.length) {
    const listed = call(run, start, ["volume", "ls", "-q"], at.env, left());
    const there = new Set(listed.stdout.split(/\s+/u));
    for (const { id, at: mount, container } of volumes)
      if (listed.status !== 0 || there.has(id))
        notes.push(
          `anonymous volume ${id} (${mount} of ${container}) stays, attached to nothing now`,
        );
  }
  return { failed: null, notes, volumes: [] };
}
