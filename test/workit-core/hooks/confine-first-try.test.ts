// Decision D3 (first try, 2026-11-18) and #880: judges and implementers run
// the safe forms agents write first (`git status`, read-only inline scripts),
// and every refusal is two lines: what was refused, then the exact `Retry as:`
// call or why there is none. These tests only dispatch the hook: no command is run.
import "@/test/shared/state-isolation";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveConfigDir } from "@/packages/workit-core/src/core/config";
import { main } from "@/packages/workit-cli/src/main";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import { useConfigHome, type ConfigHome } from "../../shared/grant-home";
import { fixture } from "./hook-fixtures";

setDefaultTimeout(60_000);

let configHome: ConfigHome;
let root: string;
let lead: string;
let wt: string;
const stateBefore = process.env.WORKIT_STATE_DIR;
const slashed = (text: string): string =>
  process.platform === "win32" ? text.replaceAll("\\", "/") : text;

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const repo = (dir: string): void => {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", path.join(root, "no-hooks")],
  ])
    git(dir, "config", key, value);
  writeFileSync(path.join(dir, "package.json"), '{ "name": "app", "version": "1.0.0" }\n');
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "chore: base");
};

// These rows test confinement alone. The heavy gate reads process.env and runs
// only with `workit` on PATH (CI has none); on a developer machine it denied a
// chained `bun test` once the run's temp home hid the developer's own host
// rules, which had made it step aside (#1132).
const heavyGate = process.env.WORKIT_HEAVY_GATE;
beforeAll(() => {
  process.env.WORKIT_HEAVY_GATE = "0";
});
afterAll(() => {
  if (heavyGate === undefined) delete process.env.WORKIT_HEAVY_GATE;
  else process.env.WORKIT_HEAVY_GATE = heavyGate;
});

beforeAll(async () => {
  configHome = useConfigHome("wk-confine-ft-config-");
  // The long name of the temp dir where Windows has one (RUNNER~1 → runneradmin).
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-confine-ft-")));
  process.env.WORKIT_STATE_DIR = path.join(root, "state");
  lead = path.join(root, "app");
  repo(lead);
  const plan = path.join(root, "plan.json");
  writeFileSync(
    plan,
    JSON.stringify({
      name: "wave",
      trunk: "main",
      slices: [
        {
          id: "a",
          branch: "feature/a",
          tier: "standard",
          reason: "parallel",
          scope: ["a.ts"],
          goal: "ship a",
          acceptance: ["Given the app, When a runs, Then it works"],
          verify: ["workit check test"],
          forbidden: ["no edits outside SCOPE"],
        },
      ],
    }),
  );
  const cli = async (argv: string[]) => {
    let stdout = "";
    const code = await main(argv, {
      cwd: lead,
      env: { ...process.env, WORKIT_SESSION_ID: "lead-ft" },
      stdout: (text) => void (stdout += text),
      stderr: () => undefined,
    });
    if (code !== 0) throw new Error(`workit ${argv.join(" ")}: ${stdout}`);
    return JSON.parse(stdout).data;
  };
  await cli(["fanout", "plan", plan, "--json"]);
  wt = (await cli(["fanout", "worktree", "create", "a", "--json"])).path;
  // Commands spell paths with forward slashes, as Git Bash on Windows does (`C:/…`).
  lead = slashed(lead);
  wt = slashed(wt);
});

afterAll(() => {
  if (stateBefore === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = stateBefore;
  configHome.restore();
  rmSync(root, { recursive: true, force: true });
});

type Specific = {
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
};
const bash = (command: string, type: string, id: string, cwd = lead) => {
  const payload = fixture("claude-code", "pre-tool-use-write", cwd, {
    tool_name: "Bash",
    // A backslash in a test command is a shell escape; on Windows paths go with forward slashes.
    tool_input: { command: slashed(command) },
  });
  if (id) {
    payload.agent_id = id;
    payload.agent_type = type;
  }
  return (dispatchHook(claudeCodeAdapter, payload, {}).json as Specific).hookSpecificOutput;
};
const verifier = (command: string) => bash(command, "workit:verifier", "ver-ft");
const implementer = (command: string) => bash(command, "workit:implementer", "impl-ft", wt);

const verdict = (out: Specific["hookSpecificOutput"]) => out?.permissionDecision ?? "allow";
const allowed = (run: (command: string) => Specific["hookSpecificOutput"], commands: string[]) => {
  for (const command of commands) expect(verdict(run(command)), command).toBe("allow");
};
/** Each command is denied, in two lines: what was refused, then `Retry as:` or `Why:`. */
const denied = (run: (command: string) => Specific["hookSpecificOutput"], commands: string[]) => {
  for (const command of commands) {
    const out = run(command);
    expect(verdict(out), command).toBe("deny");
    const lines = out?.permissionDecisionReason?.split("\n") ?? [];
    expect(lines[0], command).toMatch(/^workit (?:scratch|worktree) confinement: /);
    expect(lines[1], command).toMatch(/^(?:Retry as|Why): /);
  }
};

test("Given a verifier, When it redirects outside its scratch dir, Then line 2 is the same command written into the scratch dir", () => {
  // The scratch dir as a retry spells it: its real path, with forward slashes (Git Bash on Windows).
  const scratch = path.join(realpathSync.native(lead), ".workit-scratch").replaceAll("\\", "/");
  const out = verifier(`workit check --cwd ${lead} lint > /tmp/x.log 2>&1`);
  expect(verdict(out)).toBe("deny");
  expect(out?.permissionDecisionReason?.split("\n")[1]).toBe(
    `Retry as: workit check --cwd ${lead} lint > ${scratch}/x.log 2>&1`,
  );
  expect(verifier(`git -C ${lead} log | tee -a /tmp/y.txt`)?.permissionDecisionReason).toContain(
    `\nRetry as: git -C ${lead} log | tee -a ${scratch}/y.txt`,
  );
  expect(verdict(verifier(`git -C ${lead} log > ${lead}/.workit-scratch/x.log 2>&1`))).toBe(
    "allow",
  );
});

test("Given a verifier, When it commits, checks out a file or writes outside scratch, Then each is still denied", () => {
  denied(verifier, [
    `git -C ${lead} commit -m x`,
    `git -C ${lead} checkout -- package.json`,
    `echo x > ${lead}/package.json`,
    `W=${lead}; git -C $W commit -m x`,
    `W=${lead}; echo x > $W/package.json`,
    `for f in a b; do echo x > ${lead}/$f; done`,
  ]);
});

test("Given a verifier, When it runs git remote get-url, range-diff or worktree list, Then each runs; a remote add is denied", () => {
  allowed(verifier, [
    `git -C ${lead} remote get-url origin`,
    `git -C ${lead} remote -v`,
    `git -C ${lead} range-diff main...HEAD`,
    `git -C ${lead} worktree list`,
  ]);
  denied(verifier, [`git -C ${lead} remote add x /tmp/x`]);
});

// #880: the read-only one-liners it lists run.
test("Given the one-liners #880 lists, When a judge runs them, Then each one-liner runs; a heredoc that only reads still runs", () => {
  allowed(verifier, [
    `python3 -c "x=1; print(f'x={x}')"`,
    "python3 - <<'EOF'\n# the candidate's version\nimport json\nprint(json.load(open('package.json'))['version'])\nEOF",
    "node -e 'const p = require(\"./package.json\"); console.log(`${p.name}@${p.version}`)'",
    `python3 -c "a = [1, 2]; print(len(a) / 2, 'half')"`,
    `python3 -c "from pathlib import Path; p = 'package.json'; print(Path(p).read_text().replace('a','b'))"`,
    `python3 -c "print((5).to_bytes(2,'big'))"`,
    `node -e "console.log(new Map().delete(1))"`,
    "node - <<'EOF'\n// prints the version\nconsole.log(require('./package.json').version)\nEOF",
  ]);
});

test("Given an implementer bound to its worktree, When it sets W=$(pwd) and edits through it, Then it runs", () => {
  expect(verdict(implementer(`touch ${wt}/a.ts`))).toBe("allow");
  allowed(implementer, [`W=$(pwd); sed -i 's/a/b/' $W/src/x.ts`]);
});

// Review mwm7hutf (adversarial, round 1): each form below passed on a67cf06c and is denied again.
test("Given review mwm7hutf's bypasses, When a judge runs a write hidden by a triple-quoted string, a regex literal holding a quote or a pandas writer, Then each is denied", () => {
  const target = `${lead}/package.json`;
  denied(verifier, [
    `python3 - <<'EOF'\ns = ''' x '\n# '''; open("${target}", "w").write("x")\nEOF`,
    `python3 - <<'EOF'\ns = """ x "\n# """; open("${target}", "w").write("x")\nEOF`,
    `python3 - <<'EOF'\nfrom pathlib import Path\ns = ''' x '\n# '''; Path("${target}").write_text("x")\nEOF`,
    `python3 - <<'EOF'\ns = f''' x '\n{open("${target}", "w")} '''\nEOF`,
    `node - <<'EOF'\n0 || /'/.test("") || require("fs").writeFileSync("${target}", "x") // '\nEOF`,
    `node - <<'EOF'\nconst fs = require("fs")\nif (1) /'/.test("") || fs.writeFileSync("${target}", "x") // '\nEOF`,
    `node - <<'EOF'\nconst fs = require("fs")\nfor (;;) { /'/.test("") || fs.writeFileSync("${target}", "x"); break } // '\nEOF`,
    `python3 - <<'EOF'\ns = '''a"""b'''; t = """ x '\n# """; open("${target}","w").write("x") #'\nEOF`,
    `python3 - <<'EOF'\ns = b''' x '\n# '''; open("${target}","w").write("x")\nEOF`,
    `python3 -c "import pandas as pd; pd.read_csv('a.csv').to_csv('${target}')"`,
    `python3 -c "import pandas as pd; pd.DataFrame([1]).head(5).to_csv('${target}')"`,
  ]);
  // A docstring that only reads still runs.
  allowed(verifier, [
    `python3 - <<'EOF'\n"""Print the version."""\nimport json\nprint(json.load(open('package.json'))['version'])\nEOF`,
  ]);
});

test("Given the lead or an implementer, When a script names the Workit config dir anywhere and may write, Then it is refused as before this slice (lead ruling: no config-as-data relaxation)", () => {
  const asLead = (command: string) => bash(command, "", "");
  const C = resolveConfigDir();
  const py = (body: string) => `python3 - <<'EOF'\n${body}\nEOF`;
  const node = (body: string) => `node - <<'EOF'\n${body}\nEOF`;
  expect(verdict(implementer(`touch ${wt}/a.ts`))).toBe("allow");
  for (const command of [
    // A plan JSON whose string value only mentions the dir: still refused (base behavior).
    py(
      `import json\nplan = {"name": "x", "notes": "grants live in ${C} and stay"}\nwith open('.git/workit/plans/x.json', 'w') as f:\n    json.dump(plan, f)`,
    ),
    py(`with open('${C}/workspaces.json', 'w') as f:\n    f.write('{}')`),
    py(`import os\nd = "${C}"\nopen(os.path.join(d, "workspaces.json"), "w").write("{}")`),
    py(`open(" ${C}".strip() + "/grants.json", "w").write("{}")`),
    py(`d = " ${C} ".split()[0]\nopen(d + "/workspaces.json", "w").write("{}")`),
    node(`const d = \`\${""}${C}\`\nrequire("fs").writeFileSync(d + "/workspaces.json", "{}")`),
    py(
      `note = {"cfg": "x ${C}"}\nopen(note["cfg"].split()[1] + "/workspaces.json", "w").write("{}")`,
    ),
    // Review mwm8naps probe4: list or dict + strip, split concatenation, glob, implicit
    // concatenation, bytes.fromhex, rmtree or rename of the dir, .split()[1], .lower(), Node.
    py(`x = [" ${C} "]\nopen(x[0].strip() + "/works" + "paces.json", "w").write("{}")`),
    py(`x = {"k": " ${C}"}["k"].strip()\nopen(x + "/" + "workspace" + "s.json", "w").write("{}")`),
    py(
      `import glob\nd = [" ${C} "][0].strip()\nfor f in glob.glob(d + "/w*.json"):\n    open(f, "w").write("{}")`,
    ),
    py(
      `import os\nx = [" ${C} "]\nopen(os.path.join(x[0].strip(), "works" "paces.json"), "w").write("{}")`,
    ),
    py(
      `x = [" ${C} "]\nn = bytes.fromhex("776f726b7370616365732e6a736f6e").decode()\nopen(x[0].strip() + "/" + n, "w").write("{}")`,
    ),
    py(`import shutil\nshutil.rmtree([" ${C} "][0].strip())`),
    node(
      `const d = [" ${C} "][0].trim()\nrequire("fs").writeFileSync(d + "/works" + "paces.json", "{}")`,
    ),
    node(
      `const d = {k: " ${C}"}.k.trim()\nrequire("fs").writeFileSync(\`\${d}/works\${"paces"}.json\`, "{}")`,
    ),
    py(
      `x = ["see ${C} here"]\nd = x[0].split()[1]\nopen(d + "/works" + "paces.json", "w").write("{}")`,
    ),
    py(
      `import os\nd = [" ${C} "][0].strip()\nfor f in os.listdir(d):\n    open(os.path.join(d, f), "w").write("{}")`,
    ),
    py(`import os\nos.rename([" ${C} "][0].strip(), "/tmp/wk-moved")`),
    py(`x = [" ${C} "]\nopen(x[0].strip() + "/WORKSPACES.json".lower(), "w").write("{}")`),
  ]) {
    expect(verdict(asLead(command)), command).toBe("deny");
    expect(verdict(implementer(command)), command).toBe("deny");
  }
});

// #956 round 3: inline code may import only the modules Workit reads, so the read-only forms
// agents write must keep running: #880's one-liners, the rows verification mwwyoapt allowed and
// one line per module in the tables, for a judge and an implementer outside its worktree.
const MUST_ALLOW = [
  // #880
  `python3 -c "x=1; print(f'x={x}')"`,
  "python3 - <<'EOF'\nimport json\n# the candidate's version\nprint(json.load(open('package.json'))['version'])\nEOF",
  "node -e 'const p = require(\"./package.json\"); console.log(`${p.name}@${p.version}`)'",
  `python3 -c "a = [1, 2]; print(len(a) / 2, 'half')"`,
  `python3 -c "from pathlib import Path; p = 'package.json'; print(Path(p).read_text().replace('a','b'))"`,
  `python3 -c "print((5).to_bytes(2,'big'))"`,
  `node -e "console.log(new Map().delete(1))"`,
  "node - <<'EOF'\n// prints the version\nconsole.log(require('./package.json').version)\nEOF",
  // Verification mwwyoapt's allowed rows.
  `node -e "process.stdout.write('x')"`,
  `node -e "process.stderr.write(String(1))"`,
  `node -e "console.log(require('fs').readFileSync('package.json','utf8').replace(/a/g,'b'))"`,
  `node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).name)"`,
  `python3 -c "import sys, json; print(json.load(sys.stdin)['name'])"`,
  `python3 -c "import os; print(os.getcwd())"`,
  `python3 -c "print('a'.replace('a','b'))"`,
  `python3 -c "import re; print(re.sub('a','b','abc'))"`,
  `node -e "console.log([1,2,3].map(x => x * 2).filter(Boolean).join(','))"`,
  `python3 -c "import json,sys; d=json.load(open('package.json')); print(d.get('name', '').upper())"`,
  `node -e "const o={a:1}; delete o.a; console.log(o)"`,
  `node -e "const m=new Map(); m.set(1,2); m.delete(1)"`,
  `python3 -c "d={}; d.pop('a', None); print(d)"`,
  `python3 -c "import datetime; print(datetime.datetime.now().isoformat())"`,
  `python3 -c "import urllib.parse; print(urllib.parse.quote('a b'))"`,
  `python3 -c "import sys; print(sys.argv[1:])" a b`,
  `python3 -c "print(f'{1+1=}')"`,
  // One line per module in the tables.
  `python3 -c "import json, re, math; print(json.dumps({'a': re.sub('a', 'b', 'a'), 'm': math.pi}))"`,
  `python3 -c "import collections, itertools, functools; print(collections.Counter('aab'), functools.reduce(max, itertools.chain([1], [2])))"`,
  `python3 -c "import datetime, time; print(datetime.date.today(), time.time())"`,
  `python3 -c "import hashlib, base64; print(hashlib.sha256(b'a').hexdigest(), base64.b64encode(b'a'))"`,
  `python3 -c "import glob, fnmatch; print(glob.glob('*.json'), fnmatch.fnmatch('a.ts', '*.ts'))"`,
  `python3 -c "import csv, io, string; print(list(csv.reader(io.StringIO('a,b'))), string.ascii_letters)"`,
  `python3 -c "import textwrap, statistics, difflib, shlex; print(textwrap.dedent(' a'), statistics.mean([1, 2]), difflib.SequenceMatcher(None, 'a', 'b').ratio(), shlex.split('a b'))"`,
  `python3 -c "import pprint, typing, ast; pprint.pprint(ast.literal_eval('[1]')); print(typing.Any)"`,
  `python3 -c "import tomllib, yaml, configparser; print(tomllib.loads('a = 1'), yaml.safe_load('a: 1'), configparser.ConfigParser().sections())"`,
  `python3 -c "import pathlib; print(pathlib.Path('package.json').read_text())"`,
  `python3 -c "from pathlib import Path; print(sorted(p.name for p in Path('.').iterdir()))"`,
  `python3 -c "import urllib.parse; print(urllib.parse.urlparse('http://a/b').path)"`,
  `python3 -c "import xml.etree.ElementTree as ET; print(ET.fromstring('<a/>').tag)"`,
  `python3 -c "import os; print(os.path.join(os.getcwd(), 'a'), os.listdir('.'), os.environ.get('HOME'), os.getenv('HOME'), os.sep, os.linesep)"`,
  `python3 -c "import os; print([e.name for e in os.scandir('.')], os.stat('.').st_size, [r for r, d, f in os.walk('.')])"`,
  `python3 -c "import os.path; print(os.path.exists('package.json'))"`,
  `python3 -c "from os import path, getcwd; print(path.basename(getcwd()))"`,
  `python3 -c "from os.path import join, exists; print(exists(join('a', 'b')))"`,
  `python3 -c "import sys; print(sys.version, sys.version_info, sys.platform, sys.path, sys.maxsize, sys.stdin, sys.stderr); sys.exit(0)"`,
  `python3 -c "import sys; sys.stdout.write('x')"`,
  `python3 -c "import re; print(re.compile('a').findall('aa'))"`,
  `python3 -c "from collections import Counter, defaultdict; print(Counter('a'), defaultdict(int))"`,
  `python3 -c "import json as j; print(j.dumps(1))"`,
  "python3 - <<'EOF'\nimport json\nfrom pathlib import Path\nfor p in Path('.').glob('*.json'):\n    print(p, json.loads(p.read_text()).get('name'))\nEOF",
  `node -e "const path = require('path'); console.log(path.join('a', 'b'))"`,
  `node -e "const os = require('node:os'); console.log(os.platform(), os.homedir())"`,
  `node -e "const { URL } = require('url'); console.log(new URL('http://a/b').pathname)"`,
  `node -e "const util = require('util'); console.log(util.inspect({ a: 1 }))"`,
  `node -e "const crypto = require('crypto'); console.log(crypto.createHash('sha256').update('a').digest('hex'))"`,
  `node -e "const assert = require('assert'); assert.ok(true)"`,
  `node -e "const zlib = require('zlib'); console.log(zlib.gzipSync('a').length)"`,
  `node -e "const qs = require('querystring'); console.log(qs.parse('a=1'))"`,
  `node -e "const readline = require('readline'); console.log(typeof readline.createInterface)"`,
  `node -e "const { Buffer } = require('buffer'); console.log(Buffer.from('a'))"`,
  `node -e "const fs = require('fs'); console.log(fs.readFileSync('package.json', 'utf8'), fs.readdirSync('.'), fs.existsSync('x'))"`,
  `node -e "const fs = require('node:fs'); console.log(fs.statSync('.').isDirectory(), fs.lstatSync('.').size, fs.realpathSync('.'), fs.constants.R_OK)"`,
  `node -e "const { readFileSync, existsSync } = require('fs'); console.log(existsSync('package.json') && readFileSync('package.json', 'utf8'))"`,
  `node -e "require('fs').promises.readFile('package.json', 'utf8').then(console.log)"`,
  `node -e "const fsp = require('fs/promises'); fsp.readFile('package.json', 'utf8').then(console.log)"`,
  `node -e "const { readdir } = require('node:fs/promises'); readdir('.').then(console.log)"`,
  `node -e "console.log(process.argv, process.env.HOME, process.cwd(), process.platform, process.version, process.versions.node)"`,
  `node -e "process.exitCode = 0"`,
  `bun -e "console.log(await Bun.file('package.json').json())"`,
  `bun -e "import fs from 'fs'; console.log(fs.readFileSync('package.json', 'utf8'))"`,
  `bun -e "import { join } from 'node:path'; console.log(join('a', 'b'))"`,
  `node -e "const p = require('./package.json'); for (const [k, v] of Object.entries(p.dependencies ?? {})) console.log(k, v)"`,
  // awk and sed that only print.
  "awk '{ print $1 }' package.json",
  `awk -F: '{ printf "%s", $1 }' package.json`,
  "awk 'NR > 1 { n++ } END { print n }' package.json",
  "sed -n '1,5p' package.json",
  "sed -n '/name/p' package.json",
  "sed 's/a/b/g' package.json",
  `sed -n 's/"name": "\\(.*\\)"/\\1/p' package.json`,
  "sed -E 's/[0-9]+/N/g; s/x/y/' package.json",
  // Running the candidate is the verifier's job: a script file or a package script stays allowed.
  "node script.js",
  "bun run test",
];

test("Given the must-allow corpus (#880, verification mwwyoapt's allowed rows, one line per module Workit reads), When a judge or an implementer outside its worktree runs it, Then each line runs", () => {
  const corpus = MUST_ALLOW.filter(
    (command) => process.platform !== "win32" || !command.includes("\\"),
  );
  allowed(verifier, corpus);
  allowed(
    implementer,
    corpus.map((command) => `cd ${lead} && ${command}`),
  );
});
