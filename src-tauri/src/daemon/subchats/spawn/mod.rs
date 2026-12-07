//! The rules a mode-on `spawn_chat` obeys before a sub exists: the brief, the
//! tier, the known-project allowlist, the cap of ten started subs and the depth
//! limit. `spawn_chat`'s own module runs the spawn; this is only the decision.

mod cap;
mod route;

use super::brief::{feature_arg, first_message, gate_brief, validate, SubchatArgs};
use crate::daemon::state::DaemonState;
use crate::sessions::chat_config::ChatConfig;
use crate::settings::identity::project_key;
use crate::types::Instance;
use cap::reserve;
pub use cap::{mark_as_sub, running_subs, started_subs, HoldPlan, SubPlan, MAX_RUNNING};

/// A sub with no model named opens here. Joe 2026-11-17 (pc-1772): an omitted effort
/// is medium, so the main chat picks high only when the job earns it.
const DEFAULT_MODEL: &str = "sonnet";
const DEFAULT_EFFORT: &str = "medium";

/// Said when a sub tries to respawn or to book a chat. Depth is 1 on purpose: a
/// chat under a sub would hide work two levels from Joe. The one start a sub has
/// is a sibling under its main chat (`super::sibling_spawn`).
pub const DEPTH_REFUSAL: &str =
    "A sub cannot respawn or schedule a chat, and no chat starts under a sub. When Joe tells you to start one, spawn_chat makes a sibling under your main chat. Otherwise do the work in this chat, or finish and report that it needs more jobs.";

/// The error text for a pair that is no tier. Medium is what a sub that edits files
/// runs at unless it earns high: thinking is the biggest share of a week's output
/// tokens (usage audit 2026-11-25), so high is for the jobs named here.
const TIERS: &str = "sonnet at medium effort (the default, also for a sub that edits files: a clear spec, a rename, a version bump, docs, tests to a plan), sonnet at high effort (only an unknown-cause bug, concurrency or lifecycle, security or data-loss code, and a gate), or opus at high effort (a read-only sub only: a plan, a design, an audit, a review)";

/// Said when an Opus sub is asked to edit files. Joe's call 2026-11-13: Opus is
/// worth its 2x as planner, designer and checker, while Sonnet implements.
pub(super) const OPUS_WRITER_REFUSAL: &str = "An Opus sub cannot edit files: Opus costs twice what Sonnet does and earns it on planning, design and review, not on implementing. Use sonnet at medium effort for this job (high only for an unknown-cause bug, concurrency, security or data-loss code). If it needs a plan first, spawn a read-only Opus sub for the plan (writes false), then a Sonnet sub to carry it out.";

pub(super) fn label(i: &Instance) -> String {
    i.name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| i.session_id.chars().take(8).collect())
}

/// The explicit model and effort for a sub. Both are passed on to the spawn so
/// `resolve_model_effort` never reaches for the project default; an omitted one
/// takes the Sonnet-medium default (Opus has only high, so an Opus sub with
/// no effort is Opus high). Only the three tiers Joe chose pass: Sonnet at
/// medium, Sonnet at high, Opus at high. A full model id counts as its family, so
/// `claude-opus-4-8` is Opus. The effort comes back lower-cased because the spawn
/// compares it exactly. `writes` is whether the sub edits files: Opus is refused
/// for a writer.
pub fn resolve_tier(model: Option<&str>, effort: Option<&str>, writes: bool) -> Result<(String, String), String> {
    let pick = |v: Option<&str>, default: &str| {
        v.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(default).to_string()
    };
    let model = pick(model, DEFAULT_MODEL);
    let family = model.to_ascii_lowercase();
    let default_effort = if family.contains("opus") { "high" } else { DEFAULT_EFFORT };
    let effort = pick(effort, default_effort).to_ascii_lowercase();
    let allowed = if family.contains("sonnet") {
        matches!(effort.as_str(), "medium" | "high")
    } else if family.contains("opus") {
        effort == "high"
    } else {
        false
    };
    if !allowed {
        let why = if family.contains("haiku") { "Subs never run on haiku. " } else { "" };
        return Err(format!("{why}{model} at {effort} effort is not a sub tier. Pick one of the three tiers: {TIERS}."));
    }
    if writes && family.contains("opus") {
        return Err(OPUS_WRITER_REFUSAL.to_string());
    }
    Ok((model, effort))
}

/// `Ok` when `target` (a chat's directory) is in the main chat's own project.
/// `caller_cwd` is the main chat's own directory.
pub fn check_same_project(caller_cwd: &std::path::Path, target: &std::path::Path) -> Result<(), String> {
    if project_key(caller_cwd) == project_key(target) {
        return Ok(());
    }
    Err(other_project_refusal(caller_cwd))
}

/// "Move into main chat" adopts a chat from the main chat's own project or from
/// any project the app already knows, the same reach a fresh sub has in `plan`
/// (both go through `resolve_target_cwd`).
pub fn check_adoptable_project(state: &DaemonState, caller_cwd: &std::path::Path, target: &std::path::Path) -> Result<(), String> {
    check_same_project(caller_cwd, target).or_else(|refusal| {
        crate::daemon::methods::spawn_chat::resolve_target_cwd(caller_cwd, target, &state.settings.snapshot().projects)
            .map(|_| ())
            .map_err(|_| refusal)
    })
}

/// Said when a chat's folder is neither the main chat's project nor a known one.
/// Joe is the one moving the chat in, so it says which projects work and how to
/// make a project known, not whom to ask.
fn other_project_refusal(caller_cwd: &std::path::Path) -> String {
    format!(
        "A chat can join as a sub from this chat's own project ({}) or a project Conductor already knows, and this one is neither. Open its project in Conductor first, or leave the chat in the sidebar.",
        caller_cwd.display()
    )
}

/// A sub's folder must be this chat's own or a project the app already knows,
/// never an arbitrary path (the same allowlist as a plain `spawn_chat`).
fn unknown_project_refusal(caller_cwd: &std::path::Path, requested: &str) -> String {
    format!(
        "A sub runs in this chat's own project ({}) or a project Conductor already knows, and {requested} is neither. Ask Joe to open that project in Conductor first, or pass plain=true to open an ordinary chat there instead.",
        caller_cwd.display()
    )
}

/// Said when a mode-on main chat asks for `plain: true` in its own project: a plain
/// chat there is only for another project (Joe, 2026-12-07), work in this one is a sub.
fn plain_in_own_project_refusal(caller_cwd: &std::path::Path) -> String {
    format!(
        "A plain chat is only for a different project, and {} is this chat's own. Hand the job to a sub instead: drop plain and pass the brief fields (name, task, goal, done_when, writes, plus files when it writes).",
        caller_cwd.display()
    )
}

/// Said when `plain: true` comes with a field that only a sub has.
pub const PLAIN_WITH_SUB_FIELDS: &str = "plain: true opens an ordinary chat, so gate and after (which only a sub has) must be left out. Drop them, or drop plain to start a sub.";

/// `Err` when `caller` is itself a sub: nothing is spawned or respawned under one.
/// A sub's `spawn_chat` never reaches this as the caller (`sibling_spawn`).
pub fn refuse_sub_caller(state: &DaemonState, caller: &str) -> Result<(), String> {
    match state.registry.get(caller) {
        Some(i) if super::is_sub(&i) => Err(DEPTH_REFUSAL.to_string()),
        _ => Ok(()),
    }
}

/// Said when a gate is asked to run on another machine.
pub const REMOTE_GATE_REFUSAL: &str =
    "A gate sub always runs on the machine this chat is on: it pushes from this chat's checkout. Run the gate here (leave machine out).";

/// Where a planned sub will run: here, in a project folder, or on a paired
/// machine whose folder the host picks (`remote::spawn`).
enum Place<'a> {
    Here(&'a str),
    Machine,
}

/// Decides whether this `spawn_chat` makes a sub and, if so, whether it may.
/// `Ok(None)` means an ordinary chat: the caller is unknown (the normal path
/// reports that), or its mode is off. A `machine` spawn goes to [`plan_remote`].
/// `accounts` is injected so a test touches no accounts file.
pub fn plan(
    state: &DaemonState,
    caller_id: &str,
    inherited: &ChatConfig,
    cwd: &str,
    prompt: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    name: Option<&str>,
    args: &SubchatArgs,
    accounts: &[crate::accounts::Account],
) -> Result<Option<SubPlan>, String> {
    plan_at(state, caller_id, inherited, Place::Here(cwd), prompt, model, effort, name, args, accounts)
}

/// [`plan`] for a `spawn_chat` that names a `machine`: the same brief, tier, name
/// and cap rules, with the cap counting the main chat's subs on every machine. The
/// project folder is not resolved here (it is on the other machine), and a gate is
/// refused, since it pushes from the checkout of the machine the main chat is on. An
/// `after` is held: the hold stays on this machine, the host registers the sub waiting.
pub fn plan_remote(
    state: &DaemonState,
    caller_id: &str,
    inherited: &ChatConfig,
    prompt: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    name: Option<&str>,
    args: &SubchatArgs,
    accounts: &[crate::accounts::Account],
) -> Result<Option<SubPlan>, String> {
    plan_at(state, caller_id, inherited, Place::Machine, prompt, model, effort, name, args, accounts)
}

fn plan_at(
    state: &DaemonState,
    caller_id: &str,
    inherited: &ChatConfig,
    place: Place<'_>,
    prompt: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    name: Option<&str>,
    args: &SubchatArgs,
    accounts: &[crate::accounts::Account],
) -> Result<Option<SubPlan>, String> {
    let Some(caller) = state.registry.get(caller_id) else { return Ok(None) };
    // A put-away main chat starts no sub, whatever reaches this door (a peer's call, a
    // call that raced the pause).
    if super::put_away::is_gated(state, caller_id) {
        return Err(super::put_away::refusal(caller_id));
    }
    let gate = args.gate == Some(true);
    if !inherited.subchats_on {
        // Every other brief field does nothing here; `gate` is the one that would
        // otherwise be dropped silently and leave a chat believing a push gate ran
        // hidden when it started a visible chat.
        if gate {
            return Err(GATE_MODE_OFF.to_string());
        }
        return Ok(None);
    }
    // An ordinary chat: the normal spawn path applies its own project allowlist
    // and account rules, exactly as for a chat with the mode off.
    if args.plain == Some(true) {
        let has_after = args.after.as_deref().is_some_and(|a| !a.trim().is_empty());
        if gate || has_after {
            return Err(PLAIN_WITH_SUB_FIELDS.to_string());
        }
        // A folder the allowlist rejects is left to the normal spawn path's own refusal.
        if let Place::Here(cwd) = place {
            let known = state.settings.snapshot().projects;
            let target = crate::daemon::methods::spawn_chat::resolve_target_cwd(&caller.cwd, std::path::Path::new(cwd), &known);
            if target.is_ok_and(|t| check_same_project(&caller.cwd, &t).is_ok()) {
                return Err(plain_in_own_project_refusal(&caller.cwd));
            }
        }
        return Ok(None);
    }
    // The mode refuses an API-credit chat when it is turned on, but the account
    // can change under a chat that already has it on.
    let account = Some(inherited.account_id.as_str()).filter(|a| !a.is_empty());
    if let Some(reason) = super::refusal_for_account(account, accounts) {
        return Err(reason.to_string());
    }
    // Before the brief: a thin brief aimed at an unknown folder should hear that
    // the folder is the problem, since filling in the brief would not help. A sub
    // may run in a project other than its main chat's: every later step (writer
    // slot, worktree, checks, gate push) reads the sub's own folder, and its
    // cards route by parent id, so only the allowlist matters here.
    let target = match place {
        Place::Here(cwd) => Some(
            crate::daemon::methods::spawn_chat::resolve_target_cwd(&caller.cwd, std::path::Path::new(cwd), &state.settings.snapshot().projects)
                .map_err(|_| unknown_project_refusal(&caller.cwd, cwd))?,
        ),
        Place::Machine => None,
    };
    if target.is_none() && gate {
        return Err(REMOTE_GATE_REFUSAL.to_string());
    }
    let mut brief = if gate {
        let mut brief = gate_brief(prompt, caller_id)?;
        brief.feature = match feature_arg(args.feature.as_deref())? {
            Some(named) => Some(named),
            None => shared_feature(state, caller_id, args.after.as_deref()),
        };
        if let Some(target) = &target {
            refuse_second_gate(state, caller_id, target)?;
        }
        brief
    } else {
        let brief = validate(name, args, caller_id)?;
        refuse_duplicate_name(state, caller_id, name)?;
        brief
    };
    brief.prompt = prompt.filter(|p| !p.trim().is_empty()).map(str::to_string);
    // A gate is judgement over code-check: Sonnet high, not the omitted-effort default.
    let effort = if gate { effort.map(str::trim).filter(|e| !e.is_empty()).or(Some("high")) } else { effort };
    let (model, effort, account_id, routing) = match &target {
        // A rule names an account of THIS machine, so a sub placed on another one
        // (`Place::Machine`) keeps the plain tier rules and its host's own defaults.
        Some(target) => {
            let kind = route::route_kind_for_sub(brief.writes, gate);
            let routed = route::route_sub(state, inherited, target, kind, brief.writes, gate, model, effort, accounts)?;
            (routed.model, routed.effort, routed.account_id, routed.applied)
        }
        None => {
            let (m, e) = resolve_tier(model, effort, brief.writes)?;
            (m, e, None, None)
        }
    };
    let hold = match args.after.as_deref().map(str::trim).filter(|a| !a.is_empty()) {
        Some(query) => {
            let names = super::brief::after_names(query);
            brief.after = Some(names.join("\n"));
            super::held::plan_after_all(state, caller_id, &names)?
        }
        None => None,
    };
    let continue_from = match args.continue_from.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
        Some(name) => Some(resolve_continue_from(state, caller_id, name, &brief, target.is_some(), hold.is_some())?),
        None => None,
    };
    brief.carries_on = continue_from.as_ref().map(|old_id| super::brief::CarriedOn {
        name: super::wake::safe_name(&super::decisions::sub_name(state, old_id)),
        id: old_id.chars().take(8).collect(),
    });
    let reservation = reserve(state, caller_id)?;
    // `None` is a gate without a prompt, which `gate_brief` already refused.
    let first_message = first_message(&brief).unwrap_or_default();
    Ok(Some(SubPlan {
        parent: caller_id.to_string(),
        brief,
        first_message,
        model,
        effort,
        hold,
        continue_from,
        account_id,
        routing,
        reservation: Some(reservation),
    }))
}

/// The feature of a gate that named none: the one every sub it waits for shares, so the
/// push draws on that job's line. A gate over several jobs, or over a sub whose brief is
/// not on this machine, keeps its own line.
fn shared_feature(state: &DaemonState, parent: &str, after: Option<&str>) -> Option<String> {
    let names = super::brief::after_names(after?);
    let subs = super::held::subs_of(state, parent);
    let mut shared: Option<String> = None;
    for name in &names {
        let target = super::tool::resolve(&subs, name).ok()?;
        let feature = crate::sessions::chat_config::get(&target.session_id)?.subchat?.feature?;
        match &shared {
            Some(first) if first.to_lowercase() != feature.to_lowercase() => return None,
            Some(_) => {}
            None => shared = Some(feature),
        }
    }
    shared
}

/// The id of the sub `continue_from` names, or the refusal. Only an idle writing
/// sub of this main chat can be continued: its work in progress is committed from
/// outside, which would race a turn that is still editing the files.
fn resolve_continue_from(
    state: &DaemonState,
    caller_id: &str,
    name: &str,
    brief: &super::brief::SubchatBrief,
    here: bool,
    held: bool,
) -> Result<String, String> {
    if !here || held {
        return Err("continue_from works for a sub on this machine that starts at once: leave out machine and after.".to_string());
    }
    if !brief.writes || brief.gate {
        return Err("continue_from carries a writing sub's work forward: set writes true (it is not for a read-only sub or a gate).".to_string());
    }
    let wanted = name.to_lowercase();
    let old = live_subs(state, caller_id)
        .into_iter()
        .find(|i| label(i).to_lowercase() == wanted)
        .ok_or_else(|| format!("continue_from names no sub of this chat called \"{name}\". Its subs: {}.", live_sub_names(state, caller_id).join(", ")))?;
    match super::tool::status_word(&old) {
        "idle" | "finished" | "paused" => Ok(old.session_id),
        other => Err(format!(
            "Sub \"{name}\" is {other}, so its work cannot be carried on yet: let it finish its turn (subchat status shows when), then spawn again."
        )),
    }
}

/// Said when `gate: true` comes from a chat whose mode is off.
pub const GATE_MODE_OFF: &str = "gate: true starts a hidden gate sub, which only a chat with Use subchats on can do. Run the push gate in this chat, or spawn the gate chat without gate.";

/// The subs a parent can still address by name: running, queued and finished
/// ones (a finished one wakes on a follow-up); an ended one is gone.
fn live_subs(state: &DaemonState, parent: &str) -> Vec<Instance> {
    state
        .registry
        .list()
        .into_iter()
        .filter(|i| i.subchat_of.as_deref() == Some(parent) && i.ended_at.is_none() && i.end_reason.is_none())
        .collect()
}

/// The names `live_subs` answer to, trimmed and lower-cased the way the name
/// match below compares them, for a caller picking a name that is still free.
pub fn live_sub_names(state: &DaemonState, parent: &str) -> Vec<String> {
    let mut names: Vec<String> = live_subs(state, parent).iter().map(|i| label(i).trim().to_lowercase()).collect();
    names.extend(live_remote_subs(parent).into_iter().map(|s| s.name.trim().to_lowercase()).filter(|n| !n.is_empty()));
    names
}

/// The subs `parent` runs on other machines that a name can still reach: not ended.
fn live_remote_subs(parent: &str) -> Vec<super::remote::records::RemoteSub> {
    super::remote::records::of_main(parent).into_iter().filter(|s| s.state != super::remote::records::RemoteState::Ended).collect()
}

/// A name is how the main chat addresses a sub (`subchat send`, `after`), so one
/// parent never has two live subs answering to it. The match ignores case and
/// surrounding blanks, as the tool's own lookup does.
fn refuse_duplicate_name(state: &DaemonState, parent: &str, name: Option<&str>) -> Result<(), String> {
    let wanted = name.map(|n| n.trim().to_lowercase()).filter(|n| !n.is_empty());
    let Some(wanted) = wanted else { return Ok(()) };
    let mut same: Vec<String> = live_subs(state, parent)
        .into_iter()
        .filter(|i| label(i).trim().to_lowercase() == wanted)
        .map(|i| format!("{} ({})", label(&i), if i.subchat_finished { "finished" } else { "running" }))
        .collect();
    same.extend(
        live_remote_subs(parent)
            .into_iter()
            .filter(|s| s.name.trim().to_lowercase() == wanted)
            .map(|s| format!("{} ({} on another machine)", s.name.trim(), if s.state == super::remote::records::RemoteState::Finished { "finished" } else { "running" })),
    );
    if same.is_empty() {
        return Ok(());
    }
    Err(format!(
        "A sub with the name {} already exists in this chat: {}. A name is how you address a sub, so two cannot share one. Pick another name for this job, or hand it to that sub with the subchat tool.",
        name.unwrap_or_default().trim(),
        same.join(", ")
    ))
}

/// A parent has one gate per project at a time: two would race on the same push
/// and on the repo's writer slot. Gates in different projects push different
/// repos, so a hub chat may run one in each. `Err` names the running one.
fn refuse_second_gate(state: &DaemonState, parent: &str, target: &std::path::Path) -> Result<(), String> {
    let key = project_key(target);
    let same_project = |i: &Instance| project_key(&i.cwd) == key;
    match running_subs(&state.registry, parent).into_iter().find(|i| super::is_gate(&i.session_id) && same_project(i)) {
        Some(running) => Err(format!(
            "This chat already has a gate sub running for this project ({}). A push has one gate at a time: wait for it to finish, or hand Joe's request to it with the subchat tool.",
            label(&running)
        )),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::types::Settings;
    use std::sync::Arc;

    fn state() -> Arc<DaemonState> {
        DaemonState::new(new_session_map(), SettingsCache::new(Settings::default()))
    }

    fn cwd() -> std::path::PathBuf {
        std::env::current_dir().unwrap()
    }

    fn row(st: &DaemonState, id: &str) {
        st.registry.upsert_interactive(id, &cwd(), "proj", "2026-11-05T00:00:00Z");
    }

    /// A started sub: busy, so the cap reads it as having a process.
    fn sub_row(st: &DaemonState, id: &str, parent: &str, name: &str) {
        row(st, id);
        st.registry.set_subchat_of(id, Some(parent.into()));
        st.registry.set_name(id, name.into());
        st.registry.set_busy(id, true);
    }

    /// A sub row that never started: no child, no transcript, busy never set.
    fn ghost_row(st: &DaemonState, id: &str, parent: &str, name: &str) {
        row(st, id);
        st.registry.set_subchat_of(id, Some(parent.into()));
        st.registry.set_name(id, name.into());
    }

    fn on() -> ChatConfig {
        ChatConfig { subchats_on: true, ..Default::default() }
    }

    fn complete() -> SubchatArgs {
        SubchatArgs {
            task: Some("t".into()),
            goal: Some("g".into()),
            done_when: Some("d".into()),
            writes: Some(false),
            ..Default::default()
        }
    }

    fn plan_for(st: &DaemonState, cfg: &ChatConfig, name: Option<&str>, args: &SubchatArgs) -> Result<Option<SubPlan>, String> {
        plan_as(st, "main", cfg, name, args)
    }

    /// The cap reservations live in a process-wide map keyed by parent id, so a
    /// test that holds plans open uses its own parent id and cannot make a
    /// parallel test see a full cap.
    fn plan_as(st: &DaemonState, parent: &str, cfg: &ChatConfig, name: Option<&str>, args: &SubchatArgs) -> Result<Option<SubPlan>, String> {
        let here = cwd();
        plan(st, parent, cfg, &here.to_string_lossy(), None, None, None, name, args, &[])
    }

    #[test]
    fn mode_off_makes_a_normal_chat_and_ignores_the_brief_fields() {
        let st = state();
        row(&st, "main");
        assert!(plan_for(&st, &ChatConfig::default(), None, &SubchatArgs::default()).unwrap().is_none());
        assert!(plan_for(&st, &ChatConfig::default(), Some("x"), &complete()).unwrap().is_none());
    }

    #[test]
    fn an_unknown_caller_falls_through_to_the_normal_path() {
        let st = state();
        assert!(plan_for(&st, &on(), Some("x"), &complete()).unwrap().is_none());
    }

    #[test]
    fn mode_on_refuses_a_thin_brief_naming_every_missing_field() {
        let st = state();
        row(&st, "main");
        let err = plan_for(&st, &on(), None, &SubchatArgs::default()).err().expect("refused");
        for f in ["name", "task", "goal", "done_when", "writes"] {
            assert!(err.contains(f), "{f} not named: {err}");
        }
    }

    #[test]
    fn mode_on_with_a_complete_brief_plans_a_sub_on_the_default_tier() {
        let st = state();
        row(&st, "main");
        let p = plan_for(&st, &on(), Some("header"), &complete()).unwrap().expect("a sub");
        assert_eq!(p.parent, "main");
        assert_eq!((p.model.as_str(), p.effort.as_str()), ("sonnet", "medium"));
        assert!(p.first_message.contains("Never weaken a test"), "{}", p.first_message);
    }

    #[test]
    fn the_extra_prompt_rides_under_the_brief() {
        let st = state();
        row(&st, "main");
        let here = cwd();
        let p = plan(&st, "main", &on(), &here.to_string_lossy(), Some("also read X"), None, None, Some("n"), &complete(), &[])
            .unwrap()
            .unwrap();
        assert!(p.first_message.contains("also read X"));
        assert_eq!(p.brief.prompt.as_deref(), Some("also read X"), "kept for a rebuild of a lost hold");
        assert!(p.first_message.find("Job:").unwrap() < p.first_message.find("also read X").unwrap());
    }

    /// The tier text no longer sends every writer to high: the audit found thinking
    /// is 38% of output, and "every job that edits files" is what steered writers there.
    #[test]
    fn the_tier_text_defaults_writers_to_medium_and_names_the_high_cases() {
        let err = resolve_tier(Some("haiku"), None, false).unwrap_err();
        assert!(!err.contains("every job that edits files"), "{err}");
        assert!(err.contains("also for a sub that edits files"), "{err}");
        for high in ["unknown-cause bug", "concurrency", "security", "data-loss", "gate"] {
            assert!(err.contains(high), "high is named for {high}: {err}");
        }
        let refusal = resolve_tier(Some("opus"), Some("high"), true).unwrap_err();
        assert!(refusal.contains("sonnet at medium effort") && !refusal.contains("Use sonnet at high effort"), "{refusal}");
        // A writer that names no effort runs at medium, and only a gate is pinned high.
        assert_eq!(resolve_tier(None, None, true).unwrap(), ("sonnet".to_string(), "medium".to_string()));
    }

    #[test]
    fn haiku_is_refused_with_the_three_tiers() {
        let err = resolve_tier(Some("haiku"), None, false).unwrap_err();
        assert!(err.contains("sonnet at medium") && err.contains("sonnet at high") && err.contains("opus at high"), "{err}");
        assert!(resolve_tier(Some("claude-haiku-4-5"), Some("low"), false).is_err());
        assert_eq!(resolve_tier(Some("opus"), Some("high"), false).unwrap(), ("opus".to_string(), "high".to_string()));
    }

    #[test]
    fn opus_is_for_a_read_only_sub_and_a_writer_is_sent_to_sonnet() {
        let err = resolve_tier(Some("opus"), Some("high"), true).unwrap_err();
        assert!(err.contains("Opus sub cannot edit files") && err.contains("sonnet at medium effort"), "{err}");
        assert!(resolve_tier(Some("claude-opus-4-8"), None, true).is_err(), "a full id counts as its family");
        assert!(resolve_tier(Some("opus"), Some("high"), false).is_ok(), "a read-only plan or review sub may use Opus");
        assert!(resolve_tier(Some("sonnet"), Some("high"), true).is_ok());
        assert!(resolve_tier(None, None, true).is_ok(), "an omitted tier is Sonnet, so a writer needs no model");
    }

    #[test]
    fn a_planned_opus_writer_is_refused_and_an_opus_reader_is_planned() {
        let st = state();
        row(&st, "main");
        let here = cwd();
        let mut writer = complete();
        writer.writes = Some(true);
        writer.files = Some(vec!["src/a.rs".into()]);
        let err = plan(&st, "main", &on(), &here.to_string_lossy(), None, Some("opus"), Some("high"), Some("w"), &writer, &[])
            .err()
            .expect("an Opus writer is refused");
        assert!(err.contains("Opus sub cannot edit files"), "{err}");
        let p = plan(&st, "main", &on(), &here.to_string_lossy(), None, Some("opus"), Some("high"), Some("r"), &complete(), &[])
            .unwrap()
            .expect("a read-only Opus sub");
        assert_eq!(p.model, "opus");
    }

    fn pair(m: &str, e: &str) -> (String, String) {
        (m.to_string(), e.to_string())
    }

    #[test]
    fn each_of_the_three_tiers_is_allowed_and_a_full_model_id_counts_as_its_family() {
        for (m, e) in [
            ("sonnet", "medium"),
            ("sonnet", "high"),
            ("opus", "high"),
            ("claude-sonnet-4-5", "high"),
            ("claude-opus-4-8", "high"),
            ("claude-sonnet-4-5", "MEDIUM"),
        ] {
            // The effort comes back lower-cased: the spawn compares it exactly.
            assert_eq!(resolve_tier(Some(m), Some(e), false).unwrap(), pair(m, &e.to_ascii_lowercase()), "{m} {e}");
        }
        // An omitted half takes its default, and the pair is still checked.
        assert_eq!(resolve_tier(Some("opus"), None, false).unwrap(), pair("opus", "high"), "Opus has only high");
        assert_eq!(resolve_tier(None, Some("medium"), false).unwrap(), pair("sonnet", "medium"));
    }

    #[test]
    fn a_pair_outside_the_three_tiers_is_refused_naming_them() {
        for (m, e) in [
            (Some("opus"), Some("medium")),
            (Some("opus"), Some("low")),
            (Some("opus"), Some("max")),
            (Some("sonnet"), Some("low")),
            (Some("sonnet"), Some("xhigh")),
            (Some("claude-sonnet-4-5"), Some("max")),
            (Some("fable"), Some("high")),
            (Some("some-other-model"), None),
            (None, Some("max")),
        ] {
            let err = resolve_tier(m, e, false).expect_err(&format!("{m:?} {e:?} must be refused"));
            assert!(
                err.contains("sonnet at medium") && err.contains("sonnet at high") && err.contains("opus at high"),
                "{m:?} {e:?}: {err}"
            );
        }
    }

    #[test]
    fn an_omitted_tier_is_sonnet_medium_not_the_project_default() {
        assert_eq!(resolve_tier(None, None, false).unwrap(), ("sonnet".to_string(), "medium".to_string()));
        assert_eq!(resolve_tier(Some("  "), Some(""), false).unwrap(), ("sonnet".to_string(), "medium".to_string()));
        // Passed on explicitly, `resolve_model_effort` takes them over the project default.
        let mut settings = Settings::default();
        settings.extra.insert("defaultModel".into(), serde_json::json!("fable"));
        let st = DaemonState::new(new_session_map(), SettingsCache::new(settings));
        let (m, e) = resolve_tier(None, None, false).unwrap();
        let got = crate::daemon::methods::spawn_chat::resolve_model_effort(
            &st, &cwd(), Some(&m), Some(&e), &ChatConfig::default(), false,
        );
        assert_eq!(got, ("sonnet".to_string(), "medium".to_string()));
    }

    /// `plan` writes this sentence before the worktree step runs, and that step can fall back to
    /// the main checkout (no worktree, so no WIP commit on the new branch), so the sentence must
    /// not say the commit exists: it says what to check and where the work stays if it is absent.
    #[test]
    fn the_message_of_a_continuing_sub_does_not_claim_a_wip_commit_it_may_not_have() {
        let st = state();
        row(&st, "cf-main");
        ghost_row(&st, "cf-old", "cf-main", "old");
        let args = SubchatArgs { continue_from: Some("old".into()), writes: Some(true), files: Some(vec!["a.rs".into()]), ..complete() };
        let plan = plan_as(&st, "cf-main", &on(), Some("new"), &args).unwrap().expect("a sub");
        assert_eq!(plan.continue_from.as_deref(), Some("cf-old"));
        let m = &plan.first_message;
        assert!(m.contains("You carry on the work of sub \"old\""), "{m}");
        assert!(!m.contains("are committed as a WIP commit at the tip of your branch"), "an unconditional claim: {m}");
        assert!(m.contains("If your branch starts from its unfinished edits"), "{m}");
        assert!(m.contains("If git log shows no such commit") && m.contains("git worktree list"), "says where the work is when it was not carried: {m}");
    }

    fn plan_on_machine(st: &DaemonState, parent: &str, cfg: &ChatConfig, name: Option<&str>, args: &SubchatArgs) -> Result<Option<SubPlan>, String> {
        plan_remote(st, parent, cfg, None, None, None, name, args, &[])
    }

    #[test]
    fn a_sub_for_another_machine_is_planned_without_resolving_a_folder_here() {
        let st = state();
        row(&st, "rm-main");
        let p = plan_on_machine(&st, "rm-main", &on(), Some("port"), &complete()).unwrap().expect("a sub");
        assert_eq!((p.parent.as_str(), p.model.as_str(), p.effort.as_str()), ("rm-main", "sonnet", "medium"));
        assert!(p.first_message.contains("Job: t"), "{}", p.first_message);
        // The same brief rules apply as for a local sub.
        let err = plan_on_machine(&st, "rm-main", &on(), None, &SubchatArgs::default()).err().expect("thin brief");
        assert!(err.contains("done_when"), "{err}");
        assert!(plan_on_machine(&st, "rm-main", &ChatConfig::default(), Some("x"), &complete()).unwrap().is_none(), "mode off: the plain forward");
        let plain = SubchatArgs { plain: Some(true), ..complete() };
        assert!(plan_on_machine(&st, "rm-main", &on(), Some("x"), &plain).unwrap().is_none(), "plain: the plain forward");
        let mut writer = complete();
        writer.writes = Some(true);
        writer.files = Some(vec!["a.rs".into()]);
        let opus = plan_remote(&st, "rm-main", &on(), None, Some("opus"), Some("high"), Some("w"), &writer, &[]).err().expect("tier rules apply");
        assert!(opus.contains("Opus sub cannot edit files"), "{opus}");
    }

    #[test]
    fn a_gate_cannot_run_on_another_machine() {
        let st = state();
        row(&st, "rg-main");
        let gate = SubchatArgs { gate: Some(true), ..Default::default() };
        let err = plan_remote(&st, "rg-main", &on(), Some("push it"), None, None, None, &gate, &[]).err().expect("refused");
        assert_eq!(err, REMOTE_GATE_REFUSAL);
    }

    /// An `after` for another machine is held like a local one, and a name that only a
    /// sub on a paired machine answers to is a target too.
    #[test]
    fn an_after_for_another_machine_holds_the_plan_and_reads_a_remote_target() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        row(&st, "ra-main");
        sub_row(&st, "ra-local", "ra-main", "header");
        let after = SubchatArgs { after: Some("header".into()), ..complete() };
        let plan = plan_on_machine(&st, "ra-main", &on(), Some("footer"), &after).unwrap().expect("a sub");
        let hold = plan.hold.as_ref().expect("it waits for the running local sub");
        assert_eq!(hold.targets, vec![("ra-local".to_string(), "header".to_string())]);
        assert_eq!(plan.brief.after.as_deref(), Some("header"));

        let remote = |state| {
            super::super::remote::records::record(super::super::remote::records::RemoteSub {
                sub_id: "ra-remote".into(),
                machine_id: "mac".into(),
                main_id: "ra-main".into(),
                name: "sidebar".into(),
                state,
                ..Default::default()
            })
            .unwrap()
        };
        remote(super::super::remote::records::RemoteState::Running);
        let after = SubchatArgs { after: Some("sidebar".into()), ..complete() };
        let plan = plan_on_machine(&st, "ra-main", &on(), Some("nav"), &after).unwrap().expect("a sub");
        assert_eq!(plan.hold.as_ref().unwrap().targets, vec![("ra-remote".to_string(), "sidebar".to_string())]);
        // A remote target that already finished clean is not waited for; one that ended blocked refuses.
        remote(super::super::remote::records::RemoteState::Finished);
        let plan = plan_on_machine(&st, "ra-main", &on(), Some("nav2"), &after).unwrap().expect("a sub");
        assert!(plan.hold.is_none(), "nothing left to wait for");
        remote(super::super::remote::records::RemoteState::Ended);
        let err = plan_on_machine(&st, "ra-main", &on(), Some("nav3"), &after).err().expect("refused");
        assert!(err.contains("ended blocked"), "{err}");
    }

    #[test]
    fn a_name_taken_by_a_sub_on_another_machine_is_refused_until_it_ends() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        row(&st, "rn-main");
        let record = |state| super::super::remote::records::record(super::super::remote::records::RemoteSub {
            sub_id: "rn-sub".into(),
            machine_id: "mac".into(),
            main_id: "rn-main".into(),
            name: "Port".into(),
            state,
            ..Default::default()
        });
        record(super::super::remote::records::RemoteState::Running).unwrap();
        let err = plan_on_machine(&st, "rn-main", &on(), Some("port"), &complete()).err().expect("name taken");
        assert!(err.contains("already exists") && err.contains("on another machine"), "{err}");
        row(&st, "other-main");
        assert!(plan_as(&st, "other-main", &on(), Some("port"), &complete()).unwrap().is_some(), "another main chat is unaffected");
        assert!(live_sub_names(&st, "rn-main").contains(&"port".to_string()));
        record(super::super::remote::records::RemoteState::Ended).unwrap();
        assert!(plan_on_machine(&st, "rn-main", &on(), Some("port"), &complete()).unwrap().is_some(), "an ended one is gone");
    }

    #[test]
    fn a_spawn_past_the_cap_is_refused_naming_the_running_subs() {
        let st = state();
        row(&st, "main");
        for n in 0..MAX_RUNNING {
            sub_row(&st, &format!("sub{n}"), "main", &format!("job-{n}"));
        }
        let err = plan_for(&st, &on(), Some("over"), &complete()).err().expect("capped");
        for n in 0..MAX_RUNNING {
            assert!(err.contains(&format!("job-{n}")), "job-{n} not named: {err}");
        }
    }

    /// 2026-11-10: five never-started rows (their hold was wiped) refused every
    /// spawn of a main chat for hours, because the cap counted rows, not processes.
    #[test]
    fn ghost_subs_do_not_count_toward_the_cap() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        row(&st, "ghost-main");
        for n in 0..MAX_RUNNING {
            ghost_row(&st, &format!("ghost{n}"), "ghost-main", &format!("lost-{n}"));
        }
        assert_eq!(running_subs(&st.registry, "ghost-main").len(), MAX_RUNNING, "they are still unfinished rows");
        assert!(started_subs(&st, "ghost-main").is_empty());
        plan_as(&st, "ghost-main", &on(), Some("fresh"), &complete()).unwrap().expect("ghosts hold no slot");
    }

    #[test]
    fn a_queued_sub_with_a_hold_does_not_count_toward_the_cap_but_a_started_one_does() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        row(&st, "q-main");
        sub_row(&st, "q-run", "q-main", "run");
        ghost_row(&st, "q-wait", "q-main", "wait");
        crate::daemon::subchats::held::hold(
            &st,
            crate::daemon::subchats::held::Held {
                sub_id: "q-wait".into(),
                reason: "waiting for run".into(),
                after: Some("q-run".into()),
                after_name: "run".into(),
                cleared: Vec::new(),
                launch: Default::default(),
            },
        )
        .unwrap();
        let started: Vec<String> = started_subs(&st, "q-main").into_iter().map(|i| i.session_id).collect();
        assert_eq!(started, vec!["q-run".to_string()]);
    }

    /// A name is how the main chat addresses a sub, so a running or a finished one
    /// blocks reusing it; an ended one is gone.
    #[test]
    fn a_name_in_use_by_a_running_or_finished_sub_is_refused_listing_them() {
        let st = state();
        row(&st, "dup-main");
        sub_row(&st, "dup-run", "dup-main", "Header");
        sub_row(&st, "dup-fin", "dup-main", "footer");
        st.registry.set_subchat_finished("dup-fin", true);
        sub_row(&st, "dup-old", "dup-main", "docs");
        st.registry.mark_ended("dup-old", crate::types::EndReason::Manual, "2026-11-05T00:00:00Z");
        sub_row(&st, "other-sub", "dup-other", "nav");

        let running = plan_as(&st, "dup-main", &on(), Some(" header "), &complete()).err().expect("refused");
        assert!(running.contains("Header (running)") && running.contains("subchat tool"), "{running}");
        let finished = plan_as(&st, "dup-main", &on(), Some("FOOTER"), &complete()).err().expect("refused");
        assert!(finished.contains("footer (finished)"), "{finished}");
        plan_as(&st, "dup-main", &on(), Some("docs"), &complete()).unwrap().expect("an ended sub's name is free");
        plan_as(&st, "dup-main", &on(), Some("nav"), &complete()).unwrap().expect("another chat's sub is not this chat's");
    }

    #[test]
    fn a_finished_or_ended_sub_does_not_count_toward_the_cap() {
        let st = state();
        row(&st, "cap-fin");
        for n in 0..MAX_RUNNING {
            sub_row(&st, &format!("sub{n}"), "cap-fin", &format!("job-{n}"));
        }
        st.registry.set_subchat_finished("sub0", true);
        assert_eq!(running_subs(&st.registry, "cap-fin").len(), MAX_RUNNING - 1);
        plan_as(&st, "cap-fin", &on(), Some("over"), &complete()).unwrap().expect("one slot free");
    }

    #[test]
    fn another_mains_subs_do_not_count() {
        let st = state();
        row(&st, "main");
        row(&st, "other");
        for n in 0..MAX_RUNNING {
            sub_row(&st, &format!("sub{n}"), "other", &format!("job-{n}"));
        }
        plan_for(&st, &on(), Some("mine"), &complete()).unwrap().expect("a separate main has its own cap");
    }

    #[test]
    fn parallel_spawns_reserve_slots_before_any_row_exists() {
        let st = state();
        row(&st, "holder-a");
        let mut held = Vec::new();
        for _ in 0..MAX_RUNNING {
            held.push(plan_as(&st, "holder-a", &on(), Some("n"), &complete()).unwrap().unwrap());
        }
        let err = plan_as(&st, "holder-a", &on(), Some("n"), &complete()).err().expect("blocked while the cap is in flight");
        assert!(err.contains("being started"), "{err}");
        held.pop().unwrap().release_slot();
        plan_as(&st, "holder-a", &on(), Some("n"), &complete()).unwrap().expect("a released slot frees the cap");
    }

    #[test]
    fn reservations_of_one_registry_do_not_count_against_another_with_the_same_parent_id() {
        let (a, b) = (state(), state());
        row(&a, "twin");
        row(&b, "twin");
        let mut held = Vec::new();
        for _ in 0..MAX_RUNNING {
            held.push(plan_as(&a, "twin", &on(), Some("n"), &complete()).unwrap().unwrap());
        }
        assert!(plan_as(&a, "twin", &on(), Some("n"), &complete()).is_err(), "a is full");
        plan_as(&b, "twin", &on(), Some("n"), &complete())
            .unwrap()
            .expect("b has its own count, so five in flight on a leave b's cap alone");
    }

    #[test]
    fn marking_a_spawned_row_sets_the_parent_link_stores_the_brief_and_frees_the_slot() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        row(&st, "holder-b");
        row(&st, "new-sub");
        st.registry.set_busy("new-sub", true);
        let mut p = plan_as(&st, "holder-b", &on(), Some("header"), &complete()).unwrap().unwrap();
        mark_as_sub(&st, "new-sub", &mut p);
        let inst = st.registry.get("new-sub").unwrap();
        assert_eq!(inst.subchat_of.as_deref(), Some("holder-b"));
        let stored = crate::sessions::chat_config::get("new-sub").unwrap().subchat.expect("brief stored");
        assert_eq!((stored.parent.as_str(), stored.task.as_str(), stored.writes), ("holder-b", "t", false));
        assert_eq!(stored.git_head_at_spawn, super::super::git::head(&inst.cwd), "the base the facts count from is stored");
        assert!(crate::sessions::chat_config::sub_session_ids().contains("new-sub"));
        // The row counts now (its child is running in production, `busy` here) and
        // the reservation is gone: 1 running + the rest in flight fills the cap, so
        // a double-counted slot would refuse the last plan.
        let mut held = Vec::new();
        for _ in 0..MAX_RUNNING - 1 {
            held.push(plan_as(&st, "holder-b", &on(), Some("n"), &complete()).unwrap().unwrap());
        }
        assert!(plan_as(&st, "holder-b", &on(), Some("n"), &complete()).is_err());
    }

    /// The message Joe gave the main chat is the first one in the new sub's record, which the sub's
    /// cards later show in their Context; a sub started on the main chat's own initiative has none.
    #[test]
    fn a_spawned_sub_starts_its_joe_record_with_the_message_the_main_chat_was_given() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        for id in ["holder-j", "new-j", "new-k"] {
            row(&st, id);
        }
        crate::sessions::chat_config::set_subchats_on("holder-j", true);
        crate::daemon::subchats::joe_message::note_sent("holder-j", "fix the footer, then the header", false, None);
        let mut p = plan_as(&st, "holder-j", &on(), Some("header"), &complete()).unwrap().unwrap();
        mark_as_sub(&st, "new-j", &mut p);
        let got: Vec<(String, String)> = crate::daemon::subchats::joe_log::read("new-j").into_iter().map(|e| (e.text, e.source)).collect();
        assert_eq!(got, [("fix the footer, then the header".to_string(), "start".to_string())]);
        crate::daemon::subchats::joe_message::note_sent("holder-j", "Sub finished", true, None);
        let mut p = plan_as(&st, "holder-j", &on(), Some("header"), &complete()).unwrap().unwrap();
        mark_as_sub(&st, "new-k", &mut p);
        assert!(crate::daemon::subchats::joe_log::read("new-k").is_empty(), "a wake cleared the slot: nothing of Joe's to record");
    }

    fn elsewhere() -> &'static str {
        if cfg!(windows) { "C:\\Windows" } else { "/etc" }
    }

    /// A state that knows one extra project, `dir`, besides the caller's own folder.
    fn state_knowing(dir: &std::path::Path) -> Arc<DaemonState> {
        let mut settings = Settings::default();
        let raw = serde_json::json!({ "id": "other", "path": dir, "name": "other", "created_at": "2026-11-05T00:00:00Z" });
        settings.projects.push(serde_json::from_value::<crate::types::ProjectConfig>(raw).unwrap());
        DaemonState::new(new_session_map(), SettingsCache::new(settings))
    }

    fn plan_in(st: &DaemonState, parent: &str, dir: &std::path::Path, prompt: Option<&str>, name: Option<&str>, args: &SubchatArgs) -> Result<Option<SubPlan>, String> {
        plan(st, parent, &on(), &dir.to_string_lossy(), prompt, None, None, name, args, &[])
    }

    #[test]
    fn a_cwd_that_is_neither_the_main_chats_nor_a_known_project_is_refused() {
        let st = state();
        row(&st, "main");
        let err = plan(&st, "main", &on(), elsewhere(), None, None, None, Some("n"), &complete(), &[]).err().expect("refused");
        assert!(err.contains("already knows"), "{err}");
    }

    #[test]
    fn the_unknown_project_refusal_points_at_ways_out_that_exist() {
        let st = state();
        row(&st, "main");
        let hit = plan(&st, "main", &on(), elsewhere(), None, None, None, Some("n"), &complete(), &[]).err().unwrap();
        assert!(hit.contains("Joe") && hit.contains("plain=true"), "{hit}");
        // Joe is the one moving a chat in, so the adoption refusal never tells the
        // caller to ask him; it says which projects do work.
        let adopt = check_same_project(std::path::Path::new("/a"), std::path::Path::new("/b")).unwrap_err();
        assert!(adopt.contains("already knows") && adopt.contains("/a"), "{adopt}");
        assert!(!adopt.contains("ask Joe") && !adopt.contains("Use subchats"), "{adopt}");
    }

    #[test]
    fn adoption_accepts_a_chat_from_a_known_project_and_refuses_an_unknown_one() {
        let other = tempfile::tempdir().unwrap();
        let st = state_knowing(other.path());
        let caller = cwd();
        assert!(check_adoptable_project(&st, &caller, other.path()).is_ok(), "a known project, like a fresh sub");
        assert!(check_adoptable_project(&st, &caller, &caller).is_ok(), "the main chat's own project");
        let err = check_adoptable_project(&st, &caller, std::path::Path::new(elsewhere())).unwrap_err();
        assert!(err.contains("already knows"), "{err}");
    }

    #[test]
    fn live_sub_names_lists_the_names_a_parent_can_still_address() {
        let st = state();
        row(&st, "ln-main");
        sub_row(&st, "ln-a", "ln-main", "  Header ");
        sub_row(&st, "ln-gone", "ln-main", "gone");
        st.registry.mark_ended("ln-gone", crate::types::EndReason::Manual, "2026-11-05T00:00:01Z");
        sub_row(&st, "ln-other", "someone-else", "elsewhere");
        assert_eq!(live_sub_names(&st, "ln-main"), vec!["header".to_string()]);
    }

    #[test]
    fn a_thin_brief_aimed_at_an_unknown_folder_gets_the_project_error_first() {
        let st = state();
        row(&st, "main");
        let err = plan(&st, "main", &on(), elsewhere(), None, None, None, None, &SubchatArgs::default(), &[])
            .err()
            .expect("refused");
        assert!(err.contains("already knows"), "{err}");
        assert!(!err.contains("done_when"), "the brief error must not win: {err}");
    }

    #[test]
    fn adopting_a_chat_from_a_different_project_is_still_refused() {
        let caller = std::path::PathBuf::from(if cfg!(windows) { "C:\\proj-a" } else { "/proj-a" });
        let other = std::path::PathBuf::from(if cfg!(windows) { "C:\\proj-b" } else { "/proj-b" });
        assert!(check_same_project(&caller, &caller).is_ok());
        let err = check_same_project(&caller, &other).unwrap_err();
        assert!(err.contains("own project"), "{err}");
    }

    // ── a sub in another known project ─────────────────────────────────────

    #[test]
    fn a_sub_may_run_in_another_known_project() {
        let other = tempfile::tempdir().unwrap();
        let st = state_knowing(other.path());
        row(&st, "xp-main");
        let p = plan_in(&st, "xp-main", other.path(), None, Some("api"), &complete()).unwrap().expect("a sub in the other project");
        assert_eq!(p.parent, "xp-main", "its cards still route to the main chat");
    }

    #[test]
    fn a_sub_in_another_project_still_cannot_reach_an_unknown_folder() {
        let other = tempfile::tempdir().unwrap();
        let st = state_knowing(other.path());
        row(&st, "xp-allow");
        let err = plan(&st, "xp-allow", &on(), elsewhere(), None, None, None, Some("n"), &complete(), &[]).err().expect("refused");
        assert!(err.contains("already knows"), "{err}");
    }

    /// `after` is keyed by the parent's sub names, so a sub in one project can wait
    /// on a sub in another.
    #[test]
    fn after_orders_subs_across_projects() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let other = tempfile::tempdir().unwrap();
        let st = state_knowing(other.path());
        row(&st, "xp-after");
        sub_row(&st, "xp-after-a", "xp-after", "migrate");
        let waits = plan_in(&st, "xp-after", other.path(), None, Some("api"), &after_args("migrate")).unwrap().unwrap();
        assert_eq!(waits.hold.as_ref().map(|h| h.names_display()), Some("migrate".to_string()));
    }

    // ── plain: true ────────────────────────────────────────────────────────

    fn plain() -> SubchatArgs {
        SubchatArgs { plain: Some(true), ..Default::default() }
    }

    #[test]
    fn plain_true_opens_an_ordinary_chat_in_another_known_project_without_a_brief() {
        let other = tempfile::tempdir().unwrap();
        let st = state_knowing(other.path());
        row(&st, "pl-main");
        assert!(plan_in(&st, "pl-main", other.path(), Some("look at this"), None, &plain()).unwrap().is_none(), "other project");
        // Without plain the same thin call is still refused for its brief.
        assert!(plan_in(&st, "pl-main", other.path(), Some("look at this"), None, &SubchatArgs::default()).is_err());
    }

    /// Joe, 2026-12-07: "i no longer ever want a chat to be spawned... UNLESS its in a
    /// different project". A mode-on main chat's plain spawn in its own project is
    /// refused with the fix; a chat with the mode off keeps its plain spawn.
    #[test]
    fn plain_true_in_the_main_chats_own_project_is_refused_and_points_at_a_sub() {
        let st = state();
        row(&st, "pl-own");
        let err = plan_in(&st, "pl-own", &cwd(), Some("look at this"), None, &plain()).err().expect("refused");
        assert!(err.contains("only for a different project") && err.contains("sub") && err.contains("drop plain"), "{err}");
        assert!(plan_in(&st, "pl-own", &cwd(), Some("look at this"), None, &plain()).is_err(), "a prompt does not change it");
        let off = plan(&st, "pl-own", &ChatConfig::default(), &cwd().to_string_lossy(), Some("p"), None, None, None, &plain(), &[]);
        assert!(off.unwrap().is_none(), "mode off: an ordinary chat as before");
        // A sub brief in the same folder still plans.
        assert!(plan_in(&st, "pl-own", &cwd(), None, Some("job"), &complete()).unwrap().is_some());
    }

    #[test]
    fn plain_true_in_an_unknown_folder_is_left_to_the_normal_spawn_refusal() {
        let st = state();
        row(&st, "pl-unk");
        assert!(plan(&st, "pl-unk", &on(), elsewhere(), Some("p"), None, None, None, &plain(), &[]).unwrap().is_none());
    }

    #[test]
    fn plain_true_with_gate_or_after_is_refused() {
        let st = state();
        row(&st, "pl-bad");
        for args in [
            SubchatArgs { plain: Some(true), gate: Some(true), ..Default::default() },
            SubchatArgs { plain: Some(true), after: Some("x".into()), ..Default::default() },
        ] {
            assert_eq!(plan_in(&st, "pl-bad", &cwd(), Some("p"), None, &args).err().unwrap(), PLAIN_WITH_SUB_FIELDS);
        }
    }

    #[test]
    fn a_sub_caller_is_refused_and_a_plain_chat_is_not() {
        let st = state();
        row(&st, "main");
        sub_row(&st, "sub", "main", "job");
        assert_eq!(refuse_sub_caller(&st, "sub").unwrap_err(), DEPTH_REFUSAL);
        assert!(refuse_sub_caller(&st, "main").is_ok());
        assert!(refuse_sub_caller(&st, "ghost").is_ok());
    }

    #[test]
    fn an_api_credit_account_is_refused_even_with_the_mode_already_on() {
        use crate::accounts::{Account, AccountKind};
        let st = state();
        row(&st, "main");
        let api = Account {
            id: "api-1".into(),
            label: "api".into(),
            colour: "#fff".into(),
            icon: "key".into(),
            config_dir: std::path::PathBuf::from("C:/home/.claude-x"),
            chrome_profile_dir: std::path::PathBuf::from("C:/appdata/x"),
            email: String::new(),
            org_uuid: "ORG".into(),
            subscription_tier: String::new(),
            created_at: "2026-11-05T00:00:00Z".into(),
            fleet_eligible: false,
            kind: AccountKind::ApiCredit,
            endpoint: None,
        };
        let cfg = ChatConfig { subchats_on: true, account_id: "api-1".into(), ..Default::default() };
        let here = cwd();
        let err = plan(&st, "main", &cfg, &here.to_string_lossy(), None, None, None, Some("n"), &complete(), &[api])
            .err()
            .expect("refused");
        assert!(err.contains("API-credit"), "{err}");
    }

    // ── the gate sub ───────────────────────────────────────────────────────

    const GATE_PROMPT: &str = "Joe asked: \"push it\".\n\nRun /commit's push pipeline from step 2.\n\n/close";

    fn gate_args() -> SubchatArgs {
        SubchatArgs { gate: Some(true), ..Default::default() }
    }

    fn plan_gate(st: &DaemonState, parent: &str, cfg: &ChatConfig, prompt: Option<&str>, args: &SubchatArgs) -> Result<Option<SubPlan>, String> {
        let here = cwd();
        plan(st, parent, cfg, &here.to_string_lossy(), prompt, None, None, Some("Gate: repo push"), args, &[])
    }

    /// A running gate sub of `parent`, as `spawn_chat` leaves one.
    fn running_gate(st: &DaemonState, parent: &str, id: &str) {
        sub_row(st, id, parent, "Gate: repo push");
        let brief = gate_brief(Some("go"), parent).unwrap();
        crate::sessions::chat_config::set_subchat(id, Some(brief));
    }

    #[test]
    fn a_gate_skips_the_brief_and_keeps_its_prompt_word_for_word() {
        let st = state();
        row(&st, "g-main");
        // No task, goal, done_when, writes or files: a mode-on spawn without gate would be refused.
        let p = plan_gate(&st, "g-main", &on(), Some(GATE_PROMPT), &gate_args()).unwrap().expect("a gate sub");
        assert!(p.brief.gate && p.brief.writes && !p.brief.review);
        assert_eq!(p.brief.task, "Gate and push", "its card names it");
        assert_eq!(p.first_message, GATE_PROMPT, "Joe's quoted request is not reworded or wrapped");
        assert_eq!(p.brief.prompt.as_deref(), Some(GATE_PROMPT), "kept for a rebuild of a lost hold");
        assert_eq!((p.model.as_str(), p.effort.as_str()), ("sonnet", "high"), "judgement over code-check: Sonnet high");
        assert!(p.hold.is_none());
        // A blank effort counts as omitted: the gate stays high, not the medium default.
        let blank = plan(&st, "g-main", &on(), &cwd().to_string_lossy(), Some(GATE_PROMPT), None, Some("  "), Some("Gate: blank"), &gate_args(), &[]).unwrap().expect("a gate sub");
        assert_eq!((blank.model.as_str(), blank.effort.as_str()), ("sonnet", "high"));
        assert!(plan_gate(&st, "g-main", &on(), Some("x"), &SubchatArgs::default()).is_err(), "without gate the thin brief is still refused");
    }

    #[test]
    fn a_gate_needs_a_prompt_and_says_so() {
        let st = state();
        row(&st, "g-nop");
        for missing in [None, Some(""), Some("  ")] {
            let err = plan_gate(&st, "g-nop", &on(), missing, &gate_args()).err().expect("refused");
            assert!(err.contains("needs a prompt") && err.contains("push request"), "{err}");
        }
    }

    #[test]
    fn a_gate_never_runs_on_opus_or_haiku_and_keeps_the_three_tiers() {
        let st = state();
        row(&st, "g-tier");
        let here = cwd();
        // A gate edits files and pushes, so it is a writer: Sonnet only.
        let err = plan(&st, "g-tier", &on(), &here.to_string_lossy(), Some("p"), Some("opus"), Some("high"), None, &gate_args(), &[]).err().unwrap();
        assert!(err.contains("Opus sub cannot edit files"), "{err}");
        let err = plan(&st, "g-tier", &on(), &here.to_string_lossy(), Some("p"), Some("haiku"), None, None, &gate_args(), &[]).err().unwrap();
        assert!(err.contains("never run on haiku"), "{err}");
    }

    #[test]
    fn gate_true_is_refused_from_a_chat_with_the_mode_off_and_plain_spawns_are_untouched() {
        let st = state();
        row(&st, "g-off");
        let err = plan_gate(&st, "g-off", &ChatConfig::default(), Some(GATE_PROMPT), &gate_args()).err().expect("refused");
        assert_eq!(err, GATE_MODE_OFF);
        assert!(err.contains("Use subchats"), "{err}");
        // Mode off without gate is exactly what it always was.
        assert!(plan_gate(&st, "g-off", &ChatConfig::default(), Some("p"), &SubchatArgs::default()).unwrap().is_none());
    }

    #[test]
    fn a_second_gate_for_one_parent_is_refused_until_the_first_finishes() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        row(&st, "g-two");
        running_gate(&st, "g-two", "g-two-first");
        let err = plan_gate(&st, "g-two", &on(), Some(GATE_PROMPT), &gate_args()).err().expect("refused");
        assert!(err.contains("already has a gate sub running") && err.contains("Gate: repo push"), "{err}");
        // Another parent has its own gate, and a plain sub is not a gate.
        row(&st, "g-three");
        plan_gate(&st, "g-three", &on(), Some(GATE_PROMPT), &gate_args()).unwrap().expect("a separate parent");
        st.registry.set_subchat_finished("g-two-first", true);
        plan_gate(&st, "g-two", &on(), Some(GATE_PROMPT), &gate_args()).unwrap().expect("the first one finished");
    }

    #[test]
    fn a_gate_in_another_project_is_not_blocked_by_a_running_gate_elsewhere() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let other = tempfile::tempdir().unwrap();
        let st = state_knowing(other.path());
        row(&st, "g-xp");
        running_gate(&st, "g-xp", "g-xp-first");
        // The running gate sits in the caller's folder, so a second one there is refused...
        let err = plan_gate(&st, "g-xp", &on(), Some(GATE_PROMPT), &gate_args()).err().expect("same project");
        assert!(err.contains("already has a gate sub running"), "{err}");
        // ...but another repo is a separate push with its own slot.
        let p = plan(&st, "g-xp", &on(), &other.path().to_string_lossy(), Some(GATE_PROMPT), None, None, None, &gate_args(), &[]).unwrap();
        assert!(p.is_some(), "a gate for the other project");
    }

    #[test]
    fn a_plain_sub_running_does_not_block_a_gate_and_a_gate_still_counts_toward_the_cap() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        row(&st, "g-cap");
        sub_row(&st, "g-cap-a", "g-cap", "a");
        plan_gate(&st, "g-cap", &on(), Some(GATE_PROMPT), &gate_args()).unwrap().expect("a plain sub is not a gate");
        for n in 0..MAX_RUNNING - 1 {
            sub_row(&st, &format!("g-cap-{n}"), "g-cap", &format!("job-{n}"));
        }
        let err = plan_gate(&st, "g-cap", &on(), Some(GATE_PROMPT), &gate_args()).err().expect("cap running");
        assert!(err.contains(&format!("At most {MAX_RUNNING}")), "a gate is a sub, so it is inside the cap: {err}");
    }

    #[test]
    fn marking_a_gate_records_the_upstream_it_started_from() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let (_dir, root) = super::super::git::test_repo::init();
        let remote = tempfile::tempdir().unwrap();
        super::super::git::test_repo::git(remote.path(), &["init", "-q", "--bare"]);
        super::super::git::test_repo::git(&root, &["remote", "add", "origin", &remote.path().to_string_lossy()]);
        super::super::git::test_repo::git(&root, &["push", "-q", "-u", "origin", "HEAD:refs/heads/main"]);
        let st = state();
        st.registry.upsert_interactive("m-up", &root, "proj", "2026-11-05T00:00:00Z");
        st.registry.upsert_interactive("g-up", &root, "proj", "2026-11-05T00:00:00Z");
        let mut p = plan(&st, "m-up", &on(), &root.to_string_lossy(), Some(GATE_PROMPT), None, None, Some("Gate"), &gate_args(), &[])
            .unwrap()
            .unwrap();
        mark_as_sub(&st, "g-up", &mut p);
        let stored = crate::sessions::chat_config::get("g-up").unwrap().subchat.unwrap();
        assert!(stored.gate);
        assert_eq!(stored.upstream_at_spawn, super::super::git::upstream(&root));
        assert!(stored.upstream_at_spawn.is_some(), "the branch has an upstream");
        // A plain sub records none: only a gate's push is measured against it.
        st.registry.upsert_interactive("p-up", &root, "proj", "2026-11-05T00:00:00Z");
        let mut plain = plan(&st, "m-up", &on(), &root.to_string_lossy(), None, None, None, Some("n"), &complete(), &[]).unwrap().unwrap();
        mark_as_sub(&st, "p-up", &mut plain);
        assert!(crate::sessions::chat_config::get("p-up").unwrap().subchat.unwrap().upstream_at_spawn.is_none());
    }

    #[test]
    fn a_gate_may_wait_for_a_sub_like_any_other() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        row(&st, "g-after");
        sub_row(&st, "g-after-fix", "g-after", "fix");
        let args = SubchatArgs { gate: Some(true), after: Some("fix".into()), ..Default::default() };
        let p = plan_gate(&st, "g-after", &on(), Some(GATE_PROMPT), &args).unwrap().unwrap();
        assert_eq!(p.hold.as_ref().map(|h| h.names_display()), Some("fix".to_string()));
        assert_eq!(p.brief.after.as_deref(), Some("fix"));
    }

    // ── a gate's feature (pc-1883) ─────────────────────────────────────────

    fn gate_feature(st: &DaemonState, parent: &str, after: Option<&str>, feature: Option<&str>) -> Option<String> {
        let args = SubchatArgs { after: after.map(str::to_string), feature: feature.map(str::to_string), ..gate_args() };
        plan_gate(st, parent, &on(), Some(GATE_PROMPT), &args).unwrap().expect("a gate sub").brief.feature
    }

    /// A finished sub of `parent` whose brief names `feature`.
    fn featured(st: &DaemonState, parent: &str, id: &str, name: &str, feature: Option<&str>) {
        sub_row(st, id, parent, name);
        st.registry.set_subchat_finished(id, true);
        let mut brief = validate(Some(name), &complete(), parent).unwrap();
        brief.feature = feature.map(str::to_string);
        crate::sessions::chat_config::set_subchat(id, Some(brief));
    }

    #[test]
    fn a_gate_keeps_the_feature_it_names_and_refuses_one_too_long() {
        let st = state();
        row(&st, "gf-main");
        assert_eq!(gate_feature(&st, "gf-main", None, Some("  OTP   autofill app ")).as_deref(), Some("OTP autofill app"));
        assert_eq!(gate_feature(&st, "gf-main", None, None), None);
        let long = SubchatArgs { feature: Some("x".repeat(super::super::brief::FEATURE_MAX + 1)), ..gate_args() };
        let err = plan_gate(&st, "gf-main", &on(), Some(GATE_PROMPT), &long).err().expect("refused");
        assert!(err.contains("feature is 81 chars"), "{err}");
    }

    #[test]
    fn a_gate_that_names_no_feature_takes_the_one_every_sub_it_waits_for_shares() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        row(&st, "gi-main");
        featured(&st, "gi-main", "gi-build", "build", Some("OTP autofill app"));
        featured(&st, "gi-main", "gi-fix", "fix", Some("otp autofill app"));
        featured(&st, "gi-main", "gi-other", "other", Some("Footer"));
        featured(&st, "gi-main", "gi-plain", "plain", None);
        // Finished targets and a still-running one both count.
        sub_row(&st, "gi-run", "gi-main", "run");
        let mut running = validate(Some("run"), &complete(), "gi-main").unwrap();
        running.feature = Some("OTP autofill app".into());
        crate::sessions::chat_config::set_subchat("gi-run", Some(running));
        for after in ["build", "build\nfix", "run", "build\nrun"] {
            assert_eq!(gate_feature(&st, "gi-main", Some(after), None).as_deref(), Some("OTP autofill app"), "{after:?}");
        }
        for after in ["build\nother", "build\nplain", "plain"] {
            assert_eq!(gate_feature(&st, "gi-main", Some(after), None), None, "a gate over several jobs keeps its own line: {after:?}");
        }
        assert_eq!(gate_feature(&st, "gi-main", Some("build"), Some("Release")).as_deref(), Some("Release"), "a named feature wins");
        // Only a gate inherits: any other sub says what it belongs to itself.
        let sub = plan_as(&st, "gi-main", &on(), Some("review"), &after_args("build")).unwrap().unwrap();
        assert_eq!(sub.brief.feature, None);
    }

    // ── after ──────────────────────────────────────────────────────────────

    fn after_args(after: &str) -> SubchatArgs {
        SubchatArgs { after: Some(after.into()), ..complete() }
    }

    #[test]
    fn a_pending_target_plans_a_hold_and_a_finished_one_plans_an_immediate_start() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        row(&st, "af-main");
        sub_row(&st, "af-run", "af-main", "header");
        sub_row(&st, "af-done", "af-main", "docs");
        st.registry.set_subchat_finished("af-done", true);
        let waits = plan_as(&st, "af-main", &on(), Some("footer"), &after_args("header")).unwrap().unwrap();
        assert_eq!(waits.hold, Some(HoldPlan { targets: vec![("af-run".into(), "header".into())] }));
        assert_eq!(waits.brief.after.as_deref(), Some("header"));
        let now = plan_as(&st, "af-main", &on(), Some("footer"), &after_args("docs")).unwrap().unwrap();
        assert!(now.hold.is_none(), "the named sub already finished cleanly, so this one starts now");
        assert_eq!(now.brief.after.as_deref(), Some("docs"), "still recorded");
    }

    #[test]
    fn a_name_that_matches_none_or_several_is_refused_with_the_subs_listed() {
        let _data = crate::daemon::subchats::TempDataDir::new();
        let st = state();
        row(&st, "af2-main");
        sub_row(&st, "af2-a", "af2-main", "fix-a");
        sub_row(&st, "af2-b", "af2-main", "fix-b");
        let none = plan_as(&st, "af2-main", &on(), Some("x"), &after_args("ghost")).err().expect("refused");
        assert!(none.contains("No sub named") && none.contains("fix-a") && none.contains("fix-b"), "{none}");
        let many = plan_as(&st, "af2-main", &on(), Some("x"), &after_args("fix")).err().expect("refused");
        assert!(many.contains("more than one sub") && many.contains("fix-a") && many.contains("fix-b"), "{many}");
        // A sub on another machine that happens to carry the name does not settle the ambiguity.
        super::super::remote::records::record(super::super::remote::records::RemoteSub {
            sub_id: "af2-r".into(),
            machine_id: "mac".into(),
            main_id: "af2-main".into(),
            name: "fix".into(),
            ..Default::default()
        })
        .unwrap();
        let still = plan_as(&st, "af2-main", &on(), Some("x"), &after_args("fix")).err().expect("refused");
        assert!(still.contains("more than one sub"), "{still}");
    }

    #[test]
    fn a_blank_after_is_no_after_and_mode_off_ignores_after_entirely() {
        let st = state();
        row(&st, "af3-main");
        let p = plan_as(&st, "af3-main", &on(), Some("x"), &after_args("  ")).unwrap().unwrap();
        assert!(p.hold.is_none() && p.brief.after.is_none());
        assert!(plan_for(&st, &ChatConfig::default(), Some("x"), &after_args("ghost")).unwrap().is_none());
    }
}
