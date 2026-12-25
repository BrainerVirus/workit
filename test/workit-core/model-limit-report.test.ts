// #710 nit: a worker report that merely names a provider's limit message is
// not that message, so it must not mark the provider exhausted.
import { expect, test } from "bun:test";
import { parseUsageLimit } from "@/packages/workit-core/src/hooks/model-limit";

const NOW = new Date("2026-11-04T00:00:00Z");

test("Given a worker report quoting the 5-hour limit reached message, When parsed, Then it is no usage limit", () => {
  for (const report of [
    "Implemented: the 5-hour limit reached message is now parsed.",
    "Done: weekly limit reached banners now show the reset time.",
    "Fixed the Claude usage limit reached handling in the hook.",
    "Done: the weekly limit reached, resets handling is fixed.",
    "Opus limit reached: try again handling now waits.",
    "the 5-hour limit reached - resets are parsed now",
  ])
    expect(parseUsageLimit(report, NOW)).toBeNull();
});

test("Given the provider's real limit messages, When parsed, Then each is a usage limit", () => {
  expect(
    parseUsageLimit("5-hour limit reached ∙ resets 3:30am (UTC)", NOW)?.resetAt?.toISOString(),
  ).toBe("2026-11-04T03:30:00.000Z");
  expect(parseUsageLimit("Opus limit reached · resets 9am (UTC)", NOW)?.family).toBe("opus");
  expect(parseUsageLimit("Claude AI usage limit reached|1793750400", NOW)).not.toBeNull();
  expect(parseUsageLimit("Claude usage limit reached.", NOW)).not.toBeNull();
  expect(parseUsageLimit("Session limit reached\n", NOW)).not.toBeNull();
  for (const message of [
    "5-hour limit reached - resets 3am",
    "5-hour limit reached, resets 3am",
    "Opus limit reached: try again later",
    "weekly limit reached. resets Nov 5, 3am",
  ])
    expect(parseUsageLimit(message, NOW), message).not.toBeNull();
});

test("G texts of a limit on how much at once, W parsed, T none is a usage limit; the plan's own limits still are", () => {
  for (const kind of [
    "rate",
    "request",
    "requests per minute",
    "concurrency",
    "concurrent request",
    "output token",
    "token",
    "context",
    "context window",
  ])
    for (const verb of ["hit", "reached"])
      expect(parseUsageLimit(`You've ${verb} your ${kind} limit.`), kind).toBeNull();
  for (const kind of ["weekly", "5-hour", "usage", "weekly usage", "monthly spend"])
    expect(parseUsageLimit(`You've reached your ${kind} limit.`), kind).not.toBeNull();
});

test("G texts of a plan's window that also say token or request, W parsed, T each is a usage limit; without a window only a reset hours away makes it one", () => {
  const now = new Date("2026-11-03T15:00:00.000Z");
  const limits = [
    "Weekly token limit · resets 7pm (UTC)",
    "Error: 5-hour token limit ∙ resets 7pm (UTC)",
    "Monthly request limit reached",
    "You've hit your daily token limit",
    "Token limit · resets 7pm (UTC)",
    "You've reached your token limit. Try again in 3 hours.",
  ];
  for (const text of limits) expect(parseUsageLimit(text, now), text).not.toBeNull();
  const none = [
    "You've reached your token limit. Try again in 20 seconds.",
    "Token limit · resets in 20 seconds",
    "Done: the page shows the weekly token limit · resets 7pm (UTC) in its header.",
  ];
  for (const text of none) expect(parseUsageLimit(text, now), text).toBeNull();
});
