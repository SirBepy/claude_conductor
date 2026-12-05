//! A message a window queued for a hidden sub that was mid-turn.
//!
//! The window sends it when the sub goes idle, but only while that window is up and
//! holds its own copy. A card answered from a page with no composer, or from a
//! phone that then slept, stayed in the daemon's queue for good: a hidden sub has
//! no chat anyone opens (2026-12-05, a final stamp answered while the sub's Stop
//! hook still ran). So the daemon sends what is still queued once the sub has been
//! free for [`GRACE`], which a window that is up beats. `remove_held` decides who
//! owns an item, against such a window and against the mid-turn hook.

use super::resume::ContinueError;
use super::tool::{delivery_text, sub_is_gone};
use crate::daemon::draft_store::HeldDraftItem;
use crate::daemon::state::DaemonState;
use crate::types::chat::ContentBlock;
use crate::types::Instance;
use serde_json::json;
use std::collections::BTreeSet;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_secs(2);
/// How long a free sub is left to the window that queued the message.
const GRACE: Duration = Duration::from_secs(10);

/// How a question card's answer starts (`AUQ_ANSWER_PREFIX` in the app).
const ANSWER_PREFIX: &str = "<auq-answer";

/// A message being waited on: (sub id, is prose, queued item id). The order is the
/// one a sub gets them in: answers to its open card first, since prose would open a
/// turn that buries the question, then as queued (a sub's item ids only grow).
type Place = (String, bool, u64);

static WATCHED: Mutex<BTreeSet<Place>> = Mutex::new(BTreeSet::new());

fn watched() -> MutexGuard<'static, BTreeSet<Place>> {
    WATCHED.lock().unwrap_or_else(|p| p.into_inner())
}

fn queued(state: &DaemonState, sub_id: &str, item_id: u64) -> Option<HeldDraftItem> {
    state.draft_store.get(sub_id).held.into_iter().find(|h| h.id == item_id)
}

fn place_of(sub_id: &str, item: &HeldDraftItem) -> Place {
    // A window's refused send queues its whole bundle as one item, prose ahead of
    // the answer.
    let answers = item.blocks.iter().any(|b| matches!(b, ContentBlock::Text { text } if text.starts_with(ANSWER_PREFIX)));
    (sub_id.to_string(), !answers, item.id)
}

/// A window just queued `item_id` for `session_id`. Anything but a hidden sub is
/// left to its window.
pub(crate) fn watch(state: &Arc<DaemonState>, session_id: &str, item_id: u64) {
    if !state.registry.get(session_id).is_some_and(|i| super::is_sub(&i)) {
        return;
    }
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    let Some(item) = queued(state, session_id, item_id) else { return };
    let place = place_of(session_id, &item);
    watched().insert(place.clone());
    let state = state.clone();
    tokio::spawn(async move {
        let owner = state.clone();
        deliver(&state, place, POLL, GRACE, move |sub, text| {
            let state = owner.clone();
            async move { super::resume::continue_sub_as_joe(&state, &sub, &text).await }
        })
        .await;
    });
}

/// Whether a queued message may be written to the sub now.
fn free_for_it(state: &DaemonState, sub: &Instance, prose: bool) -> bool {
    let id = sub.session_id.as_str();
    if (sub.busy && state.sessions.contains_key(id)) || sub.frozen || sub.auto_frozen || sub.subchat_moving {
        return false;
    }
    if super::put_away::is_gated(state, id) || super::pause::paused_by_joe(state, id) || super::held::is_held(id) || super::asks::is_answering(id) {
        return false;
    }
    // Prose waits behind an open question.
    !(prose && sub.awaiting.as_deref() == Some("question"))
}

/// Waits for the item to leave the queue by another road, and sends it itself when
/// it does not. True when this call sent it.
async fn deliver<F, Fut>(state: &Arc<DaemonState>, place: Place, poll: Duration, grace: Duration, send: F) -> bool
where
    F: Fn(String, String) -> Fut,
    Fut: Future<Output = Result<(), ContinueError>>,
{
    watched().insert(place.clone());
    let sent = wait_and_send(state, &place, poll, grace, send).await;
    watched().remove(&place);
    sent
}

async fn wait_and_send<F, Fut>(state: &Arc<DaemonState>, place: &Place, poll: Duration, grace: Duration, send: F) -> bool
where
    F: Fn(String, String) -> Fut,
    Fut: Future<Output = Result<(), ContinueError>>,
{
    let (sub_id, prose, item_id) = (place.0.as_str(), place.1, place.2);
    // Since when the sub has been free, and the item's edit stamp at that time.
    let mut free: Option<(Instant, String)> = None;
    loop {
        let Some(item) = queued(state, sub_id, item_id) else { return false };
        if sub_is_gone(state, sub_id) {
            if take(state, sub_id, item_id) {
                card_or_keep(state, sub_id, item, "ended before it took").await;
            }
            return false;
        }
        let Some(row) = state.registry.get(sub_id) else { return false };
        // Moved to the sidebar: its own window sends what it queued.
        if !super::is_sub(&row) && !row.subchat_moving {
            return false;
        }
        let behind = watched().range((sub_id.to_string(), false, 0)..place.clone()).next().is_some();
        if behind || !free_for_it(state, &row, prose) {
            free = None;
            tokio::time::sleep(poll).await;
            continue;
        }
        // A row edited in a window during the wait starts it over.
        if free.as_ref().is_none_or(|(_, stamp)| *stamp != item.updated_at) {
            free = Some((Instant::now(), item.updated_at.clone()));
        }
        if free.as_ref().is_some_and(|(since, _)| since.elapsed() < grace) {
            tokio::time::sleep(poll).await;
            continue;
        }
        if !take(state, sub_id, item_id) {
            return false;
        }
        log::info!("subchats: sending {sub_id} a queued message no window sent");
        match send(sub_id.to_string(), delivery_text(sub_id, &item.blocks)).await {
            // Only once sent: a window drops its copy on this and draws the bubble.
            Ok(()) => {
                state.notifier.publish("held_messages_delivered", json!({ "session_id": sub_id, "ids": [item_id], "blocks": item.blocks }));
                return true;
            }
            Err(ContinueError::Ended(_) | ContinueError::NotFound(_) | ContinueError::CopyGone(_)) => {
                card_or_keep(state, sub_id, item, "ended before it took").await;
                return false;
            }
            Err(ContinueError::Busy(_) | ContinueError::Moving(_) | ContinueError::Held(_)) => {
                put_back(state, sub_id, item);
                free = None;
                tokio::time::sleep(poll).await;
            }
            Err(ContinueError::NotASub(_)) => {
                put_back(state, sub_id, item);
                return false;
            }
            // Nothing tries again.
            Err(e) => {
                log::warn!("subchats: could not send a queued message to {sub_id}: {e}");
                card_or_keep(state, sub_id, item, "could not be started to take").await;
                return false;
            }
        }
    }
}

/// Puts a taken message on a card in the main chat, or back in the queue when
/// there is no main chat to show it.
async fn card_or_keep(state: &Arc<DaemonState>, sub_id: &str, item: HeldDraftItem, happened: &str) {
    let text = delivery_text(sub_id, &item.blocks);
    if !super::followup::raise_untaken(state, sub_id, &[text], happened).await {
        put_back(state, sub_id, item);
    }
}

fn take(state: &Arc<DaemonState>, sub_id: &str, item_id: u64) -> bool {
    let taken = state.draft_store.remove_held(sub_id, item_id).is_some();
    if taken {
        // A page that slept through this asks before sending its own copy.
        state.draft_store.record_injected(sub_id, &[item_id]);
        crate::daemon::methods::drafts::sync_held_count(state, sub_id);
    }
    taken
}

/// Back in the queue as it was: `tool::hold` would mark Joe's words as not his.
fn put_back(state: &Arc<DaemonState>, sub_id: &str, item: HeldDraftItem) {
    state.draft_store.restore_held(sub_id, item);
    crate::daemon::methods::drafts::sync_held_count(state, sub_id);
}

#[cfg(test)]
pub(crate) fn is_watched(sub_id: &str, item_id: u64) -> bool {
    watched().iter().any(|(sub, _, id)| sub == sub_id && *id == item_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::session::new_session_map;
    use crate::daemon::settings_cache::SettingsCache;
    use crate::daemon::subchats::{store_sub_brief, TempDataDir};

    const FAST: Duration = Duration::from_millis(5);
    const SHORT: Duration = Duration::from_millis(20);

    type Sent = Arc<Mutex<Vec<String>>>;

    fn sub(id: &str) -> Arc<DaemonState> {
        let state = DaemonState::new(new_session_map(), SettingsCache::new(crate::types::Settings::default()));
        let main = format!("{id}-main");
        for row in [main.as_str(), id] {
            state.registry.upsert_interactive(row, std::path::Path::new("."), "p", "2026-12-05T00:00:00Z");
        }
        state.registry.set_subchat_of(id, Some(main.clone()));
        store_sub_brief(id, &main);
        state
    }

    fn queue(state: &DaemonState, id: &str, text: &str) -> u64 {
        state.draft_store.add_held(id, vec![ContentBlock::Text { text: text.into() }]).0
    }

    fn place(state: &DaemonState, id: &str, item: u64) -> Place {
        place_of(id, &queued(state, id, item).expect("queued"))
    }

    /// Waits on `item` with a send that works, registered before its task first runs.
    fn start(state: &Arc<DaemonState>, id: &str, item: u64, sent: &Sent) -> tokio::task::JoinHandle<bool> {
        let (state, sent, place) = (state.clone(), sent.clone(), place(state, id, item));
        watched().insert(place.clone());
        tokio::spawn(async move {
            deliver(&state, place, FAST, SHORT, move |_, text| {
                sent.lock().unwrap().push(text);
                std::future::ready(Ok(()))
            })
            .await
        })
    }

    async fn done(task: tokio::task::JoinHandle<bool>) -> bool {
        tokio::time::timeout(Duration::from_secs(5), task).await.expect("settles").unwrap()
    }

    /// Waits on `item` with a send that returns what `answer` makes of each try.
    /// Gives whether it was sent, and the number of tries.
    async fn run(state: &Arc<DaemonState>, id: &str, item: u64, answer: impl Fn(u32, String) -> Result<(), ContinueError>) -> (bool, u32) {
        let tries = Mutex::new(0);
        let send = |sub: String, _: String| {
            let n = {
                let mut n = tries.lock().unwrap();
                *n += 1;
                *n
            };
            std::future::ready(answer(n, sub))
        };
        let sent = tokio::time::timeout(Duration::from_secs(5), deliver(state, place(state, id, item), FAST, SHORT, send)).await.expect("settles");
        let n = *tries.lock().unwrap();
        (sent, n)
    }

    #[tokio::test]
    async fn an_idle_sub_gets_the_answer_no_window_sent() {
        let _data = TempDataDir::new();
        let state = sub("wh-idle");
        state.registry.set_awaiting("wh-idle", Some("question".into()));
        let item = queue(&state, "wh-idle", "<auq-answer id=\"t1\"/>User answered: Good");
        let sent = Sent::default();
        assert!(done(start(&state, "wh-idle", item, &sent)).await);
        assert_eq!(*sent.lock().unwrap(), ["<auq-answer id=\"t1\"/>User answered: Good"]);
        assert_eq!(state.draft_store.held_count("wh-idle"), 0);
        assert!(state.draft_store.injected_ids("wh-idle").contains(&item), "a window asking later hears it was sent");
        assert!(!is_watched("wh-idle", item));
    }

    #[tokio::test]
    async fn a_message_the_window_sent_first_is_not_sent_again() {
        let _data = TempDataDir::new();
        let state = sub("wh-window");
        state.registry.set_frozen("wh-window", true);
        let item = queue(&state, "wh-window", "also the footer");
        let sent = Sent::default();
        let task = start(&state, "wh-window", item, &sent);
        state.draft_store.clear_held("wh-window");
        assert!(!done(task).await);
        assert!(sent.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_frozen_sub_waits_until_it_is_unfrozen() {
        let _data = TempDataDir::new();
        let state = sub("wh-frozen");
        state.registry.set_frozen("wh-frozen", true);
        let item = queue(&state, "wh-frozen", "later");
        let sent = Sent::default();
        let task = start(&state, "wh-frozen", item, &sent);
        tokio::time::sleep(SHORT * 5).await;
        assert!(sent.lock().unwrap().is_empty(), "a frozen sub is not woken by a queued message");
        state.registry.set_frozen("wh-frozen", false);
        assert!(done(task).await);
    }

    #[tokio::test]
    async fn prose_waits_behind_an_open_question_and_follows_the_answer_once_queued() {
        let _data = TempDataDir::new();
        let state = sub("wh-question");
        state.registry.set_awaiting("wh-question", Some("question".into()));
        let prose = queue(&state, "wh-question", "one more thing");
        let sent = Sent::default();
        let first = start(&state, "wh-question", prose, &sent);
        tokio::time::sleep(SHORT * 5).await;
        assert!(sent.lock().unwrap().is_empty(), "prose does not answer the card");
        state.registry.set_frozen("wh-question", true);
        let answer = queue(&state, "wh-question", "<auq-answer/>Good");
        let second = start(&state, "wh-question", answer, &sent);
        state.registry.set_frozen("wh-question", false);
        assert!(done(second).await);
        // The real send clears the question; this one cannot.
        state.registry.clear_awaiting_if_question("wh-question");
        assert!(done(first).await);
        assert_eq!(*sent.lock().unwrap(), ["<auq-answer/>Good", "one more thing"]);
    }

    #[tokio::test]
    async fn an_answer_bundled_behind_prose_still_answers_the_card() {
        let _data = TempDataDir::new();
        let state = sub("wh-bundle");
        state.registry.set_awaiting("wh-bundle", Some("question".into()));
        let blocks = ["also this", "<auq-answer/>Good"].map(|t| ContentBlock::Text { text: t.into() });
        let item = state.draft_store.add_held("wh-bundle", blocks.to_vec()).0;
        assert!(done(start(&state, "wh-bundle", item, &Sent::default())).await);
    }

    #[tokio::test]
    async fn a_window_that_acts_within_the_grace_wins() {
        let _data = TempDataDir::new();
        let state = sub("wh-grace");
        let item = queue(&state, "wh-grace", "mine");
        let send = |_: String, _: String| std::future::ready(Ok(()));
        let waiting = deliver(&state, place(&state, "wh-grace", item), FAST, Duration::from_secs(2), send);
        let window = async {
            tokio::time::sleep(SHORT * 5).await;
            state.draft_store.clear_held("wh-grace").1
        };
        let (sent, removed) = tokio::join!(waiting, window);
        assert_eq!((sent, removed), (false, vec![item]));
    }

    #[tokio::test]
    async fn windows_are_told_only_of_a_message_that_was_sent() {
        let _data = TempDataDir::new();
        let state = sub("wh-told");
        let mut seen = state.notifier.subscribe();
        let mut told = move || {
            let mut n = 0;
            while let Ok(frame) = seen.try_recv() {
                n += u32::from(frame["method"] == "held_messages_delivered");
            }
            n
        };
        let item = queue(&state, "wh-told", "refused once");
        let answer = |_: u32, id: String| Err(ContinueError::NotASub(id));
        assert_eq!(run(&state, "wh-told", item, answer).await, (false, 1));
        assert_eq!(told(), 0, "a page keeps its copy of what was not sent");
        let answer = |n: u32, id: String| if n == 1 { Err(ContinueError::Busy(id)) } else { Ok(()) };
        assert_eq!(run(&state, "wh-told", item, answer).await, (true, 2));
        assert_eq!(told(), 1);
    }

    #[tokio::test]
    async fn a_send_refused_as_mid_turn_is_tried_again() {
        let _data = TempDataDir::new();
        let state = sub("wh-busy");
        let item = queue(&state, "wh-busy", "again");
        let answer = |n: u32, id: String| if n == 1 { Err(ContinueError::Busy(id)) } else { Ok(()) };
        assert_eq!(run(&state, "wh-busy", item, answer).await, (true, 2));
        assert_eq!(state.draft_store.held_count("wh-busy"), 0);
    }

    #[tokio::test]
    async fn a_send_that_cannot_start_the_sub_puts_the_text_on_a_card() {
        let _data = TempDataDir::new();
        let state = sub("wh-failed");
        let item = queue(&state, "wh-failed", "keep me");
        let answer = |_: u32, id: String| Err(ContinueError::NotInteractive(id));
        assert_eq!(run(&state, "wh-failed", item, answer).await, (false, 1));
        let cards = state.list_prompts().await;
        assert!(cards.iter().any(|c| c.to_string().contains("keep me")), "{cards:?}");
        assert_eq!(state.draft_store.held_count("wh-failed"), 0);
    }

    #[tokio::test]
    async fn a_message_put_back_keeps_its_id_so_a_page_reads_it_as_not_sent() {
        let _data = TempDataDir::new();
        let state = sub("wh-moved");
        queue(&state, "wh-moved", "first, taken by someone else");
        state.draft_store.clear_held("wh-moved");
        let item = queue(&state, "wh-moved", "keep me");
        let answer = |_: u32, id: String| Err(ContinueError::NotASub(id));
        assert_eq!(run(&state, "wh-moved", item, answer).await, (false, 1));
        // A page holding this id claims the queue: "removed" has to win over "sent".
        assert_eq!(state.draft_store.clear_held("wh-moved").1, [item]);
    }
}
