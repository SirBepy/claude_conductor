//! Split out of `tool_schemas.rs` (todo 801): chat spawn/handoff and the
//! Todos/Drafts/Preview panel tool schemas. Content is byte-identical to
//! before.

use crate::daemon::subchats::QUESTION_MAX;
use serde_json::{json, Value};

// Sibling-session spawn. Unconditional despite the name similarity with
// `spawn_worker`: no fleet. `cwd` must be the caller's own project or another
// project already in Settings.projects - never an arbitrary path.
pub const TOOL_SPAWN_CHAT: &str = "spawn_chat";
// Hand this chat's work to a fresh context window and stand down. Same spawn
// as above plus the successor link the sidebar follows, so the user stays put.
pub const TOOL_RESPAWN: &str = "respawn";
// "Your Todos" panel (todo 692). Unconditional: any session can hand the user
// an action item. ONE tool with an `action` enum rather than four, and a
// deliberately short description - this schema is injected into every turn of
// every session, so see `project_mcp_tool_def_per_turn_cost`.
pub const TOOL_WRITE_USER_TODO: &str = "write_user_todo";
// Draft messages the user sends elsewhere (todo 666). Unconditional: any
// session can be asked to write one, and the panel is project-scoped.
pub const TOOL_WRITE_DRAFT: &str = "write_draft";
// Rendered-HTML push (todo 291's `<cc-preview:..>` sentinel replaced by a real
// tool, Joe 2026-08-27). A sentinel the model has to open AND close correctly
// is the failure mode the status/title markers already hit; a tool call cannot
// be half-emitted. Unconditional, same as send_message.
pub const TOOL_SHOW_PREVIEW: &str = "show_preview";
// The /create-pr review card. A tool because the model stopped emitting the
// long base64 `<cc-pr-*>` marker lines as text (they came back as a thinking
// block). Answered in the MCP server itself: the card renders off this call's
// own `tool_use` event, so there is nothing for the daemon to do.
pub const TOOL_PR_PREVIEW: &str = "pr_preview";
// Turn-footer step checklist. A tool we serve ourselves is always in the list,
// unlike `TodoWrite`, which the harness withholds often enough that the
// checklist rendered in 4 of 188 transcripts (2026-09-04). Unconditional, and
// `TodoWrite` still feeds the same checklist wherever it does exist.
pub const TOOL_WRITE_PLAN: &str = "write_plan";
// Write access to the Schedule panel's `scheduled-items.json`, previously
// UI-only (`daemon::methods::schedule`'s mutators are desktop-RPC). `list` is
// deliberately NOT an action: pending items ride the `UserPromptSubmit`
// injection (`methods::schedule_mcp::render_for_injection`), which costs
// nothing when there are none and hands over real ids for free.
pub const TOOL_SCHEDULE: &str = "schedule";
// The project picker lists only projects the app has registered, never a disk
// scan, so a folder Claude made from a shell stayed invisible until a chat
// happened to run in it. Unconditional: any session can start a new project.
pub const TOOL_CREATE_PROJECT: &str = "create_project";
// The project's own MCP servers (the Settings list `daemon::project_mcp` writes into
// every turn's config), so a chat can set one up when asked. One tool with an
// `action` enum for the per-turn schema cost reason `write_user_todo` documents.
// An `add` always waits on a human-approved card (`hooks_server::project_mcp`).
pub const TOOL_PROJECT_MCP: &str = "project_mcp";
// Who the user means by a name, from the people in their Obsidian vault, per
// client (`methods::people`). One tool with an `action` enum, not two, for the
// same per-turn schema cost reason as `write_user_todo`.
pub const TOOL_PERSON: &str = "person";
// Custom cards on the project dashboard (Shortcut stories, Clockify hours, a
// `gh run list`). One tool with an `action` enum and a short description for
// the same per-turn schema cost reason as `write_user_todo`. NOT pretrusted:
// a card is a stored command or URL, so each write goes through the
// permission prompt.
pub const TOOL_DASHBOARD_CARD: &str = "dashboard_card";
// Whether the user is on a call right now, read from the OS (camera, mic, call
// audio) by the daemon's `MeetingMonitor`. Takes no arguments and writes
// nothing, so it is pretrusted like the other read-only tools.
pub const TOOL_IN_MEETING: &str = "in_meeting";

pub fn workflow_schemas() -> Vec<Value> {
    vec![
        json!({
            "name": TOOL_SPAWN_CHAT,
            "description": "Start a SEPARATE chat alongside this one and send it `prompt` as its first message; returns {ok, session_id}. Both chats then run independently - this one keeps going. Use it to hand off a self-contained piece of work the user will want to read and steer on its own, rather than burying it in this transcript. The prompt lands as a real, visible user message, so it must carry everything the new chat needs; it cannot see this conversation. Inherits this chat's account and auto-accept; its model and effort default to the target project's default (then Settings' default) unless you pass them, never this chat's own; it gets its own character, since it is a separate chat. `cwd` can be this session's own project or a DIFFERENT project the user already has open/known to the app - never an arbitrary path. Call it as many times as the work needs, one call per chat. To REPLACE this chat instead of running beside it, use `respawn`. In a chat with Use subchats on, a spawn makes a hidden sub instead and the brief fields below are required (name, task, goal, done_when, writes, plus files when writes is true); `prompt` then becomes optional extra context. Set `feature` on every sub of a job that has more than one sub, so the Plan card shows the job as one line. The sub runs in `cwd`, which may be another known project: its writer queue, worktree, checks and gate are that project's, while its questions and results still show in this chat. A push gate in such a chat is the exception: pass gate=true and `prompt`, plus the `feature` of the job it pushes when it pushes one. In such a chat every job is a sub, and the chat starts it by itself: Joe never has to say subchat or spawn, and \"spawn a chat\" from Joe means a sub. A plain visible chat is only for a DIFFERENT project: pass plain=true, `prompt` and that project's folder as `cwd`; plain=true in this chat's own project is refused (hand the job to a sub). A sub may call this too, only when Joe tells it to and in the turn his message opened: it starts a sibling sub under its main chat (brief fields as usual; no plain, gate, machine or continue_from), the app attaches Joe's message to the brief word for word, and one message of his allows at most 3. Check the siblings list first and pass the message to a running sub (siblings action pass) rather than starting a second one for the same job.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "cwd": {"type": "string", "description": "Absolute working directory: this session's own cwd, or another project already known to the app."},
                    "prompt": {"type": "string", "description": "The new chat's first message. Carry the full handoff context here - it is what the user reads."},
                    "model": {"type": "string", "description": "Optional model id/alias. Omit to use the project's default. A sub: sonnet, or opus only for a read-only sub (writes false: a plan, design, audit or review), never haiku; omitted is sonnet."},
                    "effort": {"type": "string", "description": "Optional reasoning effort. Omit to use the project's default. A sub: omitted is medium (Opus: high), and medium is right for a sub that edits files too; pass high only for an unknown-cause bug, concurrency or lifecycle, security or data-loss code, or a gate."},
                    "name": {"type": "string", "description": "Optional short label for the new chat."},
                    "machine": {"type": "string", "description": "Label or id (from list_peers) of a paired machine to start this chat on instead of here - use it when the user asks to run something on another one of their machines. If it fails because that machine is offline or unreachable, do not retry blindly or spawn here instead: ask the user to wake that machine and open Conductor on it, then try again. Omit to spawn locally, the default. In a chat with Use subchats on this starts a hidden sub on that machine (brief fields as usual, `cwd` is still this machine's project): the machine finds the same project by its git origin, a sub that edits files works in its own worktree there and its commits come back here when it finishes, and its questions and results show in this chat. A gate and `after` cannot run on another machine. If the call is refused because no project there matches, ask Joe which folder it is and pass it as machine_cwd."},
                    "task": {"type": "string", "description": "Use subchats only: the job as one short line. It is the sub's title on Joe's cards, and only its first line is shown, cut at about 80 characters. For a question handed to a sub, the question itself (at most 200 characters) is the task. Put detail in goal and done_when."},
                    "goal": {"type": "string", "description": "Use subchats only: what the job is for."},
                    "done_when": {"type": "string", "description": "Use subchats only: what makes it finished."},
                    "writes": {"type": "boolean", "description": "Use subchats only: true if the sub edits files, false if it is read-only (a read-only sub has Edit and Write refused). A writing sub works in its own git worktree; only a gate sub, or a writer in a folder that cannot have a tree, takes the one writer slot, and a second one is queued and starts when the first finishes (the result says so)."},
                    "files": {"type": "array", "items": {"type": "string"}, "description": "Use subchats only: where it will mostly work (a guide, not a fence: a sub may edit any other file its job needs). Required when writes is true."},
                    "decisions": {"type": "string", "description": "Use subchats only: settled decisions the sub must not revisit."},
                    "report_back": {"type": "boolean", "description": "Use subchats only: wake this chat with a facts-only line when the sub finishes. Only when your next step depends on its result."},
                    "worktree": {"type": "boolean", "description": "Use subchats only: ignored. Every writing sub gets its own git worktree and branch whatever this says, so writers run side by side; the app merges its commits into the branch the main checkout has checked out when the sub finishes, and a conflict goes to the sub or to you as plumbing, never to Joe. A read-only sub and a gate never get one."},
                    "after": {"oneOf": [{"type": "string"}, {"type": "array", "items": {"type": "string"}}], "description": "Use subchats only: name of one of this chat's subs, finished or running, that must finish first, or a list of names to wait for all of them (a gate that must start only after every sub it checks has merged). This one is registered now, shows as queued, and the app starts it when that sub (or every one of them) finishes, without waking you. If that sub ends blocked, Joe gets a card to start this one anyway or drop it. A name that matches none or several is refused with the subs listed."},
                    "review": {"type": "boolean", "description": "Use subchats only: false for a purely visual job a reviewer cannot judge. Default true."},
                    "gate": {"type": "boolean", "description": "Use subchats only: true to run a push gate (code-check, e2e, push) as a hidden gate sub. Needs `prompt` (the gate's whole first message, quoting Joe's push request word for word) and no task, goal, done_when or writes. `feature` is kept: pass the pushed job's, so the push shows on that job's Plan line; left out with `after`, the gate takes the feature all the subs it waits for share. It is the one sub that may push, and only when the prompt says Joe asked. Sonnet at high effort unless you pass model and effort. One gate per project at a time; `cwd` is the repo it pushes."},
                    "continue_from": {"type": "string", "description": "Use subchats only, with writes true: the name of an earlier sub of this chat (idle or finished) whose work this one carries on. Use it for a redo or a new fix list on a sub that is too big to take another round (subchat send refuses one past 60% of its context). The old sub's unfinished edits are committed as a WIP commit, the new sub's worktree starts from it, and the old sub is ended. Not with machine or after."},
                    "question": {"type": "string", "maxLength": QUESTION_MAX, "description": "Use subchats only: when this job answers a question from Joe, his question rewritten as one clear question (at most 200 chars). The sub's finish is then drawn as the answer in his Answers card, so you relay nothing and need no report_back."},
                    "kind": {"type": "string", "enum": ["talk", "plan", "build", "review", "release", "fix", "gate", "test", "triage", "research", "errand"], "description": "Use subchats only: what kind of job this is, shown as the sub's icon on the Plan card (talk: answers Joe's question; plan: drafts steps; build: writes code; review: checks a diff; release; fix: a bug fix; gate: a push gate; test; triage: sorts what is open; research; errand: anything else). Optional: left out, the app derives it from the name and whether the sub writes. Named by you on a read-only sub, research (no project file needed, no `files`) and test may be started on an awake paired machine when Joe's offload switch is on: research in an empty folder, test in a throwaway copy of the project (no git history, no git-ignored files, maybe another operating system: leave test off a run that needs those)."},
                    "feature": {"type": "string", "maxLength": 80, "description": "Use subchats only: the job this sub belongs to, in a few words (\"Bridge repro\"). SET IT on every sub of any job that has more than one sub (rounds, steps, a build then a review then a fix), in the same words, case aside, on each. The Plan card draws every sub with the same feature as ONE line titled with it, even when they carry different ticket or todo ids or finish on different days, and moves that line to Done only when every one of them finished. So share a feature between subs only when Joe should read them as one job, and give any other job its own words. Optional for a job of one sub; left out, the app groups subs by a shared ticket or todo id, else by a shared leading phrase before a \"sub N\", \"step N\", \"part N\", \"round N\" or \"N of M\" marker, and otherwise by the exact name."},
                    "plain": {"type": "boolean", "description": "Use subchats only: true to open an ordinary visible chat instead of a sub, in a DIFFERENT project the app knows (pass its folder as `cwd`); in this chat's own project it is refused and the job is a sub. `prompt` is then required; the brief fields are ignored, and gate and after are refused. Use it for work Joe should read and steer himself in another project."},
                    "machine_cwd": {"type": "string", "description": "Use subchats only, with `machine`: the folder on that machine the sub runs in, given only after a spawn was refused because no project there matched (or the project here has no git origin). It must already be a project registered on that machine."}
                },
                "required": ["cwd"]
            }
        }),
        json!({
            "name": TOOL_RESPAWN,
            "description": "Replace THIS chat with a fresh one that has an empty context window, carrying `prompt` across as its first visible message; returns {ok, session_id}. Use it when the context is nearly full or has drifted, and the work should continue. One call does both halves - the successor is spawned and this chat is closed at the end of the current turn - so there is no ordering trap and no separate close_session call. The app keeps the user on the successor automatically: same window, same place in the sidebar, composer draft intact. The visible messages do NOT carry over, which is the point, so `prompt` must restate everything the successor needs. Inherits this chat's model, effort, account, character and auto-accept unless overridden. To start a chat that runs ALONGSIDE this one instead, use `spawn_chat`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "cwd": {"type": "string", "description": "Absolute working directory: this session's own cwd, or another project already known to the app."},
                    "prompt": {"type": "string", "description": "The successor's first message. Carry the full handoff context here - it is what the user reads."},
                    "model": {"type": "string", "description": "Optional model id/alias. Omit to inherit this session's."},
                    "effort": {"type": "string", "description": "Optional reasoning effort. Omit to inherit this session's."},
                    "name": {"type": "string", "description": "Optional short label for the successor."}
                },
                "required": ["cwd", "prompt"]
            }
        }),
        json!({
            "name": TOOL_WRITE_USER_TODO,
            "description": "Park an action item only the user can do (a login, a cloud console, hardware, an approval) in this project's durable Todos panel, instead of just mentioning it in a reply where it dies with the turn. His open items are injected into every turn already, so never ask him to recite them. `add` needs text; `rewrite` needs id+text; `done` needs id (use it the moment you learn he did it); `drop` needs id+reason when it stopped being needed. Ids are the short ones shown in the injected list.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["add", "rewrite", "done", "drop"]},
                    "text": {"type": "string", "description": "The action item, one line, imperative. Inline `code` is fine."},
                    "id": {"type": "string", "description": "Which card, for rewrite/done/drop."},
                    "reason": {"type": "string", "description": "Why it is no longer needed. Required for drop, shown on the card."}
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": TOOL_WRITE_DRAFT,
            "description": "Write a message the user will send SOMEWHERE ELSE (Slack, email, a ticket) into this project's Drafts panel, instead of pasting it in a reply where he cannot edit it, format it, or find it again. Never put a draft message in your chat text. `add` needs topic+body plus who it goes to; `revise` needs id+body; `variant` needs id+body plus who, for the same topic worded for a second person; `drop` needs id; `sent` needs id, plus `recipient` (or a handle like `Bruno #2` as the id) when the draft holds wordings for several people, so only the one you posted is marked sent. After you post a draft yourself (a Shortcut comment through the API, a Slack message through a tool), call `sent` so it stays in the panel marked as sent, and never `drop` it: a dropped draft disappears and the user cannot tell whether it was posted or thrown away. Who it goes to: `person` when it is a person (checked against the user's vault - an unknown name is refused, so if you are not certain who the user means, ask them first) and `platform` for where it is sent - both when it goes to a person on a ticket, e.g. a Shortcut comment to Lenar; a draft with no person (a standup, a ticket comment, a prompt for another Claude chat) passes `platform` and `recipient` only. Refer to a draft by the handle in the injected list, e.g. `Bruno #2`. `body` is markdown. Before writing one, read the user's approved message style in ~/.claude/refs/message-drafting.md (if it exists) and, for a person, the \"## Writing to them\" section of their vault People note.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["add", "revise", "variant", "drop", "sent"]},
                    "id": {"type": "string", "description": "Which draft, for revise/variant/drop/sent. A handle like `Bruno #2` or the short id."},
                    "topic": {"type": "string", "description": "What the message is about, a few words. One card per topic, not per person."},
                    "recipient": {"type": "string", "description": "Optional label shown on the card. Defaults to the person's name, else the platform. Use it for a non-person destination, e.g. `sc-56117 comment`."},
                    "person": {"type": "string", "description": "The person it goes to: their name or a nickname from the user's vault (People/). Resolved to one vault person or refused."},
                    "platform": {"type": "string", "description": "Where the user will paste it, short and capitalised: Slack, Shortcut, Linear, Discord, Email, GitHub, Standup, or Prompts for a prompt meant for another Claude chat. Shortcut/Linear only when it is posted ON the ticket as a comment, not a Slack message about a ticket; then also start `topic` with the ticket id, e.g. `sc-56117 retest note`, since the panel groups ticket comments by it."},
                    "new_person": {"type": "boolean", "description": "Only after the user confirmed this is someone new: creates their People/<person>.md note. `person` must then be their full name."},
                    "aliases": {"type": "array", "items": {"type": "string"}, "description": "With new_person: other names the user calls them."},
                    "relationship": {"type": "string", "description": "With new_person: e.g. `coworker (Zirtue QA)`, `friend`."},
                    "body": {"type": "string", "description": "The message itself, in markdown."},
                    "note": {"type": "string", "description": "What changed, for the version list. Revise only."},
                    "brief": {"type": "string", "description": "Why this message exists and what must land, for a later reviewer."},
                    "receipts": {
                        "type": "array",
                        "description": "Each factual claim in the body paired with where it came from: a file:line, a command's output, or the user's own words.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "claim": {"type": "string"},
                                "source": {"type": "string"}
                            }
                        }
                    }
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": TOOL_SHOW_PREVIEW,
            "description": "Render HTML for the user to LOOK at - a mockup, a chart, a timeline, a diagram. The card lands inline in the chat, expanded, and he can promote it to the side panel from there. Use it whenever the answer is easier to see than to read; a table in your message text is the fallback, not the goal. In a chat that has subs, or that is one, a page several jobs contribute to goes through shared_mockup instead (one shared page, each sub adds its region and controls); use show_preview there only for a page that belongs to one chat alone, and say why in its title. In any mockup a choice between options is a dropdown (a native select) and a plain yes/no is a switch; never chip rows or buttons as options.\n\nThe HTML is self-contained: it renders in a sandboxed frame with no access to the app, so inline `<style>`/`<script>` and CDN links all work, but nothing relative resolves - no `<link href=\"./x.css\">`. Never iframe another page by a `/hooks/preview-render/` URL: it lives in daemon memory, goes blank after a restart, and the push is refused. Put the page's html in `html` itself.\n\nThe panel wraps every page in a centered, padded page template and gives it pinch and Ctrl+wheel zoom, so write no body padding, max-width or zoom controls (your own CSS still wins). Only a page that owns its whole layout, such as an app shell, opts out with `<meta name=\"preview-template\" content=\"bare\">` in its head.\n\nA page with a position worth keeping (a slide deck's slide, the open tab) can remember it. Once the card is in the side panel or a pop-out window, the page gets `window.ccPreview.state.save(value)` to call on every change and `window.ccPreview.state.onRestore(fn)` to register once at load; `fn(value)` runs with the saved value, and again when another window of the same preview changes it. The value is any JSON under 64KB. Both calls exist only in the panel and pop-out, not in the inline card, so guard them with `if (window.ccPreview)`.\n\n`slug` is the identity. Pushing the same slug again REPLACES that card in place rather than stacking a second one, so iterate on a design by re-pushing one slug.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "slug": {"type": "string", "description": "Stable kebab-case id. Re-push the same slug to update the card in place."},
                    "html": {"type": "string", "description": "A complete self-contained HTML document."},
                    "title": {"type": "string", "description": "Short human label for the card header. Derived from the slug if omitted."}
                },
                "required": ["slug", "html"]
            }
        }),
        json!({
            "name": TOOL_PR_PREVIEW,
            "description": "Show a pull request draft as a review card in the chat, before creating it. The user opens it to read the description and commits.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "The PR title."},
                    "body": {"type": "string", "description": "The PR description, markdown."},
                    "commits": {
                        "type": "array",
                        "description": "The branch's commits, newest first.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "sha": {"type": "string", "description": "Short sha."},
                                "msg": {"type": "string", "description": "Subject line."}
                            },
                            "required": ["sha", "msg"]
                        }
                    }
                },
                "required": ["title", "body", "commits"]
            }
        }),
        json!({
            "name": TOOL_WRITE_PLAN,
            "description": "Declare the steps of a multi-step response BEFORE you start, then update their status as you go; they render as a live checklist in the turn footer. Call it once up front with every step `pending`, so the user can object to step 4 while you are still on step 1 - that is the whole point, and a plan that appears one step at a time is worth much less than one he can read ahead in. Send the WHOLE plan every call, not a delta; each call replaces the last. A step is identified by its `text`, so keep the wording stable across calls or the row is treated as a new step. Exactly one step should be `active`. Use it for any response with 3+ real steps, including non-coding work. The JSON this call returns can include a `comments` object, keyed by step text: a note the user left on a step you are marking `active` in THIS call, read it before doing that step's work - it may say to skip the step or question whether it's needed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "steps": {
                        "type": "array",
                        "description": "Every step, in order. Resend the full list on each call.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "text": {"type": "string", "description": "The step, a few words, imperative. This is its identity - keep it byte-stable across calls."},
                                "status": {"type": "string", "enum": ["pending", "active", "done", "skipped"]},
                                "detail": {"type": "string", "description": "Optional one line on what this step actually involves, shown when the user expands the step. Write it so he can judge whether the step is worth doing."}
                            },
                            "required": ["text", "status"]
                        }
                    }
                },
                "required": ["steps"]
            }
        }),
        json!({
            "name": TOOL_SCHEDULE,
            "description": "Run a prompt LATER, once or on a repeat, without this chat having to stay open for it. The item lands in the app's Schedule panel, where the user can see, edit and delete it, and it fires on its own.\n\n`add` defaults to starting a NEW chat at that time, which is what you want for anything recurring - a fresh context beats a three-hour-old one. `target: \"this_chat\"` sends the prompt into this chat instead; use it only for a genuine \"come back to me later\" nudge, never with `repeat`, since a recurring message into your own session just fills its own context window. `target: \"main_chat\"` sends it into whichever chat is the project's main chat when it fires (starting one if the project has none), so a daily routine keeps landing in the main chat even after it is closed and replaced; it may repeat. A new chat or main chat inherits this session's model, effort and account.\n\nGive the time as `in_minutes` - you do not reliably know the current wall-clock time, so a relative offset is the safe form. Use `at` (local `YYYY-MM-DDTHH:MM`) only when the user named a clock time.\n\n`cancel` needs `id`. `pause` switches a repeating item off without deleting it (optional `days` turns it back on by itself after that many days) and `resume` switches it back on at its next occurrence; both need `id`. Ids come from the pending list injected into your turn, so never ask the user to read one out.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["add", "cancel", "pause", "resume"]},
                    "prompt": {"type": "string", "description": "What to send when it fires. It lands as a real user message with nothing else around it, so it must stand alone - the future chat cannot see this conversation."},
                    "target": {"type": "string", "enum": ["new_chat", "main_chat", "this_chat"], "description": "Where it fires. Defaults to new_chat."},
                    "in_minutes": {"type": "integer", "description": "Fire this many minutes from now. Preferred over `at`."},
                    "at": {"type": "string", "description": "Local wall-clock time, `YYYY-MM-DDTHH:MM`. Only when the user named a specific time."},
                    "repeat": {"type": "string", "description": "Makes it recurring at the same time of day: `daily`, `weekdays`, `weekly`, or `every-N-days`. Omit for a one-shot."},
                    "cwd": {"type": "string", "description": "Project for a new_chat or main_chat. This session's own, or another already known to the app. Defaults to this session's."},
                    "name": {"type": "string", "description": "Optional short label for the chat this spawns."},
                    "id": {"type": "string", "description": "Which item, for cancel, pause or resume. The short id from the injected list."},
                    "days": {"type": "integer", "description": "pause only: switch the item back on by itself after this many days. Omit to keep it off until resumed."},
                    "after_meeting": {"type": "boolean", "description": "Hold the firing while the user is in a meeting and send it once no meeting has been active for about 20 seconds (a gap between back-to-back calls does not count as over). Combine with `in_minutes`/`at` as the earliest time it may run. It stops waiting 3 hours after that time even if a meeting is still reported. The app only sees a live call (camera, mic, call audio), not a calendar. Applies to every firing of a repeating item."},
                    "guard": {"type": "string", "description": "Optional shell command the app runs just before each firing creates its chat, in the target project's folder (Windows: PowerShell, elsewhere: sh). Exit code 0 SKIPS that firing; any other exit code, a crash, a missing command or no answer within 30 seconds fires as normal. Its first stdout line is shown in the Schedule panel as the skip reason, and CC_SCHEDULE_DATE (local YYYY-MM-DD of the firing) and CC_SCHEDULE_ID are set. Use it to skip a run that is already done, and keep the check owned by whatever does the work, e.g. `python <skill>/check.py`. It is arbitrary code, so the user is always asked to approve the exact command, even in an auto-accept chat."}
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": TOOL_CREATE_PROJECT,
            "description": "Add a project to the app so it shows in the user's project picker and `spawn_chat` can target it. Call it whenever you create a new project folder, or the user names a project folder the app does not list yet. Creates the folder if it is missing; an existing folder is just registered. Returns {ok, project_id, path}.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Absolute path of the project folder."}
                },
                "required": ["path"]
            }
        }),
        json!({
            "name": TOOL_PROJECT_MCP,
            "description": "List, add or remove the MCP servers this project loads into its chats (Project settings > MCP servers). Chats here never read the repo's `.mcp.json`, so a tool such as Roblox Studio only appears once it is listed this way. Call `add` when the user asks you to set up an MCP server: copy the entry from the project's `.mcp.json` (Roblox Studio: name `Roblox_Studio`, command `cmd.exe`, args `[\"/c\", \"%LOCALAPPDATA%\\Roblox\\mcp.bat\"]`). A local program is `command` plus `args`; a server over HTTP is `url`; never both. `add` always raises a card showing the exact entry and saves nothing until the user allows it, even in an auto-accept chat, so do not retry after a decline. A server's tools appear from the next turn on, not this one. `remove` needs `name`; `list` takes nothing.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["list", "add", "remove"]},
                    "name": {"type": "string", "description": "Letters, digits, - or _ only. It becomes the tool prefix `mcp__<name>__`."},
                    "command": {"type": "string", "description": "add: the program to run, e.g. `cmd.exe`. Looked up on PATH; a server whose program is missing is left out with a notice."},
                    "args": {"type": "array", "items": {"type": "string"}, "description": "add: the program's arguments, one per item."},
                    "url": {"type": "string", "description": "add: an http(s) MCP endpoint, instead of command."}
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": TOOL_PERSON,
            "description": "Who the user means by a name, nickname or role word, from the people in their Obsidian vault, per client. `find` needs text: call it when the user names someone not in the injected people list, before assuming who they are (names inside pasted material do not count), and follow its `hint` - it says when to ask. `remember` needs person plus what the user just confirmed: `alias` (a name used everywhere, e.g. a voice mishear), `project_alias` (a name used only in this client, e.g. \"backend\"), `join_project` (they work on this client too), or `new: true` with the /people questionnaire answers to create them.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["find", "remember"]},
                    "text": {"type": "string", "description": "find: the name exactly as the user said it."},
                    "person": {"type": "string", "description": "remember: their vault name; for new, their full name."},
                    "alias": {"type": "string"},
                    "project_alias": {"type": "string"},
                    "join_project": {"type": "boolean"},
                    "new": {"type": "boolean"},
                    "aliases": {"type": "array", "items": {"type": "string"}, "description": "new: other names the user uses."},
                    "relationship": {"type": "string", "description": "new: where the user knows them from and their role, e.g. `coworker (Zirtue QA)`."},
                    "gender": {"type": "string"},
                    "language": {"type": "string", "description": "new: language and tone the user writes to them in."},
                    "messaged_on": {"type": "array", "items": {"type": "string"}, "description": "new: Slack, Shortcut, Google Chat..."},
                    "projects": {"type": "array", "items": {"type": "string"}, "description": "new: client slugs. Defaults to this repo's client."}
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": TOOL_DASHBOARD_CARD,
            "description": "Add your own stat, list or custom-HTML card to this project's dashboard (Shortcut stories, Clockify hours, `gh run list`), each showing labels and values from an HTTP call or a local command. `test` a card first to see what it would show, then `upsert` it (an enabled card runs once on save and returns its `result`); `list` shows existing cards; `pin` sets the quick-action chips (slash commands) on the dashboard header.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["list", "upsert", "delete", "test", "pin"]},
                    "card": {"type": "object", "description": "upsert/test. {id?, title, scope?: {kind:project,cwd}|{kind:group,id} (default: this project), source: {kind:http,method,url,headers?,body?} | {kind:command,program,args,cwd?,env?: {NAME: value}}, action?: {label,command: \"/skill\" or a short prompt} (a button: one click starts a chat and sends command plus the card's current data, so give each card the skill or ask that acts on what it shows), display: {kind:stats,items:[{label,path,format}]} | {kind:list,items_path,label_path,value_path,link_path?,limit?} | {kind:html,template} (static HTML+CSS only, max 64KB: it renders in a sandboxed frame with no network, and inline <script> does NOT run in the installed app, so do not rely on window.CARD_DATA or script-drawn charts; for bars and charts use _card.segments or _card.progress with {kind:stats}, or {kind:list}, instead; theme colours are CSS vars like var(--color-text), var(--color-accent); to restyle an existing card upsert it with its id and a new template), refresh_secs?}. url/headers/body/args/env values may use {{secret:NAME}} (read from ~/.claude/.env; never write a secret value; pass it via env, not args), {{cwd}}, {{repo}}, {{today}}, {{week_start}}, {{now_iso}}, {{last_run:/cmd}} (epoch ms of the latest /cmd chat run, 0 if never). JSON output may carry a top-level _card {headline?, headline_tone?: warn|good, progress?: {value,max,label?,behind?}, segments?: {items:[{label,value,text?}],max,marker?,note?,note_tone?: warn|good} (one bar split into labelled slices sized value/max, marker = a pace tick)}; display may then be {kind:stats,items:[]}. Paths: dotted, with [n] and [] (map), sum(...). format: number|text|count|duration_s|duration_ms|duration_iso|relative_time. Omit id to create."},
                    "id": {"type": "string", "description": "delete: which card."},
                    "actions": {"type": "array", "items": {"type": "string"}, "description": "pin: slash commands, max 20, no /close. [] clears."},
                    "scope": {"type": "object", "description": "pin: {kind:project,cwd}|{kind:group,id}. Default: this project."}
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": TOOL_IN_MEETING,
            "description": "Whether the user is in a meeting right now. Returns {active, sources, since}: `sources` lists which signals are on (`camera`, `mic`, `audio` = a meeting app is playing call audio), and `since` is when the app first noticed the current meeting (null when none), so it can be later than the real start. It only sees a live call: a silent or in-person meeting reads as not active. Use it before interrupting the user with something that can wait. To run a prompt once the meeting is over, use `schedule` with `after_meeting`.",
            "inputSchema": {"type": "object", "properties": {}}
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    // The schedule tool's text quotes the gate's timings in words, so a changed
    // constant must change the text with it.
    #[test]
    fn after_meeting_description_matches_the_gate_constants() {
        use crate::daemon::meeting_monitor::{AFTER_MEETING_DEBOUNCE_SECS, AFTER_MEETING_MAX_WAIT_SECS};
        let schedule = workflow_schemas().into_iter().find(|s| s["name"] == TOOL_SCHEDULE).expect("schedule schema");
        let d = schedule["inputSchema"]["properties"]["after_meeting"]["description"].as_str().expect("after_meeting property");
        assert_eq!(AFTER_MEETING_DEBOUNCE_SECS, 20);
        assert_eq!(AFTER_MEETING_MAX_WAIT_SECS, 3 * 60 * 60);
        assert!(d.contains("20 seconds") && d.contains("3 hours"), "{d}");
    }

    // Joe, 2026-12-07: a mode-on main chat hands jobs to subs by itself and a plain chat is
    // only for another project; the daemon refuses the same-project plain spawn
    // (`subchats::spawn::plan`), so the tool text must say so up front.
    #[test]
    fn spawn_chat_text_says_jobs_are_subs_by_default_and_plain_is_for_another_project() {
        let schemas = workflow_schemas();
        let spawn = schemas.iter().find(|s| s["name"] == TOOL_SPAWN_CHAT).expect("spawn_chat schema");
        let d = spawn["description"].as_str().unwrap();
        assert!(d.contains("every job is a sub, and the chat starts it by itself"), "{d}");
        assert!(d.contains("\"spawn a chat\" from Joe means a sub"), "{d}");
        assert!(d.contains("only for a DIFFERENT project") && d.contains("plain=true in this chat's own project is refused"), "{d}");
        assert!(!d.contains("To open an ordinary visible chat from such a chat"), "{d}");
        let plain = spawn["inputSchema"]["properties"]["plain"]["description"].as_str().unwrap();
        assert!(plain.contains("DIFFERENT project") && plain.contains("in this chat's own project it is refused"), "{plain}");
        assert!(!plain.contains("in this project or any other"), "{plain}");
    }

    #[test]
    fn in_meeting_takes_no_arguments() {
        let schemas = workflow_schemas();
        let tool = schemas.iter().find(|s| s["name"] == TOOL_IN_MEETING).expect("in_meeting schema");
        assert_eq!(tool["inputSchema"]["properties"], json!({}));
        assert!(tool["inputSchema"].get("required").is_none());
    }

    // The preview panel's page template is only as consistent as what the model
    // is told to write; a description that stops naming it sends back hand-rolled
    // body padding and zoom controls.
    #[test]
    fn show_preview_description_names_the_page_template_and_its_opt_out() {
        let schemas = workflow_schemas();
        let show = schemas.iter().find(|s| s["name"] == TOOL_SHOW_PREVIEW).expect("show_preview schema");
        let description = show["description"].as_str().unwrap();
        assert!(description.contains("page template"));
        assert!(description.contains(r#"<meta name="preview-template" content="bare">"#));
    }

    // A page only keeps its slide across a pop-out if the model calls the two
    // functions the panel injects; no chat learns they exist from anywhere else.
    #[test]
    fn show_preview_description_teaches_the_page_state_api() {
        let schemas = workflow_schemas();
        let show = schemas.iter().find(|s| s["name"] == TOOL_SHOW_PREVIEW).expect("show_preview schema");
        let description = show["description"].as_str().unwrap();
        assert!(description.contains("ccPreview.state.save(value)"));
        assert!(description.contains("ccPreview.state.onRestore(fn)"));
        assert!(description.contains("64KB"));
    }

    #[test]
    fn show_preview_description_forbids_iframing_a_render_url() {
        let schemas = workflow_schemas();
        let show = schemas.iter().find(|s| s["name"] == TOOL_SHOW_PREVIEW).expect("show_preview schema");
        assert!(show["description"].as_str().unwrap().contains("/hooks/preview-render/"));
    }
}
