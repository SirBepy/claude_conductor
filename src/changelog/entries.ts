// The in-app "What's new" content, one entry per release, newest first.
//
// To add a release: append an entry at the TOP of ENTRIES whose `version`
// equals the version being shipped (the same string the app reports, no "v"),
// drop its pictures in ./img/<version>/ and import them below. A release with
// no entry is simply not announced on the empty screen: the panel auto-opens
// only when the entry's version equals the version the app just updated to
// (views/sessions/whats-new/whats-new-state.ts). How to pick the items and
// capture the pictures: docs/architecture/release-shape.md (What's new section).
//
// Keep it visual: a title of a few words, ONE short caption in plain words,
// and a real screenshot. No release-note prose, no internals.

import sleepCountdown from "./img/0.2.170/sleep-countdown.png";
import questionTop from "./img/0.2.170/question-top.png";
import chatsByProject from "./img/0.2.170/chats-by-project.png";
import previewAnswer from "./img/0.2.170/preview-answer.png";
import browserProfiles from "./img/0.2.170/browser-profiles.png";
import feedRecap from "./img/0.2.169/feed-recap.png";
import replySlide from "./img/0.2.169/reply-slide.png";
import phoneSheetBar from "./img/0.2.169/phone-sheet-bar.png";
import modelEffort from "./img/0.2.169/model-effort.png";
import plainChat from "./img/0.2.169/plain-chat.png";
import subsByThemselves from "./img/0.2.169/subs-by-themselves.png";
import planWaits from "./img/0.2.169/plan-waits.png";
import phoneQuestion from "./img/0.2.169/phone-question.png";
import putAwayAsks from "./img/0.2.169/put-away-asks.png";
import phonePages from "./img/0.2.168/phone-pages.png";
import feedResolved from "./img/0.2.168/feed-resolved.png";
import turnIntoMain from "./img/0.2.168/turn-into-main.png";
import chatByName from "./img/0.2.168/chat-by-name.png";
import phoneRetry from "./img/0.2.168/phone-retry.png";
import planOpensDone from "./img/0.2.168/plan-opens-done.png";
import draftLearn from "./img/0.2.168/draft-learn.png";
import offloadSwitch from "./img/0.2.168/offload-switch.png";
import planCard from "./img/0.2.167/plan-card.png";
import messageBox from "./img/0.2.167/message-box.png";
import planLineMenu from "./img/0.2.167/plan-line-menu.png";
import copyImage from "./img/0.2.167/copy-image.png";
import feedRail from "./img/0.2.166/feed-rail.png";
import projectGroup from "./img/0.2.166/project-group.png";
import questionPreview from "./img/0.2.166/question-preview.png";
import feedRows from "./img/0.2.165/feed-rows.png";
import feedContext from "./img/0.2.165/feed-context.png";
import feedReply from "./img/0.2.165/feed-reply.png";
import planFold from "./img/0.2.163/plan-fold.png";
import doneMore from "./img/0.2.163/done-more.png";
import ownTabs from "./img/0.2.162/own-and-adopted-tabs.png";
import blockedOnJoe from "./img/0.2.162/blocked-on-joe.png";
import planOneLine from "./img/0.2.162/plan-one-line.png";
import missedQuestion from "./img/0.2.162/missed-question.png";
import cardsFullscreen from "./img/0.2.162/cards-fullscreen.png";
import accountsModels from "./img/0.2.161/accounts-models.png";
import providerUsage from "./img/0.2.161/provider-usage.png";
import whoDoesWhat from "./img/0.2.161/who-does-what.png";
import doneLongTitle from "./img/0.2.161/done-long-title.png";
import phoneFirstOpen from "./img/0.2.160/phone-first-open.png";
import planAlways from "./img/0.2.160/plan-always.png";
import doneOpen from "./img/0.2.160/done-open.png";
import planFeatures from "./img/0.2.159/plan-features.png";
import doneCard159 from "./img/0.2.159/done-card.png";
import noProjectMain from "./img/0.2.159/no-project-main.png";
import putAwayClosed from "./img/0.2.159/put-away-closed.png";
import dictation from "./img/0.2.159/dictation.png";
import modelsProviders from "./img/0.2.159/models-providers.png";
import paymentGroup from "./img/0.2.159/payment-group.png";
import usagePercentOnly from "./img/0.2.159/usage-percent-only.png";
import privateAskOff from "./img/0.2.159/private-ask-off.png";
import runPlan from "./img/0.2.158/run-plan.png";
import continuePlan from "./img/0.2.158/continue-plan.png";
import turnIntoProject from "./img/0.2.158/turn-into-project.png";
import subTabs from "./img/0.2.158/sub-tabs.png";
import attachmentsCard from "./img/0.2.158/attachments-card.png";
import idleHidden from "./img/0.2.158/idle-hidden.png";
import waitingOnYou from "./img/0.2.158/waiting-on-you.png";
import notesCard from "./img/0.2.158/notes-card.png";
import chipsWhole from "./img/0.2.158/chips-whole.png";
import lightboxGallery from "./img/0.2.157/lightbox-gallery.png";
import questionKeepsPlace from "./img/0.2.157/question-keeps-place.png";
import queuedSubs from "./img/0.2.157/queued-subs.png";
import headBadge from "./img/0.2.157/head-badge.png";
import secretCard from "./img/0.2.157/secret-card.png";
import doneCard from "./img/0.2.157/done-card.png";
import attachmentsTabs from "./img/0.2.157/attachments-tabs.png";
import accountPicker from "./img/0.2.154/account-picker.png";
import missedItems from "./img/0.2.154/missed-items.png";
import orderedQuestion from "./img/0.2.153/ordered-question.png";
import resultCard from "./img/0.2.152/result-card.png";

export interface ChangelogItem {
  /** Phosphor icon class, e.g. "ph-users". */
  icon: string;
  title: string;
  caption: string;
  /** Bundled picture URL (a vite asset import) of the real UI. */
  image: string;
  /** Alt text for the picture. */
  alt: string;
}

export interface ChangelogEntry {
  /** App version without the leading "v", e.g. "0.2.154". */
  version: string;
  /** ISO date of the release. */
  date: string;
  items: ChangelogItem[];
}

export const ENTRIES: ChangelogEntry[] = [
  {
    version: "0.2.170",
    date: "2026-12-08",
    items: [
      {
        icon: "ph-moon-stars",
        title: "Sleep when done",
        caption: "The pill counts down and opens a card to add 30 minutes, pick a time or call it off.",
        image: sleepCountdown,
        alt: "The header pill counting down to sleep, with its card to postpone or cancel",
      },
      {
        icon: "ph-list-numbers",
        title: "Find your way in questions",
        caption: "The card names its type, 3/12 opens the list, and tabs show when several chats ask.",
        image: questionTop,
        alt: "A question card with three chat tabs, question 3 of 12 and the list of questions open",
      },
      {
        icon: "ph-folders",
        title: "Open chats by project",
        caption: "Click the chat count on the shutdown pill, or the new header button on the phone.",
        image: chatsByProject,
        alt: "A list of open chats under their two projects, opened from the shutdown pill",
      },
      {
        icon: "ph-image",
        title: "Answer from the preview",
        caption: "Tick your pick and type your answer while the preview fills the screen.",
        image: previewAnswer,
        alt: "A full screen preview with a ticked thumbnail and the answer box under it",
      },
      {
        icon: "ph-browsers",
        title: "A browser per project",
        caption: "Name your browser profiles, pick the default, and choose another one in a project's settings.",
        image: browserProfiles,
        alt: "Claude's browser settings with two named browser profiles and a default browser choice",
      },
    ],
  },
  {
    version: "0.2.169",
    date: "2026-12-07",
    items: [
      {
        icon: "ph-list-checks",
        title: "Recap & dismiss",
        caption: "Clearing the Feed first shows what still needs you and sums up what you already handled.",
        image: feedRecap,
        alt: "The Recap window with two messages still to read above three already dealt with",
      },
      {
        icon: "ph-chat-teardrop-text",
        title: "Read, then answer",
        caption: "A chat's reply can be the first slide of its question card, with the questions right after.",
        image: replySlide,
        alt: "A question card on its first slide, showing the chat's reply and a Next button",
      },
      {
        icon: "ph-device-mobile",
        title: "New phone menus",
        caption: "Chat actions pull up from the bottom, places sit in a bottom bar, and the Backlog is hidden.",
        image: phoneSheetBar,
        alt: "Two phone screens: the chat's bottom sheet, and the open chat heads above a bottom bar",
      },
      {
        icon: "ph-sliders-horizontal",
        title: "Pick model and effort",
        caption: "One row of equal buttons for each, from a chip in the status line or a popup on the phone.",
        image: modelEffort,
        alt: "The model and effort chip with its popover of two rows of buttons",
      },
      {
        icon: "ph-chats",
        title: "Chats read like chats",
        caption: "Replies are small plain bubbles, and Chat defaults offers a Detailed or a Normal view.",
        image: plainChat,
        alt: "A chat of small message bubbles ending in one card asking you to send a test order",
      },
      {
        icon: "ph-tree-structure",
        title: "Subchats start themselves",
        caption: "A main chat hands off every job, a subchat can start another if you say so, restarts keep them.",
        image: subsByThemselves,
        alt: "A main chat where one message with three jobs became three lines on the Plan card",
      },
      {
        icon: "ph-hourglass",
        title: "See what waits on what",
        caption: "Queued jobs fold under the running ones, and pointing at one lights what it waits for.",
        image: planWaits,
        alt: "The Plan card with its Queued section open and the line another one waits for lit up",
      },
      {
        icon: "ph-paper-plane-tilt",
        title: "Steadier on the phone",
        caption: "Waiting questions open at once, even after a restart, and nothing is sent or answered twice.",
        image: phoneQuestion,
        alt: "A phone showing a waiting question with its picture and two choices",
      },
      {
        icon: "ph-archive",
        title: "Put away asks first",
        caption: "No main chat leaves by a stray close, and Turn into main chat now takes effect at once.",
        image: putAwayAsks,
        alt: "A dialog asking whether to put away the project's main chat",
      },
    ],
  },
  {
    version: "0.2.168",
    date: "2026-12-04",
    items: [
      {
        icon: "ph-device-mobile",
        title: "Swipe the main chat on your phone",
        caption: "Three pages, Chat, Needs you and Progress, with your latest message on top.",
        image: phonePages,
        alt: "Three phone screens of one main chat: the transcript, the Feed that needs you and the Plan card",
      },
      {
        icon: "ph-chats-teardrop",
        title: "Resolved messages stay put",
        caption: "A subchat's red message stays in the Feed, dimmed and marked Resolved, until you dismiss it.",
        image: feedResolved,
        alt: "The Feed with one red subchat message standing above two dimmed rows marked Resolved",
      },
      {
        icon: "ph-tree-structure",
        title: "Turn a chat into a main chat",
        caption: "When a project has no main chat, any of its chats can become one, fresh or in place.",
        image: turnIntoMain,
        alt: "The Turn into main chat dialog with its Start fresh with a hand-off switch on",
      },
      {
        icon: "ph-identification-card",
        title: "Chats go by their name",
        caption: "Type icons replace the portraits, and hovering a card's name shows that chat.",
        image: chatByName,
        alt: "A question card headed by the asking chat's name, with that chat's card open under it",
      },
      {
        icon: "ph-arrow-clockwise",
        title: "Phone sends hold up",
        caption: "Messages stay in order, failed ones offer Retry, and voice notes retry by themselves.",
        image: phoneRetry,
        alt: "Two messages on the phone marked Failed to send, each with its own Retry button",
      },
      {
        icon: "ph-check-circle",
        title: "Plan card opens on Done",
        caption: "Finished work shows when Doing is empty, and a chat with no steps opens as a plain chat.",
        image: planOpensDone,
        alt: "The Plan card with Done selected, a dimmed empty Doing and three finished lines",
      },
      {
        icon: "ph-brain",
        title: "Paste, then Learn & archive",
        caption: "Rich pastes stay readable, and one press learns from your edit and puts the draft away.",
        image: draftLearn,
        alt: "A draft with pasted bold text, bullets and a link, above it the Learn & archive button",
      },
      {
        icon: "ph-desktop-tower",
        title: "Send test work to another machine",
        caption: "Switch it on in Chat defaults and a paired computer can take research and tests.",
        image: offloadSwitch,
        alt: "Chat defaults with the Offload research and test subs switch, off",
      },
    ],
  },
  {
    version: "0.2.167",
    date: "2026-12-03",
    items: [
      {
        icon: "ph-kanban",
        title: "Plan and Done in one card",
        caption: "Switch between Doing and Done, and click a line to see that chat's steps under it.",
        image: planCard,
        alt: "The Plan card with a Doing and Done switch, one line open and a chat's steps and message box below",
      },
      {
        icon: "ph-chat-text",
        title: "One message box everywhere",
        caption: "Attachments sit inside the box, extras live behind the plus, and Send just sends.",
        image: messageBox,
        alt: "The message box holding two pictures and a text file, with its plus menu open above the Send button",
      },
      {
        icon: "ph-pause-circle",
        title: "Pause a Plan line",
        caption: "Right-click a line to pause or resume it, or to open its latest preview.",
        image: planLineMenu,
        alt: "A Plan line's right-click menu with Latest preview and Pause",
      },
      {
        icon: "ph-copy",
        title: "Copy any picture",
        caption: "Right-click a picture to copy or open it.",
        image: copyImage,
        alt: "A picture in a chat with a right-click menu offering Copy image and Open image",
      },
    ],
  },
  {
    version: "0.2.166",
    date: "2026-12-01",
    items: [
      {
        icon: "ph-sidebar-simple",
        title: "Details open beside the Feed",
        caption: "A row's underlined link opens its detail as a card left of the Feed, and each row has a curved coloured edge.",
        image: feedRail,
        alt: "The Feed with a detail card open on its left, beside the row whose link was pressed",
      },
      {
        icon: "ph-stack",
        title: "Repos grouped into one project",
        caption: "Ctrl+N lists a repo group as one row with its repos, and picking it opens the group's main chat.",
        image: projectGroup,
        alt: "The project picker with a Zirtue group row tagged GROUP above its three repos",
      },
      {
        icon: "ph-monitor-play",
        title: "Open a question's preview",
        caption: "A question card shows a Preview button for its chat's page, and a Chat defaults switch can open it by itself.",
        image: questionPreview,
        alt: "A question card with a Preview button in its header",
      },
    ],
  },
  {
    version: "0.2.165",
    date: "2026-11-29",
    items: [
      {
        icon: "ph-chats-circle",
        title: "One Feed for Claude's messages",
        caption: "Answers, to-dos and reports now sit in one list of colour-edged rows. Dismiss one with x and bring it back with Ctrl+Z.",
        image: feedRows,
        alt: "The Feed card with three rows: a green report, an orange to-do and a purple answer",
      },
      {
        icon: "ph-arrow-bend-up-left",
        title: "Reply to a row",
        caption: "Press Reply or R on a row and it is quoted above the message box, so Claude knows what you answer.",
        image: feedReply,
        alt: "A Feed row quoted in a strip above the message box with a reply typed in",
      },
      {
        icon: "ph-clock-counter-clockwise",
        title: "See what led to a row",
        caption: "Open a row and its Context fold shows the message that started it and what Claude said before.",
        image: feedContext,
        alt: "An opened Feed row with its Context fold showing what Claude and Joe said before",
      },
    ],
  },
  {
    version: "0.2.163",
    date: "2026-11-28",
    items: [
      {
        icon: "ph-kanban",
        title: "Busy Plan lines stay short",
        caption: "A Plan line with more than five chats folds the finished ones into a green +N, so it never overflows.",
        image: planFold,
        alt: "The Plan card with a Bridge line showing a green +3 and four chat icons",
      },
      {
        icon: "ph-check-circle",
        title: "Done shows the latest three",
        caption: "A Done line with many chats shows the three that finished last, with +N for the rest.",
        image: doneMore,
        alt: "The Done card with a Bridge line showing +4 and three chat icons",
      },
    ],
  },
  {
    version: "0.2.162",
    date: "2026-11-26",
    items: [
      {
        icon: "ph-browsers",
        title: "Claude keeps its tabs",
        caption: "Claude keeps its own browser tabs between steps and can take one of your open tabs, which it only lets go of.",
        image: ownTabs,
        alt: "A chat where Claude says it took the open Orders tab and will only let go of it, never close it",
      },
      {
        icon: "ph-hand-palm",
        title: "Claude says when it needs you",
        caption: "When a page waits for a sign-in, a CAPTCHA or a code, Claude stops and tells you instead of retrying.",
        image: blockedOnJoe,
        alt: "A chat where Claude says it is blocked on a verification code and waits for you",
      },
      {
        icon: "ph-kanban",
        title: "One Plan line per job",
        caption: "The chats of one job, like Bridge sub 1 to 4, are one line in the Plan card instead of one line each.",
        image: planOneLine,
        alt: "The Plan card with one Bridge line holding four chats and a separate Footer line",
      },
      {
        icon: "ph-question",
        title: "A missed question is in Plan",
        caption: "The dashboard has no question card now. A question you missed is a line in the Plan card that reopens it.",
        image: missedQuestion,
        alt: "The Plan card with a line asking Delete the wedding_dj folder now",
      },
      {
        icon: "ph-arrows-out",
        title: "What's new cards open big",
        caption: "Click a card to see its picture fullscreen and step through the other cards of the release.",
        image: cardsFullscreen,
        alt: "A What's new picture open fullscreen with its title, caption and a 3 of 5 counter",
      },
    ],
  },
  {
    version: "0.2.161",
    date: "2026-11-25",
    items: [
      {
        icon: "ph-user-circle",
        title: "One Accounts and models page",
        caption: "Accounts and Who does what share one page, with a section per company and a billing label on every account.",
        image: accountsModels,
        alt: "Settings, Accounts and models: the Accounts tab with a section per company and a billing label on each account",
      },
      {
        icon: "ph-gauge",
        title: "What is left on provider accounts",
        caption: "A DeepSeek row shows its balance and a Kimi row its plan usage once switched on, plus the tokens Conductor ran.",
        image: providerUsage,
        alt: "Kimi Code and DeepSeek account rows with a 5h usage figure, a dollar balance and tokens used this week",
      },
      {
        icon: "ph-sliders-horizontal",
        title: "Who does what shows each limit",
        caption: "Each job row shows its model level, what happens at the limit and whether the main chat may adjust it.",
        image: whoDoesWhat,
        alt: "Who does what role cards with model level bars, Waits at limit and Main chat can adjust chips",
      },
      {
        icon: "ph-check-circle",
        title: "Long titles stay in the Done card",
        caption: "A long chat title is cut with an ellipsis, so the icon and the age stay inside the card.",
        image: doneLongTitle,
        alt: "The Done card with one long title cut short and every row's icon and age inside the card",
      },
    ],
  },
  {
    version: "0.2.160",
    date: "2026-11-24",
    items: [
      {
        icon: "ph-device-mobile",
        title: "Smaller first open on the phone",
        caption: "After a PC update the phone downloads about a third of the bytes of the app's files on its first open.",
        image: phoneFirstOpen,
        alt: "The phone's chat page with a chat open: header, a message and the message box",
      },
      {
        icon: "ph-kanban",
        title: "The Plan card is always there",
        caption: "A main chat always shows its Plan card, only feature lines in it, and says so when no chats are in progress.",
        image: planAlways,
        alt: "The Plan card of a main chat with no feature lines, saying No chats in progress",
      },
      {
        icon: "ph-check-circle",
        title: "Done stays open",
        caption: "The Done card is always unfolded and its rows are slimmer. A line with one chat opens with its steps showing.",
        image: doneOpen,
        alt: "The Done card open with three finished features, each with a green icon and how long ago it finished",
      },
    ],
  },
  {
    version: "0.2.159",
    date: "2026-11-24",
    items: [
      {
        icon: "ph-kanban",
        title: "One Plan card per project",
        caption: "A main chat's Plan card replaces Subchats and Attachments: a line per feature, a chat icon each, todo and ticket ids.",
        image: planFeatures,
        alt: "The Plan card with feature lines, a row of coloured chat icons on each and a time or Queued at the right edge",
      },
      {
        icon: "ph-check-circle",
        title: "Done has its own card",
        caption: "The newest three finished features sit in the Done card, in the Plan card's own rows. The rest are a click away.",
        image: doneCard159,
        alt: "The Done card unfolded with three finished features, each with its chat icons and how long ago it finished",
      },
      {
        icon: "ph-chats-circle",
        title: "No project chats stand alone",
        caption: "A chat in No project stays plain until you switch on Make this a main chat, and then it is a main chat of its own.",
        image: noProjectMain,
        alt: "A new chat's message box with the Make this a main chat switch on and the line A main chat of its own",
      },
      {
        icon: "ph-archive",
        title: "Put away means gone from the lists",
        caption: "A put-away chat and its paused subs show in no chat list, on the PC or the phone. Open main chat reopens it.",
        image: putAwayClosed,
        alt: "Two open chats in the heads column, with no Hidden head for the put-away chat",
      },
      {
        icon: "ph-microphone",
        title: "Dictation keeps up",
        caption: "Your words land in the box when you stop talking, and a cleaned-up version swaps in behind them within seconds.",
        image: dictation,
        alt: "A message box holding dictated words, with the microphone beside the send button",
      },
      {
        icon: "ph-plugs-connected",
        title: "Models and providers",
        caption: "Every account, Claude, Kimi Code, DeepSeek or your own, is listed, and each kind of job picks which one runs it.",
        image: modelsProviders,
        alt: "The Models and providers page with four accounts, each with a badge, and the Who does what tabs below",
      },
      {
        icon: "ph-wallet",
        title: "A payment group per project",
        caption: "A project picks its payment group and can change the account, model or effort for single roles.",
        image: paymentGroup,
        alt: "A project's Payment group block with the group select, two role overrides and a Change a role button",
      },
      {
        icon: "ph-gauge",
        title: "Only numbers that are right",
        caption: "The token tracker widgets, chat drain chips and Usage card are gone. The claude.ai usage percent stays.",
        image: usagePercentOnly,
        alt: "The home dashboard with two account cards showing their 5 hour and 7 day usage rings",
      },
      {
        icon: "ph-prohibit",
        title: "The private ask chat is off",
        caption: "The Answers card no longer has Reply, plus or New question buttons, and a question card has no Ask.",
        image: privateAskOff,
        alt: "The Answers card with an answer and a Read more link, and no Reply or New question buttons",
      },
    ],
  },
  {
    version: "0.2.158",
    date: "2026-11-22",
    items: [
      {
        icon: "ph-list-checks",
        title: "Run plans start themselves",
        caption: "The main chat holds a run plan, its steps start on their own, and the Plan card shows the lanes and what comes after.",
        image: runPlan,
        alt: "The Plan card with the chat's own steps on top and a run under them: lane chips, a Running tag and a Then row",
      },
      {
        icon: "ph-play-circle",
        title: "Put away, then pick up",
        caption: "A project's main chat is put away instead of closed, and reopening it asks whether to continue the plan.",
        image: continuePlan,
        alt: "A small Continue the plan card above the message box with Yes, resume them and No buttons",
      },
      {
        icon: "ph-folder-plus",
        title: "Turn a chat into a project",
        caption: "A chat in no project can become a project: pick a folder and see what moves with it and what stays.",
        image: turnIntoProject,
        alt: "The Turn into a project dialog with a chosen folder and the lists of what moves and what stays behind",
      },
      {
        icon: "ph-browsers",
        title: "Look inside a sub",
        caption: "An opened sub has a Plan tab and an Attachments tab with that sub's previews, images, files and links.",
        image: subTabs,
        alt: "An opened sub card on its Attachments tab with three image rows and a message box",
      },
      {
        icon: "ph-paperclip",
        title: "Attachments in a fixed size",
        caption: "Previews, Images, Files and Links keep one size on every tab, and files show only their names.",
        image: attachmentsCard,
        alt: "The Attachments card on its Files tab with four file names and the Previews, Images, Files and Links tabs",
      },
      {
        icon: "ph-eye-slash",
        title: "Idle chats tuck themselves away",
        caption: "After 10 minutes of nothing, a chat whose result you saw moves into Hidden. A chat with a question or a wait stays.",
        image: idleHidden,
        alt: "The chat heads column with the Hidden eye head showing a 2 for two chats that hid by themselves",
      },
      {
        icon: "ph-bell",
        title: "Waiting on you stays current",
        caption: "A question you answered, skipped or that can no longer be answered leaves the list.",
        image: waitingOnYou,
        alt: "The Waiting on you card holding one open question, with no answered or skipped ones",
      },
      {
        icon: "ph-note",
        title: "Notes keep to the point",
        caption: "The Notes card shows only Claude's calls and corrections.",
        image: notesCard,
        alt: "The Notes card with a correction and a call",
      },
      {
        icon: "ph-arrows-in-line-vertical",
        title: "Suggestions stay whole",
        caption: "Quick-reply chips are no longer cut off above the message box, and the dashboard fades into it.",
        image: chipsWhole,
        alt: "Three quick-reply chips sitting whole above the message box",
      },
    ],
  },
  {
    version: "0.2.157",
    date: "2026-11-20",
    items: [
      {
        icon: "ph-images",
        title: "Flip through images",
        caption: "Left and Right, the arrows or a swipe step through a group of images, with a counter.",
        image: lightboxGallery,
        alt: "An image open in the viewer with previous and next arrows and a 2 / 4 counter",
      },
      {
        icon: "ph-arrow-line-down",
        title: "Questions keep your place",
        caption: "Picking an answer no longer throws the card back to the top.",
        image: questionKeepsPlace,
        alt: "A scrolled question card with two options ticked part way down the list",
      },
      {
        icon: "ph-clock",
        title: "See what is queued",
        caption: "The Subchats card counts waiting chats, and the count lists them in the order they will start.",
        image: queuedSubs,
        alt: "The Subchats card with a 3 queued count and a popup listing each waiting chat",
      },
      {
        icon: "ph-number-circle-one",
        title: "One clear number per chat",
        caption: "A chat head shows a single number for what waits on you, the same open or not, and hidden chats show none.",
        image: headBadge,
        alt: "Side column of heads, a folder head and a chat head each with a red 1, and a third chat head with none",
      },
      {
        icon: "ph-lock-key",
        title: "Secret requests wait in line",
        caption: "A secret request joins the other questions in a picker, so it no longer hides them.",
        image: secretCard,
        alt: "A Secret requested card with a masked value field and a picker tab for another chat's question",
      },
      {
        icon: "ph-check-circle",
        title: "Tidier Done list",
        caption: "Finished tasks are plain rows that say how long ago they finished, like 20 min ago.",
        image: doneCard,
        alt: "The Done card with three rows ending in 20 min ago, 3 hr ago and 1 d ago",
      },
      {
        icon: "ph-paperclip",
        title: "Attachments in one card",
        caption: "Links, Files, Previews and Images each get a tab, and an image opens in the gallery.",
        image: attachmentsTabs,
        alt: "The Attachments card with Links, Files, Previews and Images tabs and two image rows",
      },
    ],
  },
  {
    version: "0.2.154",
    date: "2026-11-16",
    items: [
      {
        icon: "ph-users",
        title: "A cleaner account picker",
        caption: "Accounts sit in tidy rows, hover one for its numbers, and a limited account gets a red tag.",
        image: accountPicker,
        alt: "The Change account picker with Subscriptions and API credit sections and a red limit tag on one account",
      },
      {
        icon: "ph-clock-countdown",
        title: "Close the missed items panel",
        caption: "A Close button hides it until the next launch, and your missed items stay put.",
        image: missedItems,
        alt: "The missed scheduled items panel with its new Close button",
      },
    ],
  },
  {
    version: "0.2.153",
    date: "2026-11-15",
    items: [
      {
        icon: "ph-list-numbers",
        title: "Answer a question in order",
        caption: "Tap the options in the order you want and Claude gets them numbered.",
        image: orderedQuestion,
        alt: "A question card with options numbered 1, 2 and 3 in the order they were tapped",
      },
    ],
  },
  {
    version: "0.2.152",
    date: "2026-11-14",
    items: [
      {
        icon: "ph-check-circle",
        title: "The result stays in view",
        caption: "A chat's final result is a green card on the left with a Got it button.",
        image: resultCard,
        alt: "The chat dashboard with a green Result card and a Got it button",
      },
    ],
  },
];
