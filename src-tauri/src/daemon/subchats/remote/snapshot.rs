//! A throwaway copy of a project for a test sub placed on a paired machine
//! (`docs/cross-machine-subchats.md`, "Offloading research and test subs"; pc-1782, Joe
//! 2026-12-04: "throwaway copy, keep nothing").
//!
//! Home half: [`source`] says whether a folder is one that may be copied, and [`take`] turns
//! its working tree (uncommitted and untracked files included, git-ignored ones not) into ONE
//! commit with no parent and bundles it, through an index of its own, so the checkout's index
//! and branches are never touched and no history leaves this machine. Host half: [`unpack`]
//! makes a fresh repository of that commit inside the sub's scratch folder, which
//! `scratch::wipe` empties once the sub finished.

use super::git_sync;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The most a copy may hold before compression, summed from the files on disk before git
/// stores any of them, so a forgotten dataset is never written into the repository only to be
/// refused for its size.
const MAX_TREE_BYTES: u64 = 200 * 1024 * 1024;

/// A project's working tree as one commit and the bundle that carries it.
pub struct Snapshot {
    pub commit: String,
    pub bundle: Vec<u8>,
}

fn git(dir: &Path, args: &[&str], index: Option<&Path>) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        // A snapshot commit is nobody's work: a fixed name, so a machine with no git identity
        // set up still makes one.
        .env("GIT_AUTHOR_NAME", "Conductor")
        .env("GIT_AUTHOR_EMAIL", "snapshot@localhost")
        .env("GIT_COMMITTER_NAME", "Conductor")
        .env("GIT_COMMITTER_EMAIL", "snapshot@localhost");
    if let Some(index) = index {
        cmd.env("GIT_INDEX_FILE", index);
    }
    crate::util::process::hide_console(&mut cmd);
    let out = cmd.output().map_err(|e| format!("could not run git: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        let why = String::from_utf8_lossy(&out.stderr);
        Err(format!("git {} failed: {}", args.first().copied().unwrap_or(""), crate::util::text::flat_clip(why.trim(), 200)))
    }
}

/// The checkout to copy for a sub whose folder is `dir`, or why it is not copied. Refused
/// is anything a copy would get wrong, so that sub runs at home instead. Nothing is written.
pub fn source(dir: &Path) -> Result<PathBuf, String> {
    source_capped(dir, MAX_TREE_BYTES)
}

fn source_capped(dir: &Path, max_tree: u64) -> Result<PathBuf, String> {
    let top = PathBuf::from(git(dir, &["rev-parse", "--show-toplevel"], None).map_err(|_| "it is not a git repository".to_string())?);
    // A sub named a subfolder would start at the root of the copy, and a project that only sits
    // inside a larger repository (a home folder kept in git) would send all of that.
    if std::fs::canonicalize(dir).ok() != std::fs::canonicalize(&top).ok() {
        return Err("its folder is not the top of its repository".to_string());
    }
    if top.join(".gitmodules").exists() {
        return Err("it has git submodules, whose files a copy would lack".to_string());
    }
    // A sparse checkout's absent files would read as deleted, and a skip-worktree or
    // assume-unchanged mark (often kept on a file with local secrets) would not hold in the
    // copy's own index. `ls-files -v` tags those `S` and any lowercase letter.
    let sparse = git(&top, &["config", "--bool", "--get", "core.sparseCheckout"], None).is_ok_and(|v| v == "true");
    if sparse || git(&top, &["ls-files", "-v", "-z"], None)?.split('\0').any(|l| l.starts_with(|tag: char| tag == 'S' || tag.is_ascii_lowercase())) {
        return Err("it uses a sparse checkout, skip-worktree or assume-unchanged files, which a copy cannot keep".to_string());
    }
    // A file removed from the index but kept on disk (`git rm --cached`, usually just before
    // ignoring it) is still in HEAD, which the copy starts from, so it would travel.
    if git(&top, &["rev-parse", "--verify", "--quiet", "HEAD"], None).is_ok() {
        let removed = git(&top, &["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=D", "-z", "HEAD"], None)?;
        if removed.split('\0').filter(|n| !n.is_empty()).any(|n| std::fs::symlink_metadata(top.join(n)).is_ok()) {
            return Err("a file was removed from git but is still on disk, and a copy would carry it; commit that, and ignore the file if it must stay here".to_string());
        }
    }
    // An ignored file staged by `add -f` alone is in neither HEAD nor what `add -A` picks up.
    let forced = git(&top, &["ls-files", "-z", "--cached", "--ignored", "--exclude-standard"], None)?;
    let committed = git(&top, &["ls-tree", "-r", "-z", "--name-only", "HEAD"], None).unwrap_or_default();
    if forced.split('\0').any(|n| !n.is_empty() && committed.split('\0').all(|c| c != n)) {
        return Err("a git-ignored file was added by force and not committed, so a copy would lack it; commit it first".to_string());
    }
    let info = git(&top, &["rev-parse", "--git-path", "info/attributes"], None)?;
    if filters(&top.join(info)) {
        return Err(FILTERED.to_string());
    }
    // Every file the copy would hold, measured before git is asked to store any of them.
    let mut size = 0u64;
    for name in git(&top, &["ls-files", "-z", "--cached", "--others", "--exclude-standard"], None)?.split('\0').filter(|n| !n.is_empty()) {
        let path = top.join(name);
        // A file deleted but not yet committed is listed and has nothing to measure.
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        if meta.is_dir() {
            return Err(format!("{name} is a repository of its own, whose files a copy would lack"));
        }
        match path.file_name().and_then(|n| n.to_str()) {
            // Joe, 2026-12-04: every run on the other machine starts cold, so a Rust build stays here.
            Some("Cargo.toml") => return Err("it builds Rust, which is too heavy to compile from cold on every run".to_string()),
            Some(".gitattributes") if filters(&path) => return Err(FILTERED.to_string()),
            _ => {}
        }
        size += meta.len();
        if size > max_tree {
            return Err(format!("its files come to over the {} MB a copy may hold", max_tree / (1024 * 1024)));
        }
    }
    Ok(top)
}

const FILTERED: &str = "it runs files through a git filter (LFS, encryption), which a copy would not undo";

/// Whether the attributes file at `path` sends any file through a filter.
fn filters(path: &Path) -> bool {
    std::fs::read_to_string(path).is_ok_and(|a| a.lines().any(|l| !l.trim_start().starts_with('#') && l.contains("filter=")))
}

/// The working tree of `top` as one parentless commit, bundled. `top` is what [`source`] gave.
pub fn take(top: &Path) -> Result<Snapshot, String> {
    // An index of its own, filled from HEAD and then from the files as they are now. Not a
    // copy of the real one: a copy's newer file time would hide a just-edited file from git.
    let index = git_sync::scratch_file(top, "index")?;
    let made = commit_of(top, &index);
    let _ = std::fs::remove_file(&index);
    let commit = made?;
    let bundle = git_sync::make_snapshot_bundle(top, &commit)?;
    Ok(Snapshot { commit, bundle })
}

fn commit_of(top: &Path, index: &Path) -> Result<String, String> {
    if git(top, &["rev-parse", "--verify", "--quiet", "HEAD"], None).is_ok() {
        git(top, &["read-tree", "HEAD"], Some(index))?;
    }
    git(top, &["add", "-A"], Some(index))?;
    let tree = git(top, &["write-tree"], Some(index))?;
    git(top, &["commit-tree", &tree, "-m", "Conductor snapshot"], None)
}

/// Makes `tree` a fresh repository holding the snapshot `base` that `bundle` carries. The
/// bundle comes from another machine, so it goes through the same import checks as any other.
pub fn unpack(tree: &Path, sub_id: &str, bundle: &[u8], base: &str) -> Result<(), String> {
    std::fs::create_dir_all(tree).map_err(|e| format!("could not make the folder for the copy: {e}"))?;
    git(tree, &["init", "--quiet"], None)?;
    let name = format!("refs/cc-sub/{sub_id}/target");
    let head = git_sync::import_bundle(tree, bundle, &name)?;
    if head != base {
        return Err("the bundle's head is not the base commit named".to_string());
    }
    // The copy arrives with the sender's line endings as git stored them; this machine's own
    // setting must not rewrite them.
    git(tree, &["-c", "core.autocrlf=false", "reset", "--hard", "--quiet", &head], None)?;
    git_sync::delete_ref(tree, &name);
    Ok(())
}

/// What the sub is told about where it runs, appended to its first message.
pub fn first_message_note(tree: &Path) -> String {
    format!(
        "\n\nWhere you run: you were started on another machine to run tests, in a throwaway copy of the project at {}. It is one snapshot commit of your main chat's checkout, uncommitted edits included: no history, no remote, and nothing git ignores (installed dependencies, .env files, build output), so install what you need first. A script may have lost its executable bit: run it through its interpreter. The copy, its build output and the package caches are deleted once you finish, and no file or commit goes back: your report is the only result. Run only what the job needs, stop every server you start, and if a tool or file you need is missing here, finish and say so in your report.",
        tree.display()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(dir: &Path, args: &[&str]) -> String {
        git(dir, args, None).unwrap_or_else(|e| panic!("{e}"))
    }

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        run(dir.path(), &["init", "--quiet"]);
        run(dir.path(), &["config", "core.autocrlf", "false"]);
        std::fs::write(dir.path().join(".gitignore"), ".env\nnode_modules/\n").unwrap();
        std::fs::write(dir.path().join("kept.txt"), "committed\n").unwrap();
        std::fs::write(dir.path().join("gone.txt"), "to be deleted\n").unwrap();
        run(dir.path(), &["add", "-A"]);
        run(dir.path(), &["commit", "--quiet", "-m", "first"]);
        dir
    }

    #[test]
    fn a_copy_holds_the_files_as_they_are_now_and_leaves_the_checkout_alone() {
        let home = repo();
        let top = home.path();
        std::fs::write(top.join("kept.txt"), "edited, not committed\n").unwrap();
        std::fs::write(top.join("new.txt"), "untracked\n").unwrap();
        std::fs::write(top.join(".env"), "SECRET=1\n").unwrap();
        std::fs::remove_file(top.join("gone.txt")).unwrap();
        let before = (run(top, &["rev-parse", "HEAD"]), run(top, &["status", "--porcelain"]));
        let snap = take(top).unwrap();
        assert_eq!((run(top, &["rev-parse", "HEAD"]), run(top, &["status", "--porcelain"])), before, "head and index untouched");
        assert!(run(top, &["for-each-ref", "refs/cc-bundle/"]).is_empty());

        let host = tempfile::tempdir().unwrap();
        let tree = host.path().join("tree");
        unpack(&tree, "11111111-2222-4333-8444-555555555555", &snap.bundle, &snap.commit).unwrap();
        assert_eq!(std::fs::read_to_string(tree.join("kept.txt")).unwrap(), "edited, not committed\n");
        assert_eq!(std::fs::read_to_string(tree.join("new.txt")).unwrap(), "untracked\n");
        assert!(!tree.join(".env").exists(), "a git-ignored file stays at home");
        assert!(!tree.join("gone.txt").exists());
        assert_eq!(run(&tree, &["rev-list", "--count", "HEAD"]), "1", "no history travels");
        assert!(run(&tree, &["status", "--porcelain"]).is_empty());
        assert!(run(&tree, &["for-each-ref", "refs/cc-sub/"]).is_empty());
    }

    #[test]
    fn a_bundle_whose_head_is_not_the_named_commit_is_refused() {
        let home = repo();
        let snap = take(home.path()).unwrap();
        let host = tempfile::tempdir().unwrap();
        let err = unpack(&host.path().join("tree"), "11111111-2222-4333-8444-555555555555", &snap.bundle, &"a".repeat(40)).unwrap_err();
        assert!(err.contains("not the base commit"), "{err}");
    }

    #[test]
    fn a_project_a_copy_would_get_wrong_is_not_copied() {
        let plain = tempfile::tempdir().unwrap();
        // A temp folder can sit under a repository of the machine's own, so only assert when it does not.
        if git(plain.path(), &["rev-parse", "--show-toplevel"], None).is_err() {
            assert!(source(plain.path()).unwrap_err().contains("not a git repository"));
        }
        let ok = repo();
        assert!(source(ok.path()).is_ok());
        let nested = repo();
        std::fs::create_dir_all(nested.path().join("apps/desktop/src-tauri")).unwrap();
        std::fs::write(nested.path().join("apps/desktop/src-tauri/Cargo.toml"), "[package]").unwrap();
        assert!(source(nested.path()).unwrap_err().contains("Rust"));
        let root = repo();
        std::fs::write(root.path().join("Cargo.toml"), "[package]").unwrap();
        assert!(source(root.path()).unwrap_err().contains("Rust"));
        let modules = repo();
        std::fs::write(modules.path().join(".gitmodules"), "").unwrap();
        assert!(source(modules.path()).unwrap_err().contains("submodules"));
        let lfs = repo();
        std::fs::create_dir(lfs.path().join("assets")).unwrap();
        std::fs::write(lfs.path().join("assets/.gitattributes"), "*.png filter=lfs diff=lfs\n").unwrap();
        assert!(source(lfs.path()).unwrap_err().contains("filter"));
        let local = repo();
        std::fs::create_dir_all(local.path().join(".git/info")).unwrap();
        std::fs::write(local.path().join(".git/info/attributes"), "secrets/* filter=git-crypt\n").unwrap();
        assert!(source(local.path()).unwrap_err().contains("filter"));
        let sub = repo();
        std::fs::create_dir(sub.path().join("web")).unwrap();
        assert!(source(&sub.path().join("web")).unwrap_err().contains("top of its repository"));
        let inner = repo();
        std::fs::create_dir(inner.path().join("vendored")).unwrap();
        run(&inner.path().join("vendored"), &["init", "--quiet"]);
        std::fs::write(inner.path().join("vendored/x"), "x").unwrap();
        assert!(source(inner.path()).unwrap_err().contains("repository of its own"));
        let skipped = repo();
        run(skipped.path(), &["update-index", "--skip-worktree", "kept.txt"]);
        assert!(source(skipped.path()).unwrap_err().contains("skip-worktree"));
        let assumed = repo();
        run(assumed.path(), &["update-index", "--assume-unchanged", "kept.txt"]);
        assert!(source(assumed.path()).unwrap_err().contains("assume-unchanged"));
        let untracked = repo();
        run(untracked.path(), &["rm", "--quiet", "--cached", "kept.txt"]);
        std::fs::write(untracked.path().join(".gitignore"), "kept.txt\n").unwrap();
        assert!(source(untracked.path()).unwrap_err().contains("removed from git"));
        let forced = repo();
        std::fs::write(forced.path().join(".env"), "SAMPLE=1\n").unwrap();
        run(forced.path(), &["add", "-f", ".env"]);
        assert!(source(forced.path()).unwrap_err().contains("added by force"));
    }

    #[test]
    fn a_tree_over_the_size_cap_is_refused_before_git_stores_it() {
        let home = repo();
        let err = source_capped(home.path(), 4).unwrap_err();
        assert!(err.contains("over the"), "{err}");
    }
}
