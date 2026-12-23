// The delivery-verb, edit and command-line readers follow nested scripts
// MAX_SCRIPT_DEPTH levels deep. One level more is unanalyzable for each of them
// (ScriptDepthError), so the command is denied; four levels are judged as before.
import { expect, test } from "bun:test";
import { askedWorkitCall } from "@/packages/workit-core/src/hooks/delivery-verbs";
import { commandLines } from "@/packages/workit-core/src/hooks/raw-git";
import {
  MAX_SCRIPT_DEPTH,
  ScriptDepthError,
} from "@/packages/workit-core/src/hooks/shell-wrappers";
import { shellMutationTargets, shellWrites } from "@/packages/workit-core/src/hooks/write-gate";

const evals = (levels: number, inner: string) => `${"eval ".repeat(levels)}${inner}`;
const checks = (levels: number, inner: string) => `${"workit check -- ".repeat(levels)}${inner}`;
const xargs = (levels: number, inner: string) => `echo x | ${"xargs ".repeat(levels)}${inner}`;
const subs = (levels: number, inner: string) =>
  `${"echo $(".repeat(levels)}${inner}${")".repeat(levels)}`;

const CAP = MAX_SCRIPT_DEPTH;

test("G the shared cap, W it is read, T it is four levels", () => {
  expect(CAP).toBe(4);
});

test("G a delivery verb nested in scripts, W the asked-verb reading runs, T four levels are found and five are unanalyzable", () => {
  for (const nest of [evals, subs]) {
    expect(askedWorkitCall(nest(CAP, "workit feedback x"))).toEqual({
      verb: "feedback",
      plain: false,
    });
    expect(() => askedWorkitCall(nest(CAP + 1, "workit feedback x"))).toThrow(ScriptDepthError);
  }
  // A command that cannot run a Workit call is not read at all.
  expect(askedWorkitCall(evals(CAP + 1, "date"))).toBeNull();
});

test("G a write through nested `workit check --` runs, W the edit analysis runs, T four levels are read and five are unanalyzable", () => {
  expect(shellWrites(checks(CAP, "touch /tmp/x"))).toEqual({
    writes: true,
    targets: ["/tmp/x"],
  });
  expect(() => shellWrites(checks(CAP + 1, "touch /tmp/x"))).toThrow(ScriptDepthError);
});

test("G a write through nested `workit check --` runs, W its targets are read, T five levels are unanalyzable", () => {
  expect(() => shellMutationTargets("/", checks(CAP + 1, "touch /tmp/x"))).toThrow(
    ScriptDepthError,
  );
});

test("G a command run through nested wrappers, W its command lines are read, T four hops are read and five are unanalyzable", () => {
  expect(commandLines(xargs(CAP, "ytrack issue list"))).toContainEqual([
    "ytrack",
    "issue",
    "list",
    "x",
  ]);
  expect(() => commandLines(xargs(CAP + 1, "ytrack issue list"))).toThrow(ScriptDepthError);
});
