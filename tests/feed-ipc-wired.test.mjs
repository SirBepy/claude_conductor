// asserts: src-tauri/src/ipc/answers.rs, src-tauri/src/lib.rs, src/views/sessions/chat-dashboard/feed-api.ts

// The Feed's dismiss, Context fold and recap call `invoke("feed_mark" | "feed_context" | "feed_recap")`. On the desktop
// that goes straight to Tauri, so each name needs a `#[tauri::command]` wrapper forwarding to the
// daemon method of the same name and a `generate_handler!` entry; the daemon methods alone are not
// reachable from the webview (every dismiss fails with "Command not found"). The unit tests swap
// the Feed api and the Rust tests call the daemon router directly, so only this file notices a
// missing wrapper.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// CRLF checkouts: normalise before matching.
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const wrappers = read("src-tauri/src/ipc/answers.rs");
const lib = read("src-tauri/src/lib.rs");
const api = read("src/views/sessions/chat-dashboard/feed-api.ts");
const table = read("src-tauri/src/daemon/remote_transport_table.rs");

describe.each(["feed_mark", "feed_context", "feed_recap", "feed_recap_keep"])("%s", (name) => {
  it("is invoked by the Feed's api", () => {
    expect(api).toContain(`invoke<unknown>("${name}"`);
  });

  it("has a tauri command wrapper that forwards to the daemon method of the same name", () => {
    const fn = new RegExp(`#\\[tauri::command\\]\\npub async fn ${name}\\(([\\s\\S]*?)\\) -> Result<Value, String> \\{\\n([\\s\\S]*?)\\n\\}`).exec(wrappers);
    expect(fn, "wrapper missing or its signature changed").not.toBeNull();
    expect(fn[2]).toContain(`.call("${name}"`);
  });

  it("is registered in generate_handler!", () => {
    expect(lib).toMatch(new RegExp(`^\\s+ipc::${name},$`, "m"));
  });

  it("reaches the phone and a paired machine: a PM row in the remote transport table", () => {
    expect(table).toMatch(new RegExp(`^\\s+\\("${name}", PM\\),$`, "m"));
  });
});

describe("feed_mark argument names", () => {
  it("takes the Feed api's `state` argument and injects the app state under another name", () => {
    const fn = /pub async fn feed_mark\(([\s\S]*?)\) -> Result/.exec(wrappers);
    expect(fn).not.toBeNull();
    expect(fn[1]).toContain("state: String");
    expect(fn[1]).toContain("app_state: State<'_, AppState>");
    expect(api).toContain('invoke<unknown>("feed_mark", { sessionId, keys, state })');
  });
});
