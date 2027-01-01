# The words of sessions

[#1546](https://github.com/BrainerVirus/workit/issues/1546). Workit keeps what was typed and answered in the sessions of Claude Code, OpenCode and Codex for 400 days,
also after the host deleted a session. It changes no setting of a host.

1. **One reader.** The readers of [index.db](index-db.md) take the words in the same pass as the numbers. The words and the mark of how far was read
   are written in one transaction: after a kill both are there or neither.
2. **When.** `workit gc --auto`, which the hooks already start in its own process at most every 10 minutes, reads at the lowest priority and stops
   after 30 seconds; the next one goes on. `workit sessions` and `workit stats` read what is left, as before.
3. **What.** `typed` (the person, in a session of their own), `answer` (the agent), `report` (a helper, or a message that begins as T3 Code begins one of another agent, a scheduled task, a delegated task or a watched pull request, or as Claude Code begins one that it relays; kept whole, since the person may have pasted that line and written below it), `decision` and `finding` (Workit's records).
   Never thinking, tool calls, tool output, attached files, or what a host, a plugin or a program put in. Of a message only blocks with a tag from the list in
   `hooks/prompt-text.ts` are cut out: a tag that is not on it stays, since a lost word of the person is worse than a kept block of a host. Each has its time; the session's row has
   the host, folder and model. The CLI's records name no host: their session is found by its id, else it is kept under an unknown host.
4. **Masked first.** `redactProse` runs on each text before it is packed. A value of the hidden password field is in no text that is read.
5. **The pack** (`store/pack.ts`): one row for each session and month in `index.db`, its texts as one zstd body. To add is to unpack, leave out what is
   already there, and pack again in the same transaction, so a text that is read twice is kept once. A row goes when its last text is over 400 days old.
   Measured on 35 MB of texts: 11.6 MB so, 8.0 MB as one body a month. One body a month would have to be written anew to delete one session from
   it, and files beside the database could not share a transaction with the mark, so the row stays.
6. **Off.** `"sessionWords": "off"` in `config.json`. What is said in that time is never taken in later. A file or a value that cannot be read is
   not "off": that run takes nothing in and marks nothing.
7. **Left out.** `{ "except": ["<workspace>"] }`. One rule for all hosts: a session is left out for good (`words_state` 2) as soon as a folder it was
   ever in, or one that a lead above it was ever in, belongs to such a workspace. `places` holds what was read of each folder while the session was there: its
   path, its real path, the main work tree of its clone and the keys of its origin. One function decides from that, for a folder of today and for one long
   gone, so a workspace may be named at any time and by any pattern, a link or a remote. A fork gets the places of its origin. The packs of the session and of all helpers
   below it go in the same transaction.
   While a workspace is named, a session waits (1) when that cannot be told: a folder was gone before it was read, or the session, its lead or its fork's origin was
   never read. Nothing of it is kept, and it is read again from its start once it can be told or no workspace is named.
   A Codex helper whose thread names no lead is judged by its own folders only.
   `forget --repo` and `search --repo` use the same list.
8. **Delete.** `workit sessions forget <id> | --repo <dir> | --all`, with `--apply`. What was said before that moment does not come back, though the host
   still has it. `secure_delete` overwrites the rows and a checkpoint empties the WAL; while another process reads the file the checkpoint is left to
   the end of the next run, and the command says so.
9. **A wrong clock.** Old rows go by the clock, but by none that is over 10 days ahead of the third newest day with a session. A mark that
   lies in the future is set back to now.
10. **Find.** `workit sessions search <words>` answers with date, session and the text around the match; `workit sessions show <id> --words` prints all of one.

**Measured** on one machine's history (Claude Code 7.4 GB, Codex 1 GB packed, OpenCode's 16 GB database), two busy cores: 63,000 texts of 2,900 sessions
and months, 11.8 MB. The first pass took 8 runs, 105 s of CPU, at most 0.29 GB of memory; a run with little new takes 1 to 2 s and 0.15 GB. A search takes 0.05 to 0.4 s.
