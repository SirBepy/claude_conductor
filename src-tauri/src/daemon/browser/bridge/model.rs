//! The bridge's bookkeeping: which extension connections are up, which chat
//! owns which tab, and where each CDP message goes. Pure state with no I/O,
//! so every routing rule is unit-testable; `mod.rs` does the sockets.
//!
//! Each chat sees a browser that holds only its own tabs. Playwright's
//! `connectOverCDP` gets a browser-level session from us (the extension's
//! `chrome.debugger` only reaches single tabs), so the root-session methods
//! Playwright sends are answered here, and every tab session is checked
//! against its owner before anything reaches the extension.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::super::profiles::Unconnectable;
use super::super::target::{App, Mine};
use super::replay;

mod adopt;
mod park;
mod reconnect;
pub use park::{Claim, Left, Window, PARK_MAX};
pub use reconnect::{Closed, Rebound, Reconnect, GRACE};

pub type ExtId = u64;
pub type TabId = i64;
pub type WindowId = i64;

#[derive(Debug)]
pub struct Ext {
    pub app: Option<App>,
    pub user_agent: String,
    pub connected_at: Instant,
    /// Set by the extension's `hello`; until then it is not offered to chats.
    pub ready: bool,
    /// The extension's stable per-profile id from its `hello`: the same install
    /// coming back after a drop gets its chats' tabs back (`reconnect.rs`).
    pub install_id: String,
    /// The profile folder that install runs in (`profiles.rs`), once found.
    pub profile: Option<String>,
}

/// Where a tab stands after the browser detached its debugger.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum TabState {
    #[default]
    Live,
    /// Being attached again under the same session; the chat's commands wait.
    Reattaching,
    /// Another extension's frame holds the tab and the attach is refused; the
    /// bridge keeps retrying, and the chat's commands fail with the reason.
    Parked,
}

/// How a tab came to be a chat's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    /// The chat opened it (`Target.createTarget`).
    Chat,
    /// A page opened it (a popup, a `target=_blank` link).
    Page,
    /// Joe's own tab, taken on request.
    Adopted,
}

/// A chat command that arrived while its tab was being attached again.
#[derive(Debug)]
pub struct Held {
    pub key: String,
    pub id: Value,
    pub session: Option<String>,
    pub target: Value,
    pub method: String,
    pub params: Value,
}

#[derive(Debug, Default)]
pub struct Tab {
    pub session_id: String,
    pub target_info: Value,
    /// Flat child sessions (out-of-process iframes, workers) Chrome attached
    /// under this tab; commands naming one go to this tab with that session.
    pub children: HashSet<String>,
    /// Opened by the chat itself (`Target.createTarget`), as opposed to by a
    /// page (a popup, a `target=_blank` link).
    pub chat_opened: bool,
    /// One of Joe's own tabs the chat took with `browser_adopt_tab`. It is
    /// never closed by the bridge: closing, `Browser.close` and the chat's end
    /// only detach the debugger (`adopt.rs`).
    pub adopted: bool,
    pub state: TabState,
    /// The browser detached the debugger again while this tab was being attached.
    pub redetached: bool,
    /// The commands that rebuild this session's state, recorded as the chat
    /// sends them, so a re-attach can replay them (`replay.rs`).
    pub setup: Vec<(String, Value)>,
}

#[derive(Debug)]
pub struct Chat {
    /// The browser and profile this chat drives; a lost connection is
    /// re-picked for it.
    pub want: Mine,
    pub ext: Option<ExtId>,
    pub window_id: Option<WindowId>,
    pub tabs: HashMap<TabId, Tab>,
    /// Playwright's root `Target.setAutoAttach` arrived, so new tabs in this
    /// chat's window (popups, `target=_blank`) are attached as they appear.
    pub auto_attach: bool,
    /// Set while the browser connection this chat's tabs sit on is gone and its
    /// install may come back: `ext` still names the old connection, the tabs are
    /// `Reattaching`, and their commands wait.
    pub reconnect: Option<Reconnect>,
    /// Set while no Playwright child is connected for this chat: the window and
    /// tabs stay open and the chat's next child takes them over (`park.rs`).
    pub parked: Option<Instant>,
}

#[derive(Default)]
pub struct Model {
    pub exts: HashMap<ExtId, Ext>,
    pub chats: HashMap<String, Chat>,
    /// Tab ids are per browser, so two connected browsers can reuse one.
    pub owners: HashMap<(ExtId, TabId), String>,
    /// When each tab was last re-attached after the browser detached it, so a
    /// browser that detaches on every focus cannot loop the bridge.
    reattached: HashMap<(ExtId, TabId), Vec<Instant>>,
    /// Tabs a chat asked to close; their detach is the close, not a fault.
    closing: HashSet<(ExtId, TabId)>,
    /// Commands waiting for their tab to be attached again, in arrival order.
    held: HashMap<(ExtId, TabId), Vec<Held>>,
    /// Raw CDP messages of a chat waiting for its browser that need the
    /// browser itself (a new tab, a close), run again once it is back.
    deferred: HashMap<String, Vec<String>>,
    /// Windows of chats that left while their browser was away: (install id,
    /// window, the chat's tabs in it, when). The window is closed when that
    /// install reconnects and one of those tabs is still in it.
    closed_windows: Vec<(String, WindowId, Vec<TabId>, Instant)>,
    /// Adopted tabs of chats that were removed: the bridge detaches their
    /// debugger (the tabs themselves are Joe's and stay open).
    orphans: Vec<(ExtId, TabId)>,
    next_session: u64,
}

/// Re-attaches one tab gets inside [`REATTACH_WINDOW`].
const REATTACH_MAX: usize = 3;
const REATTACH_WINDOW: Duration = Duration::from_secs(60);

/// What to do with one CDP message from a chat's Playwright.
#[derive(Debug, PartialEq)]
pub enum Route {
    Reply(Value),
    Fail(String),
    /// Send `debugger.sendCommand` to this tab, as is.
    Forward { ext: ExtId, target: Value },
    /// The tab is being attached again: keep the command until it is.
    Hold { ext: ExtId, tab: TabId, target: Value },
    /// Needs extension calls before it can answer.
    CreateTarget { ext: ExtId, url: String },
    CloseTab { ext: ExtId, tab: TabId },
    /// The chat closed one of Joe's adopted tabs: it is detached, never closed.
    ReleaseTab { ext: ExtId, tab: TabId },
    /// Make a tab current inside its window without raising the window over
    /// whatever Joe is doing (`Page.bringToFront` would).
    Activate { ext: ExtId, tab: TabId },
    /// Closes the chat's own window, if it has one, and lets go of its adopted
    /// tabs, which sit in Joe's windows and stay open.
    CloseWindow { ext: ExtId, window: Option<WindowId>, release: Vec<TabId> },
    /// The chat's browser is away and may come back: keep the message and run
    /// it again after the re-bind.
    Wait,
}

impl Model {
    pub fn new_session_id(&mut self) -> String {
        self.next_session += 1;
        format!("cc-tab-{}", self.next_session)
    }

    /// The newest ready connection of `app`, else the only ready one when
    /// exactly one is up (a build whose brand the extension cannot name, such
    /// as plain Chromium).
    pub fn pick_ext(&self, app: App) -> Option<ExtId> {
        let ready = || self.exts.iter().filter(|(_, e)| e.ready);
        ready()
            .filter(|(_, e)| e.app == Some(app))
            .max_by_key(|(_, e)| e.connected_at)
            .map(|(id, _)| *id)
            .or_else(|| {
                let mut all = ready();
                match (all.next(), all.next()) {
                    (Some((id, e)), None) if e.app.is_none() => Some(*id),
                    _ => None,
                }
            })
    }

    /// The connection a chat on `want` should drive. A named profile takes only
    /// a connection known to run in it: any other could be signed in as someone
    /// else. Without one, `pick_ext`.
    pub fn pick_ext_for(&self, want: &Mine) -> Option<ExtId> {
        let Some(folder) = want.profile.as_deref() else { return self.pick_ext(want.app) };
        self.exts
            .iter()
            .filter(|(_, e)| e.ready && e.app == Some(want.app) && e.profile.as_deref() == Some(folder))
            .max_by_key(|(_, e)| e.connected_at)
            .map(|(id, _)| *id)
    }

    pub fn tab_by_session<'a>(chat: &'a Chat, session_id: &str) -> Option<(TabId, Option<&'a str>)> {
        for (id, t) in &chat.tabs {
            if t.session_id == session_id {
                return Some((*id, None));
            }
        }
        for (id, t) in &chat.tabs {
            if let Some(child) = t.children.get(session_id) {
                return Some((*id, Some(child.as_str())));
            }
        }
        None
    }

    pub fn attached_event(tab: &Tab) -> Value {
        let mut info = tab.target_info.clone();
        info["attached"] = json!(true);
        json!({ "method": "Target.attachedToTarget", "params": { "sessionId": tab.session_id, "targetInfo": info, "waitingForDebugger": false } })
    }

    /// Routes one command. `events` collects messages to send to the chat
    /// before the reply (a root `setAutoAttach` replays the chat's tabs).
    pub fn route(&mut self, chat_key: &str, method: &str, params: &Value, session_id: Option<&str>, user_agent: &str, events: &mut Vec<Value>) -> Route {
        let route = self.route_now(chat_key, method, params, session_id, user_agent, events);
        let waiting = self.chats.get(chat_key).is_some_and(|c| c.reconnect.is_some());
        match route {
            Route::CreateTarget { .. } | Route::CloseTab { .. } | Route::ReleaseTab { .. } | Route::Activate { .. } | Route::CloseWindow { .. } if waiting => Route::Wait,
            route => route,
        }
    }

    fn route_now(&mut self, chat_key: &str, method: &str, params: &Value, session_id: Option<&str>, user_agent: &str, events: &mut Vec<Value>) -> Route {
        // A chat whose browser connection dropped (browser restart, extension
        // or MV3 worker reload) keeps its Playwright child alive, so it has to
        // pick up the new connection here rather than fail until it is retired.
        let adopted = match self.chats.get(chat_key) {
            Some(c) if c.ext.is_none() => self.pick_ext_for(&c.want),
            _ => None,
        };
        // The caller read the user agent from the chat's old connection, which is gone.
        let adopted_ua = adopted.and_then(|e| self.exts.get(&e)).map(|e| e.user_agent.clone());
        let user_agent = adopted_ua.as_deref().unwrap_or(user_agent);
        let Some(chat) = self.chats.get_mut(chat_key) else { return Route::Fail("unknown chat".into()) };
        if let Some(e) = adopted {
            chat.ext = Some(e);
            chat.window_id = None;
            chat.tabs.clear();
        }
        let Some(ext) = chat.ext else {
            return Route::Fail(not_connected(&chat.want));
        };
        if let Some(session_id) = session_id {
            let Some((tab, child)) = Self::tab_by_session(chat, session_id) else {
                return Route::Fail(format!("session {session_id} does not belong to this chat"));
            };
            let child = child.map(str::to_string);
            let child = child.as_deref();
            // A command that waits for a re-attach is recorded when it is sent, and one the tab refuses never is.
            if child.is_none() {
                if let Some(t) = chat.tabs.get_mut(&tab).filter(|t| t.state == TabState::Live) {
                    replay::record(&mut t.setup, method, params);
                }
            }
            let chat = &*chat;
            return match (method, child) {
                ("Page.bringToFront", None) => Route::Activate { ext, tab },
                // `page.close()` reaches the browser as this command, and Joe's tab is only ever let go of.
                ("Page.close", None) if chat.tabs.get(&tab).is_some_and(|t| t.adopted) => Route::ReleaseTab { ext, tab },
                // Hidden (minimized) windows only keep rendering, and so only
                // let clicks and screenshots finish, with focus emulation on.
                ("Emulation.setFocusEmulationEnabled", _) if params["enabled"] == json!(false) => Route::Reply(json!({})),
                // `allowAndName` makes the browser save a download under a GUID
                // name and wait for a `Browser.downloadProgress` that a
                // tab-scoped debugger session never gets, so the file is never
                // renamed (pc-1553). Downloads stay the browser's own here too.
                ("Page.setDownloadBehavior" | "Browser.setDownloadBehavior", _) => Route::Reply(json!({})),
                _ => Self::forward(chat, ext, tab, child),
            };
        }
        match method {
            "Browser.getVersion" => {
                let version = user_agent.split("Chrome/").nth(1).and_then(|v| v.split_whitespace().next()).unwrap_or("0.0.0.0");
                Route::Reply(json!({ "protocolVersion": "1.3", "product": format!("Chrome/{version}"), "revision": "", "userAgent": user_agent, "jsVersion": "" }))
            }
            // Downloads stay the browser's own; the rest are no-ops for a
            // browser that only ever holds this chat's tabs.
            "Browser.setDownloadBehavior" | "Target.setDiscoverTargets" => Route::Reply(json!({})),
            "Target.setAutoAttach" => {
                chat.auto_attach = true;
                events.extend(chat.tabs.values().map(Self::attached_event));
                Route::Reply(json!({}))
            }
            // Playwright's barrier after setAutoAttach: any answer will do.
            "Target.getTargetInfo" => Route::Reply(json!({ "targetInfo": { "targetId": "browser", "type": "browser", "title": "", "url": "", "attached": true, "canAccessOpener": false } })),
            "Target.getTargets" => Route::Reply(json!({ "targetInfos": chat.tabs.values().map(|t| t.target_info.clone()).collect::<Vec<_>>() })),
            "Target.createTarget" => Route::CreateTarget { ext, url: params["url"].as_str().unwrap_or("about:blank").to_string() },
            "Target.closeTarget" | "Target.activateTarget" => {
                let target_id = params["targetId"].as_str().unwrap_or_default();
                match chat.tabs.iter().find(|(_, t)| t.target_info["targetId"].as_str() == Some(target_id)) {
                    // Joe's own tab is never closed on a chat's say-so, only let go of.
                    Some((tab, t)) if method == "Target.closeTarget" && t.adopted => Route::ReleaseTab { ext, tab: *tab },
                    Some((tab, _)) if method == "Target.closeTarget" => Route::CloseTab { ext, tab: *tab },
                    Some((tab, _)) => Route::Activate { ext, tab: *tab },
                    None if method == "Target.closeTarget" => Route::Reply(json!({ "success": false })),
                    None => Route::Fail(format!("target {target_id} does not belong to this chat")),
                }
            }
            // Never Joe's whole browser: "closing" it closes this chat's window.
            "Browser.close" => {
                let release: Vec<TabId> = chat.tabs.iter().filter(|(_, t)| t.adopted).map(|(id, _)| *id).collect();
                match (chat.window_id, release.is_empty()) {
                    (None, true) => Route::Reply(json!({})),
                    (window, _) => Route::CloseWindow { ext, window, release },
                }
            }
            // Separate browser contexts would need a browser-wide session the
            // extension cannot give; Playwright MCP uses the default one.
            m if m.starts_with("Target.") && m.contains("BrowserContext") => Route::Fail(format!("{m} is not supported in Joe's browser")),
            // Browser-scoped (Storage.*, Network.*): chrome.debugger needs a
            // tab, and any of this chat's tabs gives the same answer.
            _ => match chat.tabs.iter().find(|(_, t)| t.state == TabState::Live).or_else(|| chat.tabs.iter().next()) {
                Some((tab, _)) => Self::forward(chat, ext, *tab, None),
                None => Route::Fail(format!("{method} needs a page open first")),
            },
        }
    }

    /// A command for a tab: sent now, held while the tab is attached again,
    /// or refused with the reason while another extension holds it.
    fn forward(chat: &Chat, ext: ExtId, tab: TabId, child: Option<&str>) -> Route {
        match chat.tabs.get(&tab).map(|t| t.state) {
            Some(TabState::Reattaching) => Route::Hold { ext, tab, target: tab_target(tab, child) },
            Some(TabState::Parked) => Route::Fail(replay::PARKED_MESSAGE.into()),
            _ => Route::Forward { ext, target: tab_target(tab, child) },
        }
    }

    /// Who should hear a `chrome.debugger.onEvent`, and as what message.
    pub fn route_event(&mut self, ext: ExtId, source: &Value, method: &str, params: &Value) -> Option<(String, Value)> {
        let tab = source["tabId"].as_i64()?;
        // A tab that dies under a live debugger announces it only here, and the
        // extension's onDetach may follow much later or never.
        if matches!(method, "Inspector.detached" | "Inspector.targetCrashed") {
            log::info!("browser bridge: {method} on tab {tab} (connection {ext}), params {params}");
        }
        let key = self.owners.get(&(ext, tab))?.clone();
        let t = self.chats.get_mut(&key)?.tabs.get_mut(&tab)?;
        if let Some(child) = params["sessionId"].as_str() {
            match method {
                "Target.attachedToTarget" => {
                    t.children.insert(child.to_string());
                }
                "Target.detachedFromTarget" => {
                    t.children.remove(child);
                }
                _ => {}
            }
        }
        let session = source["sessionId"].as_str().unwrap_or(&t.session_id).to_string();
        Some((key, json!({ "sessionId": session, "method": method, "params": params })))
    }

    /// For a tab whose debugger the browser detached with `target_closed`: the
    /// owning chat, when the tab should be re-attached once the extension
    /// confirms it is still open. Brave detaches
    /// a live tab when a freshly inserted `type=email` input gets focus
    /// (pc-1454), so a detach alone does not mean the tab is gone. `None` when no
    /// chat owns the tab or it has used up its re-attach budget.
    pub fn reattach_plan(&mut self, ext: ExtId, tab: TabId, now: Instant) -> Option<String> {
        let key = self.owners.get(&(ext, tab))?.clone();
        if self.closing.contains(&(ext, tab)) {
            return None;
        }
        self.chats.get(&key)?.tabs.get(&tab)?;
        self.reattached.retain(|_, v| v.iter().any(|t| now.saturating_duration_since(*t) < REATTACH_WINDOW));
        let used = self.reattached.entry((ext, tab)).or_default();
        used.retain(|t| now.saturating_duration_since(*t) < REATTACH_WINDOW);
        if used.len() >= REATTACH_MAX {
            return None;
        }
        used.push(now);
        Some(key)
    }

    pub fn tab_state(&self, ext: ExtId, tab: TabId) -> Option<TabState> {
        let key = self.owners.get(&(ext, tab))?;
        Some(self.chats.get(key)?.tabs.get(&tab)?.state)
    }

    fn tab_mut(&mut self, ext: ExtId, tab: TabId) -> Option<&mut Tab> {
        let key = self.owners.get(&(ext, tab))?;
        self.chats.get_mut(key)?.tabs.get_mut(&tab)
    }

    /// The debugger of a live tab was detached: the tab stays the chat's, in
    /// the same session, and its commands wait. Returns the detach events for
    /// the child sessions (iframes, workers) that died with the debugger; the
    /// replayed auto-attach announces the live ones again.
    pub fn begin_reattach(&mut self, ext: ExtId, tab: TabId) -> Option<Vec<Value>> {
        let t = self.tab_mut(ext, tab)?;
        t.state = TabState::Reattaching;
        t.redetached = false;
        let session = t.session_id.clone();
        Some(t.children.drain().map(|c| json!({ "sessionId": session, "method": "Target.detachedFromTarget", "params": { "sessionId": c } })).collect())
    }

    pub fn record_setup(&mut self, ext: ExtId, tab: TabId, method: &str, params: &Value) {
        if let Some(t) = self.tab_mut(ext, tab) {
            replay::record(&mut t.setup, method, params);
        }
    }

    /// The browser detached a tab's debugger while it was being attached again.
    pub fn note_redetach(&mut self, ext: ExtId, tab: TabId) {
        if let Some(t) = self.tab_mut(ext, tab) {
            t.redetached = true;
        }
    }

    /// Reads and clears the mark of `note_redetach`.
    pub fn take_redetach(&mut self, ext: ExtId, tab: TabId) -> bool {
        self.tab_mut(ext, tab).is_some_and(|t| std::mem::take(&mut t.redetached))
    }

    /// `false` when the tab is no longer owned.
    pub fn set_tab_state(&mut self, ext: ExtId, tab: TabId, state: TabState) -> bool {
        self.tab_mut(ext, tab).map(|t| t.state = state).is_some()
    }

    /// The session id and the setup to replay on it, for a tab being attached again.
    pub fn replay_plan(&self, ext: ExtId, tab: TabId) -> Option<(String, Vec<(String, Value)>)> {
        let key = self.owners.get(&(ext, tab))?;
        let t = self.chats.get(key)?.tabs.get(&tab)?;
        Some((t.session_id.clone(), t.setup.clone()))
    }

    /// The page's current url and title, keeping the target id the chat knows.
    /// `false` (and nothing changed) when the id now names a different page: a
    /// browser that restarted numbers its tabs again, so a re-bound tab id can
    /// belong to one of Joe's own tabs.
    pub fn refresh_target_info(&mut self, ext: ExtId, tab: TabId, info: &Value) -> bool {
        let Some(t) = self.tab_mut(ext, tab) else { return true };
        if let (Some(known), Some(now)) = (t.target_info["targetId"].as_str(), info["targetId"].as_str()) {
            if known != now {
                return false;
            }
        }
        for field in ["url", "title"] {
            if let Some(v) = info.get(field) {
                t.target_info[field] = v.clone();
            }
        }
        true
    }

    /// Keeps a command until its tab is attached again. Hands the command
    /// back when that already happened, so the caller sends it now.
    pub fn hold(&mut self, ext: ExtId, tab: TabId, held: Held) -> Result<(), Held> {
        if self.tab_state(ext, tab) != Some(TabState::Reattaching) {
            return Err(held);
        }
        self.held.entry((ext, tab)).or_default().push(held);
        Ok(())
    }

    pub fn take_held(&mut self, ext: ExtId, tab: TabId) -> Vec<Held> {
        self.held.remove(&(ext, tab)).unwrap_or_default()
    }

    /// A chat that left has nobody to answer.
    pub fn forget_held_of_chat(&mut self, key: &str) {
        self.held.retain(|_, v| v.first().is_some_and(|h| h.key != key));
    }

    /// The chat is closing these tabs itself, so the detach that follows must
    /// not be answered with a re-attach.
    pub fn mark_closing(&mut self, ext: ExtId, tabs: &[TabId]) {
        self.closing.extend(tabs.iter().map(|t| (ext, *t)));
    }

    /// The close failed, so the tab is still the chat's and a later detach is a fault again.
    pub fn unmark_closing(&mut self, ext: ExtId, tabs: &[TabId]) {
        for t in tabs {
            self.closing.remove(&(ext, *t));
        }
    }

    /// Forgets a tab (closed, or its debugger detached) and returns the chat
    /// to notify with the matching detach event.
    pub fn drop_tab(&mut self, ext: ExtId, tab: TabId) -> Option<(String, Value)> {
        self.closing.remove(&(ext, tab));
        let key = self.owners.remove(&(ext, tab))?;
        let t = self.chats.get_mut(&key)?.tabs.remove(&tab)?;
        let event = json!({ "method": "Target.detachedFromTarget", "params": { "sessionId": t.session_id, "targetId": t.target_info["targetId"] } });
        Some((key, event))
    }

    /// The chat that should take a newly created tab, if any: the one whose
    /// window it opened in, or the owner of the tab that opened it.
    pub fn claimant(&self, ext: ExtId, window: Option<WindowId>, opener: Option<TabId>) -> Option<String> {
        if let Some(key) = opener.and_then(|o| self.owners.get(&(ext, o))) {
            return Some(key.clone());
        }
        let window = window?;
        self.chats.iter().find(|(_, c)| c.ext == Some(ext) && c.window_id == Some(window)).map(|(k, _)| k.clone())
    }

    /// The chat's other self-opened tabs, to close once it opened `newest`:
    /// a chat works in one tab at a time, so each new one replaces the last
    /// instead of piling up. Page-opened tabs stay, since closing the page
    /// that opened a sign-in popup breaks that sign-in.
    pub fn superseded(&self, chat_key: &str, newest: TabId) -> Vec<TabId> {
        self.chats.get(chat_key).map_or_else(Vec::new, |c| {
            c.tabs.iter().filter(|(id, t)| **id != newest && t.chat_opened && !t.adopted).map(|(id, _)| *id).collect()
        })
    }

    /// An extension connection went away: every chat on it loses its tabs
    /// and window, except a chat waiting for the same install to come back
    /// (`close_ext` marks those first). Returns the detach events to deliver.
    pub fn drop_ext(&mut self, ext: ExtId) -> Vec<(String, Value)> {
        self.exts.remove(&ext);
        let waiting: HashSet<&String> = self.chats.iter().filter(|(_, c)| c.reconnect.is_some()).map(|(k, _)| k).collect();
        let kept = |owners: &HashMap<(ExtId, TabId), String>, k: &(ExtId, TabId)| owners.get(k).is_some_and(|o| waiting.contains(o));
        let owners = &self.owners;
        self.reattached.retain(|k, _| k.0 != ext || kept(owners, k));
        self.closing.retain(|k| k.0 != ext || kept(owners, k));
        let tabs: Vec<_> = self.owners.keys().filter(|k| k.0 == ext && !kept(&self.owners, k)).copied().collect();
        let events = tabs.into_iter().filter_map(|(e, t)| self.drop_tab(e, t)).collect();
        for chat in self.chats.values_mut().filter(|c| c.ext == Some(ext) && c.reconnect.is_none()) {
            chat.ext = None;
            chat.window_id = None;
        }
        events
    }
}

pub fn tab_target(tab: TabId, child: Option<&str>) -> Value {
    match child {
        Some(s) => json!({ "tabId": tab, "sessionId": s }),
        None => json!({ "tabId": tab }),
    }
}

/// Why a chat has no browser to drive, naming the one it was set to use.
pub fn not_connected(want: &Mine) -> String {
    if want.profile.is_none() {
        return NOT_CONNECTED.into();
    }
    format!(
        "{} is not connected to Claude Conductor, and no other browser was used instead. Tell Joe with send_message to open a window of \
that browser profile; if it still does not connect, the Claude Conductor Browser Bridge extension has to be added to it (Settings > \
Claude's browser > Open folder). Use browser_target to switch only if Joe says so.",
        want.label()
    )
}

/// `not_connected` for a profile that no amount of waiting would connect.
pub fn cannot_connect_message(want: &Mine, why: Unconnectable) -> String {
    let reason = match why {
        Unconnectable::NoSuchProfile => format!("{} has no such profile any more: pick another one in Settings > Claude's browser", want.app.label()),
        Unconnectable::NoExtension => "that profile does not have the Claude Conductor Browser Bridge extension: it has to be added to it (Settings > Claude's browser > Open folder)".to_string(),
    };
    format!("{} cannot be driven, and no other browser was used instead: {reason}. Tell Joe with send_message.", want.label())
}

pub const NOT_CONNECTED: &str = "Joe's browser is not connected to Claude Conductor: the Claude Conductor Browser Bridge extension \
is not running in it. Tell Joe with send_message to open that browser and check the extension is installed (Settings > Claude's \
browser), or use browser_target to switch to Claude's own browser.";

#[cfg(test)]
mod tests {
    use super::*;

    fn ext(app: Option<App>, ready: bool) -> Ext {
        Ext { app, user_agent: "Mozilla/5.0 Chrome/155.0.1.2 Safari/537.36".into(), connected_at: Instant::now(), ready, install_id: String::new(), profile: None }
    }

    fn brave(profile: Option<&str>) -> Mine {
        Mine { app: App::Brave, profile: profile.map(str::to_string), name: None }
    }

    fn profile_ext(folder: &str) -> Ext {
        Ext { profile: Some(folder.to_string()), ..ext(Some(App::Brave), true) }
    }

    #[test]
    fn a_chat_on_a_named_profile_is_not_handed_to_another_with_the_same_install_id() {
        let mut m = model_with_chat("a");
        m.chats.get_mut("a").unwrap().want = brave(Some("Profile 8"));
        m.exts.insert(1, Ext { install_id: "i".into(), ..profile_ext("Profile 8") });
        m.exts.insert(2, Ext { install_id: "i".into(), ..ext(Some(App::Brave), true) });
        m.close_ext(1, Instant::now());
        assert_eq!(m.chats["a"].ext, Some(1), "it still waits for its own profile");
        m.exts.insert(3, Ext { install_id: "i".into(), ..profile_ext("Profile 8") });
        m.rebind(3);
        assert_eq!(m.chats["a"].ext, Some(3));
    }

    fn model_with_chat(key: &str) -> Model {
        let mut m = Model::default();
        m.exts.insert(1, ext(Some(App::Brave), true));
        m.chats.insert(key.into(), Chat { want: brave(None), ext: Some(1), window_id: Some(10), tabs: HashMap::new(), auto_attach: false, reconnect: None, parked: None });
        m
    }

    fn add_tab(m: &mut Model, key: &str, tab: TabId, target: &str) -> String {
        let session = m.new_session_id();
        m.owners.insert((1, tab), key.into());
        m.chats.get_mut(key).unwrap().tabs.insert(tab, Tab { session_id: session.clone(), target_info: json!({ "targetId": target, "type": "page" }), children: HashSet::new(), chat_opened: true, ..Default::default() });
        session
    }

    fn route(m: &mut Model, key: &str, method: &str, params: Value, session: Option<&str>) -> (Route, Vec<Value>) {
        let mut events = vec![];
        let r = m.route(key, method, &params, session, "Mozilla/5.0 Chrome/155.0.1.2 Safari/537.36", &mut events);
        (r, events)
    }

    #[test]
    fn a_chat_cannot_reach_another_chats_tab() {
        let mut m = model_with_chat("a");
        m.chats.insert("b".into(), Chat { want: brave(None), ext: Some(1), window_id: Some(11), tabs: HashMap::new(), auto_attach: false, reconnect: None, parked: None });
        let b_session = add_tab(&mut m, "b", 7, "T7");
        let (r, _) = route(&mut m, "a", "Runtime.evaluate", json!({}), Some(&b_session));
        assert!(matches!(r, Route::Fail(e) if e.contains("does not belong")));
        let (r, _) = route(&mut m, "a", "Target.closeTarget", json!({ "targetId": "T7" }), None);
        assert_eq!(r, Route::Reply(json!({ "success": false })), "closing someone else's tab is a no-op");
        let (r, _) = route(&mut m, "a", "Target.getTargets", json!({}), None);
        assert_eq!(r, Route::Reply(json!({ "targetInfos": [] })), "other chats' tabs are invisible");
    }

    #[test]
    fn own_tab_commands_and_child_sessions_forward_to_the_tab() {
        let mut m = model_with_chat("a");
        let s = add_tab(&mut m, "a", 5, "T5");
        assert_eq!(route(&mut m, "a", "Page.navigate", json!({}), Some(&s)).0, Route::Forward { ext: 1, target: json!({ "tabId": 5 }) });
        m.route_event(1, &json!({ "tabId": 5 }), "Target.attachedToTarget", &json!({ "sessionId": "CHILD" }));
        assert_eq!(route(&mut m, "a", "Runtime.enable", json!({}), Some("CHILD")).0, Route::Forward { ext: 1, target: json!({ "tabId": 5, "sessionId": "CHILD" }) });
    }

    #[test]
    fn raising_a_page_never_raises_its_window_and_focus_emulation_stays_on() {
        let mut m = model_with_chat("a");
        let s = add_tab(&mut m, "a", 5, "T5");
        assert_eq!(route(&mut m, "a", "Page.bringToFront", json!({}), Some(&s)).0, Route::Activate { ext: 1, tab: 5 });
        assert_eq!(route(&mut m, "a", "Emulation.setFocusEmulationEnabled", json!({ "enabled": false }), Some(&s)).0, Route::Reply(json!({})));
        assert!(matches!(route(&mut m, "a", "Emulation.setFocusEmulationEnabled", json!({ "enabled": true }), Some(&s)).0, Route::Forward { .. }));
    }

    #[test]
    fn a_page_cannot_switch_the_browser_to_guid_named_downloads() {
        let mut m = model_with_chat("a");
        let s = add_tab(&mut m, "a", 5, "T5");
        let params = json!({ "behavior": "allowAndName", "downloadPath": "C:/x", "eventsEnabled": true });
        for method in ["Page.setDownloadBehavior", "Browser.setDownloadBehavior"] {
            assert_eq!(route(&mut m, "a", method, params.clone(), Some(&s)).0, Route::Reply(json!({})), "{method} on a tab session");
        }
        assert_eq!(route(&mut m, "a", "Browser.setDownloadBehavior", params, None).0, Route::Reply(json!({})), "and on the root session");
    }

    #[test]
    fn closing_the_browser_closes_only_the_chats_window() {
        let mut m = model_with_chat("a");
        assert_eq!(route(&mut m, "a", "Browser.close", json!({}), None).0, Route::CloseWindow { ext: 1, window: Some(10), release: vec![] });
    }

    #[test]
    fn root_auto_attach_replays_the_chats_own_tabs() {
        let mut m = model_with_chat("a");
        let s = add_tab(&mut m, "a", 5, "T5");
        let (r, events) = route(&mut m, "a", "Target.setAutoAttach", json!({ "autoAttach": true }), None);
        assert_eq!(r, Route::Reply(json!({})));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["params"]["sessionId"], json!(s));
        assert_eq!(events[0]["params"]["targetInfo"]["attached"], json!(true));
        assert!(m.chats["a"].auto_attach);
    }

    #[test]
    fn version_comes_from_the_real_browser() {
        let mut m = model_with_chat("a");
        let (Route::Reply(v), _) = route(&mut m, "a", "Browser.getVersion", json!({}), None) else { panic!() };
        assert_eq!(v["product"], json!("Chrome/155.0.1.2"));
    }

    #[test]
    fn a_chat_with_no_browser_gets_the_way_out() {
        let mut m = model_with_chat("a");
        // No connection of the chat's browser left to adopt, so the chat needs the way out.
        m.drop_ext(1);
        assert!(matches!(route(&mut m, "a", "Browser.getVersion", json!({}), None).0, Route::Fail(e) if e.contains("browser_target")));
    }

    #[test]
    fn events_go_only_to_the_tab_owner_with_its_session() {
        let mut m = model_with_chat("a");
        let s = add_tab(&mut m, "a", 5, "T5");
        let (key, msg) = m.route_event(1, &json!({ "tabId": 5 }), "Page.loadEventFired", &json!({})).unwrap();
        assert_eq!((key.as_str(), msg["sessionId"].as_str()), ("a", Some(s.as_str())));
        assert!(m.route_event(1, &json!({ "tabId": 6 }), "Page.loadEventFired", &json!({})).is_none(), "a tab no chat owns stays silent");
        assert!(m.route_event(2, &json!({ "tabId": 5 }), "Page.loadEventFired", &json!({})).is_none(), "same tab id in another browser");
    }

    #[test]
    fn new_tabs_go_to_the_window_owner_or_the_opener_owner() {
        let mut m = model_with_chat("a");
        add_tab(&mut m, "a", 5, "T5");
        assert_eq!(m.claimant(1, Some(10), None).as_deref(), Some("a"));
        assert_eq!(m.claimant(1, Some(99), Some(5)).as_deref(), Some("a"), "a popup in its own window");
        assert_eq!(m.claimant(1, Some(99), None), None, "Joe's own windows are never claimed");
    }

    #[test]
    fn a_new_chat_opened_tab_supersedes_the_old_one_but_never_a_popup() {
        let mut m = model_with_chat("a");
        add_tab(&mut m, "a", 5, "T5");
        add_tab(&mut m, "a", 6, "T6");
        m.chats.get_mut("a").unwrap().tabs.get_mut(&6).unwrap().chat_opened = false;
        add_tab(&mut m, "a", 7, "T7");
        assert_eq!(m.superseded("a", 7), vec![5], "the old tab goes, the popup stays");
        assert!(m.superseded("nobody", 7).is_empty());
    }

    #[test]
    fn a_detached_tab_gets_three_reattaches_a_minute_then_is_left_dropped() {
        let mut m = model_with_chat("a");
        add_tab(&mut m, "a", 5, "T5");
        let t0 = Instant::now();
        assert_eq!(m.reattach_plan(1, 5, t0), Some("a".to_string()));
        assert!(m.reattach_plan(1, 5, t0 + Duration::from_secs(1)).is_some());
        assert!(m.reattach_plan(1, 5, t0 + Duration::from_secs(2)).is_some());
        assert_eq!(m.reattach_plan(1, 5, t0 + Duration::from_secs(3)), None, "a loop of detaches stops");
        assert!(m.reattach_plan(1, 5, t0 + Duration::from_secs(70)).is_some(), "the budget refills after a minute");
        assert_eq!(m.reattach_plan(1, 6, t0), None, "a tab no chat owns is never re-attached");
        assert_eq!(m.reattach_plan(2, 5, t0), None, "same tab id in another browser");
    }

    #[test]
    fn a_tab_the_chat_is_closing_is_never_reattached() {
        let mut m = model_with_chat("a");
        add_tab(&mut m, "a", 5, "T5");
        m.mark_closing(1, &[5]);
        assert_eq!(m.reattach_plan(1, 5, Instant::now()), None);
        m.drop_tab(1, 5);
        assert!(m.closing.is_empty(), "the mark goes with the tab");
    }

    #[test]
    fn a_failed_close_makes_a_detach_a_fault_again() {
        let mut m = model_with_chat("a");
        add_tab(&mut m, "a", 5, "T5");
        add_tab(&mut m, "a", 6, "T6");
        m.mark_closing(1, &[5]);
        m.unmark_closing(1, &[5]);
        assert!(m.reattach_plan(1, 5, Instant::now()).is_some(), "tabs.remove failed: the tab is alive");
    }

    #[test]
    fn a_live_tab_detach_keeps_the_session_and_replays_the_setup_in_order() {
        let mut m = model_with_chat("a");
        let s = add_tab(&mut m, "a", 5, "T5");
        for (method, params) in [
            ("Page.enable", json!({})),
            ("Runtime.enable", json!({})),
            ("Page.setLifecycleEventsEnabled", json!({ "enabled": true })),
            ("Page.addScriptToEvaluateOnNewDocument", json!({ "source": "init" })),
            ("Page.navigate", json!({ "url": "https://example.com" })),
            ("Emulation.setDeviceMetricsOverride", json!({ "width": 800 })),
        ] {
            assert!(matches!(route(&mut m, "a", method, params, Some(&s)).0, Route::Forward { .. }));
        }
        m.route_event(1, &json!({ "tabId": 5 }), "Target.attachedToTarget", &json!({ "sessionId": "CHILD" }));
        assert_eq!(m.reattach_plan(1, 5, Instant::now()), Some("a".to_string()));
        let events = m.begin_reattach(1, 5).unwrap();
        assert_eq!(events.len(), 1, "the iframe session that died with the debugger is announced gone");
        assert_eq!(events[0]["params"]["sessionId"], json!("CHILD"));
        let (session, setup) = m.replay_plan(1, 5).unwrap();
        assert_eq!(session, s, "the chat's session id survives, so Playwright sees no new page");
        let methods: Vec<_> = setup.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(methods, ["Page.enable", "Runtime.enable", "Page.setLifecycleEventsEnabled", "Page.addScriptToEvaluateOnNewDocument", "Emulation.setDeviceMetricsOverride"]);
        assert!(m.chats["a"].tabs.contains_key(&5) && m.owners.contains_key(&(1, 5)), "the tab is still the chat's");
    }

    #[test]
    fn a_setup_command_sent_while_the_tab_waits_is_not_recorded_until_it_is_sent() {
        let mut m = model_with_chat("a");
        let s = add_tab(&mut m, "a", 5, "T5");
        m.begin_reattach(1, 5);
        let (r, _) = route(&mut m, "a", "Page.addScriptToEvaluateOnNewDocument", json!({ "source": "x" }), Some(&s));
        assert!(matches!(r, Route::Hold { .. }));
        assert!(m.replay_plan(1, 5).unwrap().1.is_empty(), "replaying it and then sending it would run it twice");
        m.set_tab_state(1, 5, TabState::Live);
        m.record_setup(1, 5, "Page.addScriptToEvaluateOnNewDocument", &json!({ "source": "x" }));
        assert_eq!(m.replay_plan(1, 5).unwrap().1.len(), 1, "once it was sent, a later re-attach replays it");
    }

    #[test]
    fn a_second_detach_during_the_reattach_is_remembered_once() {
        let mut m = model_with_chat("a");
        add_tab(&mut m, "a", 5, "T5");
        m.begin_reattach(1, 5);
        assert!(!m.take_redetach(1, 5));
        m.note_redetach(1, 5);
        assert!(m.take_redetach(1, 5));
        assert!(!m.take_redetach(1, 5), "the mark is read once");
    }

    #[test]
    fn a_command_during_the_reattach_waits_and_a_parked_tab_says_why() {
        let mut m = model_with_chat("a");
        let s = add_tab(&mut m, "a", 5, "T5");
        m.begin_reattach(1, 5);
        let (r, _) = route(&mut m, "a", "Page.navigate", json!({ "url": "https://example.com" }), Some(&s));
        assert_eq!(r, Route::Hold { ext: 1, tab: 5, target: json!({ "tabId": 5 }) });
        let (r, _) = route(&mut m, "a", "Storage.getCookies", json!({}), None);
        assert!(matches!(r, Route::Hold { tab: 5, .. }), "a browser-scoped call lands on the same tab");
        let held = Held { key: "a".into(), id: json!(1), session: Some(s.clone()), target: json!({ "tabId": 5 }), method: "Page.navigate".into(), params: json!({}) };
        assert!(m.hold(1, 5, held).is_ok());
        assert_eq!(m.take_held(1, 5).len(), 1);
        m.set_tab_state(1, 5, TabState::Parked);
        let (r, _) = route(&mut m, "a", "Page.navigate", json!({}), Some(&s));
        assert!(matches!(r, Route::Fail(e) if e.contains("BLOCKED ON JOE") && e.contains("do not open a new one")));
        m.set_tab_state(1, 5, TabState::Live);
        let held = Held { key: "a".into(), id: json!(2), session: None, target: json!({}), method: "x".into(), params: json!({}) };
        assert!(m.hold(1, 5, held).is_err(), "a tab that is live again takes its command now");
    }

    #[test]
    fn a_dropped_extension_detaches_its_chats() {
        let mut m = model_with_chat("a");
        add_tab(&mut m, "a", 5, "T5");
        let events = m.drop_ext(1);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].1["method"], json!("Target.detachedFromTarget"));
        assert!(m.owners.is_empty() && m.chats["a"].ext.is_none() && m.chats["a"].window_id.is_none());
    }

    #[test]
    fn a_chat_whose_connection_dropped_adopts_the_reconnected_extension() {
        let mut m = model_with_chat("a");
        add_tab(&mut m, "a", 5, "T5");
        m.drop_ext(1);
        let (r, _) = route(&mut m, "a", "Browser.getVersion", json!({}), None);
        assert_eq!(r, Route::Fail(NOT_CONNECTED.into()), "nothing to reconnect to yet");
        m.exts.insert(2, ext(Some(App::Brave), true));
        let (r, _) = route(&mut m, "a", "Browser.getVersion", json!({}), None);
        assert!(matches!(r, Route::Reply(_)), "the next call picks up the new connection");
        assert_eq!(m.chats["a"].ext, Some(2));
        assert!(m.chats["a"].tabs.is_empty() && m.chats["a"].window_id.is_none());
        let (r, _) = route(&mut m, "a", "Target.createTarget", json!({ "url": "about:blank" }), None);
        assert_eq!(r, Route::CreateTarget { ext: 2, url: "about:blank".into() });
    }

    #[test]
    fn the_newest_matching_browser_wins_and_a_lone_unknown_one_is_used() {
        let mut m = Model::default();
        m.exts.insert(1, ext(Some(App::Chrome), true));
        assert_eq!(m.pick_ext(App::Brave), None, "a different known browser is never used");
        std::thread::sleep(std::time::Duration::from_millis(2));
        m.exts.insert(2, ext(Some(App::Chrome), true));
        assert_eq!(m.pick_ext(App::Chrome), Some(2));
        let mut lone = Model::default();
        lone.exts.insert(3, ext(None, true));
        assert_eq!(lone.pick_ext(App::Edge), Some(3));
        lone.exts.insert(4, ext(None, false));
        assert_eq!(lone.pick_ext(App::Edge), Some(3), "a connection that has not said hello does not count");
    }

    #[test]
    fn a_named_profile_takes_only_its_own_connection() {
        let mut m = Model::default();
        m.exts.insert(1, profile_ext("Profile 1"));
        assert_eq!(m.pick_ext_for(&brave(Some("Profile 8"))), None, "the only Brave up is another profile");
        std::thread::sleep(std::time::Duration::from_millis(2));
        m.exts.insert(2, profile_ext("Profile 8"));
        assert_eq!(m.pick_ext_for(&brave(Some("Profile 1"))), Some(1), "the newer connection is not it");
        assert_eq!(m.pick_ext_for(&brave(Some("Profile 8"))), Some(2));
        assert_eq!(m.pick_ext_for(&brave(None)), Some(2), "no profile named keeps the newest-wins pick");
        m.exts.insert(3, ext(Some(App::Brave), true));
        assert_eq!(m.pick_ext_for(&brave(Some("Profile 2"))), None, "a connection of unknown profile is not a match");
        m.exts.get_mut(&2).unwrap().ready = false;
        assert_eq!(m.pick_ext_for(&brave(Some("Profile 8"))), None, "a connection that has not said hello does not count");
    }

    #[test]
    fn a_chat_whose_profile_is_away_is_told_its_name_and_adopts_nothing_else() {
        let mut m = model_with_chat("a");
        m.chats.get_mut("a").unwrap().want = Mine { name: Some("Brave Cinnamon".into()), ..brave(Some("Profile 8")) };
        m.drop_ext(1);
        m.exts.insert(2, profile_ext("Profile 1"));
        let (r, _) = route(&mut m, "a", "Browser.getVersion", json!({}), None);
        let Route::Fail(msg) = r else { panic!("{r:?}") };
        assert!(msg.starts_with("Brave Cinnamon is not connected"), "{msg}");
        assert_eq!(m.chats["a"].ext, None, "it adopted nothing");
        m.exts.insert(3, profile_ext("Profile 8"));
        assert!(matches!(route(&mut m, "a", "Browser.getVersion", json!({}), None).0, Route::Reply(_)));
        assert_eq!(m.chats["a"].ext, Some(3));
    }
}
