# PR body

A reader who did not watch the work sees in a minute what was wrong, what
happens now, how it was proven and what was not tried. A repo's own template
wins over this shape.

- **Title:** one plain sentence of what the user now sees; a squash merge makes
  it the release note. One problem per PR.
- **Proof** is what you saw on the real thing, not a list of tests:

  | The change is | Show |
  | --- | --- |
  | seen by a person (page, app, terminal) | a picture before beside after, same size and data; a short video for movement |
  | logic, a crash, a job | the log lines that matter, before and after, in `<details>`, at most about 60, start and end kept |
  | speed, size | a small table of numbers |
  | docs, tests, a rename | one line |

  Look at a picture before it goes out: public is for good. Never commit one,
  use a third-party host, or call a file attached that the body does not show.
- **The `workit:proof` block** in Proof is Workit's: checks and review from its
  ledger. `pr create`, `pr edit` and `ledger verdict` write it; what you type
  there is dropped.
- No checklist, no "Breaking: none" (`!` in the title says it).

```md
`workit gc` removed a worktree that held only ignored files. It now keeps it and says why.

## Proof
`workit gc --worktrees` on a throwaway repo: before "removed", after "kept: ignored files".

## Not tried
Windows.
```
