//! A project's own MCP servers (HTTP, or a local stdio program such as Roblox
//! Studio's `mcp.bat`) as `--mcp-config` entries.
//!
//! Chats run `--strict-mcp-config` (todo 867), so a repo's `.mcp.json` never
//! loads. A project instead lists servers in its settings, and each HTTP one is probed
//! before it is written in: measured 2026-11-09 on CLI 2.1.316, a dead server
//! only comes up `failed`, but one that accepts the connection and never
//! answers delayed a turn's start by about 26s, so an unreachable server is
//! left out of the file rather than trusted to fail fast.

use crate::types::project::ProjectMcpServer;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
// A turn spawns a process, so without a cache every turn pays the probe.
const CACHE_TTL: Duration = Duration::from_secs(30);

static CACHE: Mutex<Option<HashMap<String, (Instant, Option<u16>)>>> = Mutex::new(None);

/// The reserved key of Conductor's own server: a project entry must never
/// replace the one that carries `approval_prompt`.
const OWN_KEY: &str = "cc_conductor";

pub(crate) struct Resolved {
    pub servers: Map<String, Value>,
    /// One line per listed server that was left out, for the chat's notice.
    pub skipped: Vec<String>,
}

/// `oauth_store` is the token file `mcp_oauth` reads; a server that answers
/// 401 without a stored sign-in is left out (it would only come up
/// `needs-auth`), and one with a sign-in is written as an entry for the
/// daemon's own proxy on `hook_port`, which adds the bearer per request. The
/// token is only checked here (and refreshed if due), never written: the
/// child reads this file once, so a header in it would die with the token.
pub(crate) async fn servers_for(
    listed: &[ProjectMcpServer],
    oauth_store: Option<&std::path::Path>,
    hook_port: u16,
) -> Resolved {
    let mut out = Resolved { servers: Map::new(), skipped: Vec::new() };
    for s in listed {
        if let Err(why) = check(s) {
            out.skipped.push(format!("{}: {why}", s.name));
            continue;
        }
        if !s.command.is_empty() {
            // A program cannot be probed the way a URL is, so the only guard is
            // that it exists: Claude would otherwise start a missing one and
            // report it `failed` after the turn is already underway.
            if which::which(&s.command).is_err() {
                out.skipped.push(format!("{}: command not found, skipped", s.name));
                continue;
            }
            out.servers.insert(s.name.clone(), json!({"type": "stdio", "command": s.command, "args": s.args}));
            continue;
        }
        let Some(status) = probe(&s.url).await else {
            out.skipped.push(format!("{}: unreachable, skipped", s.name));
            continue;
        };
        let token = match oauth_store {
            Some(p) => crate::daemon::mcp_oauth::access_token(p, &s.url).await,
            None => None,
        };
        let mut entry = json!({"type": "http", "url": s.url});
        match token {
            Some(_) => entry["url"] = json!(crate::daemon::project_mcp_proxy::proxy_url(hook_port, &s.url)),
            None if status == 401 => {
                out.skipped.push(format!("{}: needs sign-in, skipped", s.name));
                continue;
            }
            None => {}
        }
        out.servers.insert(s.name.clone(), entry);
    }
    out
}

// What each chat was last told, so a server that stays down is named once,
// not on every turn's spawn.
static ANNOUNCED: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

/// Shows Joe a muted system line naming the listed servers left out of this
/// turn. Broadcast only: nothing is sent to the model, and nothing persists.
pub(crate) fn announce_skipped(session: &crate::daemon::session::Session, skipped: &[String]) {
    let line = (!skipped.is_empty()).then(|| format!("Project MCP: {}", skipped.join("; ")));
    {
        let mut seen = ANNOUNCED.lock().unwrap();
        let seen = seen.get_or_insert_with(HashMap::new);
        match &line {
            Some(l) if seen.get(&session.session_id) == Some(l) => return,
            Some(l) => seen.insert(session.session_id.clone(), l.clone()),
            None => seen.remove(&session.session_id),
        };
    }
    let Some(line) = line else { return };
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    crate::daemon::broadcast::publish(
        session,
        crate::types::chat::ChatEvent::UserMessage {
            content: vec![crate::types::chat::ContentBlock::Text { text: line }],
            timestamp: now_ms,
            remote_echo: true,
            is_meta: true,
            author_session_id: None,
            client_msg_id: None,
        },
    );
}

/// Deletes the stored sign-in of each of `urls` that no project lists any more,
/// and returns the ones that had one. The token file is keyed by URL and shared by
/// every project, so a URL another project still lists keeps its sign-in; a repo
/// group's default list counts as a listing too, since its repos load those
/// servers. Callers run this after the list is saved, so a server just removed or
/// re-pointed is already unlisted.
pub(crate) async fn forget_unlisted(
    path: &std::path::Path,
    projects: &[crate::types::ProjectConfig],
    groups: &[crate::types::RepoGroup],
    urls: &[String],
) -> Result<Vec<String>, String> {
    let still_listed = |u: &String| {
        projects.iter().any(|p| p.mcp_servers.iter().any(|s| &s.url == u))
            || groups.iter().any(|g| g.defaults.mcp_servers.iter().any(|s| &s.url == u))
    };
    let drop: Vec<String> = urls.iter().filter(|u| !u.is_empty() && !still_listed(u)).cloned().collect();
    crate::daemon::mcp_oauth::forget(path, &drop).await
}

pub(crate) fn check(s: &ProjectMcpServer) -> Result<(), &'static str> {
    if s.name == OWN_KEY {
        return Err("reserved name");
    }
    // The name becomes the tool prefix `mcp__<name>__`, so keep it one token.
    if s.name.is_empty() || !s.name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err("name must be letters, digits, - or _");
    }
    match (s.url.is_empty(), s.command.trim().is_empty()) {
        (false, false) => return Err("give a url or a command, not both"),
        (true, true) => return Err("needs a url or a command"),
        (true, false) => return Ok(()),
        (false, true) => {}
    }
    match s.url.parse::<reqwest::Url>() {
        Ok(u) if matches!(u.scheme(), "http" | "https") => Ok(()),
        _ => Err("url must be http or https"),
    }
}

/// The HTTP status of an unauthenticated POST, `None` for a refused, timed-out
/// or silent connection. Any answer proves the server responds. POST because
/// an MCP endpoint may take only POST (rodge's `/mcp` answers a GET 405 and
/// only a POST reaches its 401), and the body is never a call the server could act on.
async fn probe(url: &str) -> Option<u16> {
    if let Some((at, status)) = CACHE.lock().unwrap().as_ref().and_then(|c| c.get(url)) {
        if at.elapsed() < CACHE_TTL {
            return *status;
        }
    }
    let status = match reqwest::Client::builder().timeout(PROBE_TIMEOUT).build() {
        Ok(c) => c
            .post(url)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .body(r#"{"jsonrpc":"2.0","id":0,"method":"ping"}"#)
            .send()
            .await
            .ok()
            .map(|r| r.status().as_u16()),
        Err(_) => None,
    };
    CACHE.lock().unwrap().get_or_insert_with(HashMap::new).insert(url.to_string(), (Instant::now(), status));
    status
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(name: &str, url: &str) -> ProjectMcpServer {
        ProjectMcpServer { name: name.into(), url: url.into(), command: String::new(), args: Vec::new() }
    }

    fn stdio(name: &str, command: &str, args: &[&str]) -> ProjectMcpServer {
        ProjectMcpServer {
            name: name.into(),
            url: String::new(),
            command: command.into(),
            args: args.iter().map(|a| a.to_string()).collect(),
        }
    }

    #[tokio::test]
    async fn a_stdio_program_that_exists_is_written_as_a_stdio_entry() {
        // The test binary itself: a command `which` must resolve on any OS.
        let me = std::env::current_exe().unwrap().to_string_lossy().into_owned();
        let r = servers_for(&[stdio("studio", &me, &["/c", "x.bat"])], None, 1).await;
        assert_eq!(r.servers["studio"], json!({"type": "stdio", "command": me, "args": ["/c", "x.bat"]}));
        assert!(r.skipped.is_empty());
    }

    #[tokio::test]
    async fn a_missing_program_or_an_ambiguous_entry_is_skipped() {
        let both = ProjectMcpServer { url: "http://127.0.0.1:1/mcp".into(), ..stdio("both", "cmd.exe", &[]) };
        let r = servers_for(&[stdio("gone", "definitely-not-a-real-program-xyz", &[]), both, s("empty", "")], None, 1).await;
        assert!(r.servers.is_empty());
        assert_eq!(
            r.skipped,
            vec![
                "gone: command not found, skipped".to_string(),
                "both: give a url or a command, not both".to_string(),
                "empty: needs a url or a command".to_string(),
            ]
        );
    }

    /// A server that answers every request with `status`, returning its MCP URL.
    async fn serve(status: &'static str) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", l.local_addr().unwrap());
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            loop {
                let (mut c, _) = l.accept().await.unwrap();
                // Reading first keeps close() from resetting the connection
                // over an unread request, which reqwest reports as an error.
                let _ = c.read(&mut [0u8; 1024]).await;
                let _ = c.write_all(format!("HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").as_bytes()).await;
            }
        });
        url
    }

    #[tokio::test]
    async fn an_open_server_is_written_as_a_plain_http_entry() {
        let url = serve("200 OK").await;
        let r = servers_for(&[s("open", &url)], None, 1).await;
        assert_eq!(r.servers["open"], json!({"type": "http", "url": url}));
        assert!(r.skipped.is_empty());
    }

    #[tokio::test]
    async fn a_server_asking_for_auth_is_skipped_until_signed_in_then_goes_through_the_proxy() {
        let url = serve("401 Unauthorized").await;
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("mcp-oauth.json");
        let r = servers_for(&[s("rodge", &url)], Some(&store), 27182).await;
        assert!(r.servers.is_empty());
        assert_eq!(r.skipped, vec!["rodge: needs sign-in, skipped".to_string()]);

        crate::daemon::mcp_oauth::seed_for_test(&store, &url, "tok");
        let r = servers_for(&[s("rodge", &url)], Some(&store), 27182).await;
        // The file names the proxy and carries no token, so nothing in it can go stale.
        let entry = r.servers["rodge"].clone();
        assert_eq!(entry["type"], "http");
        assert_eq!(entry["url"], json!(crate::daemon::project_mcp_proxy::proxy_url(27182, &url)));
        assert!(entry.get("headers").is_none());
        assert!(!entry.to_string().contains("tok"));
    }

    fn project_listing(servers: Vec<ProjectMcpServer>) -> crate::types::ProjectConfig {
        let dir = crate::settings::identity::test_support::non_ephemeral_tempdir();
        let mut settings = crate::types::Settings::default();
        let (id, _) = crate::settings::upsert_project_for_cwd(&mut settings, dir.path(), "2026-11-30T00:00:00Z");
        crate::settings::set_project_mcp_servers(&mut settings, &id, &servers);
        settings.projects.remove(0)
    }

    #[tokio::test]
    async fn forget_unlisted_keeps_a_sign_in_another_project_still_lists() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("mcp-oauth.json");
        for u in ["http://a/mcp", "http://b/mcp"] {
            crate::daemon::mcp_oauth::seed_for_test(&store, u, "tok");
        }
        // `a` was removed from this project but a second project lists it; `b` is gone everywhere.
        let others = [project_listing(vec![s("a", "http://a/mcp")])];
        let urls = ["http://a/mcp".to_string(), "http://b/mcp".to_string(), String::new()];
        let gone = forget_unlisted(&store, &others, &[], &urls).await.unwrap();
        assert_eq!(gone, vec!["http://b/mcp".to_string()]);
        assert!(crate::daemon::mcp_oauth::signed_in(&store, "http://a/mcp"));
        assert!(!crate::daemon::mcp_oauth::signed_in(&store, "http://b/mcp"));
    }

    #[tokio::test]
    async fn an_edited_or_removed_entry_is_absent_from_the_next_turns_config() {
        let url = serve("200 OK").await;
        let kept = s("kept", &url);
        let mut listed = vec![s("old", &url), kept.clone()];
        let first = servers_for(&listed, None, 1).await;
        assert!(first.servers.contains_key("old") && first.servers.contains_key("kept"));
        // What Settings' Remove does: the list loses the entry, nothing else changes.
        listed.retain(|x| x.name != "old");
        let next = servers_for(&listed, None, 1).await;
        assert_eq!(next.servers.keys().collect::<Vec<_>>(), vec!["kept"]);
        // What Settings' Edit does: the renamed, re-pointed entry replaces the old one.
        listed = vec![ProjectMcpServer { name: "renamed".into(), ..kept }];
        let next = servers_for(&listed, None, 1).await;
        assert_eq!(next.servers.keys().collect::<Vec<_>>(), vec!["renamed"]);
    }

    #[tokio::test]
    async fn a_silent_server_is_skipped_within_the_probe_window() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", l.local_addr().unwrap());
        tokio::spawn(async move {
            let mut held = Vec::new();
            loop {
                held.push(l.accept().await.unwrap());
            }
        });
        let t = Instant::now();
        let r = servers_for(&[s("hang", &url)], None, 1).await;
        assert!(r.servers.is_empty());
        assert_eq!(r.skipped, vec!["hang: unreachable, skipped".to_string()]);
        assert!(t.elapsed() < Duration::from_secs(4));
    }

    #[tokio::test]
    async fn the_conductor_key_and_bad_names_or_urls_never_reach_the_config() {
        let r = servers_for(&[
            s("cc_conductor", "http://127.0.0.1:1/mcp"),
            s("has space", "http://127.0.0.1:1/mcp"),
            s("ftp", "ftp://x/mcp"),
        ], None, 1)
        .await;
        assert!(r.servers.is_empty());
        assert_eq!(r.skipped.len(), 3);
    }
}
