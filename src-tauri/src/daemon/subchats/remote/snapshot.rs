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

/// The most a copy may hold before compression. Read from the tree listing before a bundle is
/// written, so a project full of assets is never packed only to be refused for its size.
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

/// The checkout to copy for a sub whose folder is `dir`, or why it is not copied.
pub fn source(dir: &Path) -> Result<PathBuf, String> {
    let top = PathBuf::from(git(dir, &["rev-parse", "--show-toplevel"], None).map_err(|_| "it is not a git repository".to_string())?);
    if top.join(".gitmodules").exists() {
        return Err("it has git submodules, whose files a copy would lack".to_string());
    }
    if std::fs::read_to_string(top.join(".gitattributes")).is_ok_and(|a| a.contains("filter=lfs")) {
        return Err("it keeps files in Git LFS, which a copy would lack".to_string());
    }
    // Joe, 2026-12-04: every run on the other machine starts cold, so a Rust build stays here.
    if builds_rust(&top) {
        return Err("it builds Rust, which is too heavy to compile from cold on every run".to_string());
    }
    Ok(top)
}

/// Whether the project holds a Cargo manifest at its root or one folder down (`src-tauri/`).
fn builds_rust(top: &Path) -> bool {
    top.join("Cargo.toml").is_file() || std::fs::read_dir(top).into_iter().flatten().flatten().any(|e| e.path().join("Cargo.toml").is_file())
}

/// The working tree of `top` as one parentless commit, bundled.
pub fn take(top: &Path) -> Result<Snapshot, String> {
    take_capped(top, MAX_TREE_BYTES)
}

fn take_capped(top: &Path, max_tree: u64) -> Result<Snapshot, String> {
    // An index of its own, filled from HEAD and then from the files as they are now. Not a
    // copy of the real one: a copy's newer file time would hide a just-edited file from git.
    let index = git_sync::scratch_file(top, "index")?;
    let made = commit_of(top, &index, max_tree);
    let _ = std::fs::remove_file(&index);
    let commit = made?;
    let bundle = git_sync::make_snapshot_bundle(top, &commit)?;
    Ok(Snapshot { commit, bundle })
}

fn commit_of(top: &Path, index: &Path, max_tree: u64) -> Result<String, String> {
    if git(top, &["rev-parse", "--verify", "--quiet", "HEAD"], None).is_ok() {
        git(top, &["read-tree", "HEAD"], Some(index))?;
    }
    git(top, &["add", "-A"], Some(index))?;
    let tree = git(top, &["write-tree"], Some(index))?;
    // `<mode> <type> <id> <size>\t<path>`; a gitlink's size reads `-` and counts nothing.
    let listed = git(top, &["ls-tree", "-r", "-l", &tree], None)?;
    let size: u64 = listed.lines().filter_map(|l| l.split('\t').next()?.split_whitespace().nth(3)?.parse::<u64>().ok()).sum();
    if size > max_tree {
        return Err(format!("its files come to {} MB, over the {} MB a copy may hold", size / (1024 * 1024), max_tree / (1024 * 1024)));
    }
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
        "\n\nWhere you run: you were started on another machine to run tests, in a throwaway copy of the project at {}. It is one snapshot commit of your main chat's checkout, uncommitted edits included: no history, no remote, and nothing git ignores (installed dependencies, .env files, build output), so install what you need first. The copy, its build output and the package caches are deleted once you finish, and no file or commit goes back: your report is the only result. Run only what the job needs, stop every server you start, and if a tool or file you need is missing here, finish and say so in your report.",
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
    fn rust_submodules_lfs_and_a_plain_folder_are_not_copied() {
        let plain = tempfile::tempdir().unwrap();
        // A temp folder can sit under a repository of the machine's own, so only assert when it does not.
        if git(plain.path(), &["rev-parse", "--show-toplevel"], None).is_err() {
            assert!(source(plain.path()).unwrap_err().contains("not a git repository"));
        }
        let ok = repo();
        assert!(source(ok.path()).is_ok());
        let nested = repo();
        std::fs::create_dir(nested.path().join("src-tauri")).unwrap();
        std::fs::write(nested.path().join("src-tauri/Cargo.toml"), "[package]").unwrap();
        assert!(source(nested.path()).unwrap_err().contains("Rust"));
        let root = repo();
        std::fs::write(root.path().join("Cargo.toml"), "[package]").unwrap();
        assert!(source(root.path()).unwrap_err().contains("Rust"));
        let modules = repo();
        std::fs::write(modules.path().join(".gitmodules"), "").unwrap();
        assert!(source(modules.path()).unwrap_err().contains("submodules"));
        let lfs = repo();
        std::fs::write(lfs.path().join(".gitattributes"), "*.png filter=lfs diff=lfs\n").unwrap();
        assert!(source(lfs.path()).unwrap_err().contains("LFS"));
    }

    #[test]
    fn a_tree_over_the_size_cap_is_refused_before_it_is_packed() {
        let home = repo();
        let err = take_capped(home.path(), 4).err().expect("refused");
        assert!(err.contains("over the"), "{err}");
    }
}
