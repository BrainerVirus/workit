// #1248: what a docker start created goes down with it. A fake engine keeps
// the containers and records the calls, so ownership, `compose down` and its
// fallbacks run on every platform with no docker.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  openProcs,
  procKind,
  procsDeps,
  readExtra,
  reapOrphans,
  stackRow,
  stopProcesses,
  updateExtra,
} from "@/packages/workit-core/src/core/procs";
import {
  beginDocker,
  labelled,
  PROC_LABEL,
  sampleDocker,
  startMode,
  type DockerOptions,
} from "@/packages/workit-core/src/core/procs-docker";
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
};
let boxes: Box[] = [];
let calls: Array<{ args: string[]; options: DockerOptions }> = [];
/** What `compose down` does instead of its job. */
let down: "works" | "fails" | "hangs" | "leaves" = "works";
let dead = false;

const dirs: string[] = [];
const saved = { ...procsDeps };
const savedBrowsers = { ...browserDeps };
const done = (stdout = "") => ({ status: 0, stdout, stderr: "" });

beforeEach(() => {
  boxes = [];
  calls = [];
  down = "works";
  dead = false;
  browserDeps.processes = () => [];
  procsDeps.docker = (args, options = {}) => {
    calls.push({ args, options });
    if (dead) return { status: 1, stdout: "", stderr: "Cannot connect to the daemon" };
    if (args.includes("down")) {
      if (down === "hangs") return { status: null, stdout: "", stderr: "", timedOut: true };
      if (down === "fails")
        return { status: 14, stdout: "", stderr: "no such file: compose.yml\n" };
      const project = args[args.lastIndexOf("-p") + 1];
      if (down === "works") boxes = boxes.filter((box) => box.project !== project);
      return done();
    }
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
  const begun = beginDocker(procsDeps.docker, argv, env);
  if (!begun) throw new Error("not a docker start");
  appear(id);
  const seen = sampleDocker(procsDeps.docker, begun, [], { id, cwd, env, last: true });
  if (!seen) throw new Error("docker did not answer");
  updateExtra(env, id, {
    name: "dev",
    state: "running",
    exitCode: 0,
    containers: seen.containers,
    docker: seen.start,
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
  // The one it woke stops and is not removed.
  expect(left()).toEqual(["db:running", "old:exited"]);
  expect(report.stopped[0].notes[0]).toContain("not taken down: 2 containers of project shop");
  expect(report.stopped[0].notes[1]).toContain("1 container stopped, not removed");
});

test("Given a container added by hand once the stack is up, When the stack stops, Then it stays", async () => {
  const { cwd, env } = world();
  const begun = beginDocker(procsDeps.docker, ["docker", "compose", "up"], env);
  boxes.push(box(cwd, "web", { state: "created" }));
  const look = (from: NonNullable<ReturnType<typeof sampleDocker>>) =>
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

test("Given two live starts that recorded one container, When one stops, Then the container is left to the other", async () => {
  const { cwd, env } = world();
  const first = start(env, cwd, UP, () => boxes.push(box(cwd, "web")));
  const second = start(env, cwd, UP, () => {}, "s-other");
  updateExtra(env, second, { containers: ["web"], docker: readExtra(env, first)!.docker });
  const report = await stop(env);
  expect(left()).toEqual(["web:running"]);
  expect(report.stopped[0].notes[0]).toContain("left to another registered start");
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
    boxes.push(box(infra, "web", { files: path.join(infra, "dev.yml") })),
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

test("Given a down that hangs, or a docker that does not answer, When the session ends, Then the row stays and the next sweep takes the stack down", async () => {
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
    // Its host process lives on (OpenCode's does): the failed stop is the reason to sweep it.
    const swept = await reapOrphans({ ...context(env, "s-new"), caller: null });
    expect(swept.stopped.map((entry) => entry.id)).toEqual([id]);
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
  expect(calls.map((call) => call.args[0])).toEqual(["ps"]);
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
  const begun = beginDocker(procsDeps.docker, UP, env);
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
    created: extra.docker!.created,
    containers: extra.containers!,
  })!;
  // `up` replaced one and added one.
  boxes = boxes.filter((entry) => entry.id !== "web");
  boxes.push(box(cwd, "web-2"), box(cwd, "api"));
  const seen = sampleDocker(procsDeps.docker, begun, extra.containers!, {
    id,
    cwd,
    env,
    last: true,
  })!;
  expect(seen.start.created.toSorted()).toEqual(["api", "db", "web-2"]);
});
