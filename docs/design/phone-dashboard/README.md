# Phone dashboard: decided design (round 2 on 2026-11-21, refreshed for the Feed on 2026-12-04)

Joe picked the shape over three rounds of mockups in the chat "Mobile view improvements" and
approved it again on 2026-12-04, redrawn with the cards a main chat has today. The board source
lives here so a later chat can re-open it instead of redrawing. Todos: pc-1816 to pc-1821 (build,
in order), pc-1822 (desktop mini chat, later), pc-1823 (phone chat prefetch, separate).

## What the phone gets

The phone draws the main-chat dashboard (`dashboardLayout` in
`src/views/sessions/chat-dashboard/chat-view-pref.ts`), laid out
as **three swipe columns, `scroll-snap-type: x mandatory`**, each a full-width page:

1. **Chat** (left): the real Messages view with the composer.
2. **Needs you** (middle, the page the chat opens on): the Feed, then Autopilot picks. These are
   the desktop's left column zones (`feed`, `picks`).
3. **Progress** (right): the merged Plan card (one line per feature, Doing and Done, its missed
   question lines included), then Test progress while a run reports. These are the desktop's right
   column zones on a main chat (`plan`, `tests`).

A tab strip (44px tall tabs, an underline following the scroll) names all three. Joe on the
Chat column: "we would rarely ever even use the chat view". Attachments is not drawn: a main chat
no longer has the card.

What moved since the round 2 approval:

| Round 2 | Now | Page |
|---|---|---|
| Answers, Result, Waiting | One Feed | Needs you |
| (did not exist) | Autopilot picks | Needs you |
| Subchats, Plan, Done | The merged Plan card | Progress |
| (did not exist) | Test progress | Progress |
| Attachments | Not drawn on a main chat | none |

Rejected by Joe: one scrolling column (overwhelming), collapsible stack (B was better).

## Tab counts (2026-12-04)

**Needs you counts only what waits on Joe:** Feed rows that are a blocker or a do-this, open
questions, and picks still to review. Answers and reports are not counted. Progress counts the
working subs. A count of 0 is hidden.

Rejected: counting everything on the page.

## A question from Claude (2026-12-04)

- It opens **full screen** over whatever page is showing, with the app's own question card, as the
  phone does today.
- Closed without an answer (Back, or the dash in the corner) it is **the small collapsed bar at
  the bottom of every page**. On the Chat page the bar sits above the message box, as today. So
  the card's host cannot live inside the Chat page's composer only.
- No question line is added to Needs you. The Plan card on Progress keeps its own missed-question
  lines, unchanged from desktop.
- The chat head stack must not float over the open full-screen card.

Rejected: a line on top of Needs you, a bar on the Chat page only.

## Header: variant H3 (ring and tab counts)

One 57px row, 44px targets. Name plus the top-right menu only. No Messages/Dashboard switch,
and no account, usage or model chip in the header. The status ring sits on the chat head
(real ring markup), and the counts sit on the Needs you and Progress tabs. The menu holds model
and effort, account and usage, pin and history, and the rare actions.

Joe rejected: the switch ("a little bit busy"), any account/usage chip. He liked "2 waiting,
1 working" as a text line under the name, but H3 won. Variants H1 (text line) and H2 (dot chips)
are in the round 2 board in git history if he wants them back.

## Latest-message card (the strip right under the header)

Redone because Joe objected to: a "from you" label, the time, and a "previous messages" button
with a count. Rules: no sender label, no time at rest, tap the text to expand to the time and
the full message (animated height), history is an icon only with no count, and the card fits on
one or two lines.

- **V4 (default):** two-line clamp, 74px, history icon (30px) in the top-right corner.
- **V1:** one line, 52px, history icon (34px) trailing.
- Joe could not choose between V1 and V4, so both ship and a Settings switch flips them.
- V2 (two-line clamp with trailing icon) and V3 (pill) were shown and not picked.

## Head stack: treatment B

The chat head stack collapses to the active head only. Tapping the head fans the other heads
over the page with a staggered fade; cards keep full width (348px of 390 in the board). The
header's name starts at 68px, right of the head's gutter. Treatment A (stack open, page padded
60px) was rejected.

## Files in this folder

- `mockup-phone-dashboard.ts` / `.src.html` / `-shim.ts`: the round 3 board, the approved design.
  Its imports are `../../../src/...` because the folder sits three levels below the repo root;
  bundle it with
  `node docs/design/phone-dashboard/mockup-phone-dashboard-bundle.mjs <src.html> <out.html> --project .`
  from the repo root, and re-check it whenever a `src/` file it imports moves (a deleted
  stylesheet fails the bundle). It runs the real `deriveDashboard` with `mainChat: true` over a
  fixture `ChatRenderer` transcript and draws the real zone frames, FeedCard, FeaturesCard,
  PicksCard and TestProgressCard with the real CSS. Read it for the real class names, the
  three-page scroll-snap markup, the tab indicator, the header, the card variants and the head
  stack.
- The built page takes `?solo=card|bar|chat`: one phone filling a 390px window with the app's own
  question card (`renderQuestionUI`), open, closed on Needs you, and closed on the Chat page.
- `mockup-phone-dashboard-bundle.mjs`: wraps the mockup skill's `bundle-board.mjs`, stubbing
  shiki, CodeMirror/lezer and the changelog PNGs and slimming raw CSS (the preview panel caps a
  page at 2MB; the round 3 bundle is about 2.0MB).
- `mockup-phone-dashboard-trim.mjs` and the `-phosphor*` files: the trimmed Phosphor font.
- `shots/`: `r3-*` is the approved round 3 design. `r2-*` is round 2: still the reference for the
  header (`r2-4-h3-chat.png`), the card variants (`r2-5a-cards-rest.png`) and the head stack
  (`r2-6-treatments.png`); its page contents are out of date. `pd-1-load.png` is round 1.

These are design reference, not shipped code. Do not import them from `src/`.

## Constraints the board surfaced

- The zone CSS uses width media queries (the dashboard grid at 720px, the header at 768px). On
  the phone those rules already apply; the board forces them on for a 390px stage inside a wide
  panel.
- The real chat head stack (`.chat-heads`, 44px heads at left 8px) overlays the left 52px of the
  content, and only the header, status bar and project header are padded 68px. Treatment B is
  how the page coexists with it.
- The phone's daemon reads for these cards have rows in `TRANSPORT_TABLE`
  (`daemon/remote_transport_table.rs`). The ask-thread methods and `answers_mark` have none.
- Built in pc-1816 to pc-1821. What shipped is described in
  `docs/architecture/chat-dashboard.md`; `dashboardLayout` replaced `dashboardEnabled()`.
- The board drove its swipe only through tab clicks and scroll events. The built pages were
  swiped on a Galaxy Z Flip4 on 2026-12-04 with adb-injected swipes, which found that the
  transcript swallowed them (fixed in `phone-pages.css`).
