//! Git and transcript reads behind `finish_subchat`'s "files this sub itself
//! edited are uncommitted" refusal. The tree is shared with peer chats, so a
//! plain dirty check would refuse over somebody else's work; the sub's own
//! edits come from its transcript instead (memory
//! `project_concurrent_autopilot_on_master`).

use std::path::Path;

/// Tools whose `input` names a file the sub wrote. `Bash` writes (`sed -i`,
/// redirects) are invisible here on purpose: parsing shell for writes would be a
/// guess, and the spec scopes "itself" to these inputs.
pub(super) const EDIT_TOOLS: [&str; 4] = ["Edit", "Write", "NotebookEdit", "MultiEdit"];

/// Whether a `tool_result` block says its tool call did nothing: the tool's own
/// error flag, or a hook refusal (`PreToolUse:Edit hook error: ...`) that some
/// builds deliver without the flag. A refused or failed Edit left the file as it
/// was, so it is not a change the sub made.
pub(super) fn result_failed(block: &serde_json::Value) -> bool {
    if block["is_error"].as_bool().unwrap_or(false) {
        return true;
    }
    let text = match &block["content"] {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(items) => items.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    };
    let head = text.trim_start();
    head.starts_with("PreToolUse:") && head.contains("hook error")
}

/// The `tool_use` ids whose result says the call failed or was refused.
fn failed_tool_ids(raw: &str) -> std::collections::HashSet<String> {
    let mut failed = std::collections::HashSet::new();
    for line in raw.lines() {
        if !line.contains("tool_result") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let Some(blocks) = v["message"]["content"].as_array() else { continue };
        for b in blocks {
            if b["type"] == "tool_result" && result_failed(b) {
                if let Some(id) = b["tool_use_id"].as_str() {
                    failed.insert(id.to_string());
                }
            }
        }
    }
    failed
}

/// Blocking git run with the console hidden on Windows. `None` when git could
/// not be started at all; `(success, raw stdout)` otherwise.
pub(super) fn run_git(cwd: &Path, args: &[&str]) -> Option<(bool, Vec<u8>)> {
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(cwd).args(args);
    crate::util::process::hide_console(&mut cmd);
    let out = cmd.output().ok()?;
    Some((out.status.success(), out.stdout))
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim().to_string()
}

/// `HEAD` of the repo containing `cwd`, `None` outside a repo or with no commit.
pub fn head(cwd: &Path) -> Option<String> {
    let (ok, out) = run_git(cwd, &["rev-parse", "HEAD"])?;
    let sha = text(&out);
    (ok && !sha.is_empty()).then_some(sha)
}

/// The commit the current branch's upstream (`@{u}`, the remote-tracking ref a
/// push moves) points at. `None` for a branch with no upstream or outside a repo.
pub fn upstream(cwd: &Path) -> Option<String> {
    let (ok, out) = run_git(cwd, &["rev-parse", "--verify", "--quiet", "@{u}"])?;
    let sha = text(&out);
    (ok && !sha.is_empty()).then_some(sha)
}

/// How long a remote may take to answer [`remote_branch_tip`].
const REMOTE_ASK_LIMIT: std::time::Duration = std::time::Duration::from_secs(15);

/// The commit the current branch has on its remote, asked of the remote itself
/// (`git ls-remote`), for a branch with no upstream tracking ref to read it from.
/// The remote is the branch's configured one, else `origin`, else the only one.
/// `None` when there is no remote, the branch is not on it, or it did not answer
/// within [`REMOTE_ASK_LIMIT`]: an unreachable remote is unknown, never "not pushed".
/// Blocking and networked, so callers run it off the pump thread.
pub fn remote_branch_tip(cwd: &Path) -> Option<String> {
    let (ok, out) = run_git(cwd, &["symbolic-ref", "--short", "-q", "HEAD"])?;
    let branch = text(&out);
    if !ok || branch.is_empty() {
        return None;
    }
    let (_, out) = run_git(cwd, &["config", "--get", &format!("branch.{branch}.remote")])?;
    let mut remote = text(&out);
    if remote.is_empty() {
        let (ok, out) = run_git(cwd, &["remote"])?;
        let remotes: Vec<String> = text(&out).lines().map(str::to_string).collect();
        if !ok || remotes.is_empty() {
            return None;
        }
        remote = if remotes.iter().any(|r| r == "origin") { "origin".to_string() } else { remotes[0].clone() };
    }
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(cwd).args(["ls-remote", "--heads", &remote, &format!("refs/heads/{branch}")]);
    // A remote that wants a login must fail, not open a prompt or a credential window.
    cmd.env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "never");
    cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    crate::util::process::hide_console(&mut cmd);
    let mut child = cmd.spawn().ok()?;
    let deadline = std::time::Instant::now() + REMOTE_ASK_LIMIT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(40)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    if !status.success() {
        return None;
    }
    let mut raw = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut raw).ok()?;
    raw.split_whitespace().next().map(str::to_string)
}

/// Whether `ancestor` is reachable from `descendant` (or equal to it).
pub fn is_ancestor(cwd: &Path, ancestor: &str, descendant: &str) -> Option<bool> {
    let (ok, _) = run_git(cwd, &["merge-base", "--is-ancestor", ancestor, descendant])?;
    Some(ok)
}

/// Compare-key for a path: forward slashes, no `\\?\` prefix, no trailing
/// slash, and lowercase on Windows where the filesystem ignores case. Applied
/// to both sides of the comparison, so only agreement matters, not fidelity.
pub fn path_key(raw: &str) -> String {
    let mut s = raw.replace('\\', "/");
    if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_string();
    }
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    if cfg!(windows) {
        s = s.to_lowercase();
    }
    s
}

/// Paths (as `git status` prints them) of tracked files modified in the working tree
/// only (` M`) whose every change is a line ending (an engine that rewrites its
/// import files as CRLF, 680 of them on 2026-11-29). `status_z` is the `-z`
/// porcelain output the caller already holds. A file with a staged change, or with
/// any real edit, is never listed. Empty when git cannot say.
pub fn eol_noise(cwd: &Path, status_z: &[u8]) -> std::collections::HashSet<String> {
    let modified: Vec<String> = status_z
        .split(|b| *b == 0)
        .filter(|f| f.len() >= 4 && &f[..2] == b" M")
        .map(|f| String::from_utf8_lossy(&f[3..]).into_owned())
        .collect();
    if modified.is_empty() {
        return Default::default();
    }
    // `--numstat` leaves out a file whose diff is empty once a CR before a newline is
    // ignored, so the files it does not name are the noise. A failed run names none.
    let Some((true, stat)) = run_git(cwd, &["-c", "core.quotepath=false", "diff", "--numstat", "-z", "--ignore-cr-at-eol"]) else {
        return Default::default();
    };
    let real: std::collections::HashSet<String> = stat
        .split(|b| *b == 0)
        .filter_map(|f| String::from_utf8_lossy(f).splitn(3, '\t').nth(2).map(str::to_string))
        .collect();
    modified.into_iter().filter(|p| !real.contains(p)).collect()
}

/// Restores the files of `names` that are dirty in `repo` only by line endings, so a
/// fast-forward that changes them is not refused over bytes with the same content.
/// Returns the paths restored.
pub fn restore_eol_noise(repo: &Path, names: &[String]) -> Vec<String> {
    let Some((true, raw)) = run_git(repo, &["status", "--porcelain=v1", "-z", "--untracked-files=no"]) else { return Vec::new() };
    let noise = eol_noise(repo, &raw);
    let mut restored = Vec::new();
    for name in names.iter().filter(|n| noise.contains(*n)) {
        // `:(top,literal)`: a plain pathspec is a glob, so `a[1].txt` would also restore `a1.txt`.
        let spec = format!(":(top,literal){name}");
        if matches!(run_git(repo, &["checkout", "--", &spec]), Some((true, _))) {
            restored.push(name.clone());
        }
    }
    restored
}

/// Every path git reports as modified, staged, deleted, renamed or untracked
/// under the repo containing `cwd`, as compare-keys of absolute paths. `None`
/// when `cwd` is not in a repo (nothing to be uncommitted against).
pub fn dirty_keys(cwd: &Path) -> Option<Vec<String>> {
    let (ok, top) = run_git(cwd, &["rev-parse", "--show-toplevel"])?;
    if !ok {
        return None;
    }
    let top = text(&top);
    // `-z` keeps odd file names unquoted; `--untracked-files=all` lists each new
    // file instead of its folder, so a new file the sub wrote can be matched.
    let (ok, raw) = run_git(cwd, &["status", "--porcelain=v1", "-z", "--untracked-files=all"])?;
    if !ok {
        return None;
    }
    let noise = eol_noise(cwd, &raw);
    let mut keys = Vec::new();
    let mut fields = raw.split(|b| *b == 0).filter(|f| !f.is_empty());
    while let Some(field) = fields.next() {
        // `XY path`; a rename or copy is followed by a second field, the source.
        if field.len() < 4 {
            continue;
        }
        let (xy, path) = (&field[..2], &field[3..]);
        if xy == b" M" && noise.contains(&*String::from_utf8_lossy(path)) {
            continue;
        }
        keys.push(path_key(&format!("{top}/{}", String::from_utf8_lossy(path))));
        if matches!(xy[0], b'R' | b'C') || matches!(xy[1], b'R' | b'C') {
            if let Some(src) = fields.next() {
                keys.push(path_key(&format!("{top}/{}", String::from_utf8_lossy(src))));
            }
        }
    }
    Some(keys)
}

/// Whether any of `files` (paths from the repo's top) is dirty in the checkout at
/// `repo`. A git failure counts as dirty: nothing is merged on a guess.
pub fn any_dirty(repo: &Path, files: &[String]) -> bool {
    let Some((true, top)) = run_git(repo, &["rev-parse", "--show-toplevel"]) else { return true };
    let top = text(&top);
    let Some(dirty) = dirty_keys(repo) else { return true };
    files.iter().any(|f| dirty.contains(&path_key(&format!("{top}/{f}"))))
}

/// Absolute paths the transcript's Edit, Write, NotebookEdit and MultiEdit
/// calls named, in first-seen order. A relative path is resolved against `cwd`.
/// A call whose result says it failed or was refused (a read-only sub's guard,
/// a stale `old_string`) changed nothing and is not counted; a call with no
/// result yet is, since it may still land.
pub fn edited_files(transcript: &Path, cwd: &Path) -> Vec<String> {
    let Ok(raw) = std::fs::read_to_string(transcript) else { return Vec::new() };
    let failed = failed_tool_ids(&raw);
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for line in raw.lines() {
        // Cheap reject before a JSON parse: most lines name none of the tools.
        if !EDIT_TOOLS.iter().any(|t| line.contains(t)) {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let Some(blocks) = v["message"]["content"].as_array() else { continue };
        for b in blocks {
            if b["type"] != "tool_use" || !EDIT_TOOLS.iter().any(|t| b["name"] == *t) {
                continue;
            }
            if b["id"].as_str().is_some_and(|id| failed.contains(id)) {
                continue;
            }
            let input = &b["input"];
            let Some(p) = input["file_path"].as_str().or_else(|| input["notebook_path"].as_str()) else {
                continue;
            };
            let abs = if Path::new(p).is_absolute() {
                p.to_string()
            } else {
                cwd.join(p).to_string_lossy().into_owned()
            };
            if seen.insert(path_key(&abs)) {
                out.push(abs);
            }
        }
    }
    out
}

/// Top of the repo that holds `file`, asked of git from the file's nearest
/// existing folder (a deleted file's folder may be gone too). `None` outside any
/// repo.
fn repo_top_of(file: &str) -> Option<String> {
    let mut dir = Path::new(file).parent()?;
    while !dir.is_dir() {
        dir = dir.parent()?;
    }
    toplevel(dir)
}

fn toplevel(dir: &Path) -> Option<String> {
    let (ok, top) = run_git(dir, &["rev-parse", "--show-toplevel"])?;
    let top = text(&top);
    (ok && !top.is_empty()).then_some(top)
}

/// The files the sub edited that git still reports as uncommitted. Empty when
/// the transcript names nothing or no edited file sits in a repo, so a missing
/// signal never refuses a finish.
///
/// Each file is checked in the repo that actually holds it, not in the sub's
/// `cwd` repo: a submodule or nested repo is invisible to its parent's status,
/// which lists the submodule's own path and never the file inside it, so an
/// uncommitted edit under `vendor/tauri_kit` would otherwise let a sub finish.
pub fn own_uncommitted(transcript: &Path, cwd: &Path) -> Vec<String> {
    let edited = edited_files(transcript, cwd);
    if edited.is_empty() {
        return Vec::new();
    }
    // One status per repo, however many of its files were edited.
    let mut dirty_by_repo: std::collections::HashMap<String, Option<Vec<String>>> = std::collections::HashMap::new();
    let mut dirty_files = Vec::new();
    for file in edited {
        let Some(top) = repo_top_of(&file) else { continue };
        let dirty = dirty_by_repo.entry(top.clone()).or_insert_with(|| dirty_keys(Path::new(&top)));
        if dirty.as_ref().is_some_and(|keys| keys.contains(&path_key(&file))) {
            dirty_files.push(file);
        }
    }
    dirty_files
}

#[cfg(test)]
pub(crate) mod test_repo {
    use super::run_git;
    use std::path::{Path, PathBuf};

    /// A scratch repo with one committed file `base.txt`. The temp dir is
    /// returned so the caller's binding keeps it alive.
    pub fn init() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        // Long form: git reports the long path, so an 8.3 temp path would never match.
        let root = std::fs::canonicalize(dir.path()).unwrap();
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.email", "t@example.com"]);
        git(&root, &["config", "user.name", "t"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        std::fs::write(root.join("base.txt"), "base\n").unwrap();
        git(&root, &["add", "base.txt"]);
        git(&root, &["commit", "-q", "-m", "base"]);
        (dir, root)
    }

    pub fn git(cwd: &Path, args: &[&str]) {
        let (ok, _) = run_git(cwd, args).expect("git must be installed to run this test");
        assert!(ok, "git {args:?} failed");
    }

    /// Real entries from the first end-to-end run (2026-11-05), trimmed to what the
    /// readers use. A read-only sub's Edit refused by the write guard (`is_error`
    /// true, `PreToolUse:Edit hook error: ...`), a subagent call a dispatch hook
    /// refused, then a foreground subagent whose tool_result is only the "report was
    /// delivered to you as a message" stub, with the report as a later queue entry.
    pub const REFUSED_EDIT_FIXTURE: &str = include_str!("../../../tests/fixtures/sub_refused_edit_and_delivered_reviewer.jsonl");
    /// A subagent launched in the background: its tool_result is the "Async agent
    /// launched successfully" note and the report is a later queue entry.
    pub const BACKGROUND_REVIEWER_FIXTURE: &str = include_str!("../../../tests/fixtures/sub_background_reviewer.jsonl");

    /// A fixture's first `take` lines after `prefix`, written under `dir`, with each
    /// edit's `file_path` pointed at `file` (the recorded path is the run machine's).
    /// `drop_handbacks` removes every entry that carries a subagent's report, which
    /// leaves only the stub a sub saw.
    pub fn fixture_transcript(
        dir: &Path,
        raw: &str,
        file: &Path,
        take: usize,
        prefix: &[serde_json::Value],
        drop_handbacks: bool,
    ) -> PathBuf {
        let mut lines: Vec<String> = prefix.iter().map(|v| v.to_string()).collect();
        for line in raw.lines().filter(|l| !l.trim().is_empty()).take(take) {
            if drop_handbacks && line.contains("agent-message from=") {
                continue;
            }
            let mut v: serde_json::Value = serde_json::from_str(line).unwrap();
            if drop_handbacks {
                v.as_object_mut().unwrap().remove("toolUseResult");
            }
            if let Some(blocks) = v["message"]["content"].as_array_mut() {
                for b in blocks {
                    if b["input"]["file_path"].is_string() {
                        b["input"]["file_path"] = serde_json::json!(file.to_string_lossy());
                    }
                }
            }
            lines.push(v.to_string());
        }
        let path = dir.join("fixture-transcript.jsonl");
        std::fs::write(&path, lines.join("\n")).unwrap();
        path
    }

    /// A successful Edit of `file` and its result, as two transcript lines.
    pub fn landed_edit(id: &str, file: &Path) -> Vec<serde_json::Value> {
        vec![
            serde_json::json!({"type": "assistant", "message": {"content": [
                {"type": "tool_use", "id": id, "name": "Edit", "input": {"file_path": file.to_string_lossy()}}
            ]}}),
            serde_json::json!({"type": "user", "message": {"content": [
                {"type": "tool_result", "tool_use_id": id, "content": "The file was updated."}
            ]}}),
        ]
    }

    /// A transcript whose assistant turn called each `(tool, path)` once, with ids
    /// `toolu_<n>` and a result for each. `refused` are the ids whose result is an
    /// error, in the shape a read-only sub's `PreToolUse` guard produces in a real
    /// transcript (`is_error` true, text `PreToolUse:Edit hook error: ...`).
    pub fn transcript_with_results(dir: &Path, edits: &[(&str, &Path)], refused: &[&str]) -> PathBuf {
        let path = dir.join("sub-transcript.jsonl");
        let mut lines: Vec<String> = Vec::new();
        for (n, (tool, file)) in edits.iter().enumerate() {
            let key = if *tool == "NotebookEdit" { "notebook_path" } else { "file_path" };
            let id = format!("toolu_{n}");
            lines.push(
                serde_json::json!({"type": "assistant", "message": {"content": [
                    {"type": "tool_use", "id": id, "name": tool, "input": { key: file.to_string_lossy() }}
                ]}})
                .to_string(),
            );
            let is_error = refused.contains(&id.as_str());
            let text = if is_error {
                "PreToolUse:Edit hook error: This sub is read-only (its brief said writes: false), so Edit, Write and NotebookEdit are refused."
            } else {
                "The file was updated."
            };
            lines.push(
                serde_json::json!({"type": "user", "message": {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": id, "is_error": is_error, "content": text}
                ]}})
                .to_string(),
            );
        }
        std::fs::write(&path, lines.join("\n")).unwrap();
        path
    }

    /// A transcript whose assistant turn called each `(tool, path)` once.
    pub fn transcript(dir: &Path, edits: &[(&str, &Path)]) -> PathBuf {
        let path = dir.join("sub-transcript.jsonl");
        let lines: Vec<String> = edits
            .iter()
            .map(|(tool, file)| {
                let key = if *tool == "NotebookEdit" { "notebook_path" } else { "file_path" };
                serde_json::json!({"type": "assistant", "message": {"content": [
                    {"type": "tool_use", "name": tool, "input": { key: file.to_string_lossy() }}
                ]}})
                .to_string()
            })
            .collect();
        std::fs::write(&path, lines.join("\n")).unwrap();
        path
    }
}

#[cfg(test)]
mod tests {
    use super::test_repo::{git, init, transcript, transcript_with_results};
    use super::*;

    #[test]
    fn a_file_dirty_only_by_line_endings_is_not_dirty_and_a_real_edit_or_staged_change_is() {
        let (_d, root) = init();
        git(&root, &["config", "core.autocrlf", "false"]);
        for n in ["crlf.txt", "real.txt", "staged.txt"] {
            std::fs::write(root.join(n), "a\nb\n").unwrap();
        }
        git(&root, &["add", "."]);
        git(&root, &["commit", "-q", "-m", "files"]);
        std::fs::write(root.join("crlf.txt"), "a\r\nb\r\n").unwrap();
        std::fs::write(root.join("real.txt"), "a\r\nb\r\nc\r\n").unwrap();
        std::fs::write(root.join("staged.txt"), "a\r\nb\r\n").unwrap();
        git(&root, &["add", "staged.txt"]);
        std::fs::write(root.join("staged.txt"), "a\nb\n").unwrap();

        let dirty = dirty_keys(&root).unwrap();
        let has = |n: &str| dirty.iter().any(|k| k.ends_with(n));
        assert!(!has("/crlf.txt"), "{dirty:?}");
        assert!(has("/real.txt") && has("/staged.txt"), "{dirty:?}");

        let restored = restore_eol_noise(&root, &["crlf.txt".to_string(), "real.txt".to_string()]);
        assert_eq!(restored, vec!["crlf.txt".to_string()], "a real edit is never restored");
        assert_eq!(std::fs::read(root.join("crlf.txt")).unwrap(), b"a\nb\n");
        assert_eq!(std::fs::read(root.join("real.txt")).unwrap(), b"a\r\nb\r\nc\r\n");
    }

    /// A read-only sub's Edit is refused by `/hooks/sub-write-guard` and changes
    /// nothing, so it is not an edit the sub made. Counting it asked a sub that
    /// never touched a file for a reviewer.
    #[test]
    fn a_refused_edit_is_not_an_edit() {
        let (dir, root) = init();
        let (a, b) = (root.join("a.txt"), root.join("b.txt"));
        std::fs::write(&a, "x").unwrap();
        std::fs::write(&b, "y").unwrap();
        let tp = transcript_with_results(dir.path(), &[("Edit", &a), ("Write", &b)], &["toolu_0"]);
        let got = edited_files(&tp, &root);
        assert_eq!(got.len(), 1, "only the Write that landed counts: {got:?}");
        assert_eq!(path_key(&got[0]), path_key(&b.to_string_lossy()));
        let dirty = own_uncommitted(&tp, &root);
        assert_eq!(dirty.len(), 1, "the refused file is not named as the sub's uncommitted work: {dirty:?}");
    }

    #[test]
    fn a_hook_refusal_without_the_error_flag_still_counts_as_refused() {
        let flagless = serde_json::json!({"type": "tool_result", "tool_use_id": "t", "content": "PreToolUse:Edit hook error: nope"});
        assert!(result_failed(&flagless));
        let blocks = serde_json::json!({"type": "tool_result", "tool_use_id": "t", "content": [{"type": "text", "text": "PreToolUse:Write hook error: nope"}]});
        assert!(result_failed(&blocks));
        let ok = serde_json::json!({"type": "tool_result", "tool_use_id": "t", "content": "The file was updated"});
        assert!(!result_failed(&ok));
    }

    #[test]
    fn path_key_agrees_across_slash_style_prefix_and_case_on_windows() {
        assert_eq!(path_key("C:\\Repo\\a.txt"), path_key("c:/repo/a.txt"));
        assert_eq!(path_key("\\\\?\\C:\\Repo\\a.txt"), path_key("C:/Repo/a.txt"));
        assert_eq!(path_key("/tmp/x/"), path_key("/tmp/x"));
    }

    #[test]
    fn edited_files_reads_each_edit_tool_once_and_ignores_the_rest() {
        let (dir, root) = init();
        let a = root.join("a.txt");
        let b = root.join("b.ipynb");
        let tp = transcript(dir.path(), &[("Edit", &a), ("Write", &a), ("NotebookEdit", &b), ("Read", &root)]);
        let got = edited_files(&tp, &root);
        assert_eq!(got.len(), 2, "{got:?}");
        assert!(got.iter().any(|p| path_key(p) == path_key(&a.to_string_lossy())));
        assert!(got.iter().any(|p| path_key(p) == path_key(&b.to_string_lossy())));
    }

    #[test]
    fn own_uncommitted_names_only_the_files_the_sub_edited() {
        let (dir, root) = init();
        let mine = root.join("mine.txt");
        let peers = root.join("peers.txt");
        std::fs::write(&mine, "x").unwrap();
        std::fs::write(&peers, "y").unwrap();
        let tp = transcript(dir.path(), &[("Write", &mine)]);
        let dirty = own_uncommitted(&tp, &root);
        assert_eq!(dirty.len(), 1, "a peer's dirty file must not be named: {dirty:?}");
        assert_eq!(path_key(&dirty[0]), path_key(&mine.to_string_lossy()));
    }

    #[test]
    fn a_committed_edit_is_not_uncommitted() {
        let (dir, root) = init();
        let mine = root.join("mine.txt");
        std::fs::write(&mine, "x").unwrap();
        git(&root, &["add", "mine.txt"]);
        git(&root, &["commit", "-q", "-m", "mine"]);
        let tp = transcript(dir.path(), &[("Write", &mine)]);
        assert!(own_uncommitted(&tp, &root).is_empty());
    }

    #[test]
    fn a_modified_tracked_file_and_a_staged_one_both_count() {
        let (dir, root) = init();
        std::fs::write(root.join("base.txt"), "changed\n").unwrap();
        let tp = transcript(dir.path(), &[("Edit", &root.join("base.txt"))]);
        assert_eq!(own_uncommitted(&tp, &root).len(), 1);
        git(&root, &["add", "base.txt"]);
        assert_eq!(own_uncommitted(&tp, &root).len(), 1, "staged is still uncommitted");
    }

    /// The parent's status lists a submodule as ONE path and never the files
    /// inside it, so `vendor/tauri_kit` could hold a sub's uncommitted work with
    /// the finish check seeing a clean tree. An inner repo committed into the
    /// parent is the same shape to git as a submodule checkout.
    fn parent_with_submodule() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
        let (dir, root) = init();
        let inner = root.join("vendor").join("lib");
        std::fs::create_dir_all(&inner).unwrap();
        git(&inner, &["init", "-q"]);
        git(&inner, &["config", "user.email", "t@example.com"]);
        git(&inner, &["config", "user.name", "t"]);
        git(&inner, &["config", "commit.gpgsign", "false"]);
        std::fs::write(inner.join("a.txt"), "a\n").unwrap();
        git(&inner, &["add", "a.txt"]);
        git(&inner, &["commit", "-q", "-m", "inner"]);
        git(&root, &["add", "vendor/lib"]);
        git(&root, &["commit", "-q", "-m", "add the submodule"]);
        (dir, root, inner)
    }

    #[test]
    fn any_dirty_names_only_the_asked_files_and_a_failing_git_counts_as_dirty() {
        let (dir, root) = test_repo::init();
        std::fs::write(root.join("other.txt"), "o\n").unwrap();
        let files = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        assert!(!any_dirty(&root, &files(&["base.txt"])), "a clean tracked file is not dirty");
        assert!(any_dirty(&root, &files(&["other.txt"])), "an untracked file is dirty");
        assert!(!any_dirty(&root, &files(&["base.txt"])), "a dirty file elsewhere is no reason to wait");
        std::fs::write(root.join("base.txt"), "changed\n").unwrap();
        assert!(any_dirty(&root, &files(&["missing.txt", "base.txt"])), "one dirty file among the asked ones is enough");
        assert!(!any_dirty(&root, &[]), "no files, nothing to wait for");
        let outside = dir.path().join("no-repo");
        std::fs::create_dir(&outside).unwrap();
        let _ = std::fs::remove_dir_all(root.join(".git"));
        assert!(any_dirty(&outside, &files(&["base.txt"])), "a git that cannot answer reads as dirty");
    }

    #[test]
    fn an_uncommitted_edit_inside_a_submodule_is_named() {
        let (dir, root, inner) = parent_with_submodule();
        std::fs::write(inner.join("a.txt"), "changed\n").unwrap();
        std::fs::write(inner.join("new.txt"), "n").unwrap();
        let parent_view = dirty_keys(&root).unwrap();
        assert!(
            !parent_view.iter().any(|k| k.ends_with("/a.txt") || k.ends_with("/new.txt")),
            "premise: the parent's status never lists a file inside the submodule: {parent_view:?}"
        );
        let tp = transcript(dir.path(), &[("Edit", &inner.join("a.txt")), ("Write", &inner.join("new.txt"))]);
        let got = own_uncommitted(&tp, &root);
        assert_eq!(got.len(), 2, "both files are named: {got:?}");
        assert!(got.iter().any(|p| path_key(p) == path_key(&inner.join("a.txt").to_string_lossy())));
    }

    #[test]
    fn a_committed_submodule_edit_and_a_parent_file_are_checked_each_in_their_own_repo() {
        let (dir, root, inner) = parent_with_submodule();
        std::fs::write(inner.join("a.txt"), "changed\n").unwrap();
        git(&inner, &["add", "a.txt"]);
        git(&inner, &["commit", "-q", "-m", "edit inside"]);
        let outer = root.join("outer.txt");
        std::fs::write(&outer, "o").unwrap();
        let tp = transcript(dir.path(), &[("Edit", &inner.join("a.txt")), ("Write", &outer)]);
        let got = own_uncommitted(&tp, &root);
        assert_eq!(got.len(), 1, "only the parent's untracked file is still uncommitted: {got:?}");
        assert_eq!(path_key(&got[0]), path_key(&outer.to_string_lossy()));
    }

    #[test]
    fn outside_a_repo_nothing_is_uncommitted() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("x.txt");
        std::fs::write(&f, "x").unwrap();
        let tp = transcript(dir.path(), &[("Write", &f)]);
        assert!(own_uncommitted(&tp, dir.path()).is_empty());
        assert_eq!(head(dir.path()), None);
    }

    #[test]
    fn head_is_the_commit_sha() {
        let (_dir, root) = init();
        let sha = head(&root).expect("a commit exists");
        assert_eq!(sha.len(), 40);
    }
}
