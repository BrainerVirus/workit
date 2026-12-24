# The catch-up panel in OpenCode Desktop: one line, and quotes

Status: accepted 2026-12-24. The panel itself is in [catch-up.md](catch-up.md#the-panel-in-opencode-desktop): its data, its colors,
when it comes and goes. Here is what it got after the first day of use: it can be **made one line**, and an item can be **quoted**.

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
| The keyboard is on it | **no event** | `Composer.FocusChanged` tells only about the message box. Found: the app scrolls a scroll box to what gets the keyboard. So the row stands one point too low in such a box, and the scroll is the sign |
| A value over restarts | yes | `Store.Value`, named under `[[stores]]`; asks for no capability |
| A chip in the row of the app's own chips ("2 subagents") | in part | `AddComposerPill`: the app places it right of its own pill, or at the left when alone, and draws it: one label, cut with "…" at 280 points, an icon, a click or a menu. No own drawing in it, so no rolling text; no event for the pointer or the keyboard |
| An own chip floated into that row | in part | from `composer.before`, with height 0 and `pin: { bottom: 10 }`. Nothing tells how wide the app's pills are, so it cannot be set right beside them |
| What is selected in a text | **no** | `selectable` lets the person copy; no event and no reading, for one text or for several |
| A quote for the message | yes | `Composer.AttachQuote({ text, label, source })` puts the app's own card into the message box, and the keyboard after it. A click on the card opens the app's field for a comment. The part cannot open that field, nor put it beside the item. `Composer.Quotable()` says whether a quote is possible |

CPU of the whole app on one core, 12 s each, drawn by software in a virtual display: nothing moves 0.5 to 1.5%; `slide` 8%
(52 frames a second); own frames 29% at 57, 19% at 28, 11% at 19. So the app moves the text, and the part only starts and ends it.
