//! What the chat dashboard asks the daemon about its subs and one chat's opened view
//! (docs/chat-dashboard-design.md, "Subchats card"): every image in its
//! transcript, the questions it asked Joe, the job a sub was briefed with, the
//! project's finished subs, and the Pin to sidemenu flag.
//!
//! The reads are reachable from a phone and a paired machine (`PM` in
//! `remote_transport_table::TRANSPORT_TABLE`), the pin flag from the phone only (`P`), because
//! the chat menu they hang off is shared with the phone, and none exposes anything the phone's
//! transcript and sidebar do not already show. `sub_gallery_image` is machine-only (`M`): one
//! image of a sub that runs here, for its home.
//! `start_queued_sub` and `drop_queued_sub` (a queued sub's menu) are desktop
//! pipe only: they start or end a sub, which neither remote transport may do.

use super::super::rpc::{parse_params as parse, Router, RpcError, Transport};
use super::super::state::DaemonState;
use crate::project_dashboard::history_scan::{encode_image_id, facts_for};
use crate::project_dashboard::question_scan::ChatQuestion;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// One image of a sub's transcript. `id` is the opaque gallery id the existing
/// `dashboard_gallery_image` turns into a data URL, so no bytes travel here.
#[derive(Debug, Serialize, PartialEq)]
pub struct SubImage {
    pub id: String,
    pub at_ms: i64,
}

/// Every image of one transcript, oldest first. This is `history_scan`'s own
/// scan (memoised by path and mtime), so a poll while the sub works costs a
/// stat until the transcript grows.
pub fn images_of_transcript(path: &Path) -> Vec<SubImage> {
    let Some(facts) = facts_for(path) else { return Vec::new() };
    facts
        .images
        .iter()
        .map(|img| SubImage { id: encode_image_id(path, img.offset, &img.block), at_ms: img.at_ms })
        .collect()
}

/// The sub's transcript, found by session id only. Never `latest_transcript_for_cwd`:
/// a sub shares its main chat's folder, so "the newest file there" is a
/// different chat's transcript.
fn transcript_of(state: &DaemonState, session_id: &str) -> Option<PathBuf> {
    #[cfg(test)]
    if let Some((path, _)) = super::super::subchats::remote::test_support::planted(session_id) {
        return Some(path);
    }
    if let Some(inst) = state.registry.get(session_id) {
        if let Some(p) = inst.transcript_path.as_deref().filter(|p| p.exists()) {
            return Some(p.to_path_buf());
        }
        if let Some(p) = crate::tokens::transcript_for_session(&inst.cwd, session_id) {
            return Some(p);
        }
    }
    crate::ipc::drain::resolve_session_from_history(session_id).map(|(_, path)| path)
}

/// What `session_id` asked Joe and what he answered, newest first: its transcript's asks and
/// answer messages, its skip marks from `companion.db`, and which of its cards are still open.
/// Any chat, not only a sub.
pub async fn questions_of(state: &Arc<DaemonState>, session_id: &str) -> Result<Vec<ChatQuestion>, String> {
    let open: HashSet<String> = state
        .list_prompts()
        .await
        .iter()
        .filter(|p| p["event"] == "question-requested" && p["payload"]["session_id"] == session_id)
        .filter_map(|p| p["id"].as_str().map(str::to_string))
        .collect();
    let (state, sid) = (state.clone(), session_id.to_string());
    tokio::task::spawn_blocking(move || {
        let skips = match state.db.as_ref() {
            Some(db) => {
                let mgr = db.lock().unwrap_or_else(|p| p.into_inner());
                crate::storage::skipped_question_store::get_skips(mgr.conn(), &sid).unwrap_or_else(|e| {
                    log::warn!("daemon: get_skips failed: {e:#}");
                    Vec::new()
                })
            }
            None => Vec::new(),
        };
        let facts = transcript_of(&state, &sid).and_then(|path| facts_for(&path));
        facts.map(|f| f.asks.listed(&skips, &open)).unwrap_or_default()
    })
    .await
    .map_err(|e| e.to_string())
}

/// Whether `sub_id` is a sub that machine `machine` started here: its stored `home.machine_id`
/// is the caller's (`ctx.transport`, never a payload field).
fn started_here_by(machine: &str, sub_id: &str) -> bool {
    crate::daemon::subchats::remote::events::home_of(sub_id).is_some_and(|h| h.machine_id == machine)
}

/// Largest image `data:` URL one call hands a paired machine.
const MAX_PEER_IMAGE: usize = 16 * 1024 * 1024;

/// The gallery image `id` of `session_id`'s own transcript, as a `data:` URL. The id is read
/// only when this machine's own scan of that transcript lists it, so a caller cannot name any
/// other file: the path inside an id is never trusted, only compared.
pub fn sub_image(state: &DaemonState, session_id: &str, id: &str) -> Result<String, String> {
    let path = transcript_of(state, session_id).ok_or("image not found")?;
    if !images_of_transcript(&path).iter().any(|i| i.id == id) {
        return Err("image not found".into());
    }
    let root = projects_root(session_id).ok_or("no home dir")?;
    let url = crate::project_dashboard::history_scan::read_image(id, &root)?;
    if url.len() > MAX_PEER_IMAGE {
        return Err("image is too large to send".into());
    }
    Ok(url)
}

fn projects_root(session_id: &str) -> Option<PathBuf> {
    #[cfg(test)]
    if let Some((_, root)) = super::super::subchats::remote::test_support::planted(session_id) {
        return Some(root);
    }
    let _ = session_id;
    crate::tokens::claude_projects_dir()
}

/// Sets a sub's sidebar shortcut. Only a sub can be pinned: any other chat
/// already has its row.
pub fn set_pinned(state: &DaemonState, session_id: &str, pinned: bool) -> Result<bool, String> {
    let inst = state.registry.get(session_id).ok_or_else(|| format!("unknown session: {session_id}"))?;
    // The parent link: a chat still moving into a main chat is listed under it already.
    if inst.subchat_of.is_none() {
        return Err(format!("{session_id} is not a sub"));
    }
    let changed = state.registry.set_pinned_to_sidebar(session_id, pinned);
    if changed {
        crate::sessions::persistence::save_snapshot_default(&state.registry);
        crate::daemon::machines::publish_instances_changed(state);
    }
    Ok(changed)
}

/// The job Joe's main chat gave this sub, as the three brief lines the details
/// show. `None` for a chat that is not a sub or has no stored brief.
pub fn brief_of(session_id: &str) -> Option<Value> {
    let brief = crate::sessions::chat_config::get(session_id)?.subchat?;
    Some(json!({ "task": brief.task, "goal": brief.goal, "done_when": brief.done_when, "kind": super::super::subchats::kind::of_brief(&brief), "feature": brief.feature }))
}

/// The finished subs of every main chat in `session_id`'s project, newest first, and how many
/// there are in all (`rows` stops at `limit`). A chat no one knows has none.
pub async fn done_history(state: &Arc<DaemonState>, session_id: &str, limit: Option<usize>) -> Result<Value, String> {
    let (state, sid) = (state.clone(), session_id.to_string());
    tokio::task::spawn_blocking(move || {
        use super::super::subchats::done_history::{list_in, project_key, Project};
        let cwd_of = |id: &str| state.registry.get(id).map(|i| i.cwd);
        // The transcript's own folder first: a registry cwd can differ in spelling from it.
        let key = transcript_of(&state, &sid)
            .and_then(|p| p.parent()?.file_name().map(|n| n.to_string_lossy().to_lowercase()))
            .or_else(|| cwd_of(&sid).map(|c| project_key(&c)));
        let (Some(key), Ok(root)) = (key, crate::settings::paths::data_dir()) else { return json!({ "subs": [], "total": 0 }) };
        let project = Project { main_id: &sid, key, projects_dir: crate::tokens::claude_projects_dir(), cwd_of: &cwd_of };
        let mut rows = list_in(&root, &project, &crate::sessions::chat_config::all());
        let total = rows.len();
        rows.truncate(limit.unwrap_or(total));
        json!({ "subs": rows, "total": total })
    })
    .await
    .map_err(|e| e.to_string())
}

pub fn register_sub_view(router: &mut Router, state: Arc<DaemonState>) {
    {
        let state = state.clone();
        router.register("list_done_history", move |params, _ctx| {
            let state = state.clone();
            async move {
                #[derive(Deserialize)]
                struct P {
                    session_id: String,
                    #[serde(default)]
                    limit: Option<usize>,
                }
                let p: P = parse(params)?;
                done_history(&state, &p.session_id, p.limit).await.map_err(RpcError::internal)
            }
        });
    }
    {
        let state = state.clone();
        router.register("list_session_images", move |params, ctx| {
            let state = state.clone();
            async move {
                #[derive(Deserialize)]
                struct P {
                    session_id: String,
                }
                let p: P = parse(params)?;
                match &ctx.transport {
                    // A paired machine lists only the transcript of a sub it started here: any other
                    // id answers as an unknown one. The ids are paths on this machine, so they go
                    // back only to `sub_gallery_image`, which checks them against the same list.
                    Transport::PeerMachine(machine) if !started_here_by(machine, &p.session_id) => return Ok(json!({ "images": [] })),
                    Transport::PeerMachine(_) => {}
                    // A sub on a paired machine has no transcript here: its host lists the images,
                    // under ids this machine's gallery sends back to that host.
                    _ => {
                        if let Some(images) = super::super::subchats::remote::actions::images(&state, &p.session_id).await {
                            return Ok(json!({ "images": images }));
                        }
                    }
                }
                // File IO and a full-file scan on a cold cache.
                let images = tokio::task::spawn_blocking(move || {
                    transcript_of(&state, &p.session_id).map(|path| images_of_transcript(&path)).unwrap_or_default()
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "images": images }))
            }
        });
    }
    {
        let state = state.clone();
        router.register("list_chat_questions", move |params, ctx| {
            let state = state.clone();
            async move {
                #[derive(Deserialize)]
                struct P {
                    session_id: String,
                }
                let p: P = parse(params)?;
                match &ctx.transport {
                    // Held to the rule of `list_session_images`: a paired machine reads only a
                    // sub it started here, and any other id answers as an unknown one.
                    Transport::PeerMachine(machine) if !started_here_by(machine, &p.session_id) => return Ok(json!({ "questions": [] })),
                    Transport::PeerMachine(_) => {}
                    _ => {
                        if let Some(questions) = super::super::subchats::remote::actions::questions(&state, &p.session_id).await {
                            return Ok(json!({ "questions": questions.map_err(RpcError::internal)? }));
                        }
                    }
                }
                let questions = questions_of(&state, &p.session_id).await.map_err(RpcError::internal)?;
                Ok(json!({ "questions": questions }))
            }
        });
    }
    // One image of a sub that runs here, for the home that started it (see `sub_image`). The row
    // is machine-only: the phone reads transcripts through its own gallery.
    {
        let state = state.clone();
        router.register("sub_gallery_image", move |params, ctx| {
            let state = state.clone();
            async move {
                #[derive(Deserialize)]
                struct P {
                    session_id: String,
                    id: String,
                }
                let p: P = parse(params)?;
                if let Transport::PeerMachine(machine) = &ctx.transport {
                    if !started_here_by(machine, &p.session_id) {
                        return Err(RpcError::invalid_params("image not found"));
                    }
                }
                let url = tokio::task::spawn_blocking(move || sub_image(&state, &p.session_id, &p.id))
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "url": url }))
            }
        });
    }
    {
        let state = state.clone();
        router.register("get_sub_brief", move |params, ctx| {
            let state = state.clone();
            async move {
                #[derive(Deserialize)]
                struct P {
                    session_id: String,
                }
                let p: P = parse(params)?;
                // A paired machine reads only the brief of a sub it started here (its stored home
                // is the caller): the answer for any other id is the same as for an unknown one.
                if let Transport::PeerMachine(machine) = &ctx.transport {
                    if !started_here_by(machine, &p.session_id) {
                        return Ok(json!({ "brief": Value::Null }));
                    }
                }
                // A sub on a paired machine has no brief here: its host has it.
                if let Some(brief) = super::super::subchats::remote::actions::brief(&state, &p.session_id).await {
                    return Ok(json!({ "brief": brief }));
                }
                Ok(json!({ "brief": brief_of(&p.session_id) }))
            }
        });
    }
    {
        let state = state.clone();
        router.register("set_sub_pinned", move |params, _ctx| {
            let state = state.clone();
            async move {
                #[derive(Deserialize)]
                struct P {
                    session_id: String,
                    pinned: bool,
                }
                let p: P = parse(params)?;
                set_pinned(&state, &p.session_id, p.pinned).map_err(RpcError::invalid_params)?;
                Ok(json!({"ok": true}))
            }
        });
    }
    // A queued sub's menu (docs/chat-dashboard-design.md, "Seeing what subs are
    // doing", C4). Desktop pipe only: absent from `TRANSPORT_TABLE` on purpose, so
    // neither the phone nor a paired machine can start or drop a sub.
    {
        let state = state.clone();
        router.register("start_queued_sub", move |params, _ctx| {
            let state = state.clone();
            async move {
                let p: SubParams = parse(params)?;
                start_queued(&state, &p.session_id).await.map_err(RpcError::invalid_params)?;
                Ok(json!({"ok": true}))
            }
        });
    }
    router.register("drop_queued_sub", move |params, _ctx| {
        let state = state.clone();
        async move {
            let p: SubParams = parse(params)?;
            let dropped = drop_queued_any(&state, &p.session_id).await.map_err(RpcError::invalid_params)?;
            Ok(json!({"ok": true, "dropped": dropped}))
        }
    });
}

#[derive(Deserialize)]
struct SubParams {
    session_id: String,
}

/// Starts a queued sub at once and tells the sidebar. The row changes as soon as the
/// child is up (`launch_held` publishes), so nothing more is published here.
pub async fn start_queued(state: &Arc<DaemonState>, session_id: &str) -> Result<(), String> {
    super::super::subchats::queued::start_now(state, session_id).await
}

/// [`drop_queued`] for a menu that may name a sub on a paired machine, which has no row here.
pub async fn drop_queued_any(state: &Arc<DaemonState>, session_id: &str) -> Result<String, String> {
    let dropped = super::super::subchats::queued::drop_any(state, session_id).await?;
    crate::daemon::machines::publish_instances_changed(state);
    Ok(dropped)
}

/// Drops a queued sub and publishes the row as ended.
pub fn drop_queued(state: &Arc<DaemonState>, session_id: &str) -> Result<String, String> {
    let dropped = super::super::subchats::queued::drop_now(state, session_id)?;
    crate::daemon::machines::publish_instances_changed(state);
    Ok(dropped)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::subchats::{store_sub_brief, TempDataDir};
    use crate::types::Settings;

    fn state() -> Arc<DaemonState> {
        DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()))
    }

    fn sub(st: &DaemonState, tag: &str) -> String {
        let (main, sub) = (format!("{tag}-main"), format!("{tag}-sub"));
        st.registry.upsert_interactive(&main, Path::new("."), "proj", "2026-11-10T00:00:00Z");
        st.registry.upsert_interactive(&sub, Path::new("."), "proj", "2026-11-10T00:00:00Z");
        st.registry.set_subchat_of(&sub, Some(main.clone()));
        store_sub_brief(&sub, &main);
        sub
    }

    const PNG: &str = "iVBORw0KGgo=";

    #[test]
    fn every_image_of_the_transcript_is_listed_oldest_first_with_ids_the_gallery_can_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        let user_img = format!(
            r#"{{"type":"user","timestamp":"2026-11-10T10:00:00Z","message":{{"role":"user","content":[{{"type":"text","text":"look"}},{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{PNG}"}}}}]}}}}"#
        );
        let tool_img = format!(
            r#"{{"type":"user","timestamp":"2026-11-10T10:05:00Z","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"t","content":[{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{PNG}"}}}}]}}]}}}}"#
        );
        let plain = r#"{"type":"user","message":{"role":"user","content":"no image here"}}"#;
        std::fs::write(&path, format!("{user_img}\n{plain}\n{tool_img}\n")).unwrap();

        let images = images_of_transcript(&path);

        assert_eq!(images.len(), 2);
        assert!(images[0].at_ms < images[1].at_ms);
        for img in &images {
            let url = crate::project_dashboard::history_scan::read_image(&img.id, dir.path()).unwrap();
            assert!(url.starts_with("data:image/png;base64,"), "{url}");
        }
    }

    #[test]
    fn a_missing_transcript_lists_no_images() {
        assert!(images_of_transcript(Path::new("/definitely/not/here.jsonl")).is_empty());
    }

    #[tokio::test]
    async fn pinning_a_sub_flags_the_row_and_leaves_it_a_sub() {
        let _data = TempDataDir::new();
        let st = state();
        let id = sub(&st, "pin-rt");

        assert!(set_pinned(&st, &id, true).unwrap());
        assert!(!set_pinned(&st, &id, true).unwrap(), "pinning twice changes nothing");
        let row = st.registry.get(&id).unwrap();
        assert!(row.pinned_to_sidebar);
        assert!(row.subchat_of.is_some(), "a pin only adds a shortcut: the sub stays a sub");

        assert!(set_pinned(&st, &id, false).unwrap());
        assert!(!st.registry.get(&id).unwrap().pinned_to_sidebar);
    }

    #[tokio::test]
    async fn a_subs_brief_is_listed_and_a_plain_chat_has_none() {
        let _data = TempDataDir::new();
        let st = state();
        let id = sub(&st, "brief-of");
        let brief = brief_of(&id).expect("a stored brief is listed");
        assert!(brief["task"].is_string() && brief["goal"].is_string() && brief["done_when"].is_string());
        assert!(brief_of("never-a-sub").is_none());
    }

    #[tokio::test]
    async fn get_sub_brief_returns_the_feature_the_brief_named() {
        let _data = TempDataDir::new();
        let st = state();
        let id = sub(&st, "brief-feature");
        assert_eq!(brief_of(&id).unwrap()["feature"], Value::Null, "a brief that names none has none");
        let mut brief = crate::sessions::chat_config::get(&id).unwrap().subchat.unwrap();
        brief.feature = Some("Bridge repro".into());
        crate::sessions::chat_config::set_subchat(&id, Some(brief));
        assert_eq!(brief_of(&id).unwrap()["feature"], json!("Bridge repro"));
    }

    async fn rpc(router: &Router, method: &str, params: Value) -> crate::daemon::rpc::Response {
        use crate::daemon::rpc::{ConnectionContext, Request};
        let (tx, _rx) = tokio::sync::mpsc::channel(16);
        router.dispatch(Request { jsonrpc: "2.0".into(), id: json!(1), method: method.into(), params: Some(params) }, ConnectionContext::new(tx)).await
    }

    #[tokio::test]
    async fn the_queued_sub_rpcs_work_for_a_held_sub_and_are_desktop_pipe_only() {
        use crate::daemon::rpc::Transport;
        use crate::daemon::subchats::held::{self, Held, LaunchSpec};
        let _data = TempDataDir::new();
        let st = state();
        let mut router = Router::new();
        register_sub_view(&mut router, st.clone());

        let id = sub(&st, "qrpc");
        held::hold(
            &st,
            Held { sub_id: id.clone(), reason: "waiting for header".into(), after: Some("qrpc-target".into()), after_name: "header".into(), cleared: Vec::new(), launch: LaunchSpec::default() },
        )
        .unwrap();

        // A launch cannot run a `claude` in a unit test, so Start now reports why and the sub stays queued.
        let started = rpc(&router, "start_queued_sub", json!({"session_id": id})).await;
        assert!(started.error.is_some(), "the launch fails here, and the error says so instead of claiming success");
        assert!(held::is_held(&id), "a failed start keeps it queued");

        let dropped = rpc(&router, "drop_queued_sub", json!({"session_id": id})).await;
        assert!(dropped.error.is_none(), "{:?}", dropped.error);
        assert!(dropped.result.unwrap()["ok"] == json!(true));
        assert!(st.registry.get(&id).unwrap().ended_at.is_some());
        assert!(!held::is_held(&id));

        let again = rpc(&router, "drop_queued_sub", json!({"session_id": id})).await;
        assert!(again.error.is_some(), "an ended sub cannot be dropped twice");
        let bad = rpc(&router, "start_queued_sub", json!({})).await;
        assert!(bad.error.is_some(), "a request without a session id is refused");

        for method in ["start_queued_sub", "drop_queued_sub"] {
            assert!(crate::daemon::remote_transport_table::allowed(method, &Transport::Local));
            assert!(!crate::daemon::remote_transport_table::allowed(method, &Transport::Phone), "{method}: never from the phone");
            assert!(!crate::daemon::remote_transport_table::allowed(method, &Transport::PeerMachine("m".into())), "{method}: never from a peer");
        }
    }

    #[tokio::test]
    async fn list_done_history_lists_a_main_chats_finished_subs_after_their_rows_are_gone() {
        use crate::daemon::rpc::Transport;
        let _data = TempDataDir::new();
        let st = state();
        let mut router = Router::new();
        register_sub_view(&mut router, st.clone());
        st.registry.upsert_interactive("hist-main", Path::new("."), "proj", "2026-11-10T00:00:00Z");
        let root = crate::settings::paths::data_dir().unwrap().join("subchats");
        std::fs::create_dir_all(&root).unwrap();
        // Two subs the registry no longer holds, as after the 12 hour auto-close.
        let card = |id: &str, ts: i64| json!({"id": format!("finish-{id}"), "ts": ts, "kind": "finish", "sub_id": id, "sub_name": id, "verdict": "Built"});
        std::fs::write(root.join("hist-main.cards.jsonl"), format!("{}\n{}\n", card("older", 1_000), card("newer", 2_000))).unwrap();

        let got = rpc(&router, "list_done_history", json!({"session_id": "hist-main"})).await.result.unwrap();
        assert_eq!((got["total"].as_u64(), got["subs"][0]["sub_id"].as_str(), got["subs"][1]["sub_id"].as_str()), (Some(2), Some("newer"), Some("older")), "{got}");
        let short = rpc(&router, "list_done_history", json!({"session_id": "hist-main", "limit": 1})).await.result.unwrap();
        assert_eq!((short["total"].as_u64(), short["subs"].as_array().unwrap().len()), (Some(2), 1), "{short}");
        assert!(crate::daemon::remote_transport_table::allowed("list_done_history", &Transport::Phone));
        assert!(crate::daemon::remote_transport_table::allowed("list_done_history", &Transport::PeerMachine("x".into())));
    }

    #[tokio::test]
    async fn list_chat_questions_names_what_was_asked_answered_skipped_and_still_open() {
        use crate::daemon::rpc::Transport;
        let _data = TempDataDir::new();
        let st = state();
        let mut router = Router::new();
        register_sub_view(&mut router, st.clone());
        let dir = tempfile::tempdir().unwrap();
        let transcript = dir.path().join("t.jsonl");
        let ask = |id: &str, min: u32, q: &str| json!({"type": "assistant", "timestamp": format!("2026-12-02T10:0{min}:00.000Z"), "message": {"content": [
            {"type": "tool_use", "id": id, "name": "mcp__cc_conductor__ask_user_question", "input": {"questions": [{"question": q}]}}]}});
        let answer = json!({"type": "user", "timestamp": "2026-12-02T10:05:00.000Z", "message": {"content": "<auq-answer id=\"toolu_a\"/>User answered the question(s):\nQ: Answered?\nA: Yes"}});
        let lines = [ask("toolu_a", 1, "Answered?"), answer, ask("toolu_b", 6, "Open?")];
        std::fs::write(&transcript, lines.iter().map(|l| format!("{l}\n")).collect::<String>()).unwrap();
        let id = sub(&st, "asks");
        crate::daemon::subchats::remote::test_support::plant(&id, &transcript, dir.path());
        st.add_prompt("toolu_b", "question-requested", json!({"session_id": id}), false).await;

        let got = rpc(&router, "list_chat_questions", json!({"session_id": id})).await.result.unwrap();
        let rows = got["questions"].as_array().unwrap();
        assert_eq!(rows.len(), 2, "{got}");
        assert_eq!((rows[0]["question"].as_str(), rows[0]["state"].as_str()), (Some("Open?"), Some("open")));
        assert_eq!((rows[1]["answer"].as_str(), rows[1]["state"].as_str()), (Some("Yes"), Some("answered")));
        assert!(rows[1]["answered_at_ms"].as_i64().unwrap() > rows[1]["asked_at_ms"].as_i64().unwrap());

        let none = rpc(&router, "list_chat_questions", json!({"session_id": "never-a-chat"})).await.result.unwrap();
        assert_eq!(none["questions"], json!([]));
        assert!(crate::daemon::remote_transport_table::allowed("list_chat_questions", &Transport::Phone));
        assert!(crate::daemon::remote_transport_table::allowed("list_chat_questions", &Transport::PeerMachine("x".into())));
    }

    #[tokio::test]
    async fn only_a_sub_can_be_pinned() {
        let _data = TempDataDir::new();
        let st = state();
        st.registry.upsert_interactive("plain-pin", Path::new("."), "proj", "2026-11-10T00:00:00Z");
        assert!(set_pinned(&st, "plain-pin", true).unwrap_err().contains("not a sub"));
        assert!(set_pinned(&st, "ghost-pin", true).unwrap_err().contains("unknown session"));
    }
}
