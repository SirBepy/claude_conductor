//! Subchats tool schemas. `finish_subchat` and `siblings` are advertised only
//! when the MCP child's env carries `CC_SUBCHAT=1` (`daemon::subchats::SUB_ENV`),
//! which `write_mcp_config` sets for a hidden sub and no other chat. `subchat` is
//! listed for every chat, because the tool list is fixed when the server
//! process starts and cannot follow a mid-chat toggle; it refuses itself when
//! the chat has no subs.

use crate::daemon::subchats::QUESTION_MAX;
use serde_json::{json, Value};

pub const TOOL_FINISH_SUBCHAT: &str = "finish_subchat";
pub const TOOL_SUBCHAT: &str = "subchat";
pub const TOOL_SIBLINGS: &str = "siblings";
pub const TOOL_SHARED_MOCKUP: &str = "shared_mockup";
pub const TOOL_RUN_PLAN: &str = "run_plan";

/// The main chat's side: look up its subs and pass a message to one. Short on
/// purpose, like `write_user_todo`: it is listed for every chat, so its
/// description is paid for on every turn of chats that never use the mode.
pub fn chat_schemas() -> Vec<Value> {
    vec![shared_mockup_schema(), run_plan_schema(), json!({
        "name": TOOL_SUBCHAT,
        "description": "Only for a chat with Use subchats on: look up its subs and pass them a message (refuses with the fix when this chat has no subs, and from a sub). `list`: each sub's name, status, tier and task. `status` needs sub: its verdict, summary, facts and progress. `log`: the decisions log. `send` needs sub, or all=true for every running sub (an outside update such as a pasted Slack message). `send` passes Joe's latest message to the sub word for word, with his images; you only pick the target, never retype or summarise it. Set `text` only when Joe sent nothing to copy and you have an instruction of your own. `writes`=true when the follow-up needs the sub to edit files. A finished sub is woken with its context; a busy one gets it at its next step. `drop` needs sub: ends a sub that never started, or gives up a refused merge. `retry` needs sub: starts a sub that could not start. `merge` needs sub: lands a finished sub's refused merge. A sub is found by exact name, then prefix, then id; a sub that has not ended beats an ended one, and the newest wins among equal names.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "status", "log", "send", "retry", "merge", "drop"]},
                "sub": {"type": "string", "description": "A sub's name, a unique start of it, or its id. For status, send, retry, merge and drop."},
                "all": {"type": "boolean", "description": "send to every running sub instead of one. Finished subs are not woken."},
                "writes": {"type": "boolean", "description": "send: the follow-up needs the sub to edit files. Only one sub edits files at a time in a project: if another holds the writer slot this sub is queued for it, and the result says so."},
                "text": {"type": "string", "description": "send: your own instruction, only when there is no message from Joe to copy. It reaches the sub framed as coming from the main chat."},
                "question": {"type": "string", "maxLength": QUESTION_MAX, "description": "send: when Joe's follow-up asks for information, his question rewritten as one clear question (at most 200 chars). The sub's finish is then drawn as the answer in his Answers card, so you relay nothing."}
            },
            "required": ["action"]
        }
    })]
}


/// The run plan: a daemon-held plan for one job of many subs (pc-1804). Listed for
/// every chat, like `subchat`; the daemon route refuses a sub and a chat with the
/// mode off.
fn run_plan_schema() -> Value {
    json!({
        "name": TOOL_RUN_PLAN,
        "description": "Only for a chat with Use subchats on, for one job of 3 or more subs. The daemon holds the plan, so it survives a compaction and a lane starts by itself when the lanes it waits for are done. `create`: title, goal (Joe's words for the job, quoted) and steps. A sub step carries spawn (name, task, goal, done_when, writes, files and the other spawn_chat brief fields, model, effort, cwd; `gate` + `prompt` for a push gate) and is registered like a spawn_chat with after, so write every lane's brief now. A main step (owner main, no spawn) is your own part (triage, release): it turns ready when its `after` steps are done, and you close it with `done`. Each step: id (optional, s1, s2 ... by position), title, owner, after (step ids; a sub step may wait only for sub steps), todo_ids. `status` reads the plan and each step's state; call it after a compaction. `add` appends steps (fix lanes after a review). `done` closes a main step. `skip` drops a blocked lane or a main step you no longer need. `stop` (or cancel) gives the run up: lanes not started are dropped, working ones are left. One run is open at a time.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["create", "status", "add", "done", "skip", "stop"]},
                "title": {"type": "string", "maxLength": 80, "description": "create: the job in a few words."},
                "goal": {"type": "string", "maxLength": 600, "description": "create: Joe's own words for the job."},
                "steps": {
                    "type": "array",
                    "maxItems": 40,
                    "description": "create, add: the steps. A step may wait for any step listed with it; the daemon orders them.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": {"type": "string", "description": "Optional; lowercase letters, digits, - or _. Default s<position>."},
                            "title": {"type": "string", "maxLength": 80},
                            "owner": {"type": "string", "enum": ["sub", "main"], "description": "Default: sub when spawn is given, else main."},
                            "after": {"type": "array", "items": {"type": "string"}, "description": "Ids of the steps that must be done first."},
                            "todo_ids": {"type": "array", "items": {"type": "string"}, "description": "The todo ids this step closes."},
                            "spawn": {"type": "object", "description": "Sub steps only: the same fields as spawn_chat's brief (name, task, goal, done_when, writes, files, decisions, report_back, worktree, review, question, kind, feature, gate, prompt, model, effort, cwd). Not machine, plain, continue_from or after."}
                        },
                        "required": ["title"]
                    }
                },
                "step": {"type": "string", "description": "done, skip: the step id."},
                "note": {"type": "string", "maxLength": 160, "description": "skip: why."}
            },
            "required": ["action"]
        }
    })
}

/// One page a main chat and its subs build together. Listed for every chat; the
/// daemon refuses with the fix when the caller has no right to the action.
fn shared_mockup_schema() -> Value {
    json!({
        "name": TOOL_SHARED_MOCKUP,
        "description": "One shared mockup page per main chat that its subs each add controls to; use it instead of every sub pushing its own show_preview page. `create` (the main chat; a sub only if it is the layout sub): slug, title, shell = the page html with one EMPTY element per sub's region, e.g. <div data-part=\"header\"></div> (double quotes, nothing inside), and optional controls for the page itself (they set data-<id> on the page root, so shell css selects with [data-<id>=\"v\"]; re-creating without controls keeps the old ones). `layout` (the main chat): sub = the id or name of one of your own subs; it then owns the shell and may re-create it, any other sub is refused, and you keep your own override. Re-creating a shell drops a part whose region the new shell lacks. Joe can send a message about any element of the page; it reaches that region's sub or the layout sub, and a sub that gets one about something it does not own passes it to its main chat. `part` (a sub, or the main chat): part = a region id of the shell, html = that region's content, css, controls. Omit slug and a sub finds its main chat's page. A sub writes only its own region. The panel shows a row of the subs that added controls; Joe opens one sub's controls and the page changes at once, with no reload. controls = [{id, label, kind, options, default}] with at most 8: kind \"select\" is a choice between 2 to 12 options (a native dropdown), kind \"switch\" is a plain yes/no (default true or false). Never express a choice as several switches or as buttons in the html. A control sets data-<id>=\"<value>\" on your region's root element (a switch is \"on\" or \"off\"), so style it in css, which applies only inside your region and is scoped with @scope: write `:scope[data-style=\"ember\"] h3 {...}` for rules that depend on the attribute, and the plain `h3 {...}` for the rest. No script is needed. Pushing a part again replaces it; omit controls to keep the old ones. For one chat's own exploration use show_preview instead, and say why in its title."
        ,
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["create", "part", "layout"]},
                "slug": {"type": "string", "description": "The mockup's name. create: required. part: optional, defaults to the main chat's newest shared mockup."},
                "title": {"type": "string", "description": "create: the panel title."},
                "shell": {"type": "string", "description": "create: the page html with one empty element per region, each carrying data-part=\"<id>\". Ids are lowercase letters, digits, - or _."},
                "sub": {"type": "string", "description": "layout: the session id or name of one of your own subs, which then owns the shell."},
                "part": {"type": "string", "description": "part: the region id from the shell that this part fills."},
                "html": {"type": "string", "description": "part: the region's content."},
                "css": {"type": "string", "description": "part: css for this region only. Use :scope[data-<control id>=\"<value>\"] for rules that follow a control."},
                "controls": {
                    "type": "array",
                    "maxItems": 8,
                    "description": "part: this region's controls. create: the page's own controls. Omitted keeps the earlier ones, [] clears them.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": {"type": "string", "description": "Lowercase letters, digits, - or _. Becomes the data-<id> attribute."},
                            "label": {"type": "string", "description": "What Joe reads, at most 40 chars."},
                            "kind": {"type": "string", "enum": ["select", "switch"]},
                            "options": {"type": "array", "items": {"type": "string"}, "description": "select only: 2 to 12 values."},
                            "default": {"description": "select: one of the options. switch: true or false."}
                        },
                        "required": ["id", "label", "kind"]
                    }
                }
            },
            "required": ["action"]
        }
    })
}

fn rows(max_len: u32, what: &str) -> Value {
    json!({"type": "array", "maxItems": 8, "items": {"type": "string", "maxLength": max_len}, "description": what})
}

pub fn subchat_schemas() -> Vec<Value> {
    vec![json!({
        "name": TOOL_FINISH_SUBCHAT,
        "description": "End your job. Call this when the work is done; it replaces send_message and report_turn_status at the end of a turn, and it is the only way a sub ends (close_session is refused for a sub). The daemon stops this chat once your turn ends, keeps it, and wakes it with all its context if Joe or the main chat follows up. Joe sees a short verdict card built from this call, so write it for him. Refused with an error naming the fix while files YOU edited are uncommitted (commit them by path first; a peer's dirty files do not count). If your own background work is still running when your turn ends, the finish is dropped and you are woken when it ends. Never finish while something waits on Joe's choice or approval (a mockup, design variants, a plan not yet scheduled, an open question): ask him with ask_user_question instead. Refused after you showed a page with no card of yours after it, unless nothing_waits_on_joe says why none is needed. A reviewer is owed only when a file you changed is on the risky list (daemon concurrency and lifecycle, security, data loss, merge or worktree, migration, the Android tunnel); any other change finishes without one, on your tests and the push gate's review. If you changed a risky file and the project asks for a reviewer (its default; the brief's `review: false` opts out), it is refused until a fresh subagent (an Agent call, run with no shared context on your own diff, in the foreground so its result lands in your transcript) has returned after your last edit: fix what it finds and run a new one only after a material edit (documentation, or a small fix in files the reviewer saw, leaves the review standing). The app finds that subagent call itself; you cannot see tool_use ids, so do not look for one. The report fields follow send_message's report kind: `text` is at most 200 chars, `verdict` at most 40 chars and says the conclusion as a person would (\"Built, not pushed\"), each row list holds at most 8 rows of 120 chars. `decided` and `ruled_out` are required and are kept in a log for later jobs: list each decision worth keeping and each option you dropped as one short row, or [\"nothing\"] when there is nothing, because a padded list is worse than an honest one. A decided row that replaces an entry already in the decisions log starts with \"replaces D3:\" (the entry's own id), which closes that entry. `learned` is required too: it lists what this job taught that stays true after it (a rule Joe stated, a correction he made, a lasting fact about the project), one row each, and each row names where you saved it (a memory file or a todo id). Save it first with the save step in ~/.claude/refs/save-step.md, then list it. Use [\"nothing\"] when nothing lasting was learned. It is not copied to the decisions log.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "verdict": {"type": "string", "maxLength": 40, "description": "The conclusion as a person would say it out loud (\"Built, not pushed\", \"Stuck on auth\"), at most 40 chars."},
                "text": {"type": "string", "maxLength": 200, "description": "One or two lines for Joe: what happened. At most 200 chars."},
                "tone": {"type": "string", "enum": ["good", "bad", "neutral"], "description": "Optional colour of the verdict."},
                "done": rows(120, "What got done, at most 8 rows of 120 chars."),
                "not_done": rows(120, "What is not done, at most 8 rows of 120 chars."),
                "waiting_on": rows(120, "What the work is waiting on, at most 8 rows of 120 chars."),
                "your_move": rows(120, "ONLY rows Joe himself must act on, at most 8 of 120 chars."),
                "to_start": rows(200, "Work Joe asked to have started (a pick on your card, a list he approved) that you did not start yourself, one short row each. It wakes your main chat to queue it; without it the pick can sit unstarted. Leave it out when nothing is waiting to be started."),
                "points": rows(200, "Optional extra points shown behind a click, at most 6 of 200 chars."),
                "decided": rows(200, "Required. Decisions you made that a later job should know, one short row each, or [\"nothing\"]. Start a row with \"replaces D3:\" to close an earlier decisions-log entry it replaces. Your rows stay with you; start a row with \"rule:\" only for a convention or constraint that every later sub of this project must follow (at most 3), and never a status, id or run fact."),
                "ruled_out": rows(200, "Required. Options you tried or weighed and dropped, one short row each, or [\"nothing\"]."),
                "learned": rows(200, "Required. What this job taught that stays true after it (a rule Joe stated, a correction he made, a lasting fact about the project), one short row each, naming where you saved it (a memory file or a todo id). Save it first with the save step in ~/.claude/refs/save-step.md. Use [\"nothing\"] when nothing lasting was learned."),
                "nothing_waits_on_joe": {"type": "string", "maxLength": 200, "description": "Only for a finish refused because you showed a page and asked no card after it, and only when nothing waits on Joe (a pure rating or answer, a result he need not act on): one line saying why. Never for a mockup, design variants or a plan he has not approved."},
                "reviewer_tool_use_id": {"type": "string", "description": "Normally leave this out: the app finds your reviewer itself, the last Agent call whose review still stands (no edit since it beyond a small fix). Only if you can already see the tool_use id of the Agent call that reviewed your diff, you may pass it, and it is then checked."}
            },
            "required": ["verdict", "text", "decided", "ruled_out", "learned"]
        }
    }), siblings_schema()]
}

/// The other subs of the caller's main chat: look them up, ask a finished or
/// running one, and find the right chat to talk to.
fn siblings_schema() -> Value {
    json!({
        "name": TOOL_SIBLINGS,
        "description": "The other subs of your main chat. Use it when Joe told you to talk to another chat, or when you really need something only another sub knows: never for FYIs, status updates or acknowledgements. `list`: every other sub, running and done, with task, files and finish verdict. `report` needs sub: its brief and finish report. Both wake nobody, so read first. `ask` needs sub and text: one question to a sibling, answered in this call's result; ask only when the report does not answer it. A finished sub is woken to answer only (it edits nothing) and is done again; the main chat is not woken or messaged. If its work needs a change, make the change yourself and say so in your finish. The first ask between two chats is a request: the other first checks that it is the right chat and may answer wrong_chat. Then ask another only if you are sure who, else use `which_chat`. `question`: read what a sibling is asking you. `answer` needs text: answer it; set wrong_chat=true when it is not about your work, with text saying so and who it might be. `which_chat` needs text (what you want to talk about): the one question your main chat takes from a sub. `ask` and `which_chat` block until the answer, at most 10 minutes. `pass` needs sub: the app gives that running sibling Joe's message, word for word, and tells your main chat. Only when Joe told you to pass it on, and only in the turn his message opened; you write no text. To start a new sibling instead, use spawn_chat. `wait`: you cannot go on until something else is done, so say what, end your turn and never poll or loop for it. With sub, a sibling: Joe's card shows you waiting for it and you are sent a message when it has finished and its work has landed; commit your files first, and call wait again if a message from Joe or your main chat ended the wait but you still wait. With for (something outside the app, in a few words): only shown to Joe until your next turn, so keep a background command running that wakes you.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "report", "pass", "ask", "question", "answer", "which_chat", "wait"]},
                "sub": {"type": "string", "description": "report, ask, pass, wait: a sibling's name, a unique start of it, or its id."},
                "for": {"type": "string", "maxLength": 80, "description": "wait, without sub: the thing outside the app you wait for."},
                "text": {"type": "string", "description": "ask: your question. answer: your answer. which_chat: what you want to talk about."},
                "wrong_chat": {"type": "boolean", "description": "answer: true when the question is not about your work."}
            },
            "required": ["action"]
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_subchat_tool_takes_an_action_and_defaults_to_copying_joes_message() {
        let all = chat_schemas();
        let s = all.iter().find(|t| t["name"] == TOOL_SUBCHAT).unwrap();
        assert_eq!(s["name"], TOOL_SUBCHAT);
        let props = s["inputSchema"]["properties"].as_object().unwrap();
        for k in ["action", "sub", "all", "writes", "text", "question"] {
            assert!(props.contains_key(k), "{k}");
        }
        let actions: Vec<&str> = props["action"]["enum"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        assert_eq!(actions, ["list", "status", "log", "send", "retry", "merge", "drop"]);
        assert_eq!(s["inputSchema"]["required"], json!(["action"]));
        let d = s["description"].as_str().unwrap();
        assert!(d.contains("word for word") && d.contains("never retype"), "{d}");
        assert!(d.contains("`retry` needs sub") && d.contains("`merge` needs sub") && d.contains("gives up a refused merge"), "{d}");
        assert!(!d.contains('\u{2014}'));
        assert!(d.chars().count() < 1100, "listed for every chat, so it stays short");
    }

    #[test]
    fn shared_mockup_is_listed_for_every_chat_and_names_the_control_convention() {
        let all = chat_schemas();
        let s = all.iter().find(|t| t["name"] == TOOL_SHARED_MOCKUP).expect("listed for every chat");
        let d = s["description"].as_str().unwrap();
        for needle in ["data-part", "select", "switch", ":scope", "show_preview", "own region"] {
            assert!(d.contains(needle), "description must mention {needle}: {d}");
        }
        assert!(!d.contains('\u{2014}'));
        let kinds = &s["inputSchema"]["properties"]["controls"]["items"]["properties"]["kind"]["enum"];
        assert_eq!(kinds, &json!(["select", "switch"]), "no chip or button kind exists");
        assert_eq!(s["inputSchema"]["properties"]["action"]["enum"], json!(["create", "part", "layout"]));
        for needle in ["layout sub", "[data-<id>", "does not own"] {
            assert!(d.contains(needle), "description must mention {needle}: {d}");
        }
    }

    #[test]
    fn the_siblings_tool_is_a_subs_alone_and_teaches_read_first_and_the_wrong_chat_answer() {
        assert!(!chat_schemas().iter().any(|t| t["name"] == TOOL_SIBLINGS));
        let all = subchat_schemas();
        let s = all.iter().find(|t| t["name"] == TOOL_SIBLINGS).expect("listed for a sub");
        let actions = &s["inputSchema"]["properties"]["action"]["enum"];
        assert_eq!(actions, &json!(["list", "report", "pass", "ask", "question", "answer", "which_chat", "wait"]));
        let d = s["description"].as_str().unwrap();
        for needle in ["never for FYIs", "wake nobody", "only when the report does not answer", "edits nothing", "make the change yourself", "wrong_chat", "sure who", "which_chat", "never poll or loop", "Only when Joe told you to pass it on", "To start a new sibling instead, use spawn_chat"] {
            assert!(d.contains(needle), "description must mention {needle}: {d}");
        }
        assert!(!d.contains('\u{2014}'));
    }

    #[test]
    fn the_schema_requires_the_report_core_and_the_log_and_learned_fields() {
        let s = &subchat_schemas()[0];
        assert_eq!(s["name"], TOOL_FINISH_SUBCHAT);
        let required: Vec<&str> = s["inputSchema"]["required"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        for k in ["verdict", "text", "decided", "ruled_out", "learned"] {
            assert!(required.contains(&k), "{k} must be required");
        }
        let learned = &s["inputSchema"]["properties"]["learned"];
        assert_eq!((learned["maxItems"].as_u64(), learned["items"]["maxLength"].as_u64()), (Some(8), Some(200)));
        let said = learned["description"].as_str().unwrap();
        assert!(said.contains("save-step.md") && said.contains("[\"nothing\"]"), "{said}");
        assert!(!said.contains('\u{2014}'));
        assert!(!required.contains(&"reviewer_tool_use_id"), "the reviewer id is optional");
        assert_eq!(s["inputSchema"]["properties"]["nothing_waits_on_joe"]["maxLength"], 200);
        assert!(!required.contains(&"nothing_waits_on_joe"));
        assert!(s["description"].as_str().unwrap().contains("ask him with ask_user_question instead"));
    }

    #[test]
    fn the_finish_description_names_the_reviewer_rule() {
        let s = &subchat_schemas()[0];
        let d = s["description"].as_str().unwrap();
        assert!(d.contains("fresh subagent") && d.contains("after your last edit") && d.contains("foreground"), "{d}");
        assert!(d.contains("review: false"));
        // A model cannot see a tool_use id, so the tool never asks for one.
        assert!(d.contains("cannot see tool_use ids"), "{d}");
        let id = s["inputSchema"]["properties"]["reviewer_tool_use_id"]["description"].as_str().unwrap();
        assert!(id.contains("Normally leave this out") && !id.contains("Required"), "{id}");
    }

    #[test]
    fn the_description_names_both_refusals_and_what_it_replaces() {
        let d = subchat_schemas()[0]["description"].as_str().unwrap().to_string();
        assert!(d.contains("uncommitted") && d.contains("background work"));
        assert!(d.contains("replaces send_message and report_turn_status"));
        assert!(d.contains("\"replaces D3:\""), "the replaces convention is taught where decided is written");
        let props = &subchat_schemas()[0]["inputSchema"]["properties"];
        assert!(props["decided"]["description"].as_str().unwrap().contains("replaces D3:"));
        assert!(!d.contains('\u{2014}'));
    }

    // Four schema copies, the daemon checks and the main-chat prompt prose all
    // state the rewritten-question limit; one const owns the number.
    #[test]
    fn every_question_schema_and_its_prose_name_question_max() {
        use super::super::tool_schemas_coordination::{coordination_schemas, TOOL_SEND_MESSAGE};
        use super::super::tool_schemas_workflow::{workflow_schemas, TOOL_SPAWN_CHAT};
        let find = |all: Vec<Value>, name: &str| all.into_iter().find(|t| t["name"] == name).unwrap();
        let tools = [
            find(workflow_schemas(), TOOL_SPAWN_CHAT),
            find(chat_schemas(), TOOL_SUBCHAT),
            find(coordination_schemas(), TOOL_SEND_MESSAGE),
        ];
        for t in &tools {
            let q = &t["inputSchema"]["properties"]["question"];
            assert_eq!(q["maxLength"], QUESTION_MAX, "{} question maxLength", t["name"]);
            let said = format!("at most {QUESTION_MAX} chars");
            assert!(q["description"].as_str().unwrap().contains(&said), "{} question prose", t["name"]);
        }
        let prose = include_str!("../daemon/claude_config/args.rs");
        assert!(prose.contains(&format!("one clear question of at most {QUESTION_MAX} chars")), "main-chat prompt prose");
        assert!(prose.contains(&format!("question = his question rewritten as one clear question of at most {QUESTION_MAX} chars")));
    }
}
