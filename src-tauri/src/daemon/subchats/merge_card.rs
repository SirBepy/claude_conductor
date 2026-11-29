//! The card Joe gets when a finished sub's merge has waited on uncommitted files in the
//! main checkout (`pending_merges::Cause::DirtyFiles`). The main chat is woken about the
//! same wait (`queue_watch::merge_tick`), but the files are often Joe's or a leftover
//! nobody needs, so he can settle it from the card: commit exactly the blocking files, or
//! throw their changes away. Either way the pending merge is retried at once, which also
//! starts every sub queued behind it.
//!
//! Raised once per refusal by `merge_tick`, taken down by the same tick when the wait is
//! gone (the main chat cleared the files first), and dropped on a restart like every
//! daemon card (see `cards.rs`): the next tick raises it again.

use super::cards::{self, CardAnswer, CardOption, RaisedCard};
use super::{merge_followup, pending_merges, wake, worktree};
use crate::daemon::state::DaemonState;
use std::path::Path;
use std::sync::Arc;

pub const CARD_KIND: &str = "subchat_merge_blocked";
pub const COMMIT_THEM: &str = "Commit them";
pub const DISCARD_THEM: &str = "Discard them";
pub const LEAVE_IT: &str = "Leave it";
/// Files named on the card; the rest are counted.
const SHOWN_FILES: usize = 12;

/// The card's text: whose merge, which files, what each answer does.
pub fn question(name: &str, files: &[String]) -> String {
    let mut list: Vec<String> = files.iter().take(SHOWN_FILES).map(|f| format!("- `{f}`")).collect();
    if files.len() > SHOWN_FILES {
        list.push(format!("- and {} more", files.len() - SHOWN_FILES));
    }
    format!(
        "**{name}** finished, but its merge cannot land: the main checkout has uncommitted changes in files it also changed.\n\n{}\n\nEvery sub queued behind it waits until they are gone. Commit them, or discard them (their changes are thrown away, and an untracked file is deleted)?",
        list.join("\n")
    )
}

fn git_out(cwd: &Path, args: &[String]) -> Result<String, String> {
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(cwd).args(args);
    crate::util::process::hide_console(&mut cmd);
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// `git <head> -- <files>` with every file as a literal path from the repo's top, so the
/// call does not depend on the folder `repo` names.
fn with_files(head: &[&str], files: &[String]) -> Vec<String> {
    head.iter().map(|s| s.to_string()).chain(std::iter::once("--".to_string())).chain(files.iter().map(|f| format!(":(top,literal){f}"))).collect()
}

/// Commits exactly `files` in `repo` with `subject`. Nothing to commit (someone cleared
/// them first) is success.
pub(super) fn commit_files(repo: &Path, files: &[String], subject: &str) -> Result<(), String> {
    if files.is_empty() {
        return Ok(());
    }
    git_out(repo, &with_files(&["add"], files))?;
    // `--quiet` exits 1 when something is staged for these paths.
    if git_out(repo, &with_files(&["diff", "--cached", "--quiet"], files)).is_ok() {
        return Ok(());
    }
    let mut args = vec!["commit".to_string(), "-q".to_string(), "-m".to_string(), subject.to_string()];
    args.extend(with_files(&[], files));
    git_out(repo, &args).map(|_| ())
}

/// Throws away the uncommitted changes in `files`: a tracked file goes back to HEAD, an
/// untracked one is deleted. A file that is already clean is left alone.
pub(super) fn discard_files(repo: &Path, files: &[String]) -> Result<(), String> {
    let top = git_out(repo, &["rev-parse".into(), "--show-toplevel".into()])?;
    let top = Path::new(top.trim());
    for f in files {
        if Path::new(f).is_absolute() || f.split('/').any(|part| part == "..") {
            return Err(format!("refusing the path {f}"));
        }
        let spec = format!(":(top,literal){f}");
        if git_out(repo, &["ls-files".into(), "--error-unmatch".into(), "--".into(), spec.clone()]).is_ok() {
            git_out(repo, &["checkout".into(), "HEAD".into(), "--".into(), spec])?;
        } else if top.join(f).is_file() {
            std::fs::remove_file(top.join(f)).map_err(|e| format!("could not delete {f}: {e}"))?;
        }
    }
    Ok(())
}

/// Raises the card for `sub_id`'s held-up merge unless one is already open.
pub async fn raise(state: &Arc<DaemonState>, sub_id: &str, parent: &str) {
    if cards::open_card_for(state, CARD_KIND, sub_id).await.is_some() {
        return;
    }
    let Some(p) = pending_merges::get(sub_id).filter(|p| p.cause == pending_merges::Cause::DirtyFiles) else { return };
    let name = super::decisions::sub_name(state, sub_id);
    let name = if name.trim().is_empty() { "A sub".to_string() } else { name };
    let card = RaisedCard {
        kind: CARD_KIND,
        display_session_id: parent.to_string(),
        sub_id: Some(sub_id.to_string()),
        header: "Merge blocked".to_string(),
        question: question(&name, &p.files),
        options: vec![
            CardOption::new(COMMIT_THEM, "Commit exactly these files in the main checkout, then the merge lands"),
            CardOption::new(DISCARD_THEM, "Throw away these uncommitted changes, then the merge lands"),
            CardOption::new(LEAVE_IT, "Do nothing; the main chat was told too"),
        ],
        domain: None,
    };
    match cards::raise_card(state, card).await {
        Ok(handle) => {
            let (state, sub) = (state.clone(), sub_id.to_string());
            handle.on_answer(move |answer| async move { apply_answer(&state, &sub, answer).await });
        }
        Err(e) => log::warn!("subchats: could not raise the merge-blocked card for {sub_id}: {e}"),
    }
}

/// What each answer does. The files are read again from the pending merge, never from the
/// card, so a second refusal that changed the list is not acted on with a stale one.
pub(crate) async fn apply_answer(state: &Arc<DaemonState>, sub_id: &str, answer: CardAnswer) {
    let CardAnswer::Picked(choice) = answer else { return };
    let commit = choice == COMMIT_THEM;
    if !commit && choice != DISCARD_THEM {
        return;
    }
    let (Some(p), Some(info)) = (pending_merges::get(sub_id), worktree::info_of(sub_id)) else { return };
    let name = super::decisions::sub_name(state, sub_id);
    let (repo, files) = (info.repo.clone(), p.files.clone());
    let subject = format!("CHORE: commit the files that held up the merge of {}", wake::safe_name(&name));
    let done = tokio::task::spawn_blocking(move || {
        if commit {
            commit_files(Path::new(&repo), &files, &subject)
        } else {
            discard_files(Path::new(&repo), &files)
        }
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    match done {
        Ok(()) => {
            log::info!("subchats: Joe chose {choice:?} for the files holding up the merge of {sub_id}");
            merge_followup::retry_pending(state).await;
        }
        Err(e) => {
            log::warn!("subchats: {choice:?} for the merge of {sub_id} failed: {e}");
            if let Some(parent) = state.registry.get(sub_id).and_then(|i| i.subchat_of) {
                let (short, shown) = wake::short_and_shown(&name, sub_id);
                wake::wake_main_chat(
                    state,
                    &parent,
                    format!("Joe chose \"{choice}\" for the uncommitted files holding up the merge of sub \"{shown}\" (id {short}), but git refused: {}. Fix it with the subchat tool, then tell Joe.", wake::safe_name(&e)),
                );
            }
        }
    }
}

/// Takes down every open merge-blocked card whose wait is over (the files were cleared by
/// the main chat, a peer or Joe, or the merge landed some other way).
pub async fn withdraw_settled(state: &Arc<DaemonState>) {
    for p in state.list_prompts().await {
        let payload = &p["payload"];
        if payload["daemon_card"].as_bool() != Some(true) || payload["card_kind"].as_str() != Some(CARD_KIND) {
            continue;
        }
        let (Some(id), Some(sub)) = (p["id"].as_str(), payload["sub_id"].as_str()) else { continue };
        let waiting = pending_merges::get(sub).is_some_and(|p| p.cause == pending_merges::Cause::DirtyFiles);
        if !waiting {
            cards::withdraw_card(state, id).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::subchats::git::test_repo::init;

    fn status(root: &Path) -> String {
        git_out(root, &["status".into(), "--porcelain".into()]).unwrap()
    }

    #[test]
    fn the_card_names_the_files_and_says_what_discarding_does() {
        let q = question("level-system", &["scripts/art.gd.uid".to_string(), "tests/search.gd.uid".to_string()]);
        assert!(q.contains("`scripts/art.gd.uid`") && q.contains("thrown away") && q.contains("queued behind it"), "{q}");
        let many: Vec<String> = (0..15).map(|i| format!("f{i}.uid")).collect();
        assert!(question("x", &many).contains("and 3 more"));
    }

    #[test]
    fn committing_takes_exactly_the_named_files_and_nothing_else() {
        let (_d, root) = init();
        std::fs::write(root.join("a.uid"), "a\n").unwrap();
        std::fs::write(root.join("other.txt"), "keep me out\n").unwrap();
        commit_files(&root, &["a.uid".to_string()], "CHORE: x").unwrap();
        assert_eq!(status(&root).trim(), "?? other.txt");
        assert!(git_out(&root, &["log".into(), "-1".into(), "--format=%s".into()]).unwrap().contains("CHORE: x"));
        commit_files(&root, &["a.uid".to_string()], "CHORE: again").unwrap();
        assert!(git_out(&root, &["log".into(), "--format=%s".into()]).unwrap().lines().count() == 2, "an already clean file adds no commit");
    }

    #[test]
    fn discarding_restores_a_tracked_file_deletes_an_untracked_one_and_spares_the_rest() {
        let (_d, root) = init();
        std::fs::write(root.join("base.txt"), "changed\n").unwrap();
        std::fs::write(root.join("new.uid"), "new\n").unwrap();
        std::fs::write(root.join("mine.txt"), "mine\n").unwrap();
        discard_files(&root, &["base.txt".to_string(), "new.uid".to_string()]).unwrap();
        // Compared by content: a Windows git with autocrlf writes the file back with CRLF.
        assert_eq!(std::fs::read_to_string(root.join("base.txt")).unwrap().trim_end(), "base");
        assert!(!root.join("new.uid").exists());
        assert!(root.join("mine.txt").exists(), "a file that was not named stays");
        assert!(discard_files(&root, &["../x".to_string()]).is_err());
    }
}
