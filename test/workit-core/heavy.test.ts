import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  heavyCommand,
  heavyPlan,
  serverCommand,
  serverPlan,
} from "@/packages/workit-core/src/core/heavy";
import { maybeHeavy } from "@/packages/workit-core/src/core/heavy-words";
import { checksPath } from "@/test/workit-core/task-fixtures";

let root: string;
let state: string;
let env: NodeJS.ProcessEnv;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "workit-heavy-"));
  mkdirSync(path.join(root, ".git"));
  state = mkdtempSync(path.join(tmpdir(), "workit-heavy-state-"));
  env = { PATH: process.env.PATH, WORKIT_STATE_DIR: state };
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
});

const heavy = (command: string) => heavyCommand(command, { cwd: root, env }) !== null;

test("given raw heavy commands across ecosystems, when classified, then each is heavy", () => {
  for (const command of [
    "npx jest",
    "npx -y jest --runInBand",
    "npm run test:ci",
    "npm test",
    "npm ci",
    "pnpm -r build",
    "yarn lint",
    "yarn",
    "bun test test/x.test.ts",
    "bun run typecheck",
    "bunx tsc --noEmit",
    "npm exec -- vitest run",
    "make",
    "make -j4 check",
    "go test ./...",
    "cargo clippy --all-targets",
    "./gradlew build",
    "mvn -q verify",
    "dotnet test",
    "python3 -m pytest -q",
    "uv run pytest",
    "poetry run mypy src",
    "bundle exec rspec",
    "docker build -t app .",
    "docker compose build",
    "npx playwright test",
    "sonar-scanner",
  ])
    expect(heavy(command), command).toBe(true);
});

test("given wrappers and chains, when classified, then the heavy command inside is found", () => {
  for (const command of [
    "flock -o x.lock sh -c 'npm test'",
    "flock /tmp/claude-heavy-v2.lock -c 'npx jest'",
    "timeout 300 nice -n 10 env CI=1 npx jest",
    "CI=1 npm run test:ci",
    "cd packages/app && npm run build",
    "bash -c 'cd web && yarn test'",
    "ls; npm run lint | tee lint.log",
    "cargo +nightly build",
    "docker compose up --build",
    "nx run app:build",
    "nx test app",
    "rake spec",
    "pip install requests",
  ]) {
    expect(heavy(command), command).toBe(true);
    // The launchers' pre-check lets every heavy command reach the gate.
    expect(maybeHeavy(command, root, env), command).toBe(true);
  }
});

test("given light commands, dev servers and workit itself, when classified, then none is heavy", () => {
  for (const command of [
    "ls -la",
    "git status",
    "cat package.json",
    "npm run",
    "npm view jest version",
    "jest --version",
    "make help",
    "npm run dev",
    "docker compose up",
    "bun scripts/gen.ts",
    "workit check --heavy -- npm test",
    "workit check --name unit -- bun test test/x.test.ts",
    "npx -y @workit-dev/cli check -- npm test",
    "tsc --watch",
    "jest --watch",
    "vitest watch",
    "npm run test:watch",
    "npm start",
    "pnpm dev",
    "storybook dev -p 6006",
    "npm run storybook",
    "nx graph",
    "rake",
  ])
    expect(heavy(command), command).toBe(false);
});

test("given a light command, when classified repeatedly, then the gate adds well under 5 ms", () => {
  // Warm the module and the file reads once, as a long-lived hook host would.
  heavy("ls -la");
  const runs = 50;
  const started = performance.now();
  for (let index = 0; index < runs; index += 1) {
    heavy("ls -la");
    heavy("git status");
  }
  const perCommand = (performance.now() - started) / (runs * 2);
  expect(perCommand).toBeLessThan(5);
});

test("given a repo pattern in .workit/checks.json, when its command runs, then it is heavy", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "workit-heavy-repo-"));
  try {
    mkdirSync(path.join(repo, ".git"));
    mkdirSync(path.join(repo, "sub"));
    const sub = path.join(repo, "sub");
    expect(heavyCommand("./ci/integration.sh --all", { cwd: sub, env })).toBeNull();
    writeFileSync(
      checksPath(repo),
      JSON.stringify({ resources: { heavyCommands: ["./ci/integration.sh", "task test:*"] } }),
    );
    expect(heavyCommand("./ci/integration.sh --all", { cwd: sub, env })?.source).toEqual({
      pattern: "./ci/integration.sh",
      from: "repo",
    });
    expect(heavyCommand("task test:unit", { cwd: sub, env })).not.toBeNull();
    expect(heavyCommand("task lint", { cwd: sub, env })).toBeNull();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("given machine patterns in the state dir, when a matching command runs, then it is heavy", () => {
  writeFileSync(
    path.join(state, "heavy-commands.json"),
    JSON.stringify({ patterns: ["terraform plan"] }),
  );
  try {
    expect(heavyCommand("cd infra && terraform plan -out x", { cwd: root, env })?.source).toEqual({
      pattern: "terraform plan",
      from: "machine",
    });
    expect(heavyCommand("terraform fmt", { cwd: root, env })).toBeNull();
  } finally {
    rmSync(path.join(state, "heavy-commands.json"), { force: true });
  }
});

const plan = (command: string, cwd = root) => heavyPlan(command, { cwd, env, rules: null });

test("given one simple heavy command, when planned, then it is rewritten verbatim after --, env prefixes kept in front", () => {
  expect(plan("npm run test:ci")).toEqual({
    kind: "rewrite",
    command: "workit check --heavy -- npm run test:ci",
    reason: "npm run test:ci",
  });
  expect(plan("CI=1 npm test")).toMatchObject({
    command: "CI=1 workit check --heavy -- npm test",
  });
  // Decision 420f3463 item 4: the user's flock stays outside, the lease goes inside it.
  expect(plan("flock -o x.lock sh -c 'npm test'")).toMatchObject({
    command: "flock -o x.lock sh -c 'workit check --heavy -- npm test'",
  });
});

test.each([
  [
    "timeout -k 5 900 zsh -c 'go vet && go test'",
    "workit check --heavy -- timeout -k 5 900 zsh -c 'go vet && go test'",
    "go vet; go test",
  ],
  ["env -i A=1 make lint", "workit check --heavy -- env -i A=1 make lint", "make lint"],
  [
    "flock -w 1800 l bash -c 'npx playwright test | tail'",
    "flock -w 1800 l bash -c 'workit check --heavy -- npx playwright test | tail'",
    "playwright test",
  ],
  ["flock /tmp/l -c 'npx jest'", "flock /tmp/l -c 'workit check --heavy -- npx jest'", "jest"],
  ["flock l make test", "flock l workit check --heavy -- make test", "make test"],
  [
    'echo "== $i: $(npx playwright test)"',
    'echo "== $i: $(workit check --heavy -- npx playwright test)"',
    "playwright test",
  ],
  [
    "o=/tmp/out.json; npx playwright test --output=$o",
    "o=/tmp/out.json; workit check --heavy -- npx playwright test --output=$o",
    "playwright test --output=$o",
  ],
])(
  "given `%s` (#1177), when planned, then one rewrite `%s` names each heavy part",
  (command, rewrite, reason) => {
    expect(plan(command)).toEqual({ kind: "rewrite", command: rewrite, reason });
  },
);

test.each([
  ["timeout 60 bash -c 'npm test && rm -rf x'"],
  ['echo "$(date) $(npm test)"'],
  ["flock l bash -c 'cd web && npm test'"],
  ["o=1; npm test; ls"],
  ["o=$(rm -rf x); npm test"],
  ['echo "$(cd web && npm test)"'],
])(
  "given `%s`, a heavy part beside other work, when planned, then it is still split",
  (command) => {
    expect(plan(command).kind).toBe("split");
  },
);

test.each([
  [`bun -e 'tests.forEach((t) => t)'`],
  [`bun -e 'console.log(JSON.stringify({ cmd: "npx playwright test" }))' && echo done`],
  [`bun --eval "const r = {run: 'npm test'}" | head -3`],
  ["git commit -m 'run the e2e suite'"],
  [`git commit -m "npm test passes" && git log -1`],
])(
  "given `%s`, a heavy word inside a quoted argument, when planned, then it is not heavy",
  (command) => {
    expect(heavy(command)).toBe(false);
    expect(plan(command)).toEqual({ kind: "none" });
  },
);

test("given one heavy command followed only by redirects or one tail/head/grep filter, when planned, then it is one rewritten command", () => {
  expect(plan("bun test 2>&1 | tail -50")).toMatchObject({
    kind: "rewrite",
    command: "workit check --heavy -- bun test",
  });
  // #913: the file the filter wrote stays on the unpiped call.
  expect(plan("bun test | tail -50 > out.txt")).toMatchObject({
    kind: "rewrite",
    command: "workit check --heavy -- bun test > out.txt",
  });
  expect(plan("bun test 2>&1 | head -n 20 >> log/run.txt")).toMatchObject({
    command: "workit check --heavy -- bun test >> log/run.txt 2>&1",
  });
  // The filter's stderr file is not where the output went: it is dropped with the filter.
  for (const command of ["bun test | tail -5 2>err.txt", "bun test | tail -n 5 2>/dev/null"])
    expect([command, plan(command)]).toMatchObject([
      command,
      { command: "workit check --heavy -- bun test" },
    ]);
  expect(plan("bun test | tail -5 2>/dev/null 1> out.txt")).toMatchObject({
    command: "workit check --heavy -- bun test > out.txt",
  });
  expect(plan("npm run lint >/dev/null 2>&1")).toMatchObject({
    command: "workit check --heavy -- npm run lint >/dev/null 2>&1",
  });
  expect(plan("bun test | grep -v ok | head -3").kind).toBe("split");
  expect(plan("bun test | tee out.log").kind).toBe("split");
  expect(plan("bun test && ls").kind).toBe("split");
});

test("given a chain with a heavy part, when planned, then it is split, naming the part's lease command and never bash -c", () => {
  for (const command of [
    "git status --short && make test && touch pwned.txt",
    "cd web && npm test",
    "npm test | tee out.log",
    "bash -c 'cd web && npm test'",
  ]) {
    const result = plan(command);
    expect(result.kind, command).toBe("split");
    if (result.kind !== "split") continue;
    expect(result.reason.split("alone:")[1]).not.toContain("bash -c");
    expect(result.unblock).toMatch(/^workit check --heavy -- /u);
  }
  expect(plan("git status --short && make test && touch pwned.txt")).toMatchObject({
    unblock: "workit check --heavy -- make test",
  });
});

test("given an already wrapped command, a light one, or a checkout outside git, when planned, then nothing changes", () => {
  expect(plan("workit check --heavy -- npx jest")).toEqual({ kind: "none" });
  // The targeted unit lane runs as is: the hook neither wraps nor denies it.
  expect(plan("workit check --name unit -- bun test test/x.test.ts")).toEqual({ kind: "none" });
  expect(plan("ls -la")).toEqual({ kind: "none" });
  const outside = mkdtempSync(path.join(tmpdir(), "workit-heavy-nogit-"));
  try {
    expect(plan("npx jest", outside)).toEqual({ kind: "none" });
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("given a deny rule naming the heavy command, when planned, then it passes through saying nothing", () => {
  const result = heavyPlan("npx jest", { cwd: root, env, rules: { deny: ["npx:*"], allow: [] } });
  expect(result).toMatchObject({ kind: "passthrough" });
  if (result.kind === "passthrough") expect(result.note).toBe("");
});

// Dev servers (#328): never heavy, routed to `workit run --bg` instead.
const server = (command: string) => serverCommand(command) !== null;

test("given dev servers across frameworks and wrappers, when classified, then each is a server and none is heavy", () => {
  for (const command of [
    "ng serve --port 4200",
    "npx ng serve",
    "vite",
    "vite --port 3000",
    "npx vite preview",
    "next dev",
    "pnpm exec next start",
    "nuxt dev",
    "astro dev",
    "react-scripts start",
    "webpack serve --mode development",
    "npm start",
    "npm run dev",
    "npm run start:prod",
    "yarn start",
    "pnpm dev",
    "bun dev",
    "bun run dev",
    "deno task dev",
    "yarn workspace web dev",
    "npx storybook dev -p 6006",
    "npm run storybook",
    "docker compose up",
    "docker compose -f dev.yml up web",
    "docker-compose up",
    "podman compose up",
    "docker compose up -d",
    "docker compose -f dev.yml --profile dev up --detach web",
    "docker compose up --wait",
    "docker-compose up -d",
    "podman compose up -d",
    "docker run -d nginx",
    "docker run --name web -p 80:80 -d nginx",
    "docker run --rm -itd nginx",
    "docker run -dp 80:80 nginx",
    "docker container run --detach=true nginx",
    "timeout 60 docker compose up -d",
    "make dev",
    "nx serve app",
    "nx run app:serve",
    "python3 -m http.server 8000",
    "python manage.py runserver",
    "bundle exec rails server",
    "mix phx.server",
    "PORT=3000 npm run dev",
    "cd web && npm run dev",
  ]) {
    expect(server(command), command).toBe(true);
    // The launchers' pre-check sends every server to the gate.
    expect(maybeHeavy(command, root, env), command).toBe(true);
  }
  for (const command of ["ng serve", "npm run dev", "docker compose up", "vite"])
    expect(heavy(command), command).toBe(false);
});

test("given builds, tests, containers that end by themselves or run elsewhere, watch-only scripts and help, when classified, then none is a server", () => {
  for (const command of [
    "ng build",
    "ng test",
    "vite build",
    "next build",
    "npm run build",
    "npm run build:dev",
    "npm test",
    "npm run test:watch",
    "tsc --watch",
    "docker compose build",
    "docker run nginx",
    "docker run --rm -v .:/w node:24 npm test",
    "docker run --rm alpine sh -d",
    "docker run --name -d alpine true",
    "docker run -d=false nginx",
    "docker compose up --abort-on-container-exit",
    "docker compose up --exit-code-from tests",
    "docker compose run -d web",
    "docker compose exec web sh",
    "docker compose pull",
    "docker compose ps",
    "docker compose logs -f",
    "docker exec -d web sh",
    "docker --context lab compose up -d",
    "docker -H tcp://10.0.0.1 run -d nginx",
    "ssh host docker compose up -d",
    "ssh host 'docker compose up -d'",
    "make containers",
    "./start-stack.sh",
    "ng serve --help",
    "npm run",
    "make test",
    "workit run --bg -- npm run dev",
    "npx -y @workit-dev/cli run --bg -- ng serve",
    "git status",
  ])
    expect(server(command), command).toBe(false);
  // No regression: the builds stay heavy.
  for (const command of ["ng build", "vite build", "next build", "npm run build"])
    expect(heavy(command), command).toBe(true);
});

const route = (command: string, rules: Parameters<typeof serverPlan>[1]["rules"] = null) =>
  // A CI runner of these tests is not the subject: CI has its own test.
  serverPlan(command, { cwd: root, env: { ...env, PATH: env.PATH, CI: "" }, rules });

test("given one dev server, when planned, then it is rewritten to workit run --bg verbatim after --, env prefixes and output shaping kept", () => {
  expect(route("ng serve --port 4200")).toEqual({
    kind: "rewrite",
    command: "workit run --bg -- ng serve --port 4200",
    reason: "ng serve --port",
    server: true,
  });
  expect(route("PORT=3000 npm run dev")).toMatchObject({
    command: "PORT=3000 workit run --bg -- npm run dev",
  });
  expect(route("npm run dev 2>&1 | tail -20")).toMatchObject({
    kind: "rewrite",
    command: "workit run --bg -- npm run dev 2>&1 | tail -20",
  });
  expect(route("ng build").kind).toBe("none");
});

test("given a chain that starts a dev server, when planned, then it is split naming the exact workit run --bg call", () => {
  for (const [command, start] of [
    ["npm run dev && echo x", "workit run --bg -- npm run dev"],
    ["npm run dev; npm test", "workit run --bg -- npm run dev"],
    ["cd web && ng serve --port 4200", "workit run --bg -- ng serve --port 4200"],
  ] as const) {
    const result = route(command);
    expect(result.kind, command).toBe("split");
    if (result.kind !== "split") continue;
    expect(result.unblock).toBe(start);
    expect(result.reason).toContain(`Start it alone, now: \`${start}\``);
    expect(result.reason).not.toContain("bash -c");
  }
});

test("given a docker start, when planned, then it goes to the registry as typed, a wrapper that only bounds it dropped", () => {
  const command = (text: string) => {
    const planned = route(text);
    return planned.kind === "rewrite" ? planned.command : planned.kind;
  };
  expect(command("docker compose up -d")).toBe("workit run --bg -- docker compose up -d");
  expect(command("TAG=1 docker compose up -d 2>&1 | tail -5")).toBe(
    "TAG=1 workit run --bg -- docker compose up -d 2>&1 | tail -5",
  );
  expect(command("timeout -k 5 60 docker run -d nginx")).toBe(
    "workit run --bg -- docker run -d nginx",
  );
});

test("given a chain with a docker start, when planned, then the call it names keeps the directory and the variables", () => {
  const RUN = "workit run --bg --";
  for (const [command, start] of [
    ["cd infra && docker compose up -d && docker ps", `cd infra && ${RUN} docker compose up -d`],
    ["cd 'my app'; docker compose up -d", `cd 'my app' && ${RUN} docker compose up -d`],
    ["cd a && cd b && docker compose up -d", `cd a && cd b && ${RUN} docker compose up -d`],
    ["mkdir -p x && cd x && docker compose up -d", `cd x && ${RUN} docker compose up -d`],
    ["pushd a; docker compose up -d; popd", `cd a && ${RUN} docker compose up -d`],
    ["(cd a && make); docker compose up -d", `${RUN} docker compose up -d`],
    ["(cd a && docker compose up -d) && curl x", `cd a && ${RUN} docker compose up -d`],
    [
      "docker rm -f db; docker run -d --name db postgres",
      `${RUN} docker run -d --name db postgres`,
    ],
    [
      "COMPOSE_PROJECT_NAME=x docker compose up -d && curl y",
      `COMPOSE_PROJECT_NAME=x ${RUN} docker compose up -d`,
    ],
    [
      "env COMPOSE_PROJECT_NAME='x y' timeout 60 docker compose up -d; docker ps",
      `COMPOSE_PROJECT_NAME='x y' ${RUN} docker compose up -d`,
    ],
    [
      "set -e; export COMPOSE_PROJECT_NAME=x TAG=2; cd a; docker compose up -d",
      `cd a && COMPOSE_PROJECT_NAME=x TAG=2 ${RUN} docker compose up -d`,
    ],
    ["bash -c 'cd a && docker compose up -d'", `cd a && ${RUN} docker compose up -d`],
    ["id=$(docker run -d nginx) && docker logs $id", `${RUN} docker run -d nginx`],
    ['docker run -d -v "$PWD:/w" nginx && curl y', `${RUN} docker run -d -v "$PWD:/w" nginx`],
  ])
    expect(route(command), command).toMatchObject({ kind: "split", unblock: start });
});

test("given a chain whose directory, variables or compose file cannot be told, when planned, then no call is printed and it says what to do", () => {
  for (const command of [
    'cd "$DIR" && docker compose up -d',
    "cd a || cd b; docker compose up -d",
    "cd - && docker compose up -d",
    "pushd a; popd; docker compose up -d; ls",
    "source .env.local && docker compose up -d",
    ". ./env.sh; docker compose up -d",
    "P=x; docker compose -p $P up -d",
    "for p in a b; do docker compose -p $p up -d; done",
    "for d in a b; do cd $d; docker compose up -d; done",
    "export COMPOSE_PROJECT_NAME=t$(date +%s); docker compose up -d",
    "COMPOSE_PROJECT_NAME=x; docker compose up -d",
    'bash -c "cd $DIR && docker compose up -d"',
    "env -i docker compose up -d; ls",
    "docker compose -f - up -d <<'EOF'\nservices: {}\nEOF",
    "cat c.yml | docker compose -f - up -d",
    "docker compose -f - up -d < c.yml",
    "docker compose -f <(cat c.yml) up -d",
  ]) {
    const planned = route(command);
    expect(planned, command).toMatchObject({ kind: "split", unblock: null });
    if (planned.kind !== "split") continue;
    expect(planned.reason, command).toContain("workit run --bg --");
    expect(planned.reason, command).not.toMatch(/workit run --bg -- docker/u);
  }
  const stdin = route("cat c.yml | docker compose -f - up -d");
  expect(stdin.kind === "split" && stdin.reason).toContain("Write it to a file");
});

test("given another daemon, sudo or CI, when a detached start is planned, then nothing changes", () => {
  const kind = (command: string, more: NodeJS.ProcessEnv = {}) =>
    serverPlan(command, {
      cwd: root,
      env: { ...env, PATH: env.PATH, CI: "", ...more },
      rules: null,
    }).kind;
  const up = "docker compose up -d";
  expect(kind(`DOCKER_HOST=ssh://lab ${up}`)).toBe("none");
  expect(kind(`export DOCKER_CONTEXT=lab; ${up}`)).toBe("none");
  expect(kind(`sudo ${up}`)).toBe("none");
  expect(kind(up, { DOCKER_HOST: "tcp://10.0.0.1:2375" })).toBe("none");
  expect(kind(up, { DOCKER_CONTEXT: "lab" })).toBe("none");
  expect(kind(up, { CI: "true" })).toBe("none");
  // A rootless daemon of this machine is not another host.
  expect(kind(up, { DOCKER_HOST: "unix:///run/user/1000/docker.sock" })).toBe("rewrite");
});

test("given host rules, when a dev server is planned, then a rule naming it or an allow covering only workit leaves it as typed (#429)", () => {
  const rules = (allow: string[], deny: string[] = []) => ({ allow, deny });
  expect(route("npm run dev", rules([], ["npm run dev:*"])).kind).toBe("passthrough");
  expect(route("npm run dev", "unreadable").kind).toBe("passthrough");
  // `workit:*` would let the rewrite run a command the user is asked about.
  expect(route("npm run dev", rules(["workit:*"])).kind).toBe("passthrough");
  expect(route("npm run dev", rules(["workit:*", "npm run dev:*"])).kind).toBe("rewrite");
  // Workit's own allows (enumerated verbs) never cover the wrapper.
  expect(route("npm run dev", rules(["workit git *", "workit ps *"])).kind).toBe("rewrite");
  expect(
    serverPlan("npm run dev", { cwd: root, env, rules: rules(["workit:*"]), bypass: true }).kind,
  ).toBe("rewrite");
});

test("given a dev server outside a git checkout or in PowerShell, when planned, then nothing changes", () => {
  const outside = mkdtempSync(path.join(tmpdir(), "workit-server-nogit-"));
  try {
    expect(serverPlan("npm run dev", { cwd: outside, env, rules: null }).kind).toBe("none");
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
  expect(
    serverPlan("npm run dev", { cwd: root, env, rules: null, dialect: "powershell" }).kind,
  ).toBe("none");
});
