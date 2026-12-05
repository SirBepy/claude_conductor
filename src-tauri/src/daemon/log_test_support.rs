//! The one logger of the lib test binary. `log::set_logger` works once per process, so every test
//! that asserts a line was written reads this capture. Tests run in parallel: filter by an id only
//! the calling test uses.

use std::sync::{Mutex, Once};

static LINES: Mutex<Vec<String>> = Mutex::new(Vec::new());

struct Capture;

impl log::Log for Capture {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }
    fn log(&self, r: &log::Record) {
        LINES.lock().unwrap_or_else(|e| e.into_inner()).push(format!("{} {}", r.level(), r.args()));
    }
    fn flush(&self) {}
}

/// Starts collecting. Call it before the code under test.
pub(crate) fn install() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        log::set_logger(&Capture).expect("no other test installs a logger");
        log::set_max_level(log::LevelFilter::Trace);
    });
}

/// Every line collected so far that contains `needle`, each as "LEVEL message".
pub(crate) fn lines_with(needle: &str) -> Vec<String> {
    LINES.lock().unwrap_or_else(|e| e.into_inner()).iter().filter(|l| l.contains(needle)).cloned().collect()
}
