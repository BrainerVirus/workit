// #1013: a denied compound or cd-wrapped Workit call is unblocked by exactly
// one plain call, verb and sub-verb first and `--cwd` after them
// (`workit <verb> <sub> --cwd <dir> …`), never a chain an auto-mode classifier
// judges as a whole. The `--cwd` before the sub-verb inside a compound
// (`workit pr --cwd <repo> merge …; echo "exit $?"`) is the shape that was denied.
import { expect, test } from "bun:test";
import { inlineCallDeny, inlineCallIn } from "@/packages/workit-core/src/approvals/inline";
import { segmentsOf } from "@/packages/workit-core/src/hooks/shell-words";

const denied = (command: string) => {
  const call = inlineCallIn(command);
  if (call?.plain !== false) throw new Error(`not denied: ${command}`);
  return call;
};

/** The one command the deny reason names in a code span. */
const named = (reason: string): string => /`([^`]+)`/u.exec(reason)?.[1] ?? "";

test("Given a compound call with --cwd before the sub-verb and an exit echo, When it is denied, Then the unblock is one plain call with the sub-verb before --cwd", () => {
  for (const [command, first] of [
    [
      'workit youtrack --cwd /repo note X-1 --markdown hi; echo "exit $?"',
      "workit youtrack note --cwd /repo X-1 --markdown hi",
    ],
    [
      'workit release --cwd /repo notes approve 1.0.0; echo "exit $?"',
      "workit release notes approve --cwd /repo 1.0.0",
    ],
    [
      "workit --cwd /repo youtrack update X-1 --markdown hi && echo done",
      "workit youtrack update --cwd /repo X-1 --markdown hi",
    ],
  ] as const) {
    const call = denied(command);
    expect(call.first, command).toBe(first);
    const reason = inlineCallDeny(call.first, call.file);
    expect(named(reason), command).toBe(first);
    expect(reason, command).not.toContain("Spell out");
    // The unblock is itself one plain call the host asks on, in the same checkout.
    expect(inlineCallIn(first), command).toMatchObject({ plain: true, cwd: "/repo" });
    expect(segmentsOf(first), command).toHaveLength(1);
  }
});

test("Given a cd-wrapped call whose words read the cwd, When it is denied, Then the unblock keeps the cd as written, since --cwd would change what those words mean, and asks for the expanded words", () => {
  for (const command of [
    "cd r && workit youtrack note X-1 --file *.md",
    "cd r && workit youtrack note X-1 --file <(cat VERSION)",
    "cd /a && workit youtrack note X-1 --file ~+/n.md",
    "cd /a && workit youtrack note X-1 --file $PWD/n.md",
  ]) {
    const call = denied(command);
    expect(call.first, command).toBe(command);
    const reason = inlineCallDeny(call.first, call.file);
    expect(named(reason), command).toBe(command);
    expect(reason, command).toContain("Spell out each word the shell would expand");
  }
  // A cwd-independent pipe still gets one --cwd call.
  const piped = denied("cd /repo && workit release notes approve 1.0.0 | tee log");
  expect(piped.first).toBe("workit release notes approve --cwd /repo 1.0.0");
});

test("Given sub-verb words that are not plain literals, When the call is denied, Then --cwd stays right after the verb so the reparse keeps the directory and the words", () => {
  for (const [command, words] of [
    [
      "cd /a && workit youtrack {note,--} X-1 --markdown hi",
      "workit youtrack --cwd /a {note,--} X-1 --markdown hi",
    ],
    [
      "cd /a && workit release notes {approve,--} 1.0.0",
      "workit release --cwd /a notes {approve,--} 1.0.0",
    ],
    [
      "cd /a && workit youtrack 'note' X-1 --markdown hi",
      "workit youtrack --cwd /a 'note' X-1 --markdown hi",
    ],
  ] as const) {
    expect(denied(command).first, command).toBe(words);
  }
});
