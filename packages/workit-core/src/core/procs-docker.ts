// The container side of the process registry (#1248): which containers a
// `workit run --bg -- docker …` start made, and how a stop takes them away.
//
//   - A container is this start's only by proof: the label Workit puts on a
//     `docker run`, or compose's own labels (project directory and files) on a
//     container that was not there before. One that another session, or a
//     person, starts meanwhile is never counted.
//   - The record closes once the stack is up, so a container added to the
//     project later is not taken for ours.
//   - `compose down --remove-orphans` runs only when this start created every
//     container of the project; else only its own ones are stopped and
//     removed. Never -v, --rmi or prune: volumes and images stay.
//   - One that existed before the start is at most stopped (when the start
//     woke it), never removed.
import fs from "node:fs";
import path from "node:path";

/** Put on what a `docker run` starts, so its container is known by proof. */
export const PROC_LABEL = "dev.workit.proc";
const PROJECT = "com.docker.compose.project";
const WORKING_DIR = "com.docker.compose.project.working_dir";
const CONFIG_FILES = "com.docker.compose.project.config_files";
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

/** What a stop needs to know of a container start; kept in the row's JSON file. */
export type DockerStart = {
  /** The engine client and its global flags, for ps, stop and rm. */
  engine: string[];
  /** The compose command up to its verb, without the project name; null for `docker run`. */
  compose: string[] | null;
  /** The variables that choose the stack or the daemon, as the start saw them (null: unset). */
  env: Record<string, string | null>;
  /** Every container there was before the start, and the running ones; dropped once settled. */
  before: { all: string[]; running: string[] } | null;
  /** Containers this start created. The row's `containers` also has the ones it only woke. */
  created: string[];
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
    if (!list)
      try {
        const text = fs.readFileSync(path.join(cwd, ".env"), "utf8");
        list = /^\s*(?:export\s+)?COMPOSE_FILE\s*=\s*["']?([^"'\r\n#]+)/mu.exec(text)?.[1].trim();
      } catch {
        // No .env.
      }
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
      };
    });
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
      before: null,
      created: [],
      settled: false,
      ports: [],
    }
  );
}

/**
 * Read what is there before `argv` starts; null when it starts no container or
 * docker cannot be asked. What `earlier` (the same stack, started again) made
 * does not count as there before: it stays this start's.
 */
export function beginDocker(
  run: DockerRunner,
  argv: string[],
  env: NodeJS.ProcessEnv,
  earlier: { created: readonly string[]; containers: readonly string[] } = {
    created: [],
    containers: [],
  },
): DockerStart | null {
  const start = describeDocker(argv, env);
  if (!start) return null;
  const all = listContainers(run, start, env);
  if (all === null) return null;
  start.before = {
    all: all.map((entry) => entry.id).filter((id) => !earlier.created.includes(id)),
    running: all
      .filter((entry) => isRunning(entry) && !earlier.containers.includes(entry.id))
      .map((entry) => entry.id),
  };
  return start;
}

/**
 * Look again at what `start` made: its containers (created or woken) and the
 * start with them. `last` (its command ended, or it is being stopped) closes
 * the record; so does a stack that runs and did not change since the last look.
 * Null when docker cannot be asked now.
 */
export function sampleDocker(
  run: DockerRunner,
  start: DockerStart,
  known: readonly string[],
  at: { id: string; cwd: string; env: NodeJS.ProcessEnv; last?: boolean; timeoutMs?: number },
): { containers: string[]; start: DockerStart } | null {
  if (start.settled || start.before === null) return { containers: [...known], start };
  const all = listContainers(run, start, at.env, at.timeoutMs);
  if (all === null) return null;
  const { before } = start;
  const place = start.compose && stackPlace(start.compose, start.env, at.cwd);
  const cwd = real(at.cwd);
  const ofStack = (entry: Container): boolean => {
    if (!place || entry.oneOff || !entry.project || !entry.dir) return false;
    const dir = real(entry.dir);
    // With no file named, compose takes the nearest one from the cwd up.
    if (place.dir ? dir !== place.dir : dir !== cwd && !cwd.startsWith(`${dir}${path.sep}`))
      return false;
    const files = entry.files.split(",").map(real);
    return place.files
      ? files.join(",") === place.files.join(",")
      : !entry.files || /^(?:docker-)?compose\.ya?ml$/u.test(path.basename(files[0]));
  };
  const ours = all.filter(
    (entry) => !before.running.includes(entry.id) && (entry.proc === at.id || ofStack(entry)),
  );
  const created = ours.filter((entry) => !before.all.includes(entry.id));
  const woken = ours.filter((entry) => before.all.includes(entry.id) && isRunning(entry));
  // Only what is still there counts: a container compose replaced is gone.
  const containers = [...created, ...woken].map((entry) => entry.id);
  const same = containers.length === known.length && containers.every((id) => known.includes(id));
  const settled =
    at.last === true ||
    (same && ours.length > 0 && ours.every((entry) => entry.state !== "created"));
  return {
    containers,
    start: {
      ...start,
      created: created.map((entry) => entry.id),
      ports: [...new Set([...created, ...woken].flatMap((entry) => entry.ports))],
      settled,
      before: settled ? null : before,
    },
  };
}

export type DockerStop = {
  /** Set when something of ours may still be there: the row stays and the next sweep tries again. */
  failed: string | null;
  /** One line each: why the stack was not taken down, or what stays. */
  notes: string[];
};

const firstLine = (result: DockerResult): string =>
  result.timedOut
    ? "no answer in time"
    : (result.stderr || result.stdout).trim().split("\n")[0] || `exit ${result.status}`;

const count = (n: number): string => `${n} container${n === 1 ? "" : "s"}`;

/**
 * Take away what a start made, within `timeoutMs` for all the calls together.
 * `others` are containers another live start recorded too: they stay.
 */
export function stopDocker(
  run: DockerRunner,
  start: DockerStart,
  containers: readonly string[],
  at: { cwd: string; env: NodeJS.ProcessEnv; others: ReadonlySet<string>; timeoutMs: number },
): DockerStop {
  const deadline = Date.now() + at.timeoutMs;
  const left = () => Math.max(1, deadline - Date.now());
  const notes: string[] = [];
  const failed = (why: string): DockerStop => ({ failed: why, notes });
  const list = () => listContainers(run, start, at.env, left());
  let all = list();
  if (all === null) return failed("docker could not be asked for its containers");
  const shared = containers.filter((id) => at.others.has(id));
  if (shared.length)
    notes.push(`${count(shared.length)} left to another registered start that uses them too`);
  const mine = new Set(containers.filter((id) => !at.others.has(id)));
  const created = new Set(start.created.filter((id) => mine.has(id)));
  const here = () => (all ?? []).filter((entry) => mine.has(entry.id));
  if (!here().length) return { failed: null, notes };

  if (start.compose) {
    const projects = new Set(here().map((entry) => entry.project));
    const [project] = projects;
    const foreign = all.filter((entry) => entry.project === project && !created.has(entry.id));
    if (projects.size === 1 && project && !foreign.length) {
      const prefix = takeFlags(start.compose, ["-p", "--project-name"])[0];
      // The project is named by its containers' label: a changed file cannot point `down` elsewhere.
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
        `not taken down: ${count(foreign.length)} of project ${project || "(unknown)"} ` +
          "not created by this start; only its own were stopped and removed",
      );
  }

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
  const removable = here().filter((entry) => created.has(entry.id));
  if (removable.length) {
    const removed = call(run, start, ["rm", ...removable.map((entry) => entry.id)], at.env, left());
    if (removed.status !== 0) {
      // A `--rm` container goes by itself: only one that is still there is a failure.
      all = list();
      if (all === null || here().some((entry) => created.has(entry.id)))
        return failed(`docker rm failed: ${firstLine(removed)}`);
    }
  }
  const kept = here().filter((entry) => !created.has(entry.id)).length;
  if (kept)
    notes.push(`${count(kept)} stopped, not removed: not known to be created by this start`);
  return { failed: null, notes };
}
