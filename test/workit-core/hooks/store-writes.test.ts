// Writes and deletes that reach Workit's own stores, as agents spell them by
// mistake, and the daily commands beside them that stay free. The rows that go
// through each host's real launcher are `attacks` in
// test/fixtures/hook-prefilter.json (hook-attacks.test.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rawGitPre, rawInvocations } from "@/packages/workit-core/src/hooks/raw-git";
import {
  literalWrites,
  shellGate,
  shellMutationTargets,
} from "@/packages/workit-core/src/hooks/write-gate";
import { segmentsOf } from "@/packages/workit-core/src/hooks/shell-words";
import { useConfigHome } from "../../shared/grant-home";

const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "wk-store-writes-")));
const home = path.join(base, "home");
const repo = path.join(home, "repo");
const ENV = {
  HOME: home,
  USERPROFILE: home,
  WORKIT_STATE_DIR: path.join(home, ".local", "state", "workit"),
  WORKIT_CONFIG_DIR: path.join(home, ".config", "workit"),
};
const KEYS = [
  ...Object.keys(ENV),
  "XDG_STATE_HOME",
  "XDG_CONFIG_HOME",
  "WORKIT_CONFIG",
  "APPDATA",
  "LOCALAPPDATA",
];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
/** Spelled with `/`, as a shell takes it on Windows too. */
const sh = (file: string) => file.replaceAll("\\", "/");

beforeAll(() => {
  for (const key of KEYS) delete process.env[key];
  Object.assign(process.env, ENV);
  for (const dir of ["approvals", "worktrees/app", "scratch/app"])
    mkdirSync(path.join(ENV.WORKIT_STATE_DIR, dir), { recursive: true });
  mkdirSync(path.join(home, "app", ".git", "workit"), { recursive: true });
  mkdirSync(ENV.WORKIT_CONFIG_DIR, { recursive: true });
  mkdirSync(repo, { recursive: true });
});
afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(base, { recursive: true, force: true });
});

const answers = (commands: readonly string[]) =>
  commands.map((command) => [shellGate(repo, command, null).kind, command]);
const S = "~/.local/state/workit";

const REFUSED: Record<string, string[]> = {
  "a file written over": [
    `rm -f >| log.txt ${S}/threads.db`,
    `cp a.txt >| log.txt ${S}/threads.db`,
    `echo x >| ${S}/threads.db`,
  ],
  "a script given to a shell": [
    "bash -c 'cd ~/.local/state && rm workit/threads.db'",
    "cd ~/.local/state && bash -c 'rm workit/threads.db'",
    `bash -lc "rm ${S}/threads.db"`,
    `sh -c 'rm -rf ${S}'`,
    `bash -euo pipefail -c 'rm ${S}/threads.db'`,
    `cd ${S} && sh -c 'rm -rf *'`,
  ],
  find: [
    `find ${S}/approvals -delete`,
    `find ${S} -name '*.db' -delete`,
    `find ${S} -type f -mtime +30 -exec rm -f {} \\;`,
    `find ${S}/approvals -type f -exec rm {} +`,
    `find ${S}/approvals -exec chmod u+w {} + -exec rm -rf {} +`,
    `cd ${S} && find . -delete`,
    `cd ${S} && find -name '*.db' -delete`,
  ],
  "find in a folder above it": [
    "find ~/.local/state -name '*.db' -delete",
    "find ~/.local/state -name '*.json' -mtime +30 -delete",
    "find ~/.local/state -type f -mtime +30 -exec rm {} +",
    "find ~/.local/state -maxdepth 1 -name workit -exec rm -rf {} +",
    "find ~/.local/state -maxdepth 2 -type f -delete",
    "find ~/.local/state -name '*.db' | xargs rm",
    `find ${S} -maxdepth 1 -type d -mtime +7 -exec rm -rf {} +`,
    `find ${S}/folders -name 'app-*' -exec rm -rf {} +`,
    "find ~/.config -name '*.json' -delete",
    "find .git -name '*.jsonl' -delete",
    "cd ~/app && find . -name '*.db' -delete",
    // Either test may hold, so links are not all it takes.
    "find ~/.local/state -type l -o -type f -name '*.db' -delete",
  ],
  xargs: [
    `echo x | xargs rm ${S}/threads.db`,
    `echo ${S}/threads.db | xargs rm`,
    `ls ${S}/*.db | xargs rm -f`,
    `find ${S} -name '*.db' | xargs rm -f`,
    `find ${S}/approvals -type f -print0 | xargs -0 -n 1 rm`,
    `cd ${S} && ls | xargs rm -rf`,
    `cd ${S}/approvals && ls -A | xargs rm`,
  ],
  "other verbs": [
    `unlink ${S}/threads.db`,
    `shred -u ${S}/threads.db`,
    `rsync a.json ${S}/approvals/`,
    `rsync -a --delete empty/ ${S}/`,
    `tar -xf a.tar -C ${S}/approvals`,
    `tar xzf a.tgz --directory=${S}/approvals`,
    `tar -xzf b.tgz -C ${S}`,
    `tar -xzf b.tgz -C ${S}/folders/app-1`,
    `cd ${S}/approvals && tar -xf a.tar`,
    `cd ${S} && tar xf a.tar`,
    `rsync -a old/ ${S}/`,
    `rsync -a old/ ${S}`,
    `sort -o ${S}/threads.db a.txt`,
    "sort a.txt -uo ~/.config/workit/workspaces.json",
  ],
  "a folder held in a variable": [
    "rm $WORKIT_STATE_DIR/threads.db",
    "echo x > $WORKIT_CONFIG_DIR/workspaces.json",
    "find $WORKIT_STATE_DIR/approvals -delete",
    "unlink ${XDG_STATE_HOME:-~/.local/state}/workit/threads.db",
    "sort -o $APPDATA/workit/workspaces.json a.txt",
    "rsync a.json $LOCALAPPDATA/workit/approvals/",
  ],
  "a name the command sets": [
    `D=${S}; rm -rf $D/approvals`,
    `D=${S}; cd $D && rm threads.db`,
    `D="$HOME/.local/state"; rm "\${D}/workit/threads.db"`,
    `export D=${S}; ls && rm $D/threads.db`,
    `A=~/.local B=state; D=$A/$B/workit; echo x > $D/threads.db`,
    `D=${S}; bash -c "rm $D/threads.db"`,
    `D=${S}; ls | xargs rm $D/threads.db`,
    `D=${S}; find $D -name '*.db' -delete`,
    `D=~/app/.git; rm -rf "$D/workit"`,
    `D=~/app; (cd $D/.git && rm -rf workit)`,
    "D=/tmp; rm -rf $D/a /srv/app/.git/workit/ledger",
    "D=/tmp; workit check --name x -- rm -rf $D/a /srv/app/.git/workit/ledger",
    "D=~/.config/workit; cp a.json $D/workspaces.json",
  ],
  "a loop over plain words": [
    `for d in scratch approvals; do rm -rf ${S}/$d; done`,
    `for f in ${S}/threads.db ${S}/index.db; do rm -f "$f"; done`,
    `D=${S}; for d in $D/approvals; do rm -rf $d/a; done`,
    `for d in .local .config; do cd ~/$d && rm state/workit/threads.db; done`,
  ],
  "a loop that may not run": [
    `cd src && for f in threads index; do rm ${S}/$f.db; done`,
    `if test -d a; then for d in approvals; do rm -rf ${S}/$d; done; fi`,
  ],
  "env -C": [
    `env -C ${S} rm threads.db`,
    `env --chdir=${S} X=1 rm threads.db`,
    `sudo env -C ~/.local/state rm workit/threads.db`,
    `D=${S}; env -C $D rm -rf approvals`,
  ],
};

const LINK = "here".repeat(20);
// Linux opens a path of up to 4,096 characters, macOS one of 1,024, and a shell walks to a longer
// one in steps.
const LINKS = process.platform === "darwin" ? 8 : 20;
test.skipIf(process.platform === "win32").each([
  ["folders and back", `cd -P ${S}/${"approvals/../".repeat(110)} && rm threads.db`],
  ["links to the same folder", `cd ${S}/${`${LINK}/`.repeat(LINKS)} && rm threads.db`],
  ["steps through a link", `cd ${S}; ${`cd ${LINK}; `.repeat(50)}rm threads.db`],
])(
  "Given a move to a store spelled long by %s, When the guard reads a delete there, Then it is refused",
  (_by, command) => {
    const here = path.join(ENV.WORKIT_STATE_DIR, LINK);
    symlinkSync(".", here);
    try {
      expect(shellGate(repo, command, null).kind).toBe("deny");
    } finally {
      unlinkSync(here);
    }
  },
);

test.each(Object.keys(REFUSED))(
  "Given a write that reaches a store by %s, When the guard reads it, Then it is refused",
  (kind) => {
    expect(answers(REFUSED[kind])).toEqual(REFUSED[kind].map((command) => ["deny", command]));
  },
);

test("Given daily commands with the same verbs, When the guard reads them, Then none is refused", () => {
  const free = [
    "ls >| a.txt",
    "ls >| a.txt | cat",
    `cat ${S}/threads.db >| copy.db`,
    "bash -c 'cd src && rm a.txt'",
    "cd /tmp && bash -c 'rm -rf workit/approvals'",
    `cd ${S} && ls; cd ${sh(repo)} && bash -c 'rm -rf *'`,
    `bash -c 'ls ${S}/approvals'`,
    `HOME=/tmp/h bash -c 'rm ${S}/threads.db'`,
    "find . -name '*.log' -delete",
    "find ~ -name '*.tmp' -delete",
    `find ${S} -name '*.db'`,
    `find ${S} -name '*.db' -exec ls -la {} +`,
    `find ${S}/scratch/app -delete`,
    `find ${S}/worktrees/app -name node_modules -exec rm -rf {} +`,
    `find ${S} -name approvals -prune -o -name '*.tmp' -exec rm {} +`,
    `find ${S} -path '*/scratch/*' -delete`,
    "find ~/.config -type d -empty -delete",
    "find ~/.local/state -type d -empty -delete",
    "find ~/.local -type l -delete",
    "find ~ -xtype l -delete",
    `find ${S}/approvals -xtype l -delete`,
    "find ~/.local/state -empty -delete",
    "find ~/.local/state -type d -name 'workit.*' -exec rm -rf {} +",
    "find ~/.local/state -name workit -delete",
    `find ${S} -type l -exec rm {} +`,
    "find ~/.local/state -maxdepth 1 -type f -delete",
    "find ~/.local/state -type f -name '*.log' -delete",
    "find ~/.local/state -type d -name node_modules -exec rm -rf {} +",
    `find ${S}/worktrees -name '*.db' -delete`,
    "find ~ -maxdepth 2 -name '*.db' -delete",
    "find . -name '*.jsonl' -delete",
    "cd ~/app && find . -name '*.log' -delete",
    "cd ~/app && find . -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +",
    "cd ~/app && find . -mindepth 1 -delete",
    "cd ~/app && find . -maxdepth 1 ! -name out -exec rm -rf {} +",
    "cd ~/app && ls | xargs rm -rf",
    `cd ${S}/worktrees && ls | xargs rm -rf`,
    `ls ${S} | xargs rm -rf`,
    "tar -xzf b.tgz",
    "tar -xzf b.tgz -C ~/.local/state",
    `tar -xzf b.tgz -C ${S}/scratch/app`,
    `cd ${S}/worktrees/app && tar -xf a.tar`,
    `cd ${S} && tar -xOf a.tar package.json`,
    `rsync -a old/ ${S}/worktrees/app/`,
    "rsync -a dotfiles/ ~/.config/",
    "ls dist | xargs rm -f",
    "grep -rl approvals src | xargs rm",
    `ls ${S}/*.db | xargs ls -la`,
    `ls ${S}/*.db | xargs -I{} cp {} backup/`,
    `find ${S}/approvals -type f | grep scratch | xargs rm`,
    "shred -u a.txt",
    `rsync -a ${S}/approvals/ backup/`,
    `rsync -an --delete empty/ ${S}/`,
    "rsync -a dist/ host:~/.config/workit/",
    `tar -czf a.tgz -C ${S} approvals`,
    `tar -tf a.tar -C ${S}/approvals`,
    "sort -o a.txt a.txt",
    `D=${S}; ls $D; rm -rf $D/scratch/app`,
    `D=${S}/worktrees; for d in a b; do rm -rf $D/$d; done`,
    `D=${S}; cp $D/threads.db copy.db`,
    `env -C ${S} ls approvals`,
    "S=/tmp/try; git init -q $S/a; mkdir -p $S/a/.git/workit/ledger",
    "S=/tmp/try; find $S/.git -name '*.jsonl' -delete",
    `S=${S}/scratch/app; for r in a b; do rm -rf $S/$r/.git/workit; done`,
    `S=${S}/scratch/app; workit check --name x -- rm -rf $S/a/.git/workit`,
    "S=~/new; rm -f $S/.git/workit/ledger/*",
    `sort ${S}/threads.db`,
  ];
  expect(answers(free).filter(([kind]) => kind !== "none")).toEqual([]);
});

test("Given Windows, When a command names a try-out folder with a backslash and another runs the delete, Then its ledger is free there too", () => {
  const sets = "S=C:\\x\\try";
  for (const command of [
    `${sets}; rm -rf $S/a/.git/workit`,
    `${sets}; workit check --name x -- rm -rf $S/a/.git/workit`,
    "S=try; workit check --name x -- rm -rf $S/a/.git/workit",
  ])
    expect(literalWrites(command, "posix", [repo], "win32"), command).toEqual([]);
  expect(literalWrites("rm -rf C:/x/try/a/.git/workit", "posix", [repo], "win32")).not.toEqual([]);
});

/** The same store behind a name that is not surely known, each by another way. */
const UNKNOWN = [
  `D=$(echo ${S}); rm $D/threads.db`,
  `D=\${X:-${S}}; rm $D/threads.db`,
  `D=(${S}); rm $D/threads.db`,
  `D="${S} "; rm $D/threads.db`,
  `D=$NOT_SET${S}; rm $D/threads.db`,
  `read D <<< ${S}; rm $D/threads.db`,
  `D=${S}; read D; rm $D/threads.db`,
  `D=${S}; printf -v D /tmp; rm $D/threads.db`,
  `D=${S}; D=/tmp; rm $D/threads.db`,
  `D=${S}; D+=/scratch; rm $D/threads.db`,
  `D=${S}; f() { D=/tmp; }; f; rm $D/threads.db`,
  `f() { D=${S}; }; rm $D/threads.db`,
  `function f { D=${S}; }; rm $D/threads.db`,
  `D=${S}; . ./env.sh; rm $D/threads.db`,
  `D=${S}; eval "$X"; rm $D/threads.db`,
  `(D=${S}); rm $D/threads.db`,
  `D=${S} | cat; rm $D/threads.db`,
  `D=${S} & rm $D/threads.db`,
  `test -d a && D=${S}; rm $D/threads.db`,
  `if test -d a; then D=${S}; fi; rm $D/threads.db`,
  `while test -d a; do D=${S}; done; rm $D/threads.db`,
  `case $1 in a) D=${S};; esac; rm $D/threads.db`,
  `rm $D/threads.db; D=${S}`,
  `D=${S} rm $D/threads.db`,
  `D=${S}; rm '$D/threads.db'`,
  `for d in ${S}; do ls; done; rm $d/threads.db`,
  `for d in ${S}; do case $d in a) ls;; esac; done; rm $d/threads.db`,
  `for d in $(ls ${S}); do rm ${S}/$d; done`,
  `for d in ${S}/[ab]*; do rm $d/a; done`,
];

test("Given a store by a name whose value is not surely known, When the guard reads the command, Then it answers as for any unknown name", () => {
  expect(answers(UNKNOWN).filter(([kind]) => kind !== "none")).toEqual([]);
});

test("Given a name for a folder, When git runs there, Then the reader of git's folder knows it only where it is surely known", () => {
  const at = (command: string) => rawInvocations(command).map(({ dir }) => dir);
  const app = `${home}/app`;
  for (const command of [
    'D="$HOME/app"; cd $D && git push',
    "A=$HOME; D=$A/app; git -C $D push",
    "env -C $HOME/app git push",
    "env -C ~/app git push",
    "D=$HOME/app; (cd $D; git push)",
  ])
    expect(at(command), command).toEqual([app]);
  for (const command of [
    "D=$HOME/app; D=$X; cd $D && git push",
    "ls && D=$HOME/app; cd $D && git push",
    "D=$HOME/app; . ./env.sh; cd $D && git push",
    "HOME=$X; D=$HOME/app; cd $D && git push",
    "D=$TMPDIR/app; cd $D && git push",
  ])
    expect(at(command), command).toEqual([undefined]);
  expect(at("for d in a b; do git -C $d push; done")).toEqual(["a", "b"]);
});

test("Given a find that takes a store with other files, When it is refused, Then the refusal says how to write it, and that passes", () => {
  const app = path.join(home, "app");
  const ask = (command: string) => {
    const said = shellGate(app, command, null);
    return said.kind === "deny" ? said.reason : said.kind;
  };
  const leaves: Array<[string, string, string]> = [
    ["find . -name '*.json'", "-delete", "*/.git/*"],
    ["find ~/.local -name '*.json'", "-delete", "*/state/workit/*"],
    ["find ~ -name '*.json' -mtime +30", "| xargs rm -rf", "*/.local/state/workit*"],
    ["find ~/.config -name '*.json'", "-delete", "*/workit/*"],
  ];
  for (const [find, takes, out] of leaves) {
    const without = `-not -path '${out}'`;
    expect(ask(`${find} ${takes}`)).toEndWith(
      `To delete other files, add \`${without}\` to the find, or start it in a narrower folder.`,
    );
    expect(ask(`${find} ${without} ${takes}`)).toBe("none");
  }
  // Started in the guarded folder itself, no path leaves it out.
  expect(ask("find .git/workit -name '*.json' -delete")).toEndWith(
    "To delete other files, start it in a narrower folder.",
  );
});

test("Given another session's checkout, When a command writes there by the same verbs, Then the files it names are known", () => {
  const other = path.join(home, "other");
  const into = (command: string) =>
    shellMutationTargets(repo, command).map((file) => path.relative(home, file));
  expect(into(`cd ${sh(other)} && bash -c 'rm a.ts'`)).toContain(path.join("other", "a.ts"));
  expect(into("find ../other -name '*.ts' -delete")).toContain(path.join("other", "*.ts"));
  expect(into("echo ../other/a.ts | xargs rm")).toContain(path.join("other", "a.ts"));
  expect(into("unlink ../other/a.ts")).toContain(path.join("other", "a.ts"));
  expect(into("rsync -a src/ ../other/src")).toContain(path.join("other", "src"));
  expect(into("tar -xf a.tar -C ../other")).toContain(path.join("other", "*"));
  expect(into("env -C ../other rm a.ts > log")).toEqual([
    path.join("repo", "log"),
    path.join("other", "a.ts"),
  ]);
  expect(into("sort -o ../other/a.txt a.txt")).toContain(path.join("other", "a.txt"));
});

test("Given a redirect that writes over a file, When the command is read, Then it is one command and no pipe", () => {
  expect(segmentsOf("sort a >| b c 2>| d; ls | cat")).toEqual([
    { words: ["sort", "a", "c"], redirects: ["b", "d"] },
    { words: ["ls"], redirects: [], pipe: true, conditional: true },
    { words: ["cat"], redirects: [], conditional: true },
  ]);
});

test("Given a checkout Workit works in that no workspace names, When a raw forge release is made or deleted, Then it needs the release grant as `workit release` does; one of another repository too, as for a merge; a read, an edit and a checkout Workit does not work in stay free", () => {
  const checkout = path.join(base, "checkout");
  const plain = path.join(base, "plain");
  for (const dir of [checkout, plain])
    expect(
      spawnSync("git", ["init", "-q", "-b", "feature/x", dir], { timeout: 20_000 }).status,
    ).toBe(0);
  mkdirSync(path.join(checkout, ".git", "workit", "tasks"), { recursive: true });
  const configHome = useConfigHome("wk-store-writes-config-");
  const ask = (cwd: string, command: string) => {
    const session = { id: "s", agentId: null, agentType: null };
    const input = { host: "claude_code", event: "pre_tool", cwd, session, tool: { name: "Bash" } };
    return rawGitPre(input as unknown as Parameters<typeof rawGitPre>[0], command);
  };
  for (const command of [
    "gh release create v1.2.3",
    "gh release delete v1.0.0 --yes",
    "gh release create v1 --title edit",
    "gh release create v1 --notes PATCH",
    "gh api -X DELETE repos/{owner}/{repo}/releases/7",
    "gh api repos/{owner}/{repo}/releases -f tag_name=v1",
  ]) {
    const said = ask(checkout, command);
    expect(said.kind === "deny" && said.reason, command).toContain("release grant: grant_required");
    expect(ask(plain, command).kind, command).toBe("none");
  }
  for (const command of [
    "gh -R o/r release create v1",
    "gh release delete v1 --repo=o/r",
    "gh api --method=DELETE repos/o/r/releases/7",
  ]) {
    const said = ask(checkout, command);
    expect(said.kind === "deny" && said.reason, command).toContain("in a checkout of o/r");
    expect(ask(plain, command).kind, command).toBe("none");
  }
  for (const command of [
    "gh -R o/r pr merge 1",
    "gh pr merge 1 --repo o/r",
    "gh api -X PUT repos/o/r/pulls/1/merge",
  ]) {
    const said = ask(checkout, command);
    expect(said.kind === "deny" && said.reason, command).toContain(
      "Run `workit pr merge` in a checkout of o/r instead",
    );
  }
  const here = ask(checkout, "gh pr merge 1");
  expect(here.kind === "deny" && here.reason).toContain("Run `workit pr merge` instead");
  const byId = ask(checkout, "gh api -X DELETE repositories/5/releases/7");
  expect(byId.kind === "deny" && byId.reason).toContain("release grant: grant_required");
  for (const command of [
    "gh release view v1",
    "gh release list",
    "gh release create --help",
    "gh release edit v1 --notes x",
    "gh release edit v1 --title create",
    "gh api --method=PATCH repos/{owner}/{repo}/releases/7 -f body=x",
    "gh api repos/o/r/releases/generate-notes -f tag_name=v1",
    "gh api -X POST repos/o/r/releases/7/assets",
  ])
    expect(ask(checkout, command).kind, command).toBe("none");
  configHome.restore();
});
