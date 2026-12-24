# The catch-up panel in OpenCode Desktop: small, quoted, asked for again

Status: accepted 2026-12-24. The panel itself is in [catch-up.md](catch-up.md#the-panel-in-opencode-desktop): its data, its colors,
how it comes. Here is what it got after the first days of use. Where the two differ, this one holds.

## What it does

- **Small.** A button beside the x makes it a chip of the size and ground of the app's own ("2 subagents"), in the same strip above
  the message box, at its right end: 45% of the width, so that the left half stays for the app's chips and the middle for its button
  to the newest message. It shows the section, the place (`Needs you 2/5`) and the item, one after the other in the panel's order, 4 s
  or more by length, then from the start. A longer item goes by once in each of the first two rounds; from the third on it stands, cut with "…", since
  a moving text costs the battery. New data, the end of a pause, an arrow key or a new panel start two rounds anew. A click opens the panel at that item.
- **It stands** under the pointer, after its pause button (Tab reaches it; it holds until it is pressed again), after an arrow key on
  the chip, which goes to the next item or the one before, in a hidden window and in one that is not the active one; then no timer waits. The keyboard on it alone does
  not stop it. With reduced motion the texts change without rolling, a long one in steps. One item alone stands (a long one after it went by once).
- **Remembered.** The choice holds for every later panel, also after a restart; the first is whole.
- **Narrow windows.** At 420 points the chip has the section and the place only.
- **Quote.** Each item has a sign, on hover and by keyboard (one stop of the Tab key, then the arrows). It opens a box like the app's
  own for a selection: the quote in two lines, a field for a comment. Enter or the check puts it into the message, Escape or a click
  elsewhere does not. The quote is whole, without the panel's marks and numbers, and says "the Workit catch-up".
- **Closed is closed**, with open questions too, until the next absence or until the person asks: `/workit-catch-up`, or the command
  palette. That is no message and no turn. It shows what is open now, with the time as its title, or one line when there is nothing.
- **The next message** closes the panel. While questions wait it becomes the chip instead, for this panel alone, and goes at the end of
  the turn that leaves none open.
- **Answered questions leave** an open panel when a turn in its session ends, without a new message in the conversation.
- **Older parts.** The version stays 1: the panel of 4.1.0 draws the new data as before, and this one draws data of 4.1.0 whole,
  without the chip and the quotes, for which they have no words.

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
| A chip in the row of the app's own chips ("2 subagents") | in part | `AddComposerPill`: the app places it right of its own pill, or at the left when alone, and draws it: one label, cut with "…" at 280 points, an icon, a click or a menu. No own drawing in it, so no rolling text; no event for the pointer or the keyboard |
| An own chip floated into that row | in part | from `composer.before`, with height 0 and `pin: { bottom: 10 }`: this is what is built. The app keeps the strip free (32 points, 10 above the message box) whether it has chips or not, so nothing jumps and nothing lies under it. Nothing tells how wide the app's chips are, so it cannot stand right beside them |
| Messages that wait in the queue | yes | they stand between the strip and `composer.before`, where the chip would cover them. `Server.Resource` reads the session's inbox; while something is queued the chip has a row of its own |
| A command, also as `/name` | yes | `AddCommand` with `slash`; the app runs it without a message. It is offered only where there is a message box (`Composer.Active`), so not in a subagent's session |
| Ask the server part | yes, with the capability `server-rpc` | `ctx.rpc.register` there, `Server.RpcAsync` here. The app names the capability when it asks to enable the part |
| What is selected in a text | **no** | `selectable` lets the person copy; no event and no reading, for one text or for several |
| A quote for the message | yes | `Composer.AttachQuote({ text, label, source })` puts the app's own card into the message box; a click on the card opens the app's field for a comment. It takes no comment and gives no id, so `UpdateAttachment` cannot add one. `Composer.AttachNote({ title, text })` can carry both: with a comment the quote stands under it on such a card. `Composer.Quotable()` is false while the message box takes a shell command; then no item has the sign |
| A box with a text field beside an item | yes | `AddPopover` at the item's `key`, with `ui.field` over `CreateEditor`: the app's own field, with its input methods, paste and undo. The app gives it the keyboard. Of its own the field takes the first Escape and only gives up the keyboard, so it hands Escape over (`keys`) and one press closes the box. No event for a double click |

CPU of the whole app on one core, 12 s each, drawn by software in a virtual display: nothing moves 0.5 to 1.5%; `slide` 8%
(52 frames a second); own frames 29% at 57, 19% at 28, 11% at 19. So the app moves the text, and the part only starts and ends it.

The finished chip, nine items, one of them long, on a display without direct rendering, in percent of one core. The renderer is the
software one of the test display; idle, it takes 1 to 5% by itself.

| | The app | The renderer |
| --- | --- | --- |
| Closed | 0.3 to 0.8 | 0.2 to 4 |
| The first two rounds | 10 | 6 |
| From the third round on | 0.5 | 4 |

So from the third round on the chip costs no more than a closed panel. While a text moves (57 frames a second) app and renderer took 17%
together; with the drawing sent to the display by software Vulkan 2.5 to 8%.

The app takes no rate for `slide`. Own frames cost more each, so only a jerky text would be cheaper. Memory: 206 MB with it and without.

Tried live with a scripted provider, from an isolated profile: light and dark, 1280 and 420 points, a subagent that starts and ends, queued
messages, three windows on one session, another session and back, `--reduced-motion`, restarts, a real absence, a subagent's session, a shell command and an open question in the message box, paste and undo in
the comment. Not tried: a hidden
window (the display had no window manager; a test covers it), a screen reader, input methods, macOS and Windows.

## Limits

- Chips of the app or of other plugins that need more than half of the row are covered by this one. None of the app's own does:
  "2 subagents" has 116 points of 720.
- The original wishes were the chip right beside the app's and a quote of selected text. Both need the app:
  [#74031](https://github.com/anomalyco/opencode/issues/74031) (`render` for a composer pill) and
  [#72820](https://github.com/anomalyco/opencode/issues/72820) (quote a selection in a plugin's view).
- A question answered in another session leaves an open panel only when the next turn in its own session ends.
- An open panel or chip does not come back by itself after a restart of the app; the command shows it.
- No formatter touches `gui-experimental/`: another version of one would change the files, and with them ask everybody again.
