// #1248: what a docker start created goes down with it. A fake engine keeps
// the containers and records the calls, so ownership, `compose down` and its
// fallbacks run on every platform with no docker.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  dockerNote,
  openProcs,
  procKind,
  procsDeps,
  readExtra,
  reapOrphans,
  recordContainers,
  stackRow,
  stopProcesses,
  updateExtra,
} from "@/packages/workit-core/src/core/procs";
import {
  beginDocker,
  labelled,
  PROC_LABEL,
  runningMembers,
  sampleDocker,
  startMode,
  type DockerOptions,
} from "@/packages/workit-core/src/core/procs-docker";
import { markerFile } from "@/packages/workit-core/src/core/live-session";
import { browserDeps } from "@/packages/workit-core/src/core/browsers";
import { readProc, upsertProc } from "@/packages/workit-core/src/store/threads/procs";
import { removeDir } from "@/test/shared/helpers/remove-dir";

type Box = {
  id: string;
  state: string;
  project?: string;
  dir?: string;
  files?: string;
  oneOff?: boolean;
  proc?: string;
  /** The compose service; its id up to a dot unless given. */
  service?: string;
  name?: string;
  /** Anonymous volumes: name to where it is mounted. */
  volumes?: Record<string, string>;
};
let boxes: Box[] = [];
let calls: Array<{ args: string[]; options: DockerOptions }> = [];
let volumes: string[] = [];
/** What `compose down` does instead of its job. */
let down: "works" | "fails" | "hangs" | "leaves" = "works";
let dead = false;
/** Networks by id: the project they belong to. */
let networks: Record<string, string> = {};
/** Runs while `compose down` works, as another client would. */
let meanwhile: (() => void) | null = null;

const dirs: string[] = [];
const saved = { ...procsDeps };
const savedBrowsers = { ...browserDeps };
const done = (stdout = "") => ({ status: 0, stdout, stderr: "" });

beforeEach(() => {
  boxes = [];
  calls = [];
  down = "works";
  dead = false;
  networks = {};
  meanwhile = null;
  browserDeps.processes = () => [];
  procsDeps.docker = (args, options = {}) => {
    calls.push({ args, options });
    if (dead) return { status: 1, stdout: "", stderr: "Cannot connect to the daemon" };
    if (args.includes("down")) {
      if (down === "hangs") return { status: null, stdout: "", stderr: "", timedOut: true };
      if (down === "fails")
        return { status: 14, stdout: "", stderr: "no such file: compose.yml\n" };
      const project = args[args.lastIndexOf("-p") + 1];
      const seen = new Set(boxes.filter((box) => box.project === project).map((box) => box.id));
      meanwhile?.();
      if (down === "works") {
        boxes = boxes.filter((box) => !seen.has(box.id));
        for (const [id, of] of Object.entries(networks))
          if (of === project && !boxes.some((box) => box.project === project)) delete networks[id];
      }
      return done();
    }
    if (args.includes("network")) {
      const id = args.at(-1)!;
      if (args.includes("rm")) return delete networks[id] ? done() : done();
      const of = args.find((arg) => arg.startsWith("label="))?.split("project=")[1];
      return done(
        Object.keys(networks)
          .filter((key) => of === undefined || networks[key] === of)
          .join("\n"),
      );
    }
    if (args.includes("volume")) return done(volumes.join("\n"));
    if (args.includes("inspect"))
      return done(
        boxes
          .filter((box) => args.includes(box.id))
          .flatMap((box) =>
            Object.entries(box.volumes ?? {}).map(([name, at]) => `${box.name}\t${name}\t${at}`),
          )
          .join("\n"),
      );
    const verb = args.find((arg) => ["ps", "stop", "rm"].includes(arg));
    const named = new Set(args.slice(args.indexOf(verb ?? "") + 1));
    if (verb === "stop") for (const box of boxes) if (named.has(box.id)) box.state = "exited";
    if (verb === "rm") boxes = boxes.filter((box) => !named.has(box.id));
    if (verb !== "ps") return done();
    return done(
      boxes
        .map((box) =>
          [
            box.id,
            box.state,
            box.project,
            box.dir,
            box.files,
            box.oneOff ? "True" : "",
            box.proc,
            "",
            box.service ?? (box.project ? box.id.split(".")[0] : ""),
            box.name ?? box.id,
          ].join("\t"),
        )
        .join("\n"),
    );
  };
});
afterEach(() => {
  Object.assign(procsDeps, saved);
  Object.assign(browserDeps, savedBrowsers);
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const temp = () => {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-down-")));
  dirs.push(dir);
  return dir;
};
const world = () => {
  const cwd = path.join(temp(), "shop");
  mkdirSync(cwd);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.env.PATH,
    WORKIT_STATE_DIR: temp(),
  };
  for (const key of Object.keys(env))
    if (/^(?:COMPOSE|DOCKER|CONTAINER)_/u.test(key)) delete env[key];
  return { cwd, env };
};

/** A container of the stack in `cwd`, as compose labels it. */
const box = (cwd: string, id: string, more: Partial<Box> = {}): Box => ({
  id,
  state: "running",
  project: "shop",
  dir: cwd,
  files: path.join(cwd, "compose.yml"),
  ...more,
});

/** No earlier start of the stack. */
const NONE = { containers: [] as string[] };

let counter = 0;
/** Start `argv` in `cwd` (its containers appear in `appear`) and register it, its command ended. */
const start = (
  env: NodeJS.ProcessEnv,
  cwd: string,
  argv: string[],
  appear: (id: string) => void,
  session = "s-owner",
) => {
  const id = `pdock${(counter += 1)}`;
  const begun = beginDocker(procsDeps.docker, argv, env, { cwd, ...NONE });
  if (!begun) throw new Error("not a docker start");
  appear(id);
  updateExtra(env, id, {
    name: "dev",
    state: "running",
    exitCode: 0,
    containers: [],
    docker: begun,
  });
  const store = openProcs(env);
  try {
    upsertProc(store, id, () => ({
      session,
      lead: session,
      host: "opencode",
      hostPid: process.pid,
      cwd,
      cmd: argv.join(" "),
      kind: "docker",
      startedAt: new Date().toISOString(),
    }));
    expect(recordContainers(store, env, { id, cwd, last: true })).toBe(true);
  } finally {
    store.close();
  }
  calls = [];
  return id;
};
const context = (env: NodeJS.ProcessEnv, session: string) => ({
  env,
  actor: { host: "opencode", session, agentId: null },
  caller: session,
});
const stop = (env: NodeJS.ProcessEnv, session = "s-owner", reason = "session-end") =>
  stopProcesses({ session }, reason, context(env, session));
/** `workit stop <id>` from the session's own shell. */
const stopById = (env: NodeJS.ProcessEnv, id: string, session = "s-owner") =>
  stopProcesses({ ids: [id] }, "stopped by workit stop", context(env, session));
const left = () => boxes.map((entry) => `${entry.id}:${entry.state}`);
const downs = () => calls.filter((call) => call.args.includes("down"));
const ended = (env: NodeJS.ProcessEnv, id: string) => {
  const store = openProcs(env);
  try {
    return readProc(store, id)?.endedAt !== null;
  } finally {
    store.close();
  }
};
const UP = ["docker", "compose", "up", "-d"];

test("Given a stack this start created, When its session ends, Then it goes down with its orphans, and no volume or image is named", async () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => boxes.push(box(cwd, "web"), box(cwd, "db")));
  const report = await stop(env);
  expect(downs().map((call) => call.args)).toEqual([
    ["compose", "-p", "shop", "down", "--remove-orphans"],
  ]);
  expect(downs()[0].options.cwd).toBe(cwd);
  expect(left()).toEqual([]);
  expect(report.stopped[0]).toMatchObject({ id, containers: ["web", "db"], notes: [] });
  expect(ended(env, id)).toBe(true);
  expect(calls.flatMap((call) => call.args)).not.toContain("-v");
});

test("Given two checkouts with one folder name, each with a session, When one ends, Then every container of the other keeps running", async () => {
  const { cwd, env } = world();
  const other = path.join(temp(), "shop");
  mkdirSync(other);
  start(env, cwd, UP, () => boxes.push(box(cwd, "a-web")));
  start(env, other, UP, () => boxes.push(box(other, "b-api")), "s-other");
  const report = await stop(env);
  expect(downs()).toEqual([]);
  expect(left()).toEqual(["b-api:running"]);
  expect(report.stopped[0].notes).toEqual([
    "not taken down: 1 container of project shop not created by this start; only its own were stopped and removed",
  ]);
  // The last one left owns the whole project.
  await stop(env, "s-other");
  expect(downs()).toHaveLength(1);
  expect(left()).toEqual([]);
});

test("Given a container of the other checkout or of nobody that starts meanwhile, When the start is recorded, Then it is not this start's", () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () =>
    boxes.push(
      box(cwd, "web"),
      box(path.join(temp(), "shop"), "theirs"),
      box(cwd, "one-off", { oneOff: true }),
      { id: "stranger", state: "running" },
    ),
  );
  expect(readExtra(env, id)?.containers).toEqual(["web"]);
});

test("Given a stack that ran before, When a second start adds a service and stops, Then what ran before stays and the output says why", async () => {
  const { cwd, env } = world();
  boxes.push(box(cwd, "db"), box(cwd, "old", { state: "exited" }));
  start(env, cwd, UP, () => {
    boxes[1].state = "running";
    boxes.push(box(cwd, "web"));
  });
  const report = await stop(env);
  // What was there is not ours: the one it woke keeps running too.
  expect(left()).toEqual(["db:running", "old:running"]);
  expect(report.stopped[0].notes[0]).toContain("not taken down: 2 containers of project shop");
});

test("Given a container added by hand once the stack is up, When the stack stops, Then it stays", async () => {
  const { cwd, env } = world();
  const begun = beginDocker(procsDeps.docker, ["docker", "compose", "up"], env, { cwd, ...NONE });
  boxes.push(box(cwd, "web", { state: "created" }));
  const look = (from: Pick<NonNullable<ReturnType<typeof sampleDocker>>, "start" | "containers">) =>
    sampleDocker(procsDeps.docker, from.start, from.containers, { id: "p", cwd, env })!;
  let seen = look({ start: begun!, containers: [] });
  seen = look(seen);
  // Created, not started: more of the stack may still come.
  expect(seen.start.settled).toBe(false);
  boxes[0].state = "running";
  boxes.push(box(cwd, "db"));
  seen = look(look(seen));
  expect(seen.start.settled).toBe(true);
  boxes.push(box(cwd, "by-hand"));
  expect(look(seen).containers).toEqual(["web", "db"]);
});

test("Given a person's running stack with a changed service, When `up -d` recreates it, Then it stays the person's and the session's end touches nothing", async () => {
  const { cwd, env } = world();
  boxes.push(box(cwd, "web.1"), box(cwd, "db.1", { state: "exited" }));
  start(env, cwd, UP, () => {
    boxes = [box(cwd, "web.2"), box(cwd, "db.2")];
  });
  const report = await stop(env);
  expect(left()).toEqual(["web.2:running", "db.2:running"]);
  expect(downs()).toEqual([]);
  expect(report.stopped[0].notes[0]).toContain("there before this start");
});

test("Given a container name that was taken before, When `run --replace` takes it, Then the new container is not ours", async () => {
  const { cwd, env } = world();
  boxes.push({ id: "old", name: "db", state: "running" });
  start(env, cwd, ["podman", "run", "--replace", "--name", "db", "-d", "pg"], (id) => {
    boxes = [{ id: "new", name: "db", state: "running", proc: id }];
  });
  await stop(env);
  expect(left()).toEqual(["new:running"]);
});

test("Given session B recreating a service of session A's stack, When B ends, Then A keeps it; and when A ends, it goes", async () => {
  const { cwd, env } = world();
  const mine = start(env, cwd, UP, () => boxes.push(box(cwd, "web.1"), box(cwd, "db.1")));
  start(
    env,
    cwd,
    UP,
    () => {
      boxes = [box(cwd, "web.2"), box(cwd, "db.1")];
    },
    "s-other",
  );
  await stop(env, "s-other");
  expect(left()).toEqual(["web.2:running", "db.1:running"]);
  const report = await stop(env);
  expect(report.stopped.map((entry) => entry.id)).toEqual([mine]);
  expect(left()).toEqual([]);
});

test("Given a person who recreated a service of A's stack, When A ends, Then the person's container stays", async () => {
  const { cwd, env } = world();
  start(env, cwd, UP, () => boxes.push(box(cwd, "web.1"), box(cwd, "db.1")));
  boxes = [box(cwd, "web.2"), box(cwd, "db.1")];
  await stop(env);
  expect(left()).toEqual(["web.2:running"]);
});

test("Given another project started in the same directory meanwhile, When the start is recorded, Then only the project it resolved is its own", () => {
  for (const [argv, vars, file, project] of [
    ["docker compose -p slow up -d", {}, "", "slow"],
    ["docker compose up -d", { COMPOSE_PROJECT_NAME: "slow" }, "", "slow"],
    ["docker compose up -d", {}, "COMPOSE_PROJECT_NAME=slow\n", "slow"],
    ["docker compose up -d", {}, "", "shop"],
  ] as const) {
    const { cwd, env } = world();
    boxes = [];
    if (file) writeFileSync(path.join(cwd, ".env"), file);
    const id = start({ ...env, PATH: env.PATH, ...vars }, cwd, argv.split(" "), () =>
      boxes.push(box(cwd, "a", { project }), box(cwd, "b", { project: "mine2" })),
    );
    expect(readExtra(env, id)?.containers, argv).toEqual(["a"]);
  }
});

test("Given session B's unchanged `up -d` on A's stack, When A ends, Then the stack stays for B and A's row says so; once B has ended, `workit stop <id>` removes it", async () => {
  const { cwd, env } = world();
  const mine = start(env, cwd, UP, () => boxes.push(box(cwd, "web"), box(cwd, "db")));
  const theirs = start(env, cwd, UP, () => {}, "s-other");
  // B's row lives though it created nothing.
  const report = await stop(env);
  expect(left()).toEqual(["web:running", "db:running"]);
  expect(report.failed).toEqual([]);
  expect(report.skipped[0]).toMatchObject({ id: mine });
  expect(report.skipped[0].reason).toContain(`${theirs} of session s-other uses`);
  expect(ended(env, mine)).toBe(false);
  const early = await reapOrphans({ ...context(env, "s-new"), caller: null });
  expect(early.stopped).toEqual([]);
  await stop(env, "s-other");
  expect(ended(env, theirs)).toBe(true);
  expect(left()).toEqual(["web:running", "db:running"]);
  const last = await stopById(env, mine);
  expect(last.stopped.map((entry) => entry.id)).toEqual([mine]);
  expect(left()).toEqual([]);
});

test("Given two starts of one session on one stack, When it ends, Then neither holds the other's containers", async () => {
  const { cwd, env } = world();
  start(env, cwd, UP, () => boxes.push(box(cwd, "web")));
  start(env, cwd, [...UP, "web"], () => {});
  await stop(env);
  expect(left()).toEqual([]);
});

test("Given a container with an anonymous volume, When it is removed, Then the output names the volume and where it was, and it stays", async () => {
  const { cwd, env } = world();
  const [kept, gone] = ["a".repeat(64), "b".repeat(64)];
  volumes = [kept, "shop_data"];
  start(env, cwd, UP, () =>
    boxes.push(
      box(cwd, "db", {
        name: "shop-db-1",
        volumes: { [kept]: "/var/lib/data", shop_data: "/named", [gone]: "/tmp/x" },
      }),
    ),
  );
  const report = await stop(env);
  expect(report.stopped[0].notes).toEqual([
    `anonymous volume ${kept} (/var/lib/data of shop-db-1) stays, attached to nothing now`,
  ]);
  expect(calls.some((call) => call.args.includes("volume") && call.args.includes("rm"))).toBe(
    false,
  );
});

test("Given a `down` that fails or never answers, When the stop is done or tried again, Then the network the start made goes and no other", async () => {
  for (const how of ["fails", "hangs"] as const) {
    const { cwd, env } = world();
    boxes = [];
    networks = { theirs: "elsewhere", before: "shop" };
    down = how;
    const id = start(env, cwd, UP, () => {
      boxes.push(box(cwd, "web"));
      networks.made = "shop";
    });
    await stop(env);
    if (how === "hangs") {
      expect(ended(env, id)).toBe(false);
      // Its containers went in the end; the network did not.
      boxes = [];
      down = "works";
      // The sweep keeps the row: it names what is left to do.
      await reapOrphans({ ...context(env, "s-new"), caller: null });
      expect(ended(env, id)).toBe(false);
      await stopById(env, id);
    }
    expect(ended(env, id)).toBe(true);
    expect(Object.keys(networks)).toEqual(["theirs", "before"]);
  }
});

test("Given an `up` by a person while the stack goes down, When the down ends, Then their container and its network stay", async () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => {
    boxes.push(box(cwd, "web.1"));
    networks.made = "shop";
  });
  meanwhile = () => boxes.push(box(cwd, "web.2"));
  await stop(env);
  expect(left()).toEqual(["web.2:running"]);
  expect(networks).toEqual({ made: "shop" });
  expect(ended(env, id)).toBe(true);
});

test("Given a registered `up` of the same stack under way, When the stack's session ends, Then nothing goes down under it", async () => {
  const { cwd, env } = world();
  start(env, cwd, UP, () => boxes.push(box(cwd, "web")));
  const theirs = start(env, cwd, UP, () => {}, "s-other");
  const begun = beginDocker(procsDeps.docker, UP, env, { cwd, ...NONE });
  updateExtra(env, theirs, {
    docker: begun,
    containers: [],
    exitCode: null,
    supervisorPid: process.pid,
  });
  const report = await stop(env);
  expect(left()).toEqual(["web:running"]);
  expect(report.skipped[0].reason).toContain("is starting");
});

test("Given a docker daemon that restarts, When the session ends meanwhile, Then `workit stop <id>` takes the stack once it answers, stopped or not", async () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => boxes.push(box(cwd, "web"), box(cwd, "db")));
  dead = true;
  expect((await stop(env)).failed[0].reason).toContain("docker could not be asked");
  expect(ended(env, id)).toBe(false);
  dead = false;
  // No restart policy: they are still there, stopped.
  for (const entry of boxes) entry.state = "exited";
  await stopById(env, id);
  expect(left()).toEqual([]);
  expect(ended(env, id)).toBe(true);
});

test("Given a docker daemon that restarted, When the session's own `up -d` wakes its stopped stack, Then it is still its own", async () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => boxes.push(box(cwd, "web")));
  boxes[0].state = "exited";
  const { containers, docker } = readExtra(env, id)!;
  const own = { containers: containers! };
  const begun = beginDocker(procsDeps.docker, UP, env, { cwd, ...own })!;
  boxes[0].state = "running";
  expect(docker?.settled).toBe(true);
  const seen = sampleDocker(procsDeps.docker, begun, containers!, { id, cwd, env, last: true })!;
  expect(seen.containers).toEqual(["web"]);
});

for (const [name, argv, vars, files, expected] of [
  [
    "files, profiles, an env file and a project name",
    "docker --context lab compose -f a.yml --file=b.yml -p shop --profile dev --env-file x.env up web",
    {},
    ["a.yml", "b.yml"],
    "docker --context lab compose -f a.yml --file=b.yml --profile dev --env-file x.env -p shop down --remove-orphans",
  ],
  [
    "COMPOSE_FILE and profiles in the environment",
    "docker compose up",
    { COMPOSE_FILE: "a.yml", COMPOSE_PROFILES: "dev" },
    ["a.yml"],
    "docker compose -p shop down --remove-orphans",
  ],
  [
    "docker-compose v1",
    "docker-compose --project-name shop -f a.yml up",
    {},
    ["a.yml"],
    "docker-compose -f a.yml -p shop down --remove-orphans",
  ],
  [
    "podman",
    "podman compose -f a.yml up",
    {},
    ["a.yml"],
    "podman compose -f a.yml -p shop down --remove-orphans",
  ],
] as const)
  test(`Given a stack started with ${name}, When it stops, Then down meets the same stack`, async () => {
    const { cwd, env } = world();
    const words = argv.split(" ");
    expect(procKind(words)).toBe("docker");
    const labels = files.map((file) => path.join(cwd, file)).join(",");
    start({ ...env, PATH: env.PATH, ...vars }, cwd, words, () =>
      boxes.push(
        box(cwd, "web", { files: labels }),
        // Another stack of the same folder, from another file.
        box(cwd, "else", { files: path.join(cwd, "other.yml"), project: "else" }),
      ),
    );
    // The stop runs in another shell: its own COMPOSE_FILE does not count.
    await stop({ ...env, PATH: env.PATH, COMPOSE_FILE: "/elsewhere.yml" });
    const [call] = downs();
    expect([call.options.command, ...call.args].join(" ")).toBe(expected);
    expect(call.options.env?.COMPOSE_FILE).toBe((vars as Record<string, string>).COMPOSE_FILE);
    expect(call.options.env?.COMPOSE_PROFILES).toBe(
      (vars as Record<string, string>).COMPOSE_PROFILES,
    );
    expect(left()).toEqual(["else:running"]);
  });

test("Given a COMPOSE_FILE in .env that points to another folder, When the start is recorded, Then its containers are found", () => {
  const { cwd, env } = world();
  const infra = path.join(temp(), "infra");
  mkdirSync(infra);
  writeFileSync(path.join(cwd, ".env"), `A=1\nCOMPOSE_FILE=${path.join(infra, "dev.yml")}\n`);
  const id = start(env, cwd, UP, () =>
    boxes.push(box(infra, "web", { files: path.join(infra, "dev.yml"), project: "infra" })),
  );
  expect(readExtra(env, id)?.containers).toEqual(["web"]);
});

test("Given a compose file deleted or changed since the start, When down fails or leaves a container, Then this start's own ones are removed", async () => {
  for (const how of ["fails", "leaves"] as const) {
    const { cwd, env } = world();
    down = how;
    boxes = [];
    const id = start(env, cwd, UP, () => boxes.push(box(cwd, "web")));
    const report = await stop(env);
    expect(left()).toEqual([]);
    expect(ended(env, id)).toBe(true);
    expect(report.stopped[0].notes).toEqual(
      how === "fails"
        ? [
            "docker compose down failed (no such file: compose.yml): only this start's own containers were removed",
          ]
        : [],
    );
  }
});

test("Given a down that hangs, or a docker that does not answer, When the session ends, Then the row stays and `workit stop <id>` takes the stack down", async () => {
  for (const how of ["hangs", "dead"] as const) {
    const { cwd, env } = world();
    boxes = [];
    const id = start(env, cwd, UP, () => boxes.push(box(cwd, "web")));
    if (how === "hangs") down = "hangs";
    else dead = true;
    const report = await stop(env);
    expect(report.failed.map((entry) => entry.id)).toEqual([id]);
    expect(ended(env, id)).toBe(false);
    down = "works";
    dead = false;
    const again = await stopById(env, id);
    expect(again.stopped.map((entry) => entry.id)).toEqual([id]);
    expect(left()).toEqual([]);
    expect(ended(env, id)).toBe(true);
  }
});

test("Given `docker run`, When it starts and stops, Then a label names its container and only that one goes", async () => {
  const { cwd, env } = world();
  const argv = ["docker", "run", "-d", "nginx"];
  expect(labelled(argv, "p1")).toEqual([
    "docker",
    "run",
    "--label",
    `${PROC_LABEL}=p1`,
    "-d",
    "nginx",
  ]);
  expect(labelled(UP, "p1")).toEqual(UP);
  start(env, cwd, argv, (id) =>
    boxes.push({ id: "mine", state: "running", proc: id }, { id: "theirs", state: "running" }),
  );
  const report = await stop(env);
  expect(left()).toEqual(["theirs:running"]);
  expect(report.stopped[0].notes).toEqual([]);
});

test("Given containers somebody already removed, When the row is stopped, Then it ends and docker is told nothing", async () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => boxes.push(box(cwd, "web")));
  boxes = [];
  await stop(env);
  expect(calls.some((call) => /^(?:stop|rm|down)$/u.test(call.args[0]))).toBe(false);
  expect(downs()).toEqual([]);
  expect(ended(env, id)).toBe(true);
});

test("Given commands that start no container, When they are classified, Then they are servers", () => {
  for (const line of ["docker exec web npm run dev", "docker compose logs -f", "npm run dev"])
    expect(procKind(line.split(" ")), line).toBe("server");
});

test.skipIf(process.platform === "win32")(
  "Given a docker client that ignores SIGTERM and never ends, When it is asked, Then the call gives up at its bound",
  () => {
    const client = path.join(temp(), "docker");
    writeFileSync(client, "#!/bin/sh\ntrap '' TERM\nwhile :; do sleep 0.2; done\n");
    chmodSync(client, 0o755);
    const answer = saved.docker(["compose", "down"], { command: client, timeoutMs: 300 });
    expect(answer).toMatchObject({ status: null, timedOut: true });
  },
);

test("Given `up -d` that just ended and whose containers are not recorded yet, When a stop comes, Then the stack still goes down", async () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => {});
  const begun = beginDocker(procsDeps.docker, UP, env, { cwd, ...NONE });
  boxes.push(box(cwd, "web"));
  // The supervisor (this process here) lives and has not looked since the command ended.
  updateExtra(env, id, {
    docker: begun,
    containers: [],
    exitCode: null,
    supervisorPid: process.pid,
  });
  const report = await stop(env);
  expect(report.stopped[0]).toMatchObject({ id, containers: ["web"] });
  expect(left()).toEqual([]);
});

test("Given a detached stack, When it is started again, Then only its own session's row in that checkout is refreshed", () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => boxes.push(box(cwd, "web")));
  const store = openProcs(env);
  try {
    const found = (argv: string, dir = cwd, session: string | null = "s-owner") =>
      stackRow(store, env, argv.split(" "), dir, session)?.id;
    expect(found("docker compose --profile dev up -d")).toBe(id);
    expect(found("docker compose up -d", cwd, "s-owner:worker")).toBe(id);
    expect(found("docker compose up -d", cwd, "s-other")).toBeUndefined();
    expect(found("docker compose up -d", cwd, null)).toBeUndefined();
    expect(found("docker compose -p other up -d")).toBeUndefined();
    expect(found("docker compose -f other.yml up -d")).toBeUndefined();
    expect(found("docker compose up -d", temp())).toBeUndefined();
    expect(found("docker run -d nginx")).toBeUndefined();
    // Its first start still runs: nothing to refresh yet.
    updateExtra(env, id, { exitCode: null, supervisorPid: process.pid });
    expect(found("docker compose up -d")).toBeUndefined();
  } finally {
    store.close();
  }
  expect(startMode(UP)).toBe("detached");
});

test("Given a stack started again, When its containers are recorded, Then the earlier ones stay its own and a stranger's does not join", () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => boxes.push(box(cwd, "web"), box(cwd, "db")));
  boxes.push(box(cwd, "by-hand"));
  const extra = readExtra(env, id)!;
  const begun = beginDocker(procsDeps.docker, UP, env, {
    cwd,
    containers: extra.containers!,
  })!;
  // `up` replaced one and added one.
  boxes = boxes.filter((entry) => entry.id !== "web");
  boxes.push(box(cwd, "web-2", { service: "web" }), box(cwd, "api"));
  const seen = sampleDocker(procsDeps.docker, begun, extra.containers!, {
    id,
    cwd,
    env,
    last: true,
  })!;
  expect(seen.containers.toSorted()).toEqual(["api", "db", "web-2"]);
});

/** Say on the row `id` that its owner's host process is gone. */
const hostGone = (env: NodeJS.ProcessEnv, id: string) => {
  const { pid } = spawnSync(process.execPath, ["-e", ""], { timeout: 30_000 });
  const store = openProcs(env);
  upsertProc(store, id, () => ({ hostPid: pid }));
  store.close();
  expect(dockerNote(env, rowOf(env, id))).toContain(`host process ${pid} is gone`);
};
const rowOf = (env: NodeJS.ProcessEnv, id: string) => {
  const store = openProcs(env);
  try {
    return readProc(store, id)!;
  } finally {
    store.close();
  }
};
const sweep = (env: NodeJS.ProcessEnv) => reapOrphans({ ...context(env, "s-new"), caller: null });

test("Given a host that restarted, When the sweep runs, Then the stack of a session that can come back stays and is named", async () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => boxes.push(box(cwd, "web")));
  hostGone(env, id);
  const report = await sweep(env);
  expect(left()).toEqual(["web:running"]);
  expect([report.stopped, report.orphans, report.failed]).toEqual([[], [], []]);
  expect(report.unknown[0]).toMatchObject({ id });
  expect(report.unknown[0].reason).toContain(`its session can come back`);
  expect(report.unknown[0].reason).toContain(`workit stop ${id}`);
  // Its containers removed by hand: only the row was left, and it goes.
  boxes = [];
  expect((await sweep(env)).unknown).toEqual([]);
  expect(ended(env, id)).toBe(true);
});

test("Given a session that ended and whose stop failed, When the sweep runs, Then the stack runs on and is named, and `workit stop <id>` removes it", async () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => boxes.push(box(cwd, "web")));
  dead = true;
  await stop(env);
  dead = false;
  const report = await sweep(env);
  expect(left()).toEqual(["web:running"]);
  expect(report.stopped).toEqual([]);
  expect(report.unknown.map((entry) => entry.id)).toEqual([id]);
  expect(report.unknown[0].reason).toContain("its stop was not done (docker could not be asked");
  expect(report.unknown[0].reason).toContain(`workit stop ${id}`);
  await stopById(env, id);
  expect(left()).toEqual([]);
  expect(ended(env, id)).toBe(true);
});

test("Given A's stop skipped because B uses the stack, When A is resumed in another checkout, B ends and a sweep runs, Then the stack runs on", async () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => boxes.push(box(cwd, "web")));
  start(env, cwd, UP, () => {}, "s-other");
  expect((await stop(env)).skipped.map((entry) => entry.id)).toEqual([id]);
  const elsewhere = path.join(temp(), "elsewhere");
  mkdirSync(path.join(elsewhere, ".git"), { recursive: true });
  const marker = markerFile(elsewhere, env.WORKIT_STATE_DIR);
  mkdirSync(path.dirname(marker), { recursive: true });
  writeFileSync(
    marker,
    JSON.stringify({
      version: 1,
      session: "s-owner",
      host: "opencode",
      pid: process.pid,
      checkout: elsewhere,
      heartbeatAt: new Date().toISOString(),
    }),
  );
  await stop(env, "s-other");
  const report = await sweep(env);
  expect(left()).toEqual(["web:running"]);
  expect(report.unknown.map((entry) => entry.id)).toEqual([id]);
});

test("Given a start cut off before its containers were written down, When its session ends, Then they are not guessed and the output says how to find them", async () => {
  const { cwd, env } = world();
  const id = start(env, cwd, UP, () => {});
  const begun = beginDocker(procsDeps.docker, UP, env, { cwd, ...NONE });
  boxes.push(box(cwd, "web"));
  updateExtra(env, id, { docker: begun, containers: [], exitCode: null, supervisorPid: null });
  const store = openProcs(env);
  upsertProc(store, id, () => ({ endedAt: null, endReason: null }));
  store.close();
  const report = await stop(env);
  expect(left()).toEqual(["web:running"]);
  expect(report.stopped[0].notes[0]).toContain("label=com.docker.compose.project=shop");
});

test("Given what docker says of a stack, Then its running containers are read with their pid, ports and addresses, and an answer that is no answer is none", () => {
  const engine = { engine: ["docker"], env: {} };
  const lines = [
    `c1\ttrue\t4711\tnull\t{"443/tcp":null,"80/tcp":[{"HostIp":"127.0.0.1","HostPort":"8080"}],"53/udp":[{"HostIp":"","HostPort":"53"}]}\t{"shop_default":{"IPAddress":"172.18.0.2"},"other":{"IPAddress":""}}`,
    `c2\tfalse\t0\tnull\t{}\t{"shop_default":{"IPAddress":""}}`,
  ];
  const says = (stdout: string, status = 0, stderr = "") => {
    let format = "";
    const found = runningMembers(
      (args) => {
        format = args[args.indexOf("--format") + 1];
        return { status, stdout, stderr };
      },
      engine,
      ["c1", "c2"],
      {},
    );
    // Docker copies what stands between the fields: a real tab, not a backslash.
    expect(format.split("\t")).toHaveLength(6);
    return found;
  };
  const member = {
    id: "c1",
    pid: 4711,
    execs: 0,
    ports: [
      { host: 8080, protocol: "tcp" },
      { host: 53, protocol: "udp" },
    ],
    addresses: ["172.18.0.2"],
  };
  expect(says(`${lines.join("\n")}\n`)).toEqual([member]);
  const entered = lines[0].replace("\tnull\t", '\t["9f"]\t');
  expect(says(`${entered}\n`)?.[0].execs).toBe(1);
  expect(says(`${lines[0]}\n`, 1, "Error: No such container: c2")).toEqual([member]);
  expect(says("", 1, "Cannot connect to the daemon")).toBeNull();
  expect(says("c1 true 4711 {} {}\n")).toBeNull();
});
