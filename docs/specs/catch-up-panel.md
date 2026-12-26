# The catch-up panel in OpenCode Desktop: tabs, a small bar, links

Status: accepted 2026-12-24 from a clickable prototype (three design comments on
[#1367](https://github.com/BrainerVirus/workit/issues/1367); the later one holds). It replaces the panel with a chip of the same day.
Its data and how it comes: [catch-up.md](catch-up.md#the-panel-in-opencode-desktop). Where the two differ, this one holds.

## What it does

- **Tabs at the foot**, right above the message box: Needs you, Your requests, Now, What's new, each with its count. The content stands
  above them and grows upwards, at most 344 points and 40% of the window with the bar; more scrolls. It opens on the first tab with a count, else on the first that has something.
- **Your requests** shows only when the server part sends that tab. Its list comes with #1367; the part draws any tab from the data alone, so
  that change needs none of the part's files. `PersonRequest` in `catch-up-tabs.ts` is its shape: id, words, state (asked, planned, work, review,
  main, released), link.
- **Small** is the same bar in the same place with the content folded away. The texts roll in the room beside the tabs, 4 s or more each by
  length, five of Needs you and three of Now and What's new at most, and the light goes to the tab of the text. The next one comes from below within a tab, and from the side for another tab. One that is too long glides to its end.
  After one round it rests: no timer, no drawing, all day if need be. It stands on the first question that waits, else on what runs (without its minutes, which would go on), else on nothing. Something new is told at once, and once, also where there are more texts than the bar takes (5 questions, 3 of what runs, 3 of what is new): the server part always sends along what is new since its last answer, its tab nudges, and the bar rests again; held by the person or not looked at, it tells
  it afterwards. A time that went on tells nothing. Its button starts one more round at rest ("Go on") and holds the text while they come. The pointer starts none: it crosses the bar on each way to the message box. The app tells nothing of the keyboard's focus.
  A press on a tab opens it, on the text or the arrow the tab of the text.
- **It stands** under the pointer, after its pause button, in a hidden window and in one that is not the active one; then no timer waits. One text alone stands.
- **No close.** Escape in the big panel makes it small and does nothing in the small one. `/workit-catch-up`, or the command palette, opens it big with
  what is open now, without a message and without a turn. Small or big stays as the person left it, also after a restart; news never opens it.
  With no item in any tab there is no bar, except when the person asked.
- **Back after a start.** Each time a session without a bar is opened, and when something changes in the one on the screen, the part asks the server part, without a turn and without a message. The bar comes
  small or big as it was left, of the same absence while the server part still runs, else of now. No answer yet: four tries, 5 s apart. There is no bar only as long as there is nothing to show.
- **Always the newest.** The server part tells, with the event `changed` of its RPC, that a run in the session or of one of its subagents ended, or that any process recorded, closed or opened an open
  item in this repository (`watchNeeds` watches the ledger's file and reads only what was added). What comes within a second is one event, and one window asks for all of them, so the panel has it about 1.2 s later. Then
  what was answered goes, what is new comes, counted since the same absence. The part also asks when the person opens the panel or a tab 30 s or more after the last answer. The same data again draws nothing. A hidden window asks when it is seen again, and each window when its server comes back (`Server.Connected`; no answer yet: four tries, 5 s apart).
  **Not by the app's `busy`:** a session whose subagents run stays busy after its own turn ended (seen 2026-12-25 in 2.6.7: `session.execution.succeeded` came, `Sessions.Changed` said `busy: true` for as long as they ran), so 4.2.0 stood still for that time.
- **Every row has a sign**, never a gap. One that only says something (`quiet`: "Nothing needs you", "6 earlier questions, not asked again", what waits in another session, how many more) has muted words, no Agree or Reply, is not counted and does not roll.
  A row lights up under the pointer only when a press on it does something, or when it is quiet without the pointer (below). For the keyboard its stop is the arrow at its right: a row that takes the keyboard itself keeps it from the buttons inside.
- **The text has all the width that its own row leaves free**, at every width (approved 2026-12-26 from a drawing at 560 points, where a free column for a time had cut the texts at 258). Sign 16, 10 free, the text; it ends 18 points before what this row has at the right (more where a sign for a reply or a copy shows there under the pointer). All of that stands on the first line and is lined up from the right edge: the link, whose word ends at the edge, 16 before it the raised button (76 or as wide as the widest name in the tab), 16 before that the time.
  A row without a time has no room for one. A row with buttons has the room of each state that a press on them brings (Agree and Reply, Edit and Take back), so nothing moves then or under the pointer. The rows inside another have a raised button of their own width, with the same right edge, so that a longer name there takes nothing from the questions while nobody sees it.
  Rows without buttons have a time, a number or version and an arrow there, 8 apart, each as wide as the longest in the tab. One that a row has not is kept free only behind something that it has. A row inside another starts where the text of that one starts. A time of another day is its date ("Dec 24").
- **What waits is strong, what was asked before is quiet**: muted words, its recommendation and time fainter, both buttons plain. While the pointer or the keyboard is in the row, its words and "Still open" look as in an open row and the row is lit; nothing in it moves. Quiet text is made stronger in a theme where it has less than 4.8:1 (`ink`), so that it keeps 4.5:1 on the lit row.
- **Read at once.** A question, as every row's text, has up to 3 lines of 18 points; under it "Recommended:" in the quiet color and the recommendation, nearly as strong as the question, in up to 2; a line that says something else (what it blocks, "Maybe not a question for you") is quiet and has up to 2. Only what is longer is cut, with one "…" at its end, and has "Show more" under the texts, small and quiet. They open downwards from under a clean edge in about 0.3 s, in the same colors, "Show less" goes down with it, and sign, time and buttons stay where they are.
  What waits is in medium weight. What was read out of the agent's text (`guess`) is not, and has only the link. The data has the text as Workit keeps it (questions 300 letters, recommendations 160). What is open stays open over a refresh, and is closed after a restart. An unseen copy of each text without a limit tells how many lines it has.
- **Each line takes what fits.** The app moves words to the next line so that a short last line gets longer, and no setting ends that. With spaces behind the text its last line is never short (`TAIL`). They begin no line and are neither in a card nor in what the button copies.
- **More below is seen.** While the list goes on under its lower edge, it fades there, as the app's own conversation does.
- **A helper's chat.** A press on a row of Now, or Enter on its arrow, opens the chat of the helper at work on it (`Tabs.Open`); Escape or "Main session" leads back. Which one that is, says the newest step on the piece's branch: a helper writes as `<lead>:<its session>`. Before its first step,
  for a background command and for a check that the agent runs itself there is no chat, so no arrow, and nothing lights up.
- **Earlier questions unfold.** A press on "2 earlier questions, not asked again" shows them under it, the newest first, whole, with the recommendation and when it was asked. Workit only knows that the agent did not ask again, not that they are answered, so each has "Still open" (as `--reopen`) and "Done" (as `--done`).
  Only what the agent listed for the person or asked with the question tool: a guess from the text of an answer is often a piece of a sentence.
- **What the person does themselves** has "Done" and "Later" (as `--user-does`) in place of Agree and Reply. That is decided by a mark, never by words, and there is one: an item that they said they do by a day, and that came back for it (`due`). An agent has no way yet to mark a new one, so every other question keeps Agree and Reply.
- **A click that writes** ("Still open", "Done", "Later") goes to the server part (`mark`), with the whole id of one item. The server part reads the ledger again and writes only what the panel of this very session offers for this item at that moment; else it writes nothing, and a notice says so. No text leads there: neither a message, a pasted one,
  nor a synthetic one has a way to it, only the button's press. Another plugin with `server-rpc` could make the same call: the app does not tell who calls. It gets no further than the button does, one listed item of a session that shows a panel, never an open question; the row in the ledger can be taken back with `--reopen`.
- **What's new** is what was finished, released or decided. The notes of a tidy-up are one closed row at the end ("12 notes from this conversation"), not counted, not rolled, with their buttons inside. A rule among them waits for the person's word, so it is a row of its own and counts.
- **A wrong Done can be taken back.** After "Done" and "Later" the row stays in its place, with the settled sign, struck through and with "Take back", as after Agree: until the person's next message, or till another session is on the screen. The write is done at once and "Take back" writes the reopening (`undo` of `mark`), for what a click
  closed in this session and nothing else: its row in the ledger says so (`by: "click"`). A question that is taken back waits under Needs you, since it is open now. Later `--expired` lists what a click closed, with its id. "Later" on an item with a day brings it back the next morning.
- **At the end of the bar** stands "Back after 1 h 7 min" until the person types again, "Away since 14:10" (", until 15:00") while `workit away` is set, and otherwise nothing. Another day than today is named ("since yesterday, 14:15"), and an end that is over is left out. The server part watches the file of the absence, so it holds in every folder at once.
- **Nothing new.** What's new then says so, above the newest four things done today; the others are behind "Show N more", also when there is something new. They are not counted.
- **Agree** puts the question into the message, and under it "Agreed with the recommendation: …", on a card named "Agreed · Workit". The app makes the card's first line from the start of the
  text and its second from the title, both cut; a plugin sets no more, so the question goes first. **Reply** opens the quote with an empty comment; Enter adds both, the comment as "My reply: …", on a card named "Your reply · Workit"; Escape does not.
  A row of several questions ([one answer for all](say-once.md)) has the newest words and recommendation, the others under it in words; Agree names each with its id, and Reply those of a row of several.
- **Agreed is settled.** When a message with a card of Agree reaches the agent (`session.inbox.delivered`), Workit closes its questions itself (`needs.settled`, `how: "done"`, with the message's id), whatever the agent answers. One that waits in the queue, was taken out of it, or whose sending failed closes nothing.
  The catch-up and the agent's note of that message leave these questions out already. The app hands over the cards apart from the text (`metadata.comments`: `type: "note"`, `origin: "workit"`, the title of Agree), so a typed or pasted text that looks like one closes nothing.
  The card has to be, letter for letter, what the panel would put on it now (`agreedIn`): one whose question, row or advice changed while it waited, or whose text the person changed, closes nothing. Where the panel had to cut it, a change behind the cut would not show, so a question that was reworded and a cut recommendation close nothing either. A Reply never closes: the agent reads those.
  An undo of the message opens the questions again, by the message's id.
  Undo, Keep as rule and Drop do as Agree does, with their own words and the command as it was written. Nothing is sent by a button.
  An agreed question is filled and struck through and stays, with "Take back", until the message is sent; the count and the rolling texts leave it out at once, and have it again when it is taken back.
  The mark is kept with the session, over other pages and restarts, until the message is sent, so an answer is never in it twice. A card taken out by hand is noticed when the pointer comes to the
  panel, or when the message box is empty. After another page or a restart the app gives its cards new ids and tells nobody: then only the person can take that card out, and the row says so instead of "Take back".
  If they do, while other words are in the box, the row stays agreed until the message is sent or the box is empty: the app has no way to list the cards or to learn their new ids.
- **A reply is seen.** While its field is open the row stays lit, its word stays underlined and the ring is half full. With the card in the message it stays half full, readable and not struck through, with "Your reply: …" in place of the recommendation, **Edit** (the
  field again, with the words; the new card replaces the old one) and **Take back**; Agree is not beside it, so a question has one answer in the message at a time. Sent, it has no buttons and waits until the turn that read it is over: then it is gone if it was settled,
  else open again with its newest words. A reply settles nothing by itself. Agree waits in the same way, also while its message is in the queue. Taken out of the queue it is open at once. **Read is what the server says**: while there are sent answers, the part reads the session's inbox and its newest messages when a turn ends, the session is opened or the server comes back. What is in the inbox stays sent, what is in the conversation is over once the agent wrote after it and came to rest (its `idle` message), and
  what is in neither was taken out; without an answer nothing changes. That the app shows no work says nothing: after Stop the queue keeps its messages (seen 2026-12-25: the row was open again and the model got two answers). A question with an answer, agreed or replied, is not counted and does not roll.
  It is the mark of Agree with a kind (`kind: "reply"`, `say`, and once sent `sent`, `message`, `read`), so another page, a restart, a second window and an empty box do the same to it. The person's words are only in that mark, in the app's store, and go with it. With no words the row says "In your message".
- **One answer to a question.** What the message box holds decides, and the app shows a plugin nothing of its cards after an undo: they have new ids. Tried in 2.6.7: an undo of a message that the agent had, and `/undo` for one in the queue, bring back the text with the cards and replace what is in the box; **Undo in the queue adds the text alone, without the
  cards**, with the same event as `/undo`. **The message box is only read, never written**: to clear it for a moment would tell, but could cost words, the caret or an open composition. So where it shows that no card came (it is empty,
  there is other text before the message's, or a card of this window is still there) the question is open, and Reply has the words. Else nobody can tell: the row says "Should be in your message", with the words of the reply and without buttons, so that no second answer is added, until the box is empty or a message is sent, whose event tells which cards it had. If it had
  none the question is open and Reply has the words. The cards of the last 20 messages are known by a number made of their text; the words of a reply are kept with them only until the agent has the message.
  What a message really has, by the event of it, counts more than the mark: one that was changed in the queue, sent by another window, or whose card had been taken out. An undone answer while another to the same question waits in the queue: the row says "Another answer waits in the queue", and has that one when the box is emptied.
- **No typed word is lost.** The row of an open field stays, as it was, whatever a refresh brings, and also when its question was closed elsewhere; the reply still goes with it. The field asks for the keyboard until it has it (the first time the app gave it late, and the words went into the message box, and takes it back when the message box gets it without a press, or when it is lost within a second after new data). It is emptied only when its card is in the
  message: refused, since another window has an answer there or the box takes no card, the words stay and a line says why. If it closes in another way (a press beside it, fold, another tab, session or page, a closed window) the words are kept with the question, over a restart too, and are there at the next Reply; the row stays as long as they do. Escape drops them.
  They go to the app's store after half a second without a key, and the app writes that to the disk later: of an app that was killed, words typed 3 s before were there and those of the last second were not. Two windows with words for one question keep both. A test runs random orders of all this and looks for each word and for a second answer.
- **One look for the buttons of all rows and tabs.** The main one is raised as Agree is (Still open, Done, Keep as rule, and Reply where nothing is recommended). Every other one is a link: Reply beside it, Edit, and what takes something back (Take back, Undo, Drop: `undo` in the data). A link is a quiet word without a ground; under the pointer, with the keyboard on it and while its field is open it is strong and underlined. It can be pressed 8 points around the word, which is not seen.
- **What the app keeps is read with care.** Its stores outlive the part's files, and those in memory outlive an update in a window that stays open. Each value has the number of its form (`FORM` in `init.js`; small or not is a yes or no without one) and is looked at when it is read, the panel's data by `readPanel` like those of the server part. What is broken or has a newer form counts
  as empty and is asked for anew; 4.2.0 wrote no number, and what it left is read. The person's words are kept from any form as long as they can be read. A part that throws while it is drawn shows a plain bar, "Restart the app to see the panel". Seen 2026-12-25: without this the panel was gone after an update until the app was restarted, since the words of 4.2.0's data lacked new ones.
- **Several windows.** Each has a message box of its own for a session, so a mark names the windows that may have its card, and only those end it: by the message, an empty box, the card taken out, or by closing, since a
  closed window's box is gone. The others show "In your message in another window". An app that quits brings its windows and boxes back: then the mark goes to the first window whose box has something in it when the session
  comes on its screen. A mark without any window ends when the only one has an empty box, or after 24 h. A window in the background may show the change only when it is drawn next; a press there adds nothing.
  One limit: after a restart with two windows, when that first one is the one without the card but with words of its own, its message ends the mark; the card is still in the other window's box, and only the person can take it out.
- **One number.** What's new counts each release, merge, choice made for the person and noted rule that came since they left (`newsOf`), and the line in the conversation says the same number under the same name. Done in the terminal counts its merges and releases.
- **No absence that a session had no part in.** One that began after the return says nothing of it, and has what is new today.
- **Counts.** One that is no plain number ("1/3") is never changed by the part.
- **Answered elsewhere** while its card waits: the row says so and keeps its mark as long as the card.
- **No secrets.** Every text loses tokens, passwords and addresses with codes where the state is built (`catch-up.ts`), so also those of old rows, in the panel, the terminal, the notices, the recap and `--json`.
  Titles, names, branches and addresses lose only what is a token by its form: the rule for sentences would also mask "token refresh" (14 of 1186 commit titles here).
- **Long words** get places to break at every 8 letters, on the screen only. Names, states and links are cut at 160 points.
- **Links.** A point shows its pull request (`#214`) or, once a release has its merge commit, the version (`2.3.0`); its state is in the tooltip, a press opens the browser.
  Only from the ledger: the address as the forge gave it when the PR was opened, or that of another PR of the same repository with the recorded number.
  Never from an agent's words. An origin by a name of `~/.ssh/config` counts as the host it stands for. The server part drops an address on another host than the origin's; the window part opens only `http(s)` that starts with that host.
- **Narrow windows** (under 560 points): the tabs are closer, their row scrolls, the time away is left out and nothing rolls. The text gets the room first: a row with buttons has no time, and the text ends 8 points before them. At 420 points it has 231 of them in Needs you in English, 185 in Spanish and 192 in Portuguese; a noted rule, whose buttons have the longest names, has 197, 137 and 124.
- **Colors** are names of the app's theme, all of them; a test reads the files. Times and counts have `text-muted`: 6.1:1 or more in OpenCode's own theme (`text-faint` had 2.7 to 3.9), 4.2:1 or more in Catppuccin. **Reduced motion**: nothing glides, rolls or fades, and no frame is asked for; a long text goes on in steps.

## The data it accepts

`metadata.workitCatchUp`, and the answer of the RPC `workit.catchUp`. Something needed that is missing or of another kind: nothing shows. What it does not know, it ignores. So a new tab, "Your requests" too, needs no change of the
part's files.

| Field | What |
| --- | --- |
| `version` | 2 |
| `title`, `away` | the sentence on the absence, and what stands at the end of the bar; `away` may be empty |
| `words` | the labels that `WORDS` in `init.js` names, all needed |
| `hosts[]` | what a link must start with, each `https://<host>/`: the forge of the origin, and the issue tracker that Workit's configuration names, when there are requests; empty: no links |
| `tabs[]` | `id`, `name`, `none` (what stands there without items), `items`, `roll`; if wanted `count` (any text), and `first` with `more`: so many items at first, the others behind a button that says `more` |
| `tabs[].items[]` | `id` (stays the same for the same thing, and is in one tab only), `text`; if wanted `sign` (`open`, `work`, `done`, `bad`, `run`; none or any other has the ring of `open`), `quiet` (it only says something), `advice` (what is recommended, a line under it after `words.recommended`, if that is there), `note` (a line under that), `guess` (maybe no question: it does not stand out), `meta` (a state or a time beside it), `struck`, `link` (`label`, `url`, `help`), `acts`, `does`, `chat` (the session that a press opens), `inside` (items that a press shows under it), `quote` |
| `does[]` | `label`, `how` (`open`, `done`, `later`), `item` (the whole id): a button that writes at once; the first one is raised |
| `acts[]` | `label`, `say` (goes under the item's text into the message); if wanted `card` (the name on its card), `undo` (it takes something back) and `main`: it answers the item, which is then struck through and gone once it is sent, and its buttons show without the pointer |
| `tabs[].roll[]` | `text`; if wanted `item`, the id of the item it is about |

The server part makes the tab of the requests from `PersonRequest[]` (`catch-up-tabs.ts`): `id`, `words`, `state`, and if wanted `note`, `link`, `acts`. An empty list shows the tab with its `none`; no list, no tab.

## Where it differs from the prototype

| Prototype | Panel | Why |
| --- | --- | --- |
| An agreed question folds away after 0.6 s | it stays, struck through, until the message is sent | it is open until then, and "Take back" needs a place |
| The strike runs through the words as a line | it runs letter by letter | the app strikes only a part of a text, and so it is right on every line of it |
| A text that closes snaps to one line, and the gap closes after it | the long text stays until the edge is over it | two sheets of the same movement, one the other way round |
| Rows that unfold | not in the prototype: one edge goes over all of them | each for itself, they lay over each other for some frames |
| The arrow of a row that opens a chat moves 2 points under the pointer | it only gets darker | the app gives no event for one row that costs nothing at rest |
| Springs, two edges of the light, rows that come and go | the same, with the same springs, in own frames of the part | tried: `layout: true` and `matchedCrop` jump, `matched` has one edge and is drawn over the words, `enter` moves 8 points. Only while something changes |
| The sign of what runs moves smoothly, all the time | it stands: the ring with three dots in it | each step is a redraw of the window, whatever draws it ([cost](#what-it-costs)) |
| The texts roll for ever, each 3.8 s | one round so, then the bar rests until something new comes | it stands there all day ([cost](#what-it-costs)) |
| "In work" is half full at the right | at the left | so it is in the app's own todo list |
| Only questions can be answered | every point has a sign for a reply, on hover | the panel before had it, and it was asked for on the same day |
| "Noted from what you wrote" | "Noted from the conversation: rule" | a summary may also hold what a page said |
| `ui.tabs` was to be preferred | own rows with the role `tab` | `ui.tabs` always draws a framed track and boxed counts |

## What moves, and what stands

Each line was seen in an isolated OpenCode Desktop 2.6.7 on 2026-12-25, frame by frame beside the approved prototype, light and dark. All of it goes on one clock (`motions` in `init.js`): one loop asks for a frame as long as something moves, and ends with it.

| Sign or movement | When it is seen | Moves | For how long |
| --- | --- | --- | --- |
| Open ring, half-full ring, done, trouble | in every list | no, as in the app's own list | |
| Running: the ring with three dots in it | Now, big, something runs | no: it would draw the window as long as something runs, up to 9% of a core | |
| The light: its front edge runs ahead, the other one follows | another tab | yes | 0.5 s |
| The content slides in from the side of its tab, 18 points; it can be read from its first frame | another tab | yes | 0.6 s |
| A row makes its room and slides in, lit | something new, also at a refresh | yes | 0.6 s, lit for 1.5 s |
| A row fades where it was, the gap closes | something is over | yes | 0.2 s and 0.6 s |
| A number leaves upwards for more, downwards for less; the new one is lit | an answer, a refresh | yes | 0.9 s, lit for 1.3 s |
| The ring fills, the line runs through the words, the buttons come | Agree | yes | 0.3 to 0.6 s |
| Sign, line and buttons go over | Reply, Edit, Take back | yes | the same |
| The edge goes over a text | Show more, Show less | yes | 0.3 s |
| The edge goes over the rows that unfold | a row with others inside | yes | 0.6 s |
| Fold and unfold: the height, the arrow, the rows from below | the arrow, Escape, a tab of the small bar | yes | 0.6 s |
| The next text comes | small, one round, and what is new | yes | 0.4 s |
| A long text goes by | the same | yes | by its length |

**No word is ever covered.** The light lies under the words in the tree and is moved by the part, so the app never draws it over them. 4.2.0 used `matched`, which the app draws over all that came before it until its spring has settled: a word was covered in 14 of 18 cases (six changes, three words).

**No typed word is lost by a movement.** A row whose field is open keeps its place in the list, also when a refresh has it no more. It goes once the field is closed with nothing in it; with words in it, it stays with them.

## What the app's window API has

Contract 1.22, tried in OpenCode Desktop 2.6.7 with a part that only tries things. "Found" means that the reference does not say it.

| Need | Can | How, and the limit |
| --- | --- | --- |
| A timer | yes | `task.delay(seconds, fn)`; waiting costs no CPU. `task.wait()` without a number is the next frame |
| The next text rolls in | yes | `enter: "fade slide-up spring:<s>"` on a box with a new `key`. Found: it moves 8 points, whatever the height |
| A text goes by | yes | `loop: "slide:<s>:<dx>:<dy>"`, drawn by the app. Found: `dx` counts in widths of the box that moves, it eases at both ends, and it starts anew when it is over: the timer takes it off at 96% of its time, 0.4% before the end |
| The same with own frames | yes, dearer | `offset` in a loop of `task.wait`. `offset`, `justify` and `layout: true` do not move by themselves: they jump |
| How much does not fit | yes | `onScroll` of a `scrollX` box has `maxX`. Found: it comes at the first drawing, without a scroll, but never for a box that does not scroll, so not when a text fits again, and never twice with the same number, also when the box is drawn anew. So the unseen copy of a text has 4000 points of free room behind it, and another key after each change of session, tab or width, when the panel opens and when a text does |
| The ring of the keyboard on an own button | **no** | only the app's own controls draw it. A link shows its underline instead: `revealOnHover` also reacts to the keyboard |
| Lines that take what fits | with a trick | found: every text is broken as a whole (Knuth and Plass), so "from today" went to the next line where "from" had room. Nothing in the reference ends that. Spaces behind the text do, for `text`, `rich` and `maxLines`; compared at 61 widths from 160 to 700 points, they add no line |
| How many lines a text has | yes | as for the width: an unseen copy without `maxLines` in a scroll box, by its `maxY`. The box is one point high, or it would take the wheel from the list |
| SVG `animate` | yes | in an icon file of the part; not used |
| Reduced motion | yes | `App.ReducedMotion()` (the system's or the app's setting) and `ReducedMotionChanged`; the app stops `loop` itself |
| The window is hidden | yes | `App.VisibilityChanged` |
| The pointer is on it | yes | `onHover` |
| Another look of a row while the pointer or the keyboard is in it | yes | without an event: `hoverGroupColor` for a text, `revealOnHover` for a box laid over another one. Found: both also react to the keyboard's focus, and a hidden button still takes it |
| The keyboard is on it | **no** | no event. The app sometimes scrolls a scroll box to what gets the keyboard, which is no sign to build on: on a fresh start it did not. Keys that are pressed there arrive (`keys`, `onKey`) |
| A value over restarts | yes | `Store.Value`, named under `[[stores]]`; asks for no capability |
| Tabs | in part | `ui.tabs` has a framed track and boxed counts, takes no other look, and tells no press on the tab that is chosen (a box around it gets that). No role `tablist` for own rows |
| A light that goes from tab to tab | yes, not used | `matched` on a box that is in another tab in the next drawing; `enter: "spring:<s>"` sets its time. Found: it is drawn over all that came before it in the tree, and over everything in a box that scrolls. Both its edges go alike |
| How large something is | yes | a scroll box of no height or width over all of it, with something of 4000 points in it: `onScroll` says how far that scrolls. So the part knows how wide a tab is and how high a row, and moves them itself |
| How a new element comes | found | whatever has a key, and each canvas and image, fades in by itself when it is new, also with reduced motion: `enter: "none"`. The name in a new `ui.button` fades in all the same, for 0.15 s; the part shows it itself so long |
| A pattern in the schema of an RPC | **no** | found: the host refuses every call of a method whose schema has one |
| A box in a box that both take the keyboard | in part | found: in a `focusGroup` the arrow keys stop at the inner one |
| A height that glides | **no** | `layout: true` and `matched` with `matchedCrop` jump. Own frames: `task.wait()` and `h`, with the content pinned to the bottom. How high it will be tells a scroll box of no width over all of it, by its `maxY`. Found: nothing comes from a box of which no part is drawn, nor from one with the same key and size as before |
| What goes while something else comes | yes | `exit`; it is kept where it was, so its box needs `clip` |
| Open a page | yes | `System.OpenExternal(url)`, without a capability |
| A card is taken out of the message | in part | no event tells that the person did. Found: `UpdateAttachment(id, {})` changes nothing on a card that is there and answers false for one that is gone. It is of no use after another page or a restart, where every id is new; each question costs a frame |
| A word longer than its row | in part | text breaks only between words, and there is no setting. U+200B in it is a place to break, and is not seen, but it is copied: such a text cannot be selected, a button copies it clean |
| What a still panel costs | found | every frame of the window, also one of a blinking caret, draws anew what is `raise`d or `rotate`d: 17 to 41% of a core. So nothing is raised or turned at rest: the arrow is drawn at its angle, and what is scaled is so only while it moves |
| A chip in the row of the app's own chips ("2 subagents") | in part | `AddComposerPill`: the app places it right of its own pill, or at the left when alone, and draws it: one label, cut with "…" at 280 points, an icon, a click or a menu. No own drawing in it, so no rolling text; no event for the pointer or the keyboard |
| An own chip floated into that row | in part | from `composer.before`, with height 0 and `pin: { bottom: 10 }`: this was built first. The app keeps the strip free (32 points, 10 above the message box) whether it has chips or not, so nothing jumps and nothing lies under it. Nothing tells how wide the app's chips are, so it cannot stand right beside them |
| Messages that wait in the queue | yes | they stand between the strip and `composer.before`, where the chip would cover them. `Server.Resource` reads the session's inbox; `composer.before` itself stands under them |
| A command, also as `/name` | yes | `AddCommand` with `slash`; the app runs it without a message. It is offered only where there is a message box (`Composer.Active`), so not in a subagent's session |
| Ask the server part | yes, with the capability `server-rpc` | `ctx.rpc.register` there, `Server.RpcAsync` here. The app names the capability when it asks to enable the part |
| What is selected in a text | **no** | `selectable` lets the person copy; no event and no reading, for one text or for several |
| A quote for the message | yes | `Composer.AttachQuote({ text, label, source })` puts the app's own card into the message box; a click on the card opens the app's field for a comment. It takes no comment and gives no id, so `UpdateAttachment` cannot add one. `Composer.AttachNote({ title, text })` can carry both: with a comment the quote stands under it on such a card. `Composer.Quotable()` is false while the message box takes a shell command; then no item has the sign |
| A box with a text field beside an item | yes | `AddPopover` at the item's `key`, with `ui.field` over `CreateEditor`: the app's own field, with its input methods, paste and undo. The app gives it the keyboard. Of its own the field takes the first Escape and only gives up the keyboard, so it hands Escape over (`keys`) and one press closes the box. No event for a double click |

CPU of the whole app on one core, 12 s each, drawn by software in a virtual display: nothing moves 0.5 to 1.5%; `slide` 8%
(52 frames a second); own frames 29% at 57, 19% at 28, 11% at 19. So the app moves the text, and the part only starts and ends it.

### What it costs

The budget: at rest (nothing changes, or the window is hidden or not active) no timer, no drawing and no question to the server part, and nothing goes on after the last frame of a movement; a test counts all of them over 10 s after each kind of change. That holds
with running rows too: their sign stands, and their minutes come with the next refresh.

Measured on 2026-12-25 with OpenCode Desktop 2.6.7 at 900 × 700 on a virtual display without a graphics card, on a busy machine. "Drawing" is what the software renderer takes there, which on a computer with one is the card's work. "Before" is the panel of #1402, with own signs and the renewal but without these movements; both ran one after the other on the same rows.

| Percent of one core | Before: app + drawing | Now: app + drawing |
| --- | --- | --- |
| At rest, big | 0.5 + 0.0 | 0.7 + 0.0, no frame but the caret's |
| Small, after the first round | 0.4 to 0.6 + 1.2 to 2.5 | nothing above the app without the panel: three times 60 s with 0 + 0, 0 + 0 and 0.03 + 0.23, without 0 + 0, 0 + 0 and 0.07 + 0.37 |
| Now, with 1 and with 6 running rows (still sign) | 3.8 + 21.6 | as the app without the panel, 60 s each: 0 + 0 at rest; in the minute after the app starts, whose caret blinks, 0.3 + 4.9 and 0.4 + 5.7, without the panel 0.3 + 4.3 |

| One movement, ms of a core in all, and frames | Before: app + drawing | Now: app + drawing |
| --- | --- | --- |
| Another tab | 61 + 488, 6 frames | 320 + 909, 20 frames |
| Agree, or Take back | 57 + 177, 8 frames | 280 + 1082, 17 frames |
| A row comes, or goes | 37 + 240, 5 frames | 314 + 1378, 17 frames |
| Fold, or unfold | 242 + 220, 56 frames | 328 + 495, 45 frames |
| Show more, or less | | 166 + 668, 5 frames |

- **A movement costs 5 to 8 times as much of the app's own time as the jump it replaces**, except to fold: a third of a second of one core for each, and nothing after it. It is the frames that cost, about 16 ms of the app's own time each here. A computer with time to spare draws more of them, up to 60 a second, and then a movement costs more.
- **The small bar** rests after one round. While it went on all day it took 1.5 + 7.5, with texts of 8 s.
- **The sign of what runs stands.** Until 2026-12-25 it was a grid of dots that lit up in 3 steps a second: 2.9 to 3.3% of a core for the app and 0.8 to 1.1 for the drawing in the measurement here, up to 9% in the release test, all the time that something ran.
- **A refresh** takes the server part 70 to 170 ms with a ledger of 40 MB, on a busy machine. Open items changed at a median of 3 and at most 19 times an hour in 35 hours of real work, and each end of a run adds one. One whose data is the same draws nothing.

Tried live with a scripted provider, from an isolated profile, with the packed plugin: a real absence, `/workit-catch-up` (no request to the model), a merged pull request
with and one without a release, a link (the system got its address), Agree up to the message that the model got, Take back, a question that was closed and left at the end of the turn, two subagents that run above the bar,
two themes in light and dark changed while the panel is open, 420 points, 24 questions, reduced motion, Spanish. For the movements: a helper's chat by click and by Enter and back, "Still open" and "Done" down to the row in the ledger, calls of `mark` that it refuses, Portuguese. Seen only with made-up rows: "Later", and an absence that is announced. Not tried: a screen reader, macOS and Windows, a display with its own graphics
hardware.

## Limits

- The window part and the server part come in one package. Between an update and the restart of the server the new part may show nothing.
- After a restart of the server too, What's new counts from the start of the day, not from the absence.
- A question answered in another session goes when the next turn in the panel's own session ends, or when the person opens the panel.
- A pull request that was opened by hand has a link only when another one of the same repository was opened by Workit in the time that is read.
- The first release that has a commit is looked for in the releases Workit recorded in that time, 2000 commits back.
- A quote of selected text needs the app: [#72820](https://github.com/anomalyco/opencode/issues/72820).
- A part of version 1 in memory shows nothing of this data until the app starts again; the line in the conversation stays.
- No formatter touches `gui-experimental/`: another version of one would change the files, and with them ask everybody again.
