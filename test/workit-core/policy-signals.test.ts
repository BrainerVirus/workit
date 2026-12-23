// #1261: risk is read from the changed lines, not from the file's name.
import { expect, test } from "bun:test";
import { changedLines } from "@/packages/workit-core/src/core/policy/line-diff";
import { riskSignals } from "@/packages/workit-core/src/core/policy/signals";

/** `kind side:line match` of each signal. */
const read = (file: string, before: string, after: string): string[] =>
  riskSignals(file, before, after).signals.map(
    (signal) => `${signal.kind} ${signal.side}:${signal.line} ${signal.match}`,
  );
const added = (file: string, line: string): string[] => read(file, "", `${line}\n`);

test("Given an edit inside a login or permission function, Then the changed line is an auth signal though it names neither", () => {
  expect(
    read(
      "src/users.ts",
      "export async function login({ user, pw }) {\n  if (user.tries > 5) return null;\n}\n",
      "export async function login({ user, pw }) {\n  if (user.tries > 50) return null;\n}\n",
    ),
  ).toEqual(["auth added:2 inside login", "auth removed:2 inside login"]);
  expect(
    read(
      "src/api.ts",
      'app.post("/login", async (req, res) => {\n  a(1);\n});\nb(1);\n',
      'app.post("/login", async (req, res) => {\n  a(2);\n});\nb(2);\n',
    ),
  ).toEqual([
    "auth added:2 inside a login or token route",
    "auth removed:2 inside a login or token route",
  ]);
  expect(
    read(
      "User.java",
      "class LoginController {\n  R go(Q q) {\n    return a;\n  }\n}\n",
      "class LoginController {\n  R go(Q q) {\n    return b;\n  }\n}\n",
    )[0],
  ).toBe("auth added:3 inside LoginController");
  expect(
    read(
      "users.py",
      "def check_permission(\n    u,\n) -> bool:\n    x = 1\n    return x\n\ndef other():\n    return 1\n",
      "def check_permission(\n    u,\n) -> bool:\n    x = 2\n    return x\n\ndef other():\n    return 2\n",
    ),
  ).toEqual(["auth added:4 inside check_permission", "auth removed:4 inside check_permission"]);
  expect(
    read(
      "s.go",
      "func (s *S) Login(a string) error {\n\treturn nil\n}\n",
      "func (s *S) Login(a string) error {\n\treturn err\n}\n",
    )[0],
  ).toBe("auth added:2 inside Login");
});

const SINKS: [string, string, string][] = [
  ["a.ts", "if (!user.isAdmin) deny();", "auth"],
  ["a.ts", 'res.setHeader("Access-Control-Allow-Origin", "*");', "auth"],
  ["A.java", '@PreAuthorize("x") void f() {}', "auth"],
  ["k.yaml", "kind: ClusterRoleBinding", "auth"],
  ["a.ts", 'spawnSync("sh", ["-c", input]);', "exec"],
  ["a.ts", 'run("x", { shell: true });', "exec"],
  ["a.tsx", "const x = <p dangerouslySetInnerHTML={y} />;", "exec"],
  ["a.py", "subprocess.run(cmd, shell=True)", "exec"],
  ["A.java", "Runtime.getRuntime().exec(c);", "exec"],
  ["a.go", 'out := exec.Command("sh", "-c", n)', "exec"],
  ["a.ts", "const q = `SELECT * FROM t WHERE id = ${id}`;", "sql"],
  ["a.py", 'q = "delete from t where id=" + i', "sql"],
  ["A.java", "em.createNativeQuery(q);", "sql"],
  ["a.go", "rows, err := db.QueryContext(ctx, q)", "sql"],
  ["m.sql", "ALTER TABLE t ADD c int;", "sql"],
  ["a.ts", "rmSync(dir, { recursive: true });", "filesystem"],
  ["a.ts", "sendFile(path.join(root, req.params.name));", "filesystem"],
  ["a.py", "shutil.rmtree(d)", "filesystem"],
  ["a.go", "os.RemoveAll(d)", "filesystem"],
  ["a.ts", "const agent = { rejectUnauthorized: false };", "crypto"],
  ["a.go", "c := tls.Config{InsecureSkipVerify: true}", "crypto"],
  ["a.py", "requests.get(u, verify=False)", "crypto"],
  ["a.ts", 'const apiKey = "x";', "crypto"],
  ["deploy/Dockerfile", "FROM alpine:3", "ci"],
  ["docker-compose.yml", "image: x", "ci"],
];

test("Given one added line per sink and language, Then its kind is signalled on that line", () => {
  for (const [file, line, kind] of SINKS)
    expect([line, added(file, line).some((hit) => hit.startsWith(`${kind} added:1 `))]).toEqual([
      line,
      true,
    ]);
});

test("Given words that only look risky, a comment or an untouched sink, Then nothing is signalled", () => {
  for (const line of [
    "const author = tokens.next();",
    "const found = /a/.exec(text);",
    "const label = sessionId + role;",
    "// login() then spawn(cmd) and SELECT a FROM b",
    'const text = "please log in, then select a row from the list";',
    "const all = path.join(root, name);",
    "const notSecret = true;",
  ])
    expect([line, added("a.ts", line)]).toEqual([line, []]);
  expect(added("k.yaml", "# password")).toEqual([]);
  expect(added("m.sql", "-- drop table t")).toEqual([]);
  expect(read("a.ts", "login();\nx(1);\n", "  login();\nx(2);\n")).toEqual([]);
});

test("Given a changed middle line of a multi-line query, Then it is an SQL signal", () => {
  const query = (where: string) => `const q = \`\n  SELECT *\n  FROM t\n  WHERE ${where}\n\`;\n`;
  expect(read("a.ts", query("id = 1"), query("id = ${id}"))).toEqual([
    "sql added:4 an SQL string",
    "sql removed:4 an SQL string",
  ]);
});

test("Given a removed permission check, Then the old line is signalled", () => {
  expect(read("a.ts", "requirePermission(u);\ngo();\n", "go();\n")).toEqual([
    "auth removed:1 requirePermission",
  ]);
});

test("Given a key literal, Then the signal never holds the string itself", () => {
  const key = `AKIA${"A".repeat(16)}`;
  const signals = riskSignals("a.ts", "", `const id = "${key}";\n`).signals;
  expect(signals[0]?.kind).toBe("crypto");
  expect(JSON.stringify(signals)).not.toContain(key);
});

test("Given a manifest, Then a new or re-sourced dependency is signalled and a version move is not", () => {
  const npm = (deps: string) => `{\n  "dependencies": {\n${deps}\n  }\n}\n`;
  expect(read("package.json", npm('"a": "^1"'), npm('"a": "^2",\n"b": "^1"'))).toEqual([
    "dependency added:4 b",
  ]);
  expect(read("package.json", npm('"a": "^1"'), npm('"a": "github:x/a"'))).toEqual([
    "dependency added:3 a",
  ]);
  expect(read("package.json", npm('"a": "^1"'), npm('"a": "^2"'))).toEqual([]);
  expect(read("requirements.txt", "rich==1\n", "rich==2\nflask>=1\n")).toEqual([
    "dependency added:2 flask",
  ]);
  expect(
    read("go.mod", "require a.b/c v1.0.0\n", "require a.b/c v1.1.0\nrequire x.y/z v1.0.0\n"),
  ).toEqual(["dependency added:2 x.y/z"]);
  expect(riskSignals("package.json", "{}", "{ nope").unread).toBe(true);
});

test("Given a language with no rules, Then the file is unread, never clean", () => {
  expect(riskSignals("a.rs", "", "fn login() {}\n")).toEqual({ signals: [], unread: true });
  expect(riskSignals("a.ts", "", "x();\n")).toEqual({ signals: [], unread: false });
});

test("line diff: an insertion, a deletion and a move name only their own lines", () => {
  const lines = (text: string) => text.split("");
  expect(changedLines(lines("abcd"), lines("abXcd"))).toEqual({ removed: [], added: [3] });
  expect(changedLines(lines("abcd"), lines("acd"))).toEqual({ removed: [2], added: [] });
  expect(changedLines(lines("abc"), lines("bca"))).toEqual({ removed: [1], added: [3] });
  expect(changedLines(lines("same"), lines("same"))).toEqual({ removed: [], added: [] });
  // Past the edit bound every line between the common ends counts.
  const old = Array.from({ length: 2000 }, (_, index) => `a${index}`);
  const now = Array.from({ length: 2000 }, (_, index) => `b${index}`);
  const far = changedLines(["same", ...old], ["same", ...now]);
  expect([far.removed.length, far.added.length, far.added[0]]).toEqual([2000, 2000, 2]);
});

test("Given a minified or very large file, Then it is scanned in bounded time, its signals are kept and it counts as unread", () => {
  // Quadratic before the bound: 234 KB on one line took 4.9 s.
  const objects = (count: number) => `f([${"{a:1},".repeat(count)}`;
  const minified = riskSignals("a.js", "", `${objects(40_000)}]);spawnSync("ls");\n`);
  expect(minified).toEqual({
    signals: [{ kind: "exec", file: "a.js", line: 1, side: "added", match: "spawnSync" }],
    unread: true,
  });
  const long = riskSignals("a.ts", "", `${"x();\n".repeat(110_000)}login();\n`);
  expect(long.unread).toBe(true);
  expect(long.signals).toMatchObject([{ kind: "auth", line: 110_001 }]);
  // The same objects one per line stay under the bounds and are lexed.
  const lines = `${objects(1)}\n${"{a:1},\n".repeat(40_000)}]);\nlogin();\n`;
  expect(riskSignals("a.js", "", lines)).toMatchObject({
    signals: [{ kind: "auth", line: 40_003 }],
    unread: false,
  });
});
