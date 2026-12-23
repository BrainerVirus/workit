// `workit sessions resume <id|prefix>` resumes a session in its own host;
// `workit sessions continue-in <id|prefix> --host <h>` starts a new session
// in host <h> whose first prompt is a short resume brief (<= MAX_BRIEF_BYTES)
// pointing at the source transcript. Both run from the session's cwd as an
// argv array (no shell); `--print` prints the command instead.
import { personStepsIn, shellLine } from "@workit-dev/core/src/core/person-command";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { buildHandoff } from "@workit-dev/core/src/ledger";
import {
  resumeArgv,
  SESSION_ID,
  startArgv,
  transcriptPointer,
} from "@workit-dev/core/src/sessions/launch";
import { matchPrefix, sessionTitle } from "@workit-dev/core/src/store/index-db/query";
import {
  isSessionHost,
  SESSION_HOSTS,
  type SessionHost,
} from "@workit-dev/core/src/store/index-db/schema";
import type { SessionSummary } from "@workit-dev/core/src/store/index-db/sync";
import { emit, fail, ok, type Io } from "../../output";
import { MAX_BRIEF_BYTES, nextLines } from "../handoff";
import { timeOf, withIndex, withWarnings, type SessionsArgs } from "./shared";

export const RESUME_USAGE = "workit sessions resume <id|prefix> [--print]";
export const CONTINUE_USAGE = "workit sessions continue-in <id|prefix> --host <host> [--print]";

/**
 * `host` runs `argv` in `cwd`; `from` is the source host when it continues or
 * asks about another host's session; `prompt` is ask's headless prompt.
 */
export type Launch = {
  host: SessionHost;
  id: string;
  cwd: string;
  argv: string[];
  from?: SessionHost;
  brief?: string;
  prompt?: string;
};

export type Picked = SessionSummary & { host: SessionHost; cwd: string };

/** The one session `prefix` names, its runnable cwd, or the refusal to emit. */
const pick = (
  io: Io,
  sessions: SessionSummary[],
  prefix: string,
): { session: Picked } | { refused: number } => {
  const found = matchPrefix(sessions, prefix);
  const refuse = (error: string, unblock: string) => ({
    refused: emit(io, fail("invalid_input", error, { unblock })),
  });
  if (found.length === 0)
    return refuse(
      `no indexed session id starts with ${prefix}`,
      "workit sessions list (or search) shows the indexed ids",
    );
  if (found.length > 1)
    return refuse(
      `${prefix} matches ${found.length} sessions: ${found.map((s) => `${s.host} ${s.id}`).join(", ")}`,
      "give more of the id",
    );
  const [session] = found;
  if (session.lead)
    return refuse(
      `${session.id} is a subagent of ${session.host} session ${session.lead}; a host resumes only the lead`,
      `workit sessions resume ${session.lead}`,
    );
  if (session.host === "cursor" || session.host === "pi")
    return refuse(
      `${session.host} session ${session.id}: Workit no longer supports ${session.host}; it resumes only ${SESSION_HOSTS.join(", ")} sessions`,
      "resume it from its host's own picker",
    );
  if (!isSessionHost(session.host) || !SESSION_ID.test(session.id))
    return refuse(
      `cannot resume ${session.host} session ${session.id}`,
      "workit sessions show <id> names its host",
    );
  const { cwd } = session;
  if (cwd === null)
    return refuse(
      `${session.host} session ${session.id} has no recorded cwd`,
      "resume it from its host's own picker",
    );
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
    return refuse(
      `the session's cwd ${cwd} no longer exists`,
      `recreate ${cwd} (check the repo or worktree out there again), then rerun`,
    );
  return { session: { ...session, host: session.host, cwd } };
};

/**
 * The resume brief: `opening` (continue the work, unless ask names its own),
 * the source pointers, then the git and ledger state of its cwd, cut to
 * MAX_BRIEF_BYTES.
 */
export const resumeBrief = (
  io: Io,
  session: Picked,
  opening = `Continue the work of ${session.host} session ${session.id}`,
): string => {
  const title = sessionTitle(io.env, session.host, session.id);
  const transcript = transcriptPointer(io.env, session.host, session.id);
  const head = [
    `${opening}${title ? ` ("${title.slice(0, 200)}")` : ""}.`,
    `source: ${session.host} session ${session.id}, last active ${timeOf(session.updatedMs)}`,
    `transcript: ${transcript ?? "not found on this machine"} (read it for detail; never edit it)`,
    `cwd: ${session.cwd}${session.branch ? `, branch ${session.branch}` : ""}`,
    `resume the original: ${shellLine(resumeArgv(session.host, session.id))}`,
  ];
  const built = buildHandoff(session.cwd, { last: 5 });
  const state = built.ok
    ? [
        `state now (workit handoff): branch ${built.value.branch ?? "(detached)"} @ ${built.value.head?.slice(0, 12) ?? "no commit"}${built.value.subject ? ` ${built.value.subject}` : ""}`,
        built.value.dirty.dirty
          ? `dirty: ${built.value.dirty.files} file(s): ${built.value.dirty.paths.join(", ")}`
          : "dirty: clean",
        ...(built.value.pr === null ? [] : [`pr: #${built.value.pr}`]),
        ...nextLines(built.value, 200),
        ...built.value.rulings.map((row) => `ruling #${row.seq}: ${row.summary}`),
        ...built.value.recent.map((row) => `ledger #${row.seq} ${row.type}: ${row.summary}`),
      ]
    : [`state now: no git or ledger state here (${built.error})`];
  const lines = [...head];
  const cut = "… cut; workit handoff in the cwd prints the rest";
  for (const line of state) {
    const capped = line.length > 400 ? `${line.slice(0, 400)}…` : line;
    if (Buffer.byteLength([...lines, capped, cut].join("\n")) > MAX_BRIEF_BYTES) {
      lines.push(cut);
      break;
    }
    lines.push(capped);
  }
  return capBytes(lines.join("\n"), cut);
};

/** The whole brief within MAX_BRIEF_BYTES: a long cwd, branch or title in the head lines is cut too, never mid-character. */
const capBytes = (text: string, cut: string): string => {
  if (Buffer.byteLength(text) <= MAX_BRIEF_BYTES) return text;
  const room = MAX_BRIEF_BYTES - Buffer.byteLength(`\n${cut}`);
  const kept = new TextDecoder().decode(Buffer.from(text).subarray(0, room)).replace(/�+$/u, "");
  return `${kept}\n${cut}`;
};

const commandLine = (data: Launch): string => personStepsIn(data.cwd, [shellLine(data.argv)]);

/**
 * Runs the host interactively until it exits, with no timeout: the session is
 * the person's, as long as they keep it open. index.db is closed by then.
 */
const exec = (io: Io, data: Launch): Promise<number> =>
  new Promise((resolve) => {
    const [command, ...rest] = data.argv;
    const child = spawn(command, rest, {
      cwd: data.cwd,
      stdio: "inherit",
      env: { ...io.env, PATH: io.env.PATH ?? "" },
    });
    child.on("error", (error) =>
      resolve(
        emit(
          io,
          fail("unavailable", `could not run ${command}: ${error.message}`, {
            unblock: `install ${command} or run it yourself: ${commandLine(data)}`,
          }),
        ),
      ),
    );
    child.on("exit", (code) => resolve(code ?? 1));
  });

/**
 * Picks the session inside the synced index, then prints or runs `build`'s
 * launch once the index is closed; `notice` goes to stderr just before a run.
 */
export const launchFrom = async (
  io: Io,
  args: SessionsArgs,
  prefix: string,
  build: (session: Picked) => Launch,
  notice?: (data: Launch) => string,
): Promise<number> => {
  let pending: Launch | undefined;
  const code = withIndex(io, ({ sessions, warnings }) => {
    const picked = pick(io, sessions, prefix);
    if ("refused" in picked) return picked.refused;
    const data = build(picked.session);
    if (args.print) return emit(io, withWarnings(ok(data), warnings), () => [commandLine(data)]);
    pending = data;
    return 0;
  });
  if (pending === undefined) return code;
  if (notice) io.stderr(`workit: ${notice(pending)}\n`);
  return exec(io, pending);
};

export const resume = (args: SessionsArgs, io: Io): Promise<number> | number => {
  const [prefix, ...extra] = args.words;
  if (!prefix || extra.length)
    return emit(
      io,
      fail("invalid_input", `resume takes one session id or prefix: ${RESUME_USAGE}`),
    );
  return launchFrom(io, args, prefix, ({ host, id, cwd }) => ({
    host,
    id,
    cwd,
    argv: resumeArgv(host, id),
  }));
};

export const continueIn = (args: SessionsArgs, io: Io): Promise<number> | number => {
  const [prefix, ...extra] = args.words;
  if (!prefix || extra.length)
    return emit(
      io,
      fail("invalid_input", `continue-in takes one session id or prefix: ${CONTINUE_USAGE}`),
    );
  const target = args.filter.host;
  if (target === undefined)
    return emit(
      io,
      fail(
        "invalid_input",
        `continue-in needs --host, one of ${SESSION_HOSTS.join(", ")}: ${CONTINUE_USAGE}`,
      ),
    );
  return launchFrom(io, args, prefix, (session) => {
    const brief = resumeBrief(io, session);
    const { host: from, id, cwd } = session;
    return { host: target, id, cwd, argv: startArgv(target, brief), from, brief };
  });
};
