//! A sub has no sounds of its own: whatever rings for one rings as its main chat.

use serde_json::{Map, Value};

use crate::sessions::registry::Registry;

/// Points a `turn_sound` frame raised for a sub at its main chat, whose character then voices
/// it on the desktop and on the phone. `cwd` moves too: a sub's is a worktree, and the sound
/// falls back to the project's avatar by folder.
pub fn voice_as_main(registry: &Registry, params: &mut Map<String, Value>) {
    let Some(sid) = params.get("session_id").and_then(Value::as_str) else { return };
    let Some(sub) = registry.get(sid).filter(super::is_sub) else { return };
    let Some(main_id) = sub.subchat_of else { return };
    if let Some(main) = registry.get(&main_id) {
        params.insert("cwd".into(), main.cwd.to_string_lossy().into_owned().into());
    }
    params.insert("session_id".into(), main_id.into());
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::Path;

    fn registry() -> Registry {
        let registry = Registry::new();
        let settings = std::sync::Mutex::new(crate::types::Settings::default());
        for (id, cwd) in [("main", "C:/p/alpha"), ("sub", "C:/wt/sub-1")] {
            registry.record_interactive_session(id, Path::new(cwd), &settings, "2026-12-04T00:00:00Z");
        }
        registry.set_subchat_of("sub", Some("main".into()));
        registry
    }

    fn frame(sid: &str, cwd: &str) -> Map<String, Value> {
        json!({"session_id": sid, "awaiting": "question", "cwd": cwd}).as_object().unwrap().clone()
    }

    #[test]
    fn a_subs_sound_is_voiced_as_its_main_chat() {
        let mut params = frame("sub", "C:/wt/sub-1");
        voice_as_main(&registry(), &mut params);
        assert_eq!(params, frame("main", "C:/p/alpha"));
    }

    #[test]
    fn a_chat_that_is_no_sub_keeps_its_own_sound() {
        let mut params = frame("main", "C:/p/alpha");
        voice_as_main(&registry(), &mut params);
        assert_eq!(params, frame("main", "C:/p/alpha"));
    }
}
