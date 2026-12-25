# The catch-up panel in OpenCode Desktop: tabs, a small bar, links

Status: accepted 2026-12-24 from a clickable prototype (three design comments on
[#1367](https://github.com/BrainerVirus/workit/issues/1367); the later one holds). It replaces the panel with a chip of the same day.
Its data and how it comes: [catch-up.md](catch-up.md#the-panel-in-opencode-desktop). Where the two differ, this one holds.

## What it does

- **Tabs at the foot**, right above the message box: Needs you, Your requests, Now, What's new, each with its count. The content stands
  above them and grows upwards, at most 264 points and 40% of the window with the bar; more scrolls. It opens on the first tab with a count, else on the first that has something.
- **Your requests** shows only when the server part sends that tab. Its list comes with #1367; the part draws any tab from the data alone, so
  that change needs none of the part's files. `PersonRequest` in `catch-up-tabs.ts` is its shape: id, words, state (asked, planned, work, review,
  main, released), link.
- **Small** is the same bar in the same place with the content folded away. The texts roll in the room beside the tabs, 4 s or more each by
  length, five of Needs you and three of Now and What's new at most, and the light goes to the tab of the text. One that is too long glides to its end in the first round; from the second on
  it stands, cut, and each comes at once, since what moves costs the battery. New words or the end of a pause start anew, a time that went on does not.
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
  The earlier questions have the open ring: Workit only knows that the agent did not ask again, not that they are answered. A row lights up under the pointer only when a press on it does something.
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
- **A reply is seen.** While its field is open the row stays lit, the button is held and the ring is half full. With the card in the message it stays half full, readable and not struck through, with "Your reply: …" in place of the recommendation, **Edit** (the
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
- **One look for the buttons of all rows and tabs.** The main one is raised as Agree is (Edit, Keep as rule, and Reply where nothing is recommended), the next one plain as Reply is. What takes something back (Take back, Undo, Drop: `undo` in the data) is always plain, also alone.
  Each stands in a column as wide as its widest name, so nothing jumps when Agree and Reply become Edit and Take back.
- **What the app keeps is read with care.** Its stores outlive the part's files, and those in memory outlive an update in a window that stays open. Each value has the number of its form (`FORM` in `init.js`; small or not is a yes or no without one) and is looked at when it is read, the panel's data by `readPanel` like those of the server part. What is broken or has a newer form counts
  as empty and is asked for anew; 4.2.0 wrote no number, and what it left is read. The person's words are kept from any form as long as they can be read. A part that throws while it is drawn shows a plain bar, "Restart the app to see the panel". Seen 2026-12-25: without this the panel was gone after an update until the app was restarted, since the words of 4.2.0's data lacked new ones.
- **Several windows.** Each has a message box of its own for a session, so a mark names the windows that may have its card, and only those end it: by the message, an empty box, the card taken out, or by closing, since a
  closed window's box is gone. The others show "In your message in another window". An app that quits brings its windows and boxes back: then the mark goes to the first window whose box has something in it when the session
  comes on its screen. A mark without any window ends when the only one has an empty box, or after 24 h. A window in the background may show the change only when it is drawn next; a press there adds nothing.
  One limit: after a restart with two windows, when that first one is the one without the card but with words of its own, its message ends the mark; the card is still in the other window's box, and only the person can take it out.
- **One number.** What's new counts each release, merge, choice made for the person and note that came since they left (`newsOf`), and the line in the conversation says the same number under the same name. Done in the terminal counts its merges and releases.
- **No absence that a session had no part in.** One that began after the return says "As of 13:05", with what is new today.
- **Counts.** One that is no plain number ("1/3") is never changed by the part.
- **Answered elsewhere** while its card waits: the row says so and keeps its mark as long as the card.
- **No secrets.** Every text loses tokens, passwords and addresses with codes where the state is built (`catch-up.ts`), so also those of old rows, in the panel, the terminal, the notices, the recap and `--json`.
  Titles, names, branches and addresses lose only what is a token by its form: the rule for sentences would also mask "token refresh" (14 of 1186 commit titles here).
- **Long words** get places to break at every 8 letters, on the screen only. Names, states and links are cut at 160 points.
- **Links.** A point shows its pull request (`#214`) or, once a release has its merge commit, the version (`2.3.0`); its state is in the tooltip, a press opens the browser.
  Only from the ledger: the address as the forge gave it when the PR was opened, or that of another PR of the same repository with the recorded number.
  Never from an agent's words. An origin by a name of `~/.ssh/config` counts as the host it stands for. The server part drops an address on another host than the origin's; the window part opens only `http(s)` that starts with that host.
- **Narrow windows** (under 560 points): the tabs are closer, their row scrolls, the time away is left out and nothing rolls.
- **Colors** are names of the app's theme, all of them; a test reads the files. Times and counts have `text-muted`: 6.1:1 or more in OpenCode's own theme (`text-faint` had 2.7 to 3.9), 4.2:1 or more in Catppuccin. **Reduced motion**: nothing glides, rolls or fades; a long text goes on in steps.

## The data it accepts

`metadata.workitCatchUp`, and the answer of the RPC `workit.catchUp`. Something needed that is missing or of another kind: nothing shows. What it does not know, it ignores. So a new tab, "Your requests" too, needs no change of the
part's files.

| Field | What |
| --- | --- |
| `version` | 2 |
| `title`, `away` | the sentence on the absence, and the same in a few letters |
| `words` | the labels that `WORDS` in `init.js` names, all needed |
| `hosts[]` | what a link must start with, each `https://<host>/`: the forge of the origin, and the issue tracker that Workit's configuration names, when there are requests; empty: no links |
| `tabs[]` | `id`, `name`, `none` (what stands there without items), `items`, `roll`; if wanted `count` (any text), and `first` with `more`: so many items at first, the others behind a button that says `more` |
| `tabs[].items[]` | `id` (stays the same for the same thing, and is in one tab only), `text`; if wanted `sign` (`open`, `work`, `done`, `bad`, `run`; none or any other has the ring of `open`), `quiet` (it only says something), `note` (a line under it), `meta` (a state or a time beside it), `struck`, `link` (`label`, `url`, `help`), `acts`, `quote` |
| `acts[]` | `label`, `say` (goes under the item's text into the message); if wanted `card` (the name on its card), `undo` (it takes something back) and `main`: it answers the item, which is then struck through and gone once it is sent, and its buttons show without the pointer |
| `tabs[].roll[]` | `text`; if wanted `item`, the id of the item it is about |

The server part makes the tab of the requests from `PersonRequest[]` (`catch-up-tabs.ts`): `id`, `words`, `state`, and if wanted `note`, `link`, `acts`. An empty list shows the tab with its `none`; no list, no tab.

## Where it differs from the prototype

| Prototype | Panel | Why |
| --- | --- | --- |
| An agreed question folds away after 0.6 s | it stays, struck through, until the message is sent | it is open until then, and "Take back" needs a place |
| The strike runs through the words | it fades in | the app moves no width by itself; own frames for it would cost more than they show |
| The ring's disc sweeps, the height glides | the same, in own frames of the part (0.24 s) | tried: `layout: true` and `matchedCrop` jump. Only while something changes |
| The sign of what runs moves smoothly, all the time | in 3 steps a second, as long as it can be seen | each step is a redraw of the window, whatever draws it ([cost](#what-it-costs)) |
| The strike and the ring stay when an answer is taken back | they go back the way they came | the person sees that it was taken back |
| The old content fades while the new one comes | the new one is there from its first frame, with a short slide | with both fades there were frames with almost no text |
| An agreed row folds away, and the rows below move up | rows come and go at once | the next change ([#1392](https://github.com/BrainerVirus/workit/issues/1392)) |
| The texts roll for ever | one round with motion, then each comes at once | the same reason: the small bar stands there all day |
| Reply and the small buttons in weak ink | strong ink | the app's own ghost button; it takes no color |
| "In work" is half full at the right | at the left | so it is in the app's own todo list |
| Only questions can be answered | every point has a sign for a reply, on hover | the panel before had it, and it was asked for on the same day |
| "Noted from what you wrote" | "Noted from the conversation: rule" | a summary may also hold what a page said |
| `ui.tabs` was to be preferred | own rows with the role `tab` | `ui.tabs` always draws a framed track and boxed counts |

## What moves, and what stands

Each line was seen in an isolated OpenCode Desktop 2.6.7 on 2026-12-25, in single frames, light and dark, also after a refresh, after another session and after the window was not active.

| Sign or movement | When it is seen | Moves | For how long |
| --- | --- | --- | --- |
| Open ring, half-full ring, done, trouble | in every list | no, as in the app's own list | |
| Running: a grid of dots | Now, big, something runs | yes, 3 steps a second, one round in 2 s | as long as it can be seen; it rests small, on another tab or page, in a hidden window or one that is not active, and with reduced motion |
| The ring fills, the words are struck through | Agree | yes | 0.24 s and 0.28 s |
| The ring empties, the strike goes | Take back | yes | the same |
| The ring gets half full, or empties | Reply opens; Escape, or Take back of a reply | yes | 0.24 s |
| The light goes to the tab | a tab is pressed; small, the first round | yes | about 0.3 s |
| The content slides in | another tab | yes, a few points | about 0.3 s |
| A count changes | an answer, a refresh | yes, it slides up | about 0.4 s |
| Fold and unfold: the height, the arrow | the arrow, Escape, a tab of the small bar | yes | 0.24 s |
| The next text comes, a long one goes by | small, the first round | yes | by its length |
| The same | small, later rounds | no, each comes at once | |

**No word is ever covered.** The app draws what is `matched` over all that came before it until its spring has settled, not only as long as it is seen to move. 4.2.0 lowered the tabs again after 0.5 s, and on a slow machine the light then lay over the word of its tab for a third of a second. Now, before the tabs are
lowered, the light is drawn for one frame as another box that no transition holds. In no frame of a tab change, in both directions, is a tab's word or the content empty; in 4.2.0 a word was covered in 14 of 18 cases (six changes, three words).

## What the app's window API has

Contract 1.22, tried in OpenCode Desktop 2.6.7 with a part that only tries things. "Found" means that the reference does not say it.

| Need | Can | How, and the limit |
| --- | --- | --- |
| A timer | yes | `task.delay(seconds, fn)`; waiting costs no CPU. `task.wait()` without a number is the next frame |
| The next text rolls in | yes | `enter: "fade slide-up spring:<s>"` on a box with a new `key`. Found: it moves 8 points, whatever the height |
| A text goes by | yes | `loop: "slide:<s>:<dx>:<dy>"`, drawn by the app. Found: `dx` counts in widths of the box that moves, it eases at both ends, and it starts anew when it is over: the timer takes it off at 96% of its time, 0.4% before the end |
| The same with own frames | yes, dearer | `offset` in a loop of `task.wait`. `offset`, `justify` and `layout: true` do not move by themselves: they jump |
| How much does not fit | yes | `onScroll` of a `scrollX` box has `maxX`. Found: it comes at the first drawing, without a scroll |
| SVG `animate` | yes | in an icon file of the part; not used |
| Reduced motion | yes | `App.ReducedMotion()` (the system's or the app's setting) and `ReducedMotionChanged`; the app stops `loop` itself |
| The window is hidden | yes | `App.VisibilityChanged` |
| The pointer is on it | yes | `onHover` |
| The keyboard is on it | **no** | no event. The app sometimes scrolls a scroll box to what gets the keyboard, which is no sign to build on: on a fresh start it did not. Keys that are pressed there arrive (`keys`, `onKey`) |
| A value over restarts | yes | `Store.Value`, named under `[[stores]]`; asks for no capability |
| Tabs | in part | `ui.tabs` has a framed track and boxed counts, takes no other look, and tells no press on the tab that is chosen (a box around it gets that). No role `tablist` for own rows |
| A light that goes from tab to tab | yes | `matched` on a box that is in another tab in the next drawing; `enter: "spring:<s>"` sets its time. Found: it is drawn over all that came before it in the tree, and over everything in a box that scrolls. So it lies in a row of its own, and the tabs come later, pinned and raised |
| A height that glides | **no** | `layout: true` and `matched` with `matchedCrop` jump. Own frames: `task.wait()` and `h`, with the content pinned to the bottom. How high it will be tells a scroll box of no width over all of it, by its `maxY`. Found: nothing comes from a box of which no part is drawn, nor from one with the same key and size as before |
| What goes while something else comes | yes | `exit`; it is kept where it was, so its box needs `clip` |
| Open a page | yes | `System.OpenExternal(url)`, without a capability |
| A card is taken out of the message | in part | no event tells that the person did. Found: `UpdateAttachment(id, {})` changes nothing on a card that is there and answers false for one that is gone. It is of no use after another page or a restart, where every id is new; each question costs a frame |
| A word longer than its row | in part | text breaks only between words, and there is no setting. U+200B in it is a place to break, and is not seen, but it is copied: such a text cannot be selected, a button copies it clean |
| What a still panel costs | found | every frame of the window, also one of a blinking caret, draws anew what is `raise`d or `rotate`d: 17 to 41% of a core. So the tabs are raised for half a second while the light moves, and the arrow is drawn at its angle |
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

The budget: at rest (nothing changes, nothing runs, or the window is hidden or not active) no timer, no drawing and no question to the server part, and nothing goes on after the last frame of a movement; a test counts all of them over 10 s after each kind of change. Only the sign of
what runs may go on, for at most 5% of a core. It is one picture for all rows, and one timer that changes only its pixels.

In percent of one core, the caret blinking in the message box, 25 to 60 s each (2026-12-25, OpenCode Desktop 2.6.7, 900 × 700, a virtual display without a graphics card). "Drawing" is what the software renderer takes there, which on a computer with one is the card's work.

| | 4.2.0: app + drawing | Now: app + drawing |
| --- | --- | --- |
| At rest, big, no matter which tab | 0.3 + 0.2 | 0.4 + 0.3 |
| Small, after the first round | 0.3 + 0.1 | 0.4 + 0.1 |
| Something runs, one row or six | 0.3 + 2.2, but it stood after 5 s | 3.6 to 4.4 + 0.1 to 1.6 |
| The same with 6 steps a second, with 8 | | 8.5 + 0.2, 8.6 + 0.2 |
| One tab change, ms of a core in all | 167 + 480 | 87 + 559 |

- **3 steps a second** and not the 5 to 8 of the app's look: more goes over the budget. A step costs a redraw whatever draws it (own shapes, boxes, an icon, a picture: the same), so six rows cost what one does.
- For a time after a session is opened, until its next message, the app draws the whole window anew in each frame: there "drawing" is 20 to 45 with a running sign, and 0 at rest.
- The app's own sign of its subagents asks for no frames on this display, so what both cost together on a graphics card was not measured. Where it does, the window draws anyway and a step comes with one of its frames.
- **A refresh** takes the server part 70 to 170 ms with a ledger of 40 MB, on a busy machine. Open items changed at a median of 3 and at most 19 times an hour in 35 hours of real work, and each end of a run adds one. One whose data is the same draws nothing.

Tried live with a scripted provider, from an isolated profile, with the packed plugin: a real absence, `/workit-catch-up` (no request to the model), a merged pull request
with and one without a release, a link (the system got its address), Agree up to the message that the model got, Take back, a question that was closed and left at the end of the turn, two subagents that run above the bar,
two themes in light and dark changed while the panel is open, 420 points, 24 questions, reduced motion, Spanish. Not tried: a screen reader, macOS and Windows, a display with its own graphics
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
