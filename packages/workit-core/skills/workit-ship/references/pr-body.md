# PR body

Someone who did not watch the work should see in a minute what was wrong, what
happens now, how it was proven and what was not tried. This is Workit's shape;
when `workit pr template` prints the repo's own, fill that one instead.

1. **First, no heading:** what was wrong, then what happens now. One to three
   sentences in the user's words. One problem per PR.
2. **Proof:** what you did on the real thing and what you saw, before and
   after. Not a list of tests: CI shows those. What it carries:

   | The change is | Proof shows |
   | --- | --- |
   | something a person sees (page, app, terminal output) | a picture before beside one after, same size and same data; a short video when it is about movement |
   | logic, a crash, a job | the log lines that matter, before and after, folded in `<details>`, about 60 lines at most, the start and the end kept |
   | speed, size | a small table of numbers |
   | docs, tests, a rename | nothing more than a line |

   Look at a picture before it goes out: a public PR is public for good. Never
   commit one or use a third-party host. Write that a file is attached only
   when the body shows it; no picture: say in **Not tried** why.
3. **The block between the `workit:proof` markers** is Workit's: the checks and
   the review its ledger holds for the head. `workit pr create` and `workit pr
   edit` write it and drop what you type there. After a verdict, run `workit pr
   edit --pr <n>` (no other flag needed) to refresh it.
4. **Not tried:** what you left out or could not check, else "Nothing left
   out." Always there: silence is not an answer.
5. **Risk:** only when it is hard to undo or can break others: who breaks and
   how to undo it. Else leave the heading out.

No checklist, no "Breaking: none" (`!` in the title says it). The title is one
plain sentence of what the user now sees: a squash merge makes it the release
note.

## Example

```md
`workit gc` removed a worktree that held only ignored files. It now keeps it and says why.

## Proof
`workit gc --worktrees` on a throwaway repo: before "removed", after "kept: ignored files".

<!-- workit:proof -->
<!-- /workit:proof -->

## Not tried
Windows.
```
