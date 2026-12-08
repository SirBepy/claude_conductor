//! Settings' browser status RPC. Desktop-pipe only (absent from
//! `remote_transport_table::TRANSPORT_TABLE`): it reports this PC's browsers,
//! so neither the phone nor a paired machine has a use for it.

use std::sync::Arc;

use serde_json::{json, Value};

use super::target::{browser_id, known_browsers, App, Mine};
use crate::daemon::rpc::Router;
use crate::daemon::state::DaemonState;
use crate::types::Settings;

pub fn register(router: &mut Router, state: Arc<DaemonState>) {
    router.register("browser_status", move |_params, _ctx| {
        let state = state.clone();
        async move {
            let chrome = super::get().chrome();
            let connections = super::bridge::get().connections();
            Ok(json!({
                "running": chrome.port_if_running().await.is_some(),
                "browsers": rows(&state.settings.snapshot(), &known_browsers(&state.settings.snapshot()), &connections),
                "extensionDir": super::bridge::extension_dir(),
            }))
        }
    });
}

/// One row per browser profile that has the extension or is connected now. A
/// connection whose profile cannot be told stands as its browser alone.
fn rows(settings: &Settings, known: &[Mine], connections: &[(Option<App>, Option<String>)]) -> Vec<Value> {
    let mut all = known.to_vec();
    for (app, folder) in connections {
        let Some(app) = *app else { continue };
        if !all.iter().any(|m| m.app == app && m.profile == *folder) {
            all.push(Mine::of(settings, app, folder.clone()));
        }
    }
    all.iter()
        .map(|m| {
            let connected = connections.iter().any(|(app, folder)| *app == Some(m.app) && (m.profile.is_none() || *folder == m.profile));
            let own_name = m.profile.as_deref().map(|folder| super::profiles::default_name(m.app, folder));
            json!({
                "id": browser_id(m.app, m.profile.as_deref()),
                "app": m.app.key(),
                "name": m.label(),
                "browserName": own_name.unwrap_or_else(|| m.app.label().to_string()),
                "connected": connected,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_profile_with_the_extension_is_a_row_and_says_whether_it_is_connected() {
        let profile = |folder: &str, name: &str| Mine { app: App::Brave, profile: Some(folder.into()), name: Some(name.into()) };
        let known = [profile("Profile 1", "Brave Tecnomon"), profile("Profile 8", "Brave Cinnamon")];
        let connections = [(Some(App::Brave), Some("Profile 1".to_string())), (Some(App::Chrome), None)];
        let rows = rows(&Settings::default(), &known, &connections);
        let seen: Vec<(&str, &str, bool)> =
            rows.iter().map(|r| (r["id"].as_str().unwrap(), r["name"].as_str().unwrap(), r["connected"].as_bool().unwrap())).collect();
        assert_eq!(seen, [("brave/Profile 1", "Brave Tecnomon", true), ("brave/Profile 8", "Brave Cinnamon", false), ("chrome", "Chrome", true)]);
    }

    #[test]
    fn a_connection_whose_profile_is_unknown_still_shows_beside_the_known_ones() {
        let known = [Mine { app: App::Brave, profile: Some("Profile 1".into()), name: Some("Brave Tecnomon".into()) }];
        let rows = rows(&Settings::default(), &known, &[(Some(App::Brave), None), (Some(App::Brave), None)]);
        let seen: Vec<(&str, bool)> = rows.iter().map(|r| (r["id"].as_str().unwrap(), r["connected"].as_bool().unwrap())).collect();
        assert_eq!(seen, [("brave/Profile 1", false), ("brave", true)]);
    }
}
