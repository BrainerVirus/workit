// #1248 on a real docker: a compose stack that `workit run --bg` started is
// gone after the stop, its volume stays, and the next start takes the same
// port. Skipped where docker, compose or a small local image is missing:
// nothing is pulled. Every container, network and volume here has a random
// project name, and only those are removed.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { runDeps } from "@/packages/workit-cli/src/verbs/run";
import { browserDeps } from "@/packages/workit-core/src/core/browsers";

const docker = (...args: string[]) =>
  spawnSync("docker", args, { encoding: "utf8", timeout: 60_000 });
const words = (text: string) => text.split(/\s+/u).filter(Boolean);

const image =
  process.platform !== "win32" && docker("compose", "version").status === 0
    ? ["alpine:3.21", "alpine:latest", "alpine:3.20", "busybox:latest"].find(
        (name) => docker("image", "inspect", name).status === 0,
      )
    : undefined;

const saved = { ...runDeps };
const savedProcesses = browserDeps.processes;
const dirs: string[] = [];
const projects: string[] = [];

beforeAll(() => {
  const cli = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
  runDeps.supervisor = () => [process.execPath, cli, "run"];
  runDeps.hostPid = () => null;
  // Never scan host automation browsers of other sessions during `ps` / `gc --procs`.
  browserDeps.processes = () => [];
});
afterAll(() => {
  Object.assign(runDeps, saved);
  browserDeps.processes = savedProcesses;
});
afterEach(() => {
  for (const project of projects.splice(0)) {
    const mine = ["--filter", `label=com.docker.compose.project=${project}`];
    const ids = words(docker("ps", "-aq", ...mine).stdout);
    if (ids.length) {
      // Compose hands an anonymous volume on by name, so `rm -v` would leave it.
      const names = docker("inspect", "--format", "{{range .Mounts}}{{.Name}} {{end}}", ...ids);
      docker("rm", "-f", ...ids);
      const anonymous = words(names.stdout).filter((name) => /^[0-9a-f]{64}$/u.test(name));
      if (anonymous.length) docker("volume", "rm", ...anonymous);
    }
    for (const kind of ["volume", "network"]) {
      const found = words(docker(kind, "ls", "-q", ...mine).stdout);
      if (found.length) docker(kind, "rm", ...found);
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 60_000);

const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wk-stack-"));
  dirs.push(dir);
  return dir;
};
const freePort = () =>
  new Promise<number>((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** A checkout whose folder is `project`, with `services` (name to its extra lines). */
const checkout = (project: string, services: Record<string, string>) => {
  const dir = path.join(temp(), project);
  mkdirSync(dir);
  const body = Object.entries(services).map(
    ([name, more]) =>
      `  ${name}:\n    image: ${image}\n    pull_policy: never\n    init: true\n    command: sleep 600\n${more}`,
  );
  writeFileSync(path.join(dir, "compose.yml"), `services:\n${body.join("")}volumes:\n  data:\n`);
  return dir;
};
const project = () => {
  const name = `wkdown${randomBytes(5).toString("hex")}`;
  projects.push(name);
  return name;
};
const environment = (session: string, state: string, config: string) => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.env.PATH,
    WORKIT_SESSION_ID: session,
    WORKIT_HOST: "claude-code",
    WORKIT_LEASE: "",
    WORKIT_WORKSPACE_ROOT: "",
    WORKIT_STATE_DIR: state,
    WORKIT_CONFIG_DIR: config,
  };
  for (const key of ["OPENCODE_SESSION_ID", "PI_SESSION_ID", "CODEX_THREAD_ID"]) delete env[key];
  return env;
};
const cli = async (cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};
const containers = (name: string, all = true) =>
  words(
    docker("ps", all ? "-aq" : "-q", "--filter", `label=com.docker.compose.project=${name}`).stdout,
  );
const until = async (check: () => boolean) => {
  for (let turn = 0; turn < 100 && !check(); turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 200));
  expect(check()).toBe(true);
};
const noLease = ["--no-lease", "--reason", "test"];

test.skipIf(!image)(
  "Given a compose stack with a port and a volume, When it is stopped and started again, Then it is gone, its volume stays and the port is taken again, detached or attached",
  async () => {
    const name = project();
    const port = await freePort();
    const dir = checkout(name, {
      web: `    ports: ["127.0.0.1:${port}:80"]\n    volumes: ["data:/data"]\n`,
      db: "",
    });
    const env = environment("s-stack", temp(), temp());
    for (const flags of [["-d"], []]) {
      const run = ["run", "--bg", ...noLease, "--port", String(port), "--"];
      const started = await cli(dir, env, ...run, "docker", "compose", "up", ...flags);
      expect(started.code, started.stderr).toBe(0);
      await until(() => containers(name, false).length === 2);
      expect(docker("port", `${name}-web-1`).stdout).toContain(`:${port}`);
      const stopped = await cli(dir, env, "stop", "--session", "s-stack");
      expect(stopped.code, stopped.stderr).toBe(0);
      expect(stopped.stdout).not.toContain("not taken down");
      expect(containers(name), stopped.stdout).toEqual([]);
      expect(docker("network", "inspect", `${name}_default`).status).not.toBe(0);
      expect(docker("volume", "inspect", `${name}_data`).status).toBe(0);
    }
  },
  180_000,
);

test.skipIf(!image)(
  "Given two checkouts with one folder name and a session each, When one stops, Then the other's container runs on",
  async () => {
    const name = project();
    const [state, config] = [temp(), temp()];
    const mine = checkout(name, { web: "" });
    const theirs = checkout(name, { api: "" });
    const up = ["run", "--bg", ...noLease, "--", "docker", "compose", "up", "-d"];
    const first = environment("s-mine", state, config);
    const second = environment("s-theirs", state, config);
    expect((await cli(mine, first, ...up)).code).toBe(0);
    const [web] = containers(name);
    expect((await cli(theirs, second, ...up)).code).toBe(0);
    const api = containers(name).find((id) => id !== web);
    const stopped = await cli(mine, first, "stop", "--session", "s-mine");
    expect(stopped.stdout).toContain(`not taken down: 1 container of project ${name}`);
    expect(containers(name, false)).toEqual([api!]);
    await cli(theirs, second, "stop", "--session", "s-theirs");
    expect(containers(name)).toEqual([]);
  },
  180_000,
);

test.skipIf(!image)(
  "Given a stack that already runs, When an attached `up` over it is stopped, Then the stack runs on",
  async () => {
    const name = project();
    const dir = checkout(name, { web: "" });
    const env = environment("s-over", temp(), temp());
    expect(spawnSync("docker", ["compose", "up", "-d"], { cwd: dir, timeout: 60_000 }).status).toBe(
      0,
    );
    const before = containers(name, false);
    const run = ["run", "--bg", ...noLease, "--port", "9", "--", "docker", "compose", "up"];
    const started = await cli(dir, env, ...run);
    expect(started.code, started.stderr).toBe(0);
    await cli(dir, env, "stop", "--session", "s-over");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(containers(name, false)).toEqual(before);
  },
  180_000,
);

test.skipIf(!image)(
  "Given a port that is taken, When `up -d` fails half way, Then run says so and a stop removes what it created",
  async () => {
    const name = project();
    const holder = net.createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const { port } = holder.address() as net.AddressInfo;
    try {
      const dir = checkout(name, { web: `    ports: ["127.0.0.1:${port}:80"]\n` });
      const env = environment("s-half", temp(), temp());
      const run = ["run", "--bg", ...noLease, "--", "docker", "compose", "up", "-d"];
      const started = await cli(dir, env, ...run);
      expect(started.code).not.toBe(0);
      expect(started.stderr).toContain("workit stop p");
      expect(started.stdout).toMatch(/already in use|already allocated|bind/u);
      expect(containers(name)).toHaveLength(1);
      await cli(dir, env, "stop", "--session", "s-half");
      expect(containers(name)).toEqual([]);
    } finally {
      holder.close();
    }
  },
  180_000,
);

test.skipIf(!image)(
  "Given `up -d` again after the file changed, When it ends, Then the agent sees its output and ports, one row holds old and new containers, and a stop takes all down",
  async () => {
    const name = project();
    const port = await freePort();
    const web = `    ports: ["127.0.0.1:${port}:80"]\n`;
    const dir = checkout(name, { web });
    const env = environment("s-again", temp(), temp());
    const up = ["run", "--bg", ...noLease, "--", "docker", "compose", "up", "-d"];
    const first = await cli(dir, env, ...up);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toContain(`${name}-web-1`);
    expect(first.stderr).toContain(`ports ${port}`);
    const id = /registered (p\w+)/u.exec(first.stderr)?.[1];
    const same = await cli(dir, env, ...up);
    expect(same.code, same.stderr).toBe(0);
    expect(same.stderr).toContain(`refreshed ${id}, ports ${port}`);
    // Only this run's output, not the log of the one before.
    expect(same.stdout).not.toContain("Created");
    const file = path.join(dir, "compose.yml");
    const body = readFileSync(file, "utf8").replace("sleep 600", "sleep 700");
    writeFileSync(
      file,
      body.replace(
        "volumes:\n",
        `  api:\n    image: ${image}\n    pull_policy: never\n    init: true\n    command: sleep 600\nvolumes:\n`,
      ),
    );
    const changed = await cli(dir, env, ...up);
    expect(changed.code, changed.stderr).toBe(0);
    expect(changed.stderr).toContain(`refreshed ${id}`);
    expect(containers(name, false)).toHaveLength(2);
    const listed = await cli(dir, env, "ps", "--json");
    expect(JSON.parse(listed.stdout).data.processes).toHaveLength(1);
    const stopped = await cli(dir, env, "stop", "--session", "s-again");
    expect(stopped.stdout).not.toContain("not taken down");
    expect(containers(name)).toEqual([]);
  },
  180_000,
);

test.skipIf(!image)(
  "Given `docker run -d`, When it is started, Then stdout is the container id alone and a stop removes that container",
  async () => {
    const env = environment("s-run", temp(), temp());
    const command = ["docker", "run", "-d", "--init", image!, "sleep", "600"];
    const started = await cli(temp(), env, "run", "--bg", ...noLease, "--", ...command);
    const id = started.stdout.trim();
    try {
      expect(id).toMatch(/^[0-9a-f]{64}$/u);
      expect((await cli(temp(), env, "stop", "--session", "s-run")).code).toBe(0);
      expect(docker("container", "inspect", id).status).not.toBe(0);
    } finally {
      if (/^[0-9a-f]{64}$/u.test(id)) docker("rm", "-f", id);
    }
  },
  60_000,
);

const UP = ["run", "--bg", ...noLease, "--", "docker", "compose", "up", "-d"];
/** Change what compose compares, so the next `up` recreates every service. */
const change = (dir: string) => {
  const file = path.join(dir, "compose.yml");
  writeFileSync(file, readFileSync(file, "utf8").replaceAll("sleep 600", "sleep 601"));
};

test.skipIf(!image)(
  "Given a person's stack with a file in an anonymous volume, When an agent's `up -d` recreates it and the session ends, Then stack and file are there",
  async () => {
    const name = project();
    const dir = checkout(name, { web: `    volumes: ["/data"]\n` });
    const person = () =>
      spawnSync("docker", ["compose", "up", "-d"], { cwd: dir, timeout: 60_000 });
    expect(person().status).toBe(0);
    const [old] = containers(name);
    docker("exec", `${name}-web-1`, "sh", "-c", "echo work > /data/file");
    change(dir);
    const env = environment("s-guest", temp(), temp());
    const started = await cli(dir, env, ...UP);
    expect(started.code, started.stderr).toBe(0);
    expect(started.stderr).toContain("all of it was there before");
    expect(containers(name)).not.toEqual([old]);
    const stopped = await cli(dir, env, "stop", "--session", "s-guest", "--reason", "session-end");
    expect(stopped.stdout).toContain("there before this start");
    expect(containers(name, false)).toHaveLength(1);
    expect(docker("exec", `${name}-web-1`, "cat", "/data/file").stdout).toBe("work\n");
  },
  180_000,
);

test.skipIf(!image)(
  "Given session A's stack, When B recreates it and A ends first, Then it stays for B; B's end and a sweep leave it, and `workit stop <id>` removes it and names its anonymous volume",
  async () => {
    const name = project();
    const [state, config] = [temp(), temp()];
    const dir = checkout(name, { web: `    volumes: ["/data"]\n` });
    const first = environment("s-a", state, config);
    const second = environment("s-b", state, config);
    expect((await cli(dir, first, ...UP)).code).toBe(0);
    change(dir);
    expect((await cli(dir, second, ...UP)).code).toBe(0);
    const end = ["--reason", "session-end"];
    const ended = await cli(dir, first, "stop", "--session", "s-a", ...end);
    expect(ended.code, ended.stderr).toBe(0);
    expect(ended.stdout).toContain("of session s-b uses its containers");
    expect((await cli(dir, first, "ps")).stdout).toContain("its stop was not done");
    await cli(dir, second, "stop", "--session", "s-b", ...end);
    expect(containers(name, false)).toHaveLength(1);
    const swept = await cli(dir, second, "stop", "--orphans");
    expect(containers(name, false), swept.stdout).toHaveLength(1);
    const id = /listed (p\w+): its stop was not done/u.exec(swept.stdout)?.[1];
    const done = await cli(dir, first, "stop", id ?? "none");
    const volume = /anonymous volume ([0-9a-f]{64}) \(\/data of \S+-web-1\)/u.exec(
      done.stdout,
    )?.[1];
    expect(containers(name), done.stdout).toEqual([]);
    expect(docker("network", "inspect", `${name}_default`).status).not.toBe(0);
    expect(docker("volume", "inspect", volume ?? "none").status).toBe(0);
    // A busy daemon can refuse the first try.
    await until(() => {
      docker("volume", "rm", volume!);
      return docker("volume", "inspect", volume!).status !== 0;
    });
  },
  180_000,
);

test.skipIf(!image)(
  "Given a host process that is gone, When a session start sweeps, Then the stack stays and is named",
  async () => {
    const name = project();
    const dir = checkout(name, { web: "" });
    const env = environment("s-back", temp(), temp());
    const host = spawnSync("true", { timeout: 5_000 }).pid;
    runDeps.hostPid = () => host;
    try {
      expect((await cli(dir, env, ...UP)).code).toBe(0);
    } finally {
      runDeps.hostPid = () => null;
    }
    const swept = await cli(dir, env, "stop", "--orphans", "--reason", "session-start");
    expect(swept.stdout).toContain("its session can come back");
    expect((await cli(dir, env, "gc", "--procs")).stdout).toContain("its session can come back");
    expect((await cli(dir, env, "ps")).stdout).toContain(`host process ${host} is gone`);
    expect(containers(name, false)).toHaveLength(1);
  },
  180_000,
);

test.skipIf(!image)(
  "Given a person's `-p other up` in the same directory during a slow start, When the session ends, Then only the agent's project goes",
  async () => {
    const [slow, other] = [project(), project()];
    const dir = checkout("shop", {
      web: `    healthcheck: { test: "test -f /ok", interval: 1s, retries: 60 }\n`,
      db: `    depends_on: { web: { condition: service_healthy } }\n`,
    });
    const env = environment("s-slow", temp(), temp());
    const run = ["run", "--bg", ...noLease, "--", "docker", "compose", "-p", slow, "up", "-d"];
    const starting = cli(dir, env, ...run);
    await until(() => containers(slow, false).length === 1);
    const theirs = spawnSync("docker", ["compose", "-p", other, "up", "-d", "web"], {
      cwd: dir,
      timeout: 60_000,
    });
    expect(theirs.status).toBe(0);
    docker("exec", `${slow}-web-1`, "touch", "/ok");
    expect((await starting).code).toBe(0);
    await cli(dir, env, "stop", "--session", "s-slow");
    expect(containers(slow)).toEqual([]);
    expect(containers(other, false)).toHaveLength(1);
  },
  180_000,
);

test.skipIf(!image)(
  "Given a compose file deleted since the start, When the stack is stopped, Then its containers and the network go all the same",
  async () => {
    const name = project();
    const dir = checkout(name, { web: "" });
    const env = environment("s-gone", temp(), temp());
    expect((await cli(dir, env, ...UP)).code).toBe(0);
    rmSync(path.join(dir, "compose.yml"));
    const stopped = await cli(dir, env, "stop", "--session", "s-gone");
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(containers(name)).toEqual([]);
    expect(docker("network", "inspect", `${name}_default`).status).not.toBe(0);
  },
  180_000,
);
