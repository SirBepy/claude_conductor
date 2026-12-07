//! One lean call per note (`daemon::lean_call`). The daemon, not the model,
//! writes the todos and the front matter, after checking what the model claims.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::time::Duration;

use crate::daemon::lean_call::{self, LeanCall};

pub use crate::daemon::lean_call::LeanError as TriageError;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Judgment over a transcript, not a rewrite of it, so a step above dictation's
/// haiku; the effort stays low because the answer is a short JSON object.
pub const TRIAGE_MODEL: &str = "sonnet";
pub const TRIAGE_EFFORT: &str = "low";

const CALL_TIMEOUT: Duration = Duration::from_secs(180);

pub trait Triager: Send + Sync {
    /// The model's whole reply text for `input` under `system`.
    fn decide<'a>(&'a self, system: &'a str, input: &'a str) -> BoxFut<'a, Result<String, TriageError>>;
}

pub struct LeanTriager {
    work_dir: PathBuf,
}

impl LeanTriager {
    pub fn new(app_data: PathBuf) -> Self {
        Self { work_dir: app_data.join("voice-notes").join("triage") }
    }
}

impl Triager for LeanTriager {
    fn decide<'a>(&'a self, system: &'a str, input: &'a str) -> BoxFut<'a, Result<String, TriageError>> {
        Box::pin(async move {
            let call = LeanCall {
                work_dir: &self.work_dir,
                name: "triage",
                purpose: "voice-note triage",
                model: TRIAGE_MODEL,
                effort: TRIAGE_EFFORT,
                timeout: CALL_TIMEOUT,
            };
            lean_call::run(&call, system, input).await
        })
    }
}
