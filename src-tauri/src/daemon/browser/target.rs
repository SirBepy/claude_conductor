//! Which browser a chat's `browser_*` tools drive: the daemon's own Chrome
//! profile, or one of Joe's real browsers reached through the Claude
//! Conductor Browser Bridge extension (`bridge/`).

use std::borrow::Cow;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::profiles;
use crate::types::Settings;

/// Settings keys (all in `Settings.extra`, so no struct change). They give
/// the browser a chat starts on and Joe's default browser, which a project's
/// `browser` field replaces for its chats; a chat can override both with
/// `browser_target`.
const MODE_KEY: &str = "claudeBrowserMode";
const APP_KEY: &str = "claudeBrowserMineApp";
const PROFILE_KEY: &str = "claudeBrowserMineProfile";
/// Joe's own names for his browser profiles, by [`browser_id`].
const NAMES_KEY: &str = "claudeBrowserNames";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum App {
    Chrome,
    Edge,
    Brave,
}

impl App {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "chrome" => Some(App::Chrome),
            "edge" => Some(App::Edge),
            "brave" => Some(App::Brave),
            _ => None,
        }
    }

    pub const ALL: [App; 3] = [App::Chrome, App::Brave, App::Edge];

    pub fn key(self) -> &'static str {
        match self {
            App::Chrome => "chrome",
            App::Edge => "edge",
            App::Brave => "brave",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            App::Chrome => "Chrome",
            App::Edge => "Edge",
            App::Brave => "Brave",
        }
    }
}

/// One of Joe's own browsers. `profile` is the profile directory name
/// ("Default", "Profile 1"); `None` takes whichever profile connected last.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mine {
    pub app: App,
    pub profile: Option<String>,
    /// What Joe renamed this profile to; `None` goes by the browser's own name.
    pub name: Option<String>,
}

/// How settings name one browser profile ("brave/Profile 8"); without a
/// folder, the browser alone ("brave").
pub fn browser_id(app: App, folder: Option<&str>) -> String {
    match folder {
        Some(f) => format!("{}/{f}", app.key()),
        None => app.key().to_string(),
    }
}

fn parse_id(id: &str) -> Option<(App, Option<String>)> {
    let (app, folder) = match id.split_once('/') {
        Some((app, folder)) => (app, Some(folder.trim()).filter(|f| !f.is_empty())),
        None => (id, None),
    };
    Some((App::parse(app)?, folder.map(str::to_string)))
}

fn custom_name(settings: &Settings, app: App, folder: Option<&str>) -> Option<String> {
    let id = browser_id(app, folder);
    let name = settings.extra.get(NAMES_KEY)?.get(&id)?.as_str()?.trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// `settings` as the chat working in `cwd` must read it: its project's browser
/// (or its project group's) in place of Joe's default one.
pub fn settings_for_chat<'a>(settings: &'a Settings, cwd: Option<&Path>) -> Cow<'a, Settings> {
    let own = cwd.and_then(|cwd| crate::settings::identity::resolve_project_browser(&settings.effective_projects(), cwd));
    let Some((app, folder)) = own.as_deref().and_then(parse_id) else { return Cow::Borrowed(settings) };
    let mut chat = settings.clone();
    chat.extra.insert(APP_KEY.to_string(), json!(app.key()));
    chat.extra.insert(PROFILE_KEY.to_string(), json!(folder.unwrap_or_default()));
    Cow::Owned(chat)
}

/// Every profile of Joe's browsers that has the bridge extension.
pub fn known_browsers(settings: &Settings) -> Vec<Mine> {
    App::ALL
        .into_iter()
        .filter_map(|app| Some((app, profiles::user_data_dir(app)?)))
        .flat_map(|(app, root)| {
            profiles::with_bridge_in(&root).into_iter().map(move |p| {
                let name = custom_name(settings, app, Some(&p.folder)).unwrap_or_else(|| format!("{} {}", app.label(), p.label));
                Mine { app, profile: Some(p.folder), name: Some(name) }
            })
        })
        .collect()
}

/// The known profile `wanted` means: its folder, its name, or its name without
/// the browser's ("Cinnamon" for "Brave Cinnamon"). `app` narrows the search.
fn find_known<'a>(known: &'a [Mine], app: Option<App>, wanted: &str) -> Option<&'a Mine> {
    let of_app = || known.iter().filter(|k| app.is_none_or(|a| k.app == a));
    let same = |a: &str| a.eq_ignore_ascii_case(wanted);
    of_app().find(|k| k.profile.as_deref().is_some_and(same)).filter(|_| app.is_some()).or_else(|| {
        let mut named = of_app().filter(|k| {
            k.name.as_deref().is_some_and(|n| same(n) || n.split_once(' ').is_some_and(|(first, rest)| first.eq_ignore_ascii_case(k.app.label()) && same(rest)))
        });
        match (named.next(), named.next()) {
            (Some(only), None) => Some(only),
            _ => None,
        }
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    Own,
    Mine(Mine),
}

/// What a `browser_target` call asks for.
#[derive(Debug, PartialEq, Eq)]
pub enum Request {
    /// No `target` given: report the chat's current browser, change nothing.
    Report,
    /// Drop the chat's own choice, back to what Settings says.
    Default,
    Set(Target),
}

impl Target {
    pub fn same_browser(&self, other: &Target) -> bool {
        match (self, other) {
            (Target::Mine(a), Target::Mine(b)) => a.same_browser(b),
            _ => self == other,
        }
    }

    /// The browser a chat starts on.
    pub fn from_settings(settings: &Settings) -> Self {
        if settings.str_extra(MODE_KEY) == Some("mine") {
            Target::Mine(Mine::from_settings(settings))
        } else {
            Target::Own
        }
    }

    /// Plain words for a tool result.
    pub fn describe(&self) -> String {
        match self {
            Target::Own => "Claude's own Chrome profile, signed in only to accounts set up for Claude".to_string(),
            Target::Mine(mine) => match &mine.profile {
                Some(_) => format!("Joe's own {}", mine.label()),
                None => format!("Joe's own {}, whichever profile connected last", mine.app.label()),
            },
        }
    }

    /// Parses a `browser_target` call. `fallback` supplies the app and
    /// profile a "mine" request leaves out (the project's or Settings'
    /// browser); `known` lets `profile` be a name Joe uses for one.
    pub fn parse_request(args: &Value, fallback: &Mine, known: &[Mine]) -> Result<Request, String> {
        let Some(target) = args["target"].as_str() else {
            return Ok(Request::Report);
        };
        match target {
            "default" => Ok(Request::Default),
            "own" => Ok(Request::Set(Target::Own)),
            "mine" => {
                let asked = match args["app"].as_str() {
                    Some(name) => Some(App::parse(name).ok_or_else(|| format!("app must be chrome, edge or brave, not \"{name}\""))?),
                    None => None,
                };
                let app = asked.unwrap_or(fallback.app);
                // A blank `profile` is a field left empty, never "any profile".
                let mine = match args["profile"].as_str().map(str::trim).filter(|p| !p.is_empty()) {
                    Some(wanted) => match find_known(known, asked, wanted) {
                        Some(found) => found.clone(),
                        None => Mine { app, profile: Some(wanted.to_string()), name: None },
                    },
                    // A folder belongs to one browser, so another app does not inherit it.
                    None if app == fallback.app => fallback.clone(),
                    None => Mine { app, profile: None, name: None },
                };
                // Refuse a bad profile name now, not on the first page load.
                mine.validate()?;
                Ok(Request::Set(Target::Mine(mine)))
            }
            other => Err(format!("target must be own, mine or default, not \"{other}\"")),
        }
    }
}

impl Mine {
    /// The app and profile Settings holds, whether or not it is the starting mode.
    pub fn from_settings(settings: &Settings) -> Self {
        let app = settings.str_extra(APP_KEY).and_then(App::parse).unwrap_or(App::Chrome);
        let profile = settings.str_extra(PROFILE_KEY).map(str::trim).filter(|p| !p.is_empty()).map(str::to_string);
        Mine::of(settings, app, profile)
    }

    /// `app`'s `profile` under the name Joe gave it, if he did.
    pub fn of(settings: &Settings, app: App, profile: Option<String>) -> Mine {
        let name = custom_name(settings, app, profile.as_deref());
        Mine { app, profile, name }
    }

    /// The name Joe knows this browser by: "Brave Cinnamon".
    pub fn label(&self) -> String {
        match (&self.name, &self.profile) {
            (Some(name), _) => name.clone(),
            (None, Some(folder)) => profiles::default_name(self.app, folder),
            (None, None) => self.app.label().to_string(),
        }
    }

    /// With the name read now, so a later `label` opens no file (the bridge
    /// writes its messages under a lock).
    pub fn named(&self) -> Mine {
        Mine { name: Some(self.label()), ..self.clone() }
    }

    /// The same app and profile, whatever each calls it.
    pub fn same_browser(&self, other: &Mine) -> bool {
        self.app == other.app && self.profile == other.profile
    }

    /// Refuses a profile name the browser would read as a path or a flag.
    fn validate(&self) -> Result<(), String> {
        match &self.profile {
            Some(p) if p.contains(['/', '\\']) || p.starts_with('-') => {
                Err(format!("\"{p}\" is not a browser profile folder name (try \"Default\" or \"Profile 1\")"))
            }
            _ => Ok(()),
        }
    }

    /// Flags that start the browser (or wake a running one) on this profile
    /// without opening a window, so the bridge extension comes up and
    /// connects without anything landing on Joe's screen.
    fn launch_args(&self) -> Vec<String> {
        let mut args = vec!["--no-startup-window".to_string()];
        if let Some(p) = &self.profile {
            args.push(format!("--profile-directory={p}"));
        }
        args
    }

    /// Starts the browser detached from the daemon, so it outlives it.
    pub fn launch_in_background(&self) -> Result<(), String> {
        self.validate()?;
        // Tests never start this PC's real browsers.
        if cfg!(test) {
            return Err("tests start no browser".into());
        }
        let exe = exe_candidates(self.app).into_iter().find(|p| p.is_file()).ok_or_else(|| format!("{} is not installed in a standard location", self.app.label()))?;
        crate::daemon::spawn_self::spawn_detached(&exe, &self.launch_args()).map(|_| ()).map_err(|e| e.to_string())
    }
}

fn exe_candidates(app: App) -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let rel = match app {
            App::Chrome => r"Google\Chrome\Application\chrome.exe",
            App::Edge => r"Microsoft\Edge\Application\msedge.exe",
            App::Brave => r"BraveSoftware\Brave-Browser\Application\brave.exe",
        };
        ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"].iter().filter_map(|var| std::env::var_os(var)).map(|base| PathBuf::from(base).join(rel)).collect()
    }
    #[cfg(target_os = "macos")]
    {
        vec![PathBuf::from(match app {
            App::Chrome => "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            App::Edge => "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            App::Brave => "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        })]
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let names: &[&str] = match app {
            App::Chrome => &["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"],
            App::Edge => &["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"],
            App::Brave => &["/usr/bin/brave-browser", "/usr/bin/brave", "/opt/brave.com/brave/brave-browser"],
        };
        names.iter().map(PathBuf::from).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn settings(pairs: &[(&str, &str)]) -> Settings {
        let mut s = Settings::default();
        for (k, v) in pairs {
            s.extra.insert((*k).to_string(), json!(v));
        }
        s
    }

    fn mine(app: App, profile: Option<&str>) -> Mine {
        Mine { app, profile: profile.map(str::to_string), name: None }
    }

    fn named(app: App, folder: &str, name: &str) -> Mine {
        Mine { app, profile: Some(folder.to_string()), name: Some(name.to_string()) }
    }

    #[test]
    fn default_settings_drive_the_daemons_own_browser() {
        assert_eq!(Target::from_settings(&Settings::default()), Target::Own);
        assert_eq!(Target::from_settings(&settings(&[("claudeBrowserMode", "own")])), Target::Own);
        assert_eq!(Target::from_settings(&settings(&[("claudeBrowserMode", "nonsense")])), Target::Own);
    }

    #[test]
    fn mine_reads_the_app_and_the_profile() {
        let s = settings(&[("claudeBrowserMode", "mine"), ("claudeBrowserMineApp", "brave"), ("claudeBrowserMineProfile", " Profile 2 ")]);
        assert_eq!(Target::from_settings(&s), Target::Mine(mine(App::Brave, Some("Profile 2"))));
        let bare = settings(&[("claudeBrowserMode", "mine")]);
        assert_eq!(Target::from_settings(&bare), Target::Mine(mine(App::Chrome, None)));
        let blank = settings(&[("claudeBrowserMode", "mine"), ("claudeBrowserMineApp", "edge"), ("claudeBrowserMineProfile", "  ")]);
        assert_eq!(Target::from_settings(&blank), Target::Mine(mine(App::Edge, None)));
    }

    #[test]
    fn the_browser_starts_on_the_profile_without_a_window() {
        assert_eq!(mine(App::Chrome, None).launch_args(), ["--no-startup-window"]);
        assert_eq!(mine(App::Brave, Some("Profile 2")).launch_args(), ["--no-startup-window", "--profile-directory=Profile 2"]);
    }

    #[test]
    fn a_profile_that_is_a_path_or_a_flag_is_refused() {
        for bad in ["../Other", "a\\b", "-x"] {
            assert!(mine(App::Chrome, Some(bad)).validate().is_err(), "{bad}");
            assert!(mine(App::Chrome, Some(bad)).launch_in_background().is_err(), "{bad}");
        }
        assert!(mine(App::Chrome, Some("Profile 1")).validate().is_ok());
    }

    fn request(args: serde_json::Value, fallback: &Mine) -> Result<Request, String> {
        let known = [named(App::Brave, "Profile 1", "Brave Tecnomon"), named(App::Brave, "Profile 8", "Brave Cinnamon")];
        Target::parse_request(&args, fallback, &known)
    }

    #[test]
    fn a_call_without_a_target_only_reports() {
        let fallback = mine(App::Chrome, None);
        assert_eq!(request(json!({}), &fallback), Ok(Request::Report));
        assert_eq!(request(json!({"target": "default"}), &fallback), Ok(Request::Default));
        assert_eq!(request(json!({"target": "own"}), &fallback), Ok(Request::Set(Target::Own)));
    }

    #[test]
    fn mine_takes_what_the_call_names_and_settings_fills_the_rest() {
        let fallback = mine(App::Edge, Some("Profile 3"));
        assert_eq!(request(json!({"target": "mine"}), &fallback), Ok(Request::Set(Target::Mine(fallback.clone()))));
        assert_eq!(
            request(json!({"target": "mine", "app": "brave"}), &fallback),
            Ok(Request::Set(Target::Mine(mine(App::Brave, None)))),
            "Edge's profile folder means nothing in Brave"
        );
        assert_eq!(
            request(json!({"target": "mine", "app": "chrome", "profile": " Profile 1 "}), &fallback),
            Ok(Request::Set(Target::Mine(mine(App::Chrome, Some("Profile 1")))))
        );
        // A blank profile keeps the project's choice rather than taking any profile.
        assert_eq!(request(json!({"target": "mine", "profile": ""}), &fallback), Ok(Request::Set(Target::Mine(fallback.clone()))));
    }

    #[test]
    fn a_bad_request_is_refused_with_a_reason() {
        let fallback = mine(App::Chrome, None);
        assert!(request(json!({"target": "elsewhere"}), &fallback).unwrap_err().contains("own, mine or default"));
        assert!(request(json!({"target": "mine", "app": "firefox"}), &fallback).unwrap_err().contains("chrome, edge or brave"));
        assert!(request(json!({"target": "mine", "profile": "../x"}), &fallback).unwrap_err().contains("not a browser profile"));
    }

    #[test]
    fn mine_from_settings_reads_app_and_profile_even_when_own_is_the_start() {
        let s = settings(&[("claudeBrowserMode", "own"), ("claudeBrowserMineApp", "edge"), ("claudeBrowserMineProfile", "Profile 4")]);
        assert_eq!(Mine::from_settings(&s), mine(App::Edge, Some("Profile 4")));
        assert_eq!(Target::from_settings(&s), Target::Own);
    }

    #[test]
    fn describe_names_whose_browser_it_is() {
        assert!(Target::Own.describe().contains("accounts set up for Claude"));
        assert_eq!(Target::Mine(named(App::Brave, "Profile 8", "Brave Cinnamon")).describe(), "Joe's own Brave Cinnamon");
        assert_eq!(Target::Mine(mine(App::Chrome, None)).describe(), "Joe's own Chrome, whichever profile connected last");
    }

    #[test]
    fn a_profile_can_be_asked_for_by_the_name_joe_uses() {
        let fallback = mine(App::Chrome, None);
        let cinnamon = Ok(Request::Set(Target::Mine(named(App::Brave, "Profile 8", "Brave Cinnamon"))));
        for args in [
            json!({"target": "mine", "profile": "cinnamon"}),
            json!({"target": "mine", "profile": "Brave Cinnamon"}),
            json!({"target": "mine", "app": "brave", "profile": "Profile 8"}),
        ] {
            assert_eq!(request(args.clone(), &fallback), cinnamon, "{args}");
        }
    }

    #[test]
    fn naming_the_browser_already_driven_is_no_switch() {
        let current = Target::Mine(mine(App::Brave, Some("Profile 1")));
        let Ok(Request::Set(asked)) = request(json!({"target": "mine", "profile": "Tecnomon"}), &mine(App::Chrome, None)) else { panic!("no target") };
        assert!(asked.same_browser(&current), "a switch would close the page the chat has open");
        assert!(!asked.same_browser(&Target::Mine(mine(App::Brave, Some("Profile 8")))));
        assert!(!asked.same_browser(&Target::Own));
    }

    #[test]
    fn only_the_browsers_own_name_may_be_left_off() {
        let known = [named(App::Brave, "Profile 3", "Client Work")];
        let found = Target::parse_request(&json!({"target": "mine", "profile": "Work"}), &mine(App::Brave, None), &known);
        assert_eq!(found, Ok(Request::Set(Target::Mine(mine(App::Brave, Some("Work"))))), "\"Client Work\" is another profile");
    }

    /// Joe's case: Tecnomon everywhere, Cinnamon for one project and one group.
    fn joes_settings(app_dir: &str, group_dir: &str) -> Settings {
        let mut s = settings(&[("claudeBrowserMode", "mine"), ("claudeBrowserMineApp", "brave"), ("claudeBrowserMineProfile", "Profile 1")]);
        s.extra.insert("claudeBrowserNames".to_string(), json!({ "brave/Profile 8": "Brave Cinnamon" }));
        let project = |id: &str, path: &str, extra: serde_json::Value| {
            let mut raw = json!({ "id": id, "path": path, "name": id, "created_at": "2026-12-08T00:00:00Z" });
            raw.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            serde_json::from_value::<crate::types::ProjectConfig>(raw).unwrap()
        };
        s.projects = vec![project("own", app_dir, json!({ "browser": "brave/Profile 8" })), project("grouped", group_dir, json!({}))];
        s.repo_groups = vec![serde_json::from_value(json!({ "id": "g", "repos": ["grouped"], "defaults": { "browser": "brave/Profile 8" } })).unwrap()];
        s
    }

    #[test]
    fn a_chat_starts_on_its_projects_browser_else_the_default_one() {
        let (own, grouped, other) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let s = joes_settings(own.path().to_str().unwrap(), grouped.path().to_str().unwrap());
        let start = |cwd: Option<&std::path::Path>| Target::from_settings(&settings_for_chat(&s, cwd));
        let cinnamon = Target::Mine(named(App::Brave, "Profile 8", "Brave Cinnamon"));
        assert_eq!(start(Some(own.path())), cinnamon, "the project's own choice");
        assert_eq!(start(Some(grouped.path())), cinnamon, "the group's choice");
        assert_eq!(start(Some(other.path())), Target::Mine(mine(App::Brave, Some("Profile 1"))));
        assert_eq!(start(None), Target::Mine(mine(App::Brave, Some("Profile 1"))));
    }

    #[test]
    fn a_projects_browser_never_turns_claudes_own_browser_into_joes() {
        let own = tempfile::tempdir().unwrap();
        let mut s = joes_settings(own.path().to_str().unwrap(), "C:/elsewhere");
        s.extra.insert("claudeBrowserMode".to_string(), json!("own"));
        let chat = settings_for_chat(&s, Some(own.path()));
        assert_eq!(Target::from_settings(&chat), Target::Own);
        assert_eq!(Mine::from_settings(&chat).profile.as_deref(), Some("Profile 8"), "\"use my browser\" still means the project's");
    }
}
