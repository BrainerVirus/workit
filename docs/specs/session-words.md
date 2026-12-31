# The words of sessions

[#1546](https://github.com/BrainerVirus/workit/issues/1546). Workit keeps what was typed and answered in the sessions of Claude Code, OpenCode and Codex for 400 days,
also after the host deleted a session. It changes no setting of a host.

1. **One reader.** The readers of [index.db](index-db.md) take the words in the same pass as the numbers. The words and the mark of how far was read
   are written in one transaction: after a kill both are there or neither.
2. **When.** `workit gc --auto`, which the hooks already start in its own process at most every 10 minutes, reads at the lowest priority and stops
   after 30 seconds; the next one goes on. `workit sessions` and `workit stats` read what is left, as before.
3. **What.** `typed` (the person, in a session of their own), `answer` (the agent), `report` (a helper), `decision` and `finding` (Workit's records).
   Never thinking, tool calls, tool output, attached files, or what a host, a plugin or a program put in. Each has its time; the session's row has
   the host, folder and model. The CLI's records name no host: their session is found by its id, else it is kept under an unknown host.
4. **Masked first.** `redactProse` runs on each text before it is packed. A value of the hidden password field is in no text that is read.
5. **The pack** (`store/pack.ts`): one row for each session and month in `index.db`, its texts as one zstd body. To add is to unpack, leave out what is
   already there, and pack again in the same transaction, so a text that is read twice is kept once. A row goes when its last text is over 400 days old.
   Measured on 35 MB of texts: 11.6 MB so, 8.0 MB as one body a month. One body a month would have to be written anew to delete one session from
   it, and files beside the database could not share a transaction with the mark, so the row stays.
6. **Off.** `"sessionWords": "off"` in `config.json`, or `{ "except": ["<workspace>"] }`: every folder a session was in, its lead's and the clone of its worktree count. What is written in that time is never taken in later. A value or a
   workspace that cannot be read counts as off.
7. **Delete.** `workit sessions forget <id> | --repo <dir> | --all`, with `--apply`. What was said before that moment does not come back, though the host
   still has it.
8. **Find.** `workit sessions search <words>` answers with date, session and the text around the match; `workit sessions show <id> --words` prints all of one.

**Measured** on one machine's history (Claude Code 7.4 GB, Codex 1 GB packed, OpenCode's 16 GB database), two busy cores: 63,000 texts of 2,900 sessions
and months, 11.8 MB. The first pass took 8 runs, 80 s of CPU, at most 0.6 GB of memory; a run with little new takes about 1 s and 0.1 GB. A search takes 0.05 to 0.7 s.
