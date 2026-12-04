# Chat as a dashboard: design rules

Built and released in v0.2.148 (2026-11-10); later changes refine it. A Conductor chat stops being a scrolling transcript and becomes a
dashboard Claude keeps current. This file is the source of truth for every rule Joe has settled,
each with the reason he gave or the evidence behind it. Sub briefs point here instead of carrying
the rules themselves, because a sub sees nothing but its brief (`src-tauri/src/daemon/subchats/brief.rs`).

**Process rule:** a rule is appended here the moment Joe settles it, not at the next handoff. The
main chat that runs this design only spawns subs, answers their cards and owns this file; design
and mockup work happens inside subs.

**The Feed replaced the Answers, Waiting on you, Result, Notes and Drafts cards (2026-11-29).** One left-column zone, `feed`, now shows Claude's messages to Joe as colour-edged rows; its rules are in `docs/chat-dashboard-feed-spec.md` and the code map in `docs/architecture/chat-dashboard.md`. The sections below that describe those cards are kept as the record of why the rules are what they are; where they disagree with the Feed spec, the spec wins. The right column keeps Plan, Tests, Done, Attachments and Changes.

Started 2026-11-06 in chat "Dashboard instead of chat" (session 763c45be).

## Why

- Joe reads question cards and the final "done" verdict, never progress updates (memory
  `project_jarvis_end_vision_one_chat_router`, `feedback_message_hierarchy_taste`).
- A transcript gives every message equal weight; in his screenshot two "on_track" cards and the
  tool-count chips took as much space as the answer he wanted.
- Research (2026-11-06, digest `.for_bepy/research/chat-as-dashboard-2026-11-06.md`): no shipped
  agent product fully drops the thread; the open space is "state on top, log underneath".

## Layout

- **Left = what Joe must look at:** the Feed (answers, blockers, to-dos, drafts, previews and
  reports as rows), then Picks and Subchats. **Right = what stays put:** Plan, Tests, Done,
  Attachments and Changes. Reason: Joe wants the important things on one side and the rest on the
  other (2026-11-09).
- **The Feed and Plan always sit on top;** cards that come and go sit below them. Reason: those
  are always visible, the rest appear and disappear (2026-11-10).
- **Longer-lived cards sit higher**, so less moves around when something new appears (2026-11-09).
- **Empty zones do not draw, except Plan, which always does.** Reason: "considering that
  questions and plan is something that will always be active, i think we always show both, even
  when empty" (2026-11-10). Before the first plan the Plan card says "Nothing planned yet."; the
  Feed draws nothing until a message lands in it (the Answers card used to say "No answers yet").
- **Joe's own messages** sit in a strip under the chat title: the latest as a clamped reminder
  (click to expand), "N earlier" beside it to open the rest. Reason: "we know what we wrote, we
  mostly need a reminder" (2026-11-07).
- **Desktop first.** This document is the desktop design; the phone's own is `docs/design/phone-dashboard/README.md`.

## Answers

- **Only replies to Joe's questions.** A request ("we should support trello") gets no answer card;
  Plan and the Result carry it. Reason: "Answer to you should only answer to answers" (2026-11-09).
- **One spot, latest first.** The newest answer always shows. Reason: "i always wanna see the last
  answer" (2026-11-09).
- **Read by Got it, or by the chat judging his next message** (replaces "read only by an explicit
  check-off", 2026-11-10, see "Read state" below). This is a read mark, not a dismissal: read answers
  stay reachable. (On 2026-11-04 he rejected dismissing answers; the check-off replaced automatic
  shrinking only for the read state.)
- **Got it walks back:** it shows the next newest unread answer, then the next, until none are
  unread (2026-11-09).
- **All read:** once nothing is unread, show that, keep the latest answer visible, and let him pick
  any earlier question from a list (2026-11-09).
- **"N earlier, K unread"** says how many other answers exist, louder while any are unread
  ("especially other answers that havent been read yet", 2026-11-09).
- **Threads on demand:** the thread button on an answer turns it into a mini chat. A settled thread updates that answer and any decision lands in Decided. Reason: gives
  follow-ups a home without a transcript; the flow-back stops a thread's decision being invisible to
  the main chat (rated 8/10 lifts, 2026-11-08).
- **New question:** Joe can start a brand-new question thread at any time; its answer lands in
  Answers (2026-11-09).
- **No separate Ask panel** (replaces "quick side questions can also go to the existing Ask
  panel", 2026-11-06). Joe, 2026-11-10: "we dont need the 'Ask' section anymore if we have this".
  Side questions are a + question or a thread; the Ask panel, its strip and dial entries, its
  `ask_send`/`ask_delete_thread` calls and the sidecar's "hand off to the chat" line are gone. The
  read-only Ask sidecar stays as the engine behind every thread.

### Answers card (removed 2026-11-29)

The card's 17 board rounds (the unread deck, History, + question, Got it animations, thread
buttons) went with the card; the Feed's answer rows replace it (`docs/chat-dashboard-feed-spec.md`,
sections 2 to 4). What carried over: an answer is a row until Joe dismisses it (a mark kept by the
daemon, per chat), the chat judging his next message still marks answers read (`read_answers`), a
sub's finish card that carries a question is its answer, and the unread count on the chat's head
still comes from `answers-model.ts`. What did not: the History palette, the Got it walk, the thread
and + question buttons.

### Asking about a question card (switched off 2026-11-23, thread surface removed 2026-11-29)

Ask on a question card used to minimize the card and open a private read-only thread in the Answers
card. Joe found the private ask chat too complicated and switched it off (`privateAskEnabled()` in
`private-ask.ts`); the Answers card that hosted the threads is gone, so the button draws nothing and
`question-ask.ts` has no listener. It returns as a regular subchat (todo
pc-1831-bring-back-the-ask-chat-as-a-regular-subchat). The Ask sidecar and its daemon RPCs stay.

## Status, Plan, Done

- **No running Status zone.** Progress lives in Plan and a small status footer at the bottom of the
  Plan card; the status line above the message box goes. Reason: "anything for status should be in
  the plan" (2026-11-09); as progress, Status only repeated Plan's active step.
- **Result is a Feed row, not a card (2026-11-29).** The report that closes a turn, and the call,
  discovery, handoff, correction or artifact a turn ends on, are rows of the Feed (`kind` report or
  other, green edge for a report), so Joe still sees an update whenever the chat goes idle (2026-11-14:
  "sometimes you wanna tell me smth but you dont have the right spot to say it"). The rows clear by
  themselves: a report or other row goes behind the eye with the reason "You replied" once Joe writes
  after it, and "Replaced" when a newer one lands. The Plan card keeps the finished steps and no longer
  has a Result summary row; an earlier plan in the pager still shows the report it ended with. This
  replaced the 2026-11-14 green Result card on the left, its Got it button and the Plan card's summary
  row (`resultLines`, stored per chat in localStorage next to the Waiting removals).
- **Finished subs wait in the Done card under the Plan card until Joe dismisses them** (2026-11-14:
  "when a subchat is fully done and prolly not needed anymore, it shows me in result that chat";
  reshaped 2026-11-17: the one-row-per-sub tray was "too much, I cannot tell what was done"). A
  checked-off list, one row per TASK (the todo, else the sub's name): the title, a warning when a chat
  of it ended at 80% context or more, "N chats", when it was done, a Dismiss x. A click opens the
  todo id with an Open todo button and the chats with their finish time and context; a chat's click
  opens its finish card. The list scrolls inside a bounded height, Clear all sits in the header, and a
  dismiss leaves at once while the closes run in the background (a failed close puts the row back).
  Dismiss is the sub card's existing Close: the process stops, the chat stays in history and a message
  to it wakes it again. The daemon also closes done chats older than 12 hours, so rows may vanish.
  Rejected: a row per sub, showing the chat count as the headline, looking the todo's title up in the
  backlog (a done todo has left it).
  The separate From subs card is removed because the card carries it. Rejected: keeping both.
- **No per-state colour on a result** (Joe, 2026-11-17, closing todo pc-1671: "Drop it"). Anything
  that asks Joe is a red blocker row, a report is green. Rejected: colouring a result by message
  kind (a `call` or `correction` not green), neutral, border-only and verdict-only variants; they add
  loudness for no new signal.
- **Subchecks of a batch job** (release gates, todo progress) live inside Plan, not in their own
  card. Reason: "surely we should just show that in the plan section" (2026-11-10). Open: a second
  Plan column for subchecks vs a view that hides the rest of the plan.
- **A main chat's Plan card is only the merged feature lines** (2026-11-29, Joe: "i thought we removed all the other stuff in the plan section, it was just meant to be the new plan items components"). The run-plan block under them (run title, Running pill, progress bar, step chips) is gone; a run's lanes show only as each feature line's icon trail, so its chain order, done/total count and "Then" steps are not drawn.
- **Clicking a plan step shows what it does,** from write_plan's existing per-step `detail` line
  (2026-11-09).
- **Plans are not answers.** A `plan` message belongs in the Plan zone, never in Answers. The real
  app's "Plan for you" label in the same amber as "Your turn" reads like a to-do for Joe
  (`src/shared/chat/chat-message-card.ts`, `chat-message-cards.css`); Joe's call (2026-11-09): "do
  we even need this? we have the plan on the right".

## Plan card across a chat's life (2026-11-10, sub "plan-card-lifecycle", 5 board rounds)

Board: the `plan` region of shared mockup `dashboard-rework-nov10`. Joe "hates that the plan card
disappears when the plan is done": it dropped the moment he wrote after a finished job. Built in
`src/views/sessions/chat-dashboard/plan-card.ts` (rendering) and `dashboard-model.ts` `derivePlan` /
`recordPlan` (the jobs).

- **The card never vanishes. "Last job stays":** the card always shows the latest job. A brand-new
  chat says "Nothing planned yet." (with a running turn, "No plan yet."). A running plan shows its
  steps; once the job ends its report is a Feed row. When Joe writes again and no new plan comes (a quick
  follow-up), the job stays, dimmed, under "Last job" and the time, until a new plan replaces it.
  Picked over a "Plan timeline" that kept every earlier job listed in the card, which grows with each
  job. Joe watched both play in a simulated chat of 4 jobs before picking.
- **A plan is a job.** Every write_plan call of one job updates one entry. A call starts a new plan
  when a report came since the last one began or no step label carries over (`recordPlan`).
- **Earlier plans: a pager in the header with three fixed slots:** older, the middle, newer. On the
  current plan the middle is a history icon with how many earlier plans there are (no "N / N": "i
  can see theres 3 elements"); on an earlier one it is "2 / 3". The newer arrow keeps its space
  while hidden, so nothing in the header moves. The middle button swaps the card's body for the list
  of earlier plans; clicking it again (or Esc) goes back to whatever was open. The body slides like
  an Answers thread.
- **The list:** newest first, one compact row each (title, start time; hover shows the verdict), day
  headings once plans span days, a search box from 7 plans. No scrollbar: it scrolls with the wheel
  and a fade shows more rows below. No gaps between rows ("x min between" was cut), and no way-back
  bar in the list.
- **The way back to the current plan is the status line itself:** on an earlier plan the card's foot
  (the live status, same look, not blue) is a button with a quiet arrow. No "Current" button: one
  that appeared beside the pager moved the header around.
- **Step times show only when a step is clicked open:** "14:43 to 14:45" on its own line under the
  step (room for more details later), the length ("2 min", "running") on the step's own row. Times
  come from when write_plan first marked a step active and done.
- **A finished job's plan is closed by the daemon's gate, not the model's memory** (2026-11-11). Of
  1,584 transcripts that called write_plan, 574 ended the job with the last plan still holding
  pending or active steps (Opus 5.5: 348 of 1,150; Sonnet 5.5: 208 of 382), so the card showed a
  finished job as running. `report_turn_status(done)` and a sub's `finish_subchat` are refused once,
  naming the open steps, while the latest plan has any (`daemon/plan_close.rs`); the model marks them
  done or skipped and ends again, and a second end in the same turn always goes through. A step still
  open once the job has ended (a closed report, or a `done` status after the plan's latest call) is
  drawn as left open: a dashed circle, no spinner, "Not ticked off before the job ended" on hover.
- **The status line says what Claude is doing,** not which step it is on (the plan already shows
  that): the tool's icon, "Editing todo-chip.ts", the turn's time and Stop. It must look right with
  no plan at all. Clicking it opens the turn's calls counted by kind ("6 read · 2 edits · 1 command")
  and the few calls before the current one. Only in the dashboard; Messages view keeps the step on
  its line. Idle, the foot says "Idle since 14:47", or "Waiting on your answer · asked 14:44" while a
  question card is open.
- Ruled out: the card vanishing after a finished job (today's behaviour), the Plan timeline, the
  earlier plans as a popover list, the two newest as rows under the card ("the loudest and
  ugliest"), a time strip (coolest, but did not look right, worse with 20 plans), a pager with no
  list, a blue Current strip, hover times on steps, times on the step's row only, a step count in
  the header, a folded "Plan 5/5" line above the report, the status line naming the plan step, a
  recent-calls trail or counters always showing under it.

## Blockers, to-dos and Decided (the Waiting on you card became Feed rows 2026-11-29)

- **A blocker is a red Feed row** (tone `danger`; one waiting on something else, `waiting_on`, is a
  border-tone row), a `do_this` a warning-tone row (2026-11-09).
- **Only blockers that still stand (2026-11-13).** Joe found three old BLOCKED cards of an iOS build
  chat stuck there: "i hate how easy it is for outdated info to just stick... i cant even see when
  this is written, nor can i remove it". That chat was driven by messages relayed in from another
  chat, and only Joe's own typing cleared a blocker. Now an own blocker also goes once the chat
  sends a later report, answer or plan, or a later blocker that waits on the same thing (both on
  Joe, or the same `waiting_on` targets; a blocker on Joe and one on a gate both stand). A sub's
  blocker still stops standing when that sub sends a later card; since 2026-12-04 a sub's red one
  then stays listed, dimmed and labelled Resolved, until Joe dismisses it. Any other dropped row is
  not deleted: it folds behind the eye with its reason.
- **Every row says when it was written** (the clock today, the day and clock before that).
- **Joe can dismiss a row by hand** (he asked for it, 2026-11-13): an x on hover, Dismiss all on the
  header, undo, and the eye to see what was dismissed. The marks are kept by the daemon per chat
  (`feed_mark`); the old per-chat localStorage set is uploaded once and deleted.
- **Questions Claude asks** use the real question card; a question Joe missed is a line of the Plan
  card (see the architecture page), never a Feed row.
- **Decided** is this chat's list of settled choices (by Joe or Claude), so neither side reopens
  them. Not long-term memory: anything true beyond the chat goes to Auto Memory. Thread outcomes land
  here (2026-11-09).
- **No always-on Decided card;** Decided is a quick-view button. Reason: Joe expects it to fill
  fast, and this design's log held 67 decisions in 4 days (2026-11-10).

## Extra content and quick views (2026-11-10, sub "dashboard-content")

- **New cards, each drawn only when the chat has that content:** a Preview window (it also hosts
  comparison tables: "still part of that previews window"), Links (ticket, PR, CI, sources), and
  figures attached to the approval question.
- **Quick-view buttons: Bigger plan, Decided, Project memory,** in the Links and files section.
  Reason: Joe moved them there "for the time being" (2026-11-10), replacing the spot above the input
  field. No buttons for views the sidebar already has (Todos, Previews, Drafts). v1 only opens the
  existing data; Joe will make them richer later. Project memory = facts for every chat, Decided =
  this chat's choices.
- **Dashboard sections are user-choosable.** A Changes card exists but is off for Joe ("i know i
  wont be caring about them").
- **Live test progress is wanted:** tests report to the app as they run. Joe called it "very
  valuable". Built as the Test progress card (pc-1684, 2026-11-20), see the section below.
- Missing data today: no Links store, no chat-to-plan-doc link, no Memory viewer, no decisions log
  for plain (non-subchat) chats.
- Ruled out: a standing comparison card (folds into the Preview window), separate Gates or
  Todo-progress cards (inside Plan), keeping the Decided card or a "new decisions only" card.

## Test progress card (2026-11-20, pc-1684)

Decided as defaults, Joe being away: a loopback HTTP route (not an MCP tool), vitest and cargo test
first, and the card raises nothing (no Feed row, no strip, even for a failed run).

- **Route:** `POST /hooks/test-progress` (`daemon/hooks_server/test_progress.rs`), loopback only behind
  the Host/Origin guard, no `TRANSPORT_TABLE` row. Body: `session_id`, `runner`, `passed`, `failed`,
  `total`, `failing` (names), `state` (running, passed, failed, error). It accepts a session id only for
  a chat the registry knows and that has not ended; strings and lists are capped (12 failing names,
  160 chars a name, 4 runners a chat, 64 chats), and the daemon publishes `test_progress`
  `{ session_id, runs }`. The front end listens for the `test-progress` event.
- **Wrapper:** `node scripts/test-progress.mjs -- pnpm vitest run` (or `-- cargo test ...`). It passes the
  output through and keeps the command's exit code, parses vitest's per-file lines and cargo's
  `test x ... ok|FAILED|ignored` lines, and reports every 250 ms at most plus a 5 s heartbeat. The chat
  comes from `--session`, `CC_SESSION_ID`, or the session field of `CC_BROKER_TOKEN` (the token is never
  sent). A daemon that is down never changes the run.
- **Card:** Tests, in the right column under Plan, drawn only once a run reported, switchable in
  Settings. One row per runner: name, state chip, an animated bar (passed over total, failed behind it),
  `N passed`, `N failed`, `of N`, then each failing test by name. Ticks patch in place and the bar fills
  by a transform transition, so nothing replays an enter animation. vitest announces no total, so its
  bar sweeps until the run ends. A run silent for 30 s reads Stopped. A finished run is dismissed with a
  hover x and stays gone until that runner reports again.

## Previews per chat (2026-11-12, sub "per-chat-previews")

- **A chat's Preview card shows only the previews that chat pushed, all of them.** Joe, 2026-11-11:
  "maybe that chat didnt even have a preview that it showed... maybe it showed 3. i should be able
  to easily and at a glance see what previews were done in a specific chat". Before, every chat
  showed the newest preview of its whole family, so a sub or a chat that made none showed another
  chat's page.
- **Layout: newest big, the rest as a strip of small thumbnails** under it (Joe picked it over a
  2-per-row grid and list rows). A click on any tile opens it in the preview panel.
- **The family's other previews sit behind a fold,** "N more by other chats", grouped and named by
  the chat that pushed them (a sub by its name, the parent as "Main chat"). Joe: "we should somehow
  indicate that there are other previews already made". A chat that made none but whose family
  made some draws the card with "This chat made no previews." and the fold; no previews anywhere
  draws no card.
- Owner = the chat that pushed the live version (`PreviewMeta.session_id`), so a slug another chat
  re-pushes moves to that chat, and the shared mockup belongs to the main chat.
- Ruled out: listing the subs' previews grouped in the main chat's own list (the fold covers it).

## Drafts (2026-11-11, sub "dash-drafts"; the card became Feed rows 2026-11-29)

A draft Claude wrote for Joe to send elsewhere (a Slack reply, an email, a ticket comment) is a
`kind: "draft"` Feed row, one per draft (a revise updates the row in place; a draft with wordings for
several people gets one row per wording). `shared/chat/dashboard/drafts-model.ts` (`draftRows`) reads
the chat's draft rows plus the store through `list_message_drafts`, re-read on
`message-drafts-changed`, and the row reuses the transcript's `renderDraftCardHtml`. Copy marks the
draft copied; the row's Open in Drafts button opens the Drafts panel, which stays the one editor
(Joe's pick: no second editor inside the dashboard). A dropped, archived or deleted draft leaves the
Feed. The separate Drafts card, its "N copied" fold, its Settings switch (`SECTION_DEFAULTS.drafts`)
and the `from` label are gone. Ruled out: editing inside the dashboard, dropping copied drafts off
the dashboard.

## Subchats card (2026-11-10, sub "subchats-card", 3 rounds)

Board: preview slug `subs-card`; rules sheet: `subs-card-rules`.

- **Avatars only, right column under Plan.** Each avatar carries the state ring (red asks, yellow
  works, green done). It lists working, queued and asking subs; an asking sub's question also stays
  a line of the Plan card. Reason: a strip under the title sat above Answers and Plan and broke "those two
  always sit on top"; text rows were more than Joe wanted.
- **Finished subs are not on this card** (2026-11-14): they are in the Done card under the Plan card
  until Joe dismisses them. The card lists the subs that are not finished: asking, working, queued,
  paused, at their limit, stopped. The earlier rule (finished subs stay 1 hour, then fold under
  "+N earlier", a display rule only, pc-1664) now applies only to the header's sub list, which still
  uses `isFolded`. The card does not draw when it has nothing to show. Joe wants this whole section
  redesigned (see "Subchats card redesign, live subs" below).
- **Model battery on each avatar:** fill = model, colour = effort. low `#ece6cf` (off white), medium
  `#b3a67c` (grey with a yellow hint), high grey (the default, 99% of use), xhigh `#f2994a`, max
  `#eb5757`. **Every battery in the app** takes this palette. Reason: compacts the information; the
  colour sits on the battery, not near the ring, so a max-effort working sub never reads as asking.
- **Click an avatar: details open below** with name, run time, the status bar's own context chip,
  state or verdict, brief, one image with "+N" (opens all its images), the latest preview tile
  (`ph-monitor-play`, the app's mockup icon) and a message box. No corner buttons. Joe on the message
  box: "a input field would be super helpful here".
- **A sub's images = every image in its transcript,** shown live while it works, only in the expanded
  details. Needs a daemon scan of the sub's transcript (reuse history_scan).
- **Right-click menu:** Open (full window), Open in new window, Latest preview, Pause, Pin/Unpin
  sidemenu, Stop this turn, Change model or effort, Close (closes the sub through the app, as the row's Close session does).
- **Pin to sidemenu replaces Move to sidebar:** it only adds a sidebar shortcut, and the sub stays a
  sub of its main chat. Reason: "if it was spawned as a subchat, its forever a subchat".
- Ruled out: text rows, the card on the left or inside Plan or as a strip under the title, images per
  row or a family-wide Images button, keeping finished subs 2 hours or the newest 3, effort colour on
  a dot or the initials, high as orange, an Open-on-the-right chat panel, Message / Images / Rename /
  Copy brief in the menu, Move to sidebar turning a sub into an ordinary chat, model/effort words and
  message/turn counts in the details.

## Subchats card redesign, live subs (2026-11-14, built 2a4c52a1)

Board: preview slug `subs-redesign` (scratch source `.for_bepy/mockups/subs-redesign.html`). Joe: "i
definitely think its important that i get to see whos working... and whos stuck...", "it could even be
myb handy to see a dashboard of a subchat without necessarily going into the subchat", "i think it
should be moved to the left side". Scope is live subs only (working, queued, asking, paused, limited,
stopped); the Result card and the finished-subs tray belong to the sibling chat.

Settled (Joe's picks on the question card):

- **Left column, under the Feed** (the Feed stays on top, then Picks). This reverses "Ruled out: the card on the left" of the 2026-11-10 section.
- **Stuck subs are tinted rows, working subs stay an avatar strip.** Asking, queued, paused, limited and
  stopped each get a row: avatar, name, ONE line saying why (the question, "next for the writer slot",
  "back at 14:20", "stopped without finishing, 9m ago"), step n/m and context %. Working subs stay small
  avatars under a "Working, no problem" label with a working ring; a row's tint is red for asking, grey
  for the rest. Header counts: "3 working, 1 asking, 2 stuck or waiting". This reverses the 2026-11-10
  "text rows were more than Joe wanted": the reason changed, he now wants to see who is stuck and why.
  Joe added: finished subs should look like rows too (that is the sibling's tray, so it must reuse
  these rows).
- **A click opens the sub's mini dashboard as a popover Joe can move around, and several can be open at
  once** (his own idea, over inline). Contents as on the board: plan steps with the current one marked,
  last action, context bar, what it waits on, a message box, Open full chat. It replaces right-click +
  Open for peeking; the right-click menu stays.
- **Scale:** 1 to 3 subs the card stays small; past 5 stuck rows it shows 5 plus "+N more"; working
  avatars wrap; with no live subs the card does not draw.

Built as decided, with these build-time calls (Claude's, not Joe's): a peek opens right of the card, level with the click, each further one steps 26px down and right; it is draggable by its top line, closed only by its x, positions in memory only; no cap on open peeks; the avatar hover card stays. The peek shows the CURRENT plan step with a bar, the last action or the stuck reason, context, brief, images, preview and the message box, but NOT the full step list: that needs a daemon read of the sub's transcript plan (open).

Were not asked (now settled as above): where a popover first lands and whether it
survives a re-derive and a chat switch (Claude's lean: draggable, closes with x or Esc, positions kept
in memory only, no persistence); a cap on open popovers; whether the avatar hover card stays on the
working avatars (lean: yes, unchanged).

## Seeing what subs are doing (2026-11-12, sub "forever-board", phase C and D1 of docs/forever-chat-plan.md)

Board: preview slug `forever-chat-board` (Today and Proposed per gap, drawn with the app's real
render functions; scratch source `.for_bepy/mockups/mockup-forever-board.ts` in that sub's
worktree). Problem: in one week 24% of what Joe typed in main chats was status-seeking or
confusion ("where are we at", "it says youre idle...", "what chat is this even?").
Joe did not stamp the board as a whole ("im not sure, we might have to think a bit more on this
one"), so only the picks below are settled; the rest is listed under Open.

Settled:

- **C1. A sub that is not making progress draws a dim ring plus a small corner glyph:** clock =
  queued, pause = paused, hourglass = usage limit, moon = stopped without finishing (turn ended,
  not finished). Working, asking and finished keep today's rings. The glyph sits on the corner
  opposite the battery, so it never reads as effort or as asking. Picked over a dim ring alone.
- **C1. A real hover card replaces the avatar's native `title`:** the sidebar row card's chrome
  (`buildHoverCardHtml`) with the state in words, the step it is on, time running, context, and its
  last action ("Editing footer.css, 18s ago"). A queued sub's card says what it waits for and its
  place in line; a usage-limited one when it resets.
- **C1. The Plan card's foot counts the subs** instead of "Idle since" while any sub is not finished:
  "2 working · 2 asking · 2 queued · 3 stopped", then "This chat idle since 03:17" on a muted second
  line. It stays the Plan card's own foot, so the no-Status-zone rule holds. Ruled out: a second line
  with the newest sub action (it is a running status).
- **C1. The main chat's sidebar ring glows while any sub works.** Joe: "but fix the green one...
  currently sometimes it goes green and never stops being green... thats rly annoying". The stuck
  green ring is a bug to fix in the same build.
- **C1. A main chat's sidebar row is green only when every sub is finished** (2026-11-12, Joe, a
  follow-up to the stuck green ring): "for the chats in the sidemenu... they should only glow green
  IF ALLLL of the subchats are done... only then...". So the done ring shows only when the main
  chat's own turn is done AND every sub has finished. A sub that is working, queued, paused, at its
  usage limit or stopped without finishing keeps the row off green: working draws the settled
  glow, asking draws the attention pulse, the others draw no ring. Built (sidebar-ring.ts
  `mainChatRingSpec`): the green is also only for an unread finish (`st-done`), so it clears when
  Joe reads the chat; the old rule kept it for as long as every sub was finished, which is
  forever, and that was the stuck green ring. Claude's reading, not Joe's words: whether a read
  chat with every sub finished should keep a green ring is open; today it has none.
- **C4. A queued sub's place in line shows in its hover card only** (no number on the avatar). Its
  menu gains **Start now** (starts it at once in its own worktree, without waiting) and **Drop**
  (danger; it never started, so only its brief goes); the card Joe answered named both. He kept
  "Trim a queued sub's menu": the items a queued sub cannot use (Pause, Stop this turn, Change model,
  Change effort, Close) leave its top level. Whether they go entirely or into a nested submenu is
  open; Joe: "myb instead of leaving them out, they can be in a submenu inside of this submenu? idk".
- **C5. Every card names who asks.** The main chat's own question card gets a chip reading **Main
  chat** (its words: "what chat is this even? the main one?"); a sub's chip shows the sub's avatar
  (initials, ring, battery) like the Answers author line, also when it is the only asker. Cards the
  daemon raises about a sub (stopped, stuck, close) name that sub. Picked over "This chat". (The
  quote is from todo pc-1682's evidence, section A5.)
- **D1. A new chat in a project that has a main chat goes to that main chat:** one line where the
  Use subchats switch sits ("Goes to CV redesign, cv-site's main chat") and a **Plain chat
  instead** switch. Picked over opening the main chat at once. The Main chats group lists one row
  per project; closing the main chat clears the project's pointer.
- **No family totals under the result.** Joe: "i never actually used this... infact, i kinda
  dislike it... i guess myb in like 2 weeks we can reconsider if theres a place for this... but for
  now id actually say to get rid of this". This covers the old Result card; whether the existing
  `all_finished` card in Messages view stays is not decided.

Build list (settled parts only):

1. `main-chat.ts` / `sub-list.ts` / `subs-model.ts`: per-sub states queued, paused, usage limit,
   stopped without finishing (needs an "idle, not finished" signal on `Instance`: last turn ended,
   `subchat_finished` false), each with its ring and glyph; the avatar's `title` replaced by a hover
   card built on `buildHoverCardHtml` plus a last-action line (needs the sub's latest tool call and
   its time on `Instance` or a cheap read).
2. `plan-card.ts` `idleLine`: the counts foot whenever the chat has an unfinished sub.
3. `sidebar-ring.ts` `mainChatRingSpec`: working glow while any sub works; find and fix the green
   ring that never clears.
4. Queued sub: place in line and reason on `Instance` (the writer queue's position exists in
   `writers.rs`; `after` targets in `held.rs`); hover card lines; `buildSubCardItems` gets Start now
   and Drop (new daemon RPCs, desktop and phone, never a paired machine) and drops or nests the items a queued sub cannot use.
5. Question, permission and secret cards: a "Main chat" chip on the main chat's own card, the sub's
   avatar chip on a sub's card whatever the asker count (`fromChipHtml` call sites in
   `question-ui-render.ts`, `permission-card.ts`, `secret-card.ts`), and the sub's name on
   `cards::raise_card` cards.
6. D1: a main-chat pointer in the project's config (`#[serde(default)]`), set when a main chat
   starts and cleared on close; the new-chat draft shows the "Goes to" line and the Plain chat
   switch; Main chats lists one row per project.

Built (2026-11-12, sub "project-main-chat"): build item 6, D1. How it works is in
docs/architecture/subchats.md ("A project knows its main chat"). The row layout is unchanged; the
"project name only, dots under it" idea stays open below.

Open (Joe's words; the main chat decides how to take them up):

- **C2, a finished job's result.** "it could be handy to think of a good card like that, but we
  sohuld rly thoroughly think thru what should be shown here as info, also, we sohuld have a way to
  dismiss it". And: "myb evena  way to close it off if i know we wont be talking to it anymore (idk
  if theres a benefit to taht, myb the fact that then less chats are going to be doing the close
  skill all at once?)". Note: a dismiss here is Joe's own ask for job results; the no-dismiss rule
  above is about answers.
- **C3, "where we are".** "im not sure i understand the differences... we could have a 'expand view'
  button in the subchats card header, and myb it shows a popup or smth of just alllll of the chats,
  and its statuses, like that first option you showed". So the leaning is an expand button in the
  Subchats card header opening the code-built list (one line per sub, grouped by state, plus the
  family's uncommitted, unmerged and unpushed), not a fourth quick-view button; not stamped yet.
- **D1, the Main chats row.** "i think we dont need to put a title on a main chat anymore, just the
  project name. what do you think? and then the dots under the project name?" Claude's view: yes,
  with one main chat per project the project name is the row's identity; line two holds the asking
  dots and the working count, the same counts as the Plan foot.
- **The queued sub's unusable menu items** as a nested submenu instead of left out ("idk").
- **Profile photos on question cards:** "showing profile photos in the question cards too to show
  what chat is doing the question cards". Extends C5: the asker's avatar picture (a character
  portrait where the chat has one) rather than initials.
- **Is the architecture ready for a forever chat?** "at that point, we should start auto closing
  some of the old chats? right? and also, we should probably start auto compressing the main chat,
  right? ... i feel like theres a lot here that we didnt really think thru yet". Auto-compacting the
  main chat is phase B (S1 spike, B1 compaction manager) of docs/forever-chat-plan.md. Auto-closing
  old subs runs against two earlier calls (closing finished subs on a timer is ruled out here, and
  the plan keeps finished subs), so it needs Joe's decision with the trade-off shown: a finished sub
  is idle and frozen (`main-chat.ts`); what grows with age is name collisions and list length
  (forever-chat-plan A4) and the never-pruned `cards.jsonl`, `decisions.md`, `finish.json` and
  `digest.md` (todo pc-1682, section C item 7). The plan measures about 330MB of RAM per chat
  (section 1.8); whether a finished, frozen sub still holds its process was not checked here.
- **The `all_finished` card in Messages view:** the family totals left the old Result card (above);
  whether this card stays is not decided.

## Build (started 2026-11-10, overnight, unattended)

A dated build log: the Answers card, Waiting on you and Result it names are the zones the Feed replaced on 2026-11-29.

Joe's calls on 2026-11-10, before he went to sleep:

- **Ship behind a Settings switch: chat view Dashboard / Messages.** "it could be handy if we could
  toggle it on/off in settings, but if thats too difficult, i am fine with us replacing transcript
  everywhere". Default is Dashboard, so it's what he sees when he wakes up. Once it's approved and
  stable, the old flow is removed, or kept in a form that doesn't weigh the app down, as a view the
  user can swap to.
- **Scope: everything in this file,** including the question rewrite rule and the new question-card
  icon. "All of it".
- **One writer at a time, no worktrees.** "I'm fine with us going slower and, that way, maybe using
  fewer tokens or whatever, and maybe even being more careful." It needs to be usable by 13:00 on
  2026-11-11.
- **Deferred to Joe (2026-11-11), not in this build:** a Questions section (he leans toward no;
  maybe an answered-questions count per sub in the Subchats card) and how Plan shows a batch job's
  subchecks. Until then, subchecks are ordinary Plan steps.
- **No question cards overnight.** Every build sub decides for itself and writes each judgement call
  in its final result, so Joe can fix it in the morning. "dont bother asking me anything else, just
  keep doing it all to the best of your ability and then tmorrow ill fix anything thats not good".
- **Release when every check is green,** with no stop to show him first: unit tests, typecheck, the
  view harness, code-check, the full wdio sweep, then /release.

Lanes, run in this order, each a sub of the "Chat as dashboard" main chat:

1. `dash-shell`: the Settings switch, the dashboard container and two-column layout, Joe's message
   strip, Plan (with Result taking its spot and the Plan N/N flip-back), Waiting on you, empty zones
   not drawn, and the data model the cards read from the chat's events.
2. `dash-answers`: the Answers card in full (History, threads, + question, Got it, animations), with
   read state stored per the persistence rule.
3. `dash-subchats`: the Subchats card, the daemon sub-image scan, Pin to sidemenu, and effort
   battery colours app-wide.
4. `dash-extras`: Links and files with the three quick-view buttons, and the Preview window card.
5. `dash-behaviour`: the main chat rewrites Joe's questions and hands them to a sub, and the
   question-card icon.
5b. `main-retro`: todo pc-1677. A main chat writes a retro file when it closes, stamped by the
   daemon with the version, so a later Conductor session can review how main chats felt. Joe asked
   for it 2026-11-10 and wants it in before the release.
6. `dash-tests`: audits view, vitest and wdio specs that the dashboard makes stale, rewrites or adds
   them, and runs the whole floor.
7. A gate sub runs code-check, the wdio sweep and /release.

**2026-11-10 change:** lane 2 finished at 06:38 and lane 3 never started. The cause (chat
"Queued subs never start", 3c72edf2, read from the daemon logs): a lane's `cargo test` boots a test
daemon on the shared data dir, and its startup sweep deleted the held queue (`held.json`). The 5
queued rows left behind are dead and still fill the sub cap. Joe's call: lanes 3 to 6 run now, one at
a time, as plain visible chats named "dash lane N: ...", each started by the main chat when the
previous one posts its result to it. /release waits until the fix chat posts "fix committed".

**Lane 6 (tests), 2026-11-10.** The view harness pins Messages, so the existing view specs and the
vitest files keep driving the transcript on purpose; the dashboard has its own specs
(`chat-dashboard*.view.spec.ts`, `tests/chat-dashboard-*.test.mjs`) and one free wdio flow,
`e2e/specs/chat-dashboard.e2e.js` (the fake claude answers a message containing `DASH_ANSWER` with an
`answer` card: strip, Answers card, Got it, History). Left open, each needs a call from Joe:

- **+ question in a chat with no answer yet.** Settled 2026-11-10: the Answers card now always
  draws, so + is there from the start (see Layout).
- **Zones read only the loaded history page.** An old plan or blocker past the first page is missing
  from the dashboard, because the hidden transcript only loads older pages on scroll. Option: have
  the dashboard ask the paginator for older pages until it finds a plan, or keep a daemon-side
  snapshot.
- **A sub whose hold is gone.** The sub list now has a Queued group, but a never-started sub that
  lost its hold after a restart reads as "working" (the `waiting_for` mark is in memory only,
  `held.rs`). Showing it as lost needs a daemon field on `Instance`.

When this was written the app ran at most 5 subs at once and a queued sub counted (since 2026-11-10 the cap is 10 started subs and a queued or never-started sub holds no slot). So lanes 5b, 6 and 7 are spawned by
the main chat as slots free up, each `after` the one before it. Once the release is out, the main
chat writes its own retro by hand in pc-1677's format to
`%APPDATA%\claude-conductor\main-chat-retros\`, then closes (Joe: "I'd like you to even close when
you're done").

## Gone

- **Tool-count chips** (Read x4, Grep x8): unnecessary; the bottom activity bar is enough for now
  (2026-11-07).
- **Progress messages** in the log ("on_track: running tests"): Joe never reads them.

## Taste

- Tinted cards, small uppercase kind label, medium verdict, little at rest, more one click away.
- No loud badges or pills. A choice is a dropdown, a yes/no a switch, never chip rows.
- Motion slow and readable (Joe judges at 0.5x or slower).

## Artifacts

- Research digest: `.for_bepy/research/chat-as-dashboard-2026-11-06.md`
- Simulation board (autoplays a scripted Trello chat, Play/Pause, speed): `.for_bepy/mockups/mockup-chat-sim.ts`,
  preview slug `mockup-chat-sim`. Earlier rounds: `mockup-chat-dashboard.ts`, `mockup-chat-zones.ts`.
- Answers card board and spec (card removed 2026-11-29): preview slugs `mockup-answers` and `answers-spec`. Extra content
  board: `dashboard-extra-content`. Full card-by-card record of every pick: the main chat's
  subchats decisions log (D48-D110).
- Mockups use the app's real components (renderMessage cards, renderQuestionUI, composerFieldHtml,
  the removed Answers card's thread classes) bundled with the /mockup skill's `bundle-board.mjs` and checked with
  `verify-board.cjs` on the panel route.
