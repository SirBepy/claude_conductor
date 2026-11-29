// FREE end-to-end check of the chat dashboard, the view a chat window opens in by default
// (Settings > Chat defaults > Chat view). A fake claude (CC_CLAUDE_BIN) hosts the chat and answers a
// message containing DASH_ANSWER with a send_message answer card, so no billed turn runs.
// scripts/wdio-sweep.ps1 sets CC_CLAUDE_BIN for this spec.
//
// The daily flow: send a question, see it under the title, read the answer as a row of the Feed,
// open the row, dismiss it, and bring it back through the eye. The transcript keeps rendering
// underneath, hidden, which is what the other chat specs count rows in.
//
// Run: scripts\wdio-sweep.ps1 -Spec chat-dashboard

import path from "node:path";
import { selectProjectRow } from "../helpers/select-project.js";
import { openNewChatPicker, pickAccountIfAsked } from "../helpers/new-chat.js";

const PROJECT_NAME = path.basename(process.cwd());
const QUESTION = "DASH_ANSWER does the dashboard show this answer?";
const VERDICT = "Dashboard answer verdict";

const text = (sel) => browser.execute((s) => document.querySelector(s)?.textContent ?? null, sel);
// A Feed row is found by its verdict, so the spec never depends on the row's key.
const rowCount = () =>
  browser.execute(
    (v) => Array.from(document.querySelectorAll(".cdash .fd-row")).filter((r) => r.querySelector(".fd-verdict")?.textContent === v).length,
    VERDICT,
  );

describe("Chat dashboard (default view)", () => {
  it("shows Joe's question and the answer as a Feed row that opens, dismisses and comes back through the eye", async () => {
    await browser.execute(() => window.showView("sessions"));

    await openNewChatPicker();
    await selectProjectRow(PROJECT_NAME);

    const ta = await $(".session-composer .composer-textarea");
    await ta.waitForExist({ timeout: 20000 });
    // The chat keeps the draft's default (Use subchats on), so it spawns with the long main-chat
    // system prompt: the fake claude.exe takes it, where claude.cmd would refuse it at cmd.exe's
    // 8191-character line limit.
    await ta.setValue(QUESTION);
    await (await $(".session-composer .composer-send")).click();
    await pickAccountIfAsked();

    // The dashboard is what a chat opens in, with no setting touched.
    await browser.waitUntil(async () => (await $(".session-pane[data-chat-view='dashboard'] .cdash")).isExisting(), {
      timeout: 30000,
      timeoutMsg: "the chat did not open as a dashboard",
    });
    // Joe's message sits under the title.
    await browser.waitUntil(async () => ((await text(".cdash-strip-msg")) ?? "").includes("does the dashboard show this answer"), {
      timeout: 30000,
      timeoutMsg: "Joe's message never reached the dashboard's strip",
    });
    // The answer lands in the Feed as a closed row led by its verdict.
    await browser.waitUntil(async () => (await rowCount()) === 1, {
      timeout: 60000,
      interval: 500,
      timeoutMsg: "the answer card never showed as a Feed row",
    });
    // The transcript still builds underneath, hidden, so row counts elsewhere hold.
    const hidden = await browser.execute(() => {
      const el = document.querySelector(".session-pane[data-chat-view='dashboard'] .session-messages");
      return el ? getComputedStyle(el).display : null;
    });
    if (hidden !== "none") throw new Error(`the transcript should be hidden under the dashboard, display was ${hidden}`);

    // A click opens the row and shows the whole message.
    const row = await $(".cdash .fd-row");
    await row.click();
    await browser.waitUntil(async () => ((await text(".cdash .fd-row.is-open .fd-text")) ?? "").includes("Dashboard answer body."), {
      timeout: 10000,
      timeoutMsg: "opening the row never showed the answer's text",
    });

    // x dismisses it: the row leaves the list and the eye appears for the dismissed one.
    await (await $(".cdash .fd-row .fd-x")).click();
    await browser.waitUntil(async () => (await rowCount()) === 0, {
      timeout: 10000,
      timeoutMsg: "Dismiss never took the row off the Feed",
    });
    const eye = await $(".cdash .fd-eye");
    await eye.waitForExist({ timeout: 10000, timeoutMsg: "no eye offered for the dismissed row" });

    // The eye brings the dismissed row back, muted and with a way to restore it.
    await eye.click();
    await browser.waitUntil(async () => (await $(".cdash .fd-row.is-off .fd-restore")).isExisting(), {
      timeout: 10000,
      timeoutMsg: "the eye never showed the dismissed row",
    });
  });
});
