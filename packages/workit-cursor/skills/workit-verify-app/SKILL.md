---
name: workit-verify-app
description: Generate or maintain the project's own verify-<app> skill that launches, drives and observes the real app (CLI, web, API) so agents prove features work. Use for verify the app, run it, smoke test, prove it works, set up verification.
---

# Generate a verify-<app> skill

Tests show branch behavior. A verifier also needs to drive the real thing, the
way a user would.

## Generate

0. **Reuse first.** If any `verify-*` skill already exists in the repo's skills
   directories, never overwrite it: go to Maintain.
1. **Inspect the surface.** package.json scripts and `bin`, Makefile or
   justfile, Dockerfile and compose files, framework config, existing e2e
   (Playwright, Cypress), the README's run section, `.env.example`. Classify:
   CLI, web UI, HTTP API, library, or several.
2. **Write the skill** from `references/template.md` in the directory where
   this host reads project skills (Claude Code `.claude/skills/`, Cursor
   `.cursor/skills/`; other hosts: the directory their docs name). If the repo
   already has a project skills directory, use it:
   - **Launch:** one command, its ready signal (log line, port, exit 0), a timeout.
     Builds, installs and e2e suites run under the heavy-check lease
     (`workit check --heavy -- <cmd>`). A dev server starts in the background
     through `workit run --bg -- <cmd>`, which prints its id, port and log.
   - **Doctor:** each precondition and its fix (deps, env vars, ports, services).
   - **Drive:** how to exercise it: CLI invocations, `curl` against routes, a
     browser tool for UI, with fixture data.
   - **Evidence:** what to capture (exit code, response body, screenshot path)
     and the command that records it. A UI is driven with chrome devtools or
     agent-browser, with a screenshot or console/network observation; an API
     with a real call, response quoted. The report carries the observation.
     Save each capture to a file (`.workit-scratch/<name>.png`, `.log`,
     `.http`): a live verdict stores it with `workit ledger verdict verified
     --kind live --capture <file> …` (repeatable, at most 5 MB each), else it
     names a passing check run with `--evidence <check row id>`; with neither
     it is refused `capture_missing`.
     App not runnable? Say so plainly, never claim success.
   - **Cleanup:** `workit stop <id>` for each server it started, remove temp data.
   - **Feature map:** feature, how to drive it, expected observation.
3. **Prove it end-to-end once:** launch, drive one feature, capture evidence,
   clean up. Fix the skill until that run is clean. A generated skill that was
   never run is a guess; do not hand it off.
4. **Make the driver a named check** when it is cheap and deterministic. A
   named check is one command without shell syntax (put pipes and setup in a
   script). Add `"verify": "<driver>"` to `checks` in `.workit/checks.json`; if
   the file does not exist yet, first copy in every check the repo already runs
   (test, lint, typecheck), because the file replaces the detected defaults.
   `workit check verify` then records it, and it joins the verification gate
   unless `gates.verification` names the checks explicitly. Until then,
   `workit check --name verify-<app> -- <driver>` is ad-hoc: evidence for a
   verdict, never a gate.

## Maintain

When scripts, ports, routes or features change, or a verifier reports a wrong
step: re-inspect, edit only that skill's directory, re-run the proof, and
report `clean`, `changed` (what) or `blocked` (why).

## Example

Bad: "Verify by running the tests." (that is not the real surface)

Good: "Launch `workit run --bg -- bun run dev` (ready: `listening on :5173`,
30 s). Drive: `curl -s localhost:5173/api/health` returned `{"ok":true}`;
screenshot of /settings at .workit-scratch/settings.png. Evidence:
`workit check --name verify-web -- bun scripts/smoke.ts` exit 0. Verdict:
`workit ledger verdict verified --kind live --capture .workit-scratch/settings.png
--capture .workit-scratch/health.http --how "…"`. Cleanup: `workit stop p1abc2def3`."

## Check

```sh
workit check verify   # or: workit check --name verify-<app> -- <driver>
```
