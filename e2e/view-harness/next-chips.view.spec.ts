// Reviewed 2026-12-06 (the phone chat's controls: one bottom sheet, no FAB, the chat heads' buttons in a bottom bar, the desktop model chip in the statusline): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-05 (every put-away asks first, and the phone can reopen a put-away main chat): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the chat card's Chat view holds its chat's live feed with the pane, pages its own pictures, and is skipped by the dashboard's row passes): what this spec asserts is unchanged, run after it and passing.
// Reviewed 2026-12-04 (the unused Subchats card was deleted): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (a main chat is titled by its project, and Change character is now Change sounds, which a sub does not have): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (the open header's type icon follows a rename, and Change character no longer redraws the chat list): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-04 (character portraits, initials and the model battery gave way to the chat type icon, and the sub count line left the hover card): nothing this spec asserts changed, and it passes.
// Reviewed 2026-12-03 (one unanswered send per chat on the phone, src/shared/send-lane.ts): only the phone transport's sends enter that lane; nothing asserted here changed, run after it and passing.
// Reviewed 2026-12-02 (opened sub tabs): the composer's idle placeholder is now "Type a message"; the cases here pass unchanged.
// Reviewed 2026-12-02: a question card that arrives while Joe is typing mounts as its bar (startMinimized) and opens on send, after 10 s of quiet or on a click, and the desktop card covers the composer again; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-24: a chat open surfaces a parked question after the transcript mounts on the desktop and before it on the phone; nothing this spec asserts changed, and it passes (run of every dependent spec).
// Reviewed 2026-11-17 (chat heads replace the sidemenu, pc-1769): the heads change nothing this spec asserts about the quick-reply chips; its failing test (a sub's in-place view drops the /close) also fails on HEAD without these changes.
// Reviewed 2026-11-13 (suggestion rows hide while the box holds text or an attachment: composer-typing.ts, draft chip row `data-typing`): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-12: nextChips now trims a stored reply before testing for /close; nothing this spec asserts changed (not run here).
// Reviewed 2026-11-11 (embedded Composer option for the Subchats card's message box, `:is(.composer-shell, .sx-msg)` field rules in sessions.css): a chat's own composer renders and registers exactly as before; nothing this spec asserts changed.
// Reviewed 2026-11-11 (undo-send removed): a send goes out at once now; nothing this spec asserts depends on the old hold, and its "sub's in-place view" test fails the same way on pristine HEAD.
// Reviewed 2026-11-11 (phone keyboard): opening a chat no longer focuses the composer at phone width, and setDraftText takes an optional focus flag; nothing this spec asserts changed. Its "sub's in-place view never shows /close" test fails on desktop and phone alike (waiting for the sub-list popover row), so not from this phone-only change.
// Reviewed 2026-11-11 (plan-card-lifecycle): session-thinking-bar.ts gained a dashboard-only line (the tool's icon and action) and opened block; the harness pins Messages view, so nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-10 (dash lane 3): the Subchats card, Pin to sidemenu and the effort battery colours change nothing this spec asserts; its failing test also fails on HEAD without these changes.
// Reviewed 2026-11-10: the question card pads the scroller cardPaddedScroller picks (this pane's transcript as before, or the chat dashboard's body while it shows), active-session.ts detaches the chat dashboard on dismount, and a read-only session keeps Messages; nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-05: permission-modal/gating.ts and index.ts gained hydrateSubchatsOn/isSubchatsOn/setSubchatsOn (the Use subchats toggle's in-memory state, hydrated at install time) - additive; the harness's unmocked list_subchats_on rejection is caught inside the hydrate, no change to this spec's contract.
// asserts: src/views/sessions/next-chips.ts, src/views/sessions/next-chip-strip.ts, src/views/sessions/session-thinking-bar.ts, src/views/sessions/active-session.ts, src/views/sessions/active-session-composer.ts, src/shared/chat/composer.ts
// Reviewed 2026-11-03: selectSession now returns when the chat was switched away during the statusbar settings read; this spec's contract is unchanged and it passes.
// Reviewed 2026-11-01: the working bar lost its card and gained an opened block (session-thinking-bar.ts); this spec drives only the chip strip above it and passes.
import { expect, test, type Page } from "@playwright/test";
import { invokeCalls, mountView, SESSIONS_BASE_INVOKE, sessionInstance } from "./harness";

const EMPTY_TRANSCRIPT = { events: [], oldest_seq: 0, newest_seq: 0, has_more: false };

const userEvent = (text: string) => ({ type: "user_message", content: [{ type: "text", text }], timestamp: 0, remote_echo: false, is_meta: false });
const sendMessageEvent = (text: string, nextActions?: unknown) => ({
  type: "tool_use",
  tool_name: "mcp__cc_conductor__send_message",
  input: { text, ...(nextActions === undefined ? {} : { next_actions: nextActions }) },
  id: `tu-${text}`,
  timestamp: 0,
  parent_tool_use_id: null,
});
const transcript = (...events: unknown[]) => ({ events, oldest_seq: 0, newest_seq: 0, has_more: false });

// A finished turn whose last message carries replies. The stored /close is what an old chat still has:
// it is not a command any more, so it never shows.
const PROPOSAL = transcript(userEvent("plan it"), sendMessageEvent("Plan ready.", ["Yes, implement this", "/commit", "/close"]));
const REPLIES = ["Yes, implement this", "/commit"];

async function mountChat(
  page: Page,
  over: Parameters<typeof sessionInstance>[0] = {},
  extra: Record<string, unknown> = {},
): Promise<void> {
  const sess = sessionInstance(over);
  await mountView(page, {
    view: "sessions",
    invoke: {
      ...SESSIONS_BASE_INVOKE,
      list_instances: [sess],
      get_active_sessions: [sess],
      load_history_page: PROPOSAL,
      send_message: null,
      ...extra,
    },
  });
  await page.locator("#sessions-list li[data-session-id]").first().click();
  await page.locator("#session-pane .session-composer").first().waitFor();
}

const chip = (page: Page) => page.locator("#session-pane .next-chip-slot .next-chip");
// The side panels' boxes are the same component in the same pane, so scope to the chat's own composer.
const box = (page: Page) => page.locator("#session-pane .session-composer .composer-textarea");

test.describe("quick reply chips", () => {
  test("a finished chat offers the model's replies above the message box", async ({ page }) => {
    await mountChat(page);
    await expect(chip(page)).toHaveText(REPLIES);
    const chipBox = (await chip(page).first().boundingBox())!;
    const composerBox = (await page.locator("#session-pane .composer-shell").boundingBox())!;
    expect(chipBox.y + chipBox.height).toBeLessThanOrEqual(composerBox.y);
  });

  test("a click fills the empty box with the command and does not send it", async ({ page }) => {
    await mountChat(page);
    await chip(page).filter({ hasText: "/commit" }).click();
    await expect(box(page)).toHaveValue("/commit ");
    expect((await invokeCalls(page)).some((c) => JSON.stringify(c.args ?? "").includes("/commit"))).toBe(false);
  });

  test("Shift+click on an empty box sends the command", async ({ page }) => {
    await mountChat(page);
    await chip(page).filter({ hasText: "/commit" }).click({ modifiers: ["Shift"] });
    await expect.poll(async () => (await invokeCalls(page)).some((c) => JSON.stringify(c.args ?? "").includes("/commit"))).toBe(true);
  });

  test("the chips hide while a message is being typed and return when the box is emptied", async ({ page }) => {
    await mountChat(page);
    await expect(chip(page)).toHaveText(REPLIES);
    await box(page).pressSequentially("it");
    await expect(page.locator("#session-pane .next-chip-slot")).toBeHidden();
    await box(page).fill("");
    await expect(chip(page)).toHaveText(REPLIES);
    await expect(chip(page).first()).toBeVisible();
  });

  // No keystroke happens when an image is attached, so the strip has to hear about it from the attachment set.
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  const attach = (page: Page) =>
    page.locator("#session-pane .session-composer > .composer-row .composer-file-input").setInputFiles([{ name: "shot.png", mimeType: "image/png", buffer: PNG }]);

  test("an image alone, with no text, hides the chips, and removing it brings them back", async ({ page }) => {
    await mountChat(page, {}, { paste_attachment: "C:/tmp/pasted.png" });
    await expect(chip(page).first()).toBeVisible();
    await attach(page);
    await page.locator("#session-pane .composer-attachments .attachment").first().waitFor();
    await expect(page.locator("#session-pane .next-chip-slot")).toBeHidden();
    await expect(box(page)).toHaveValue("");
    await page.locator("#session-pane .composer-attachments .attachment .rm").first().click();
    await expect(chip(page).first()).toBeVisible();
  });

  // onDraftActivity is the held-message auto-flush hook: firing it from clearComposer() (inside send()) would flush
  // held messages on their own before the draft is bundled with them, splitting one message into two.
  test("attaching and clearing an image never fires the held-flush draft-activity hook", async ({ page }) => {
    await mountChat(page, {}, { paste_attachment: "C:/tmp/pasted.png" });
    await expect(chip(page).first()).toBeVisible();
    await page.evaluate(async () => {
      const { state } = await import("/views/sessions/state.ts");
      const opts = (state.composer as unknown as { opts: { onDraftActivity: () => void } }).opts;
      const w = window as unknown as { __draftActivity: number };
      w.__draftActivity = 0;
      const orig = opts.onDraftActivity;
      opts.onDraftActivity = () => { w.__draftActivity++; orig(); };
    });
    await attach(page);
    await page.locator("#session-pane .composer-attachments .attachment").first().waitFor();
    await expect(page.locator("#session-pane .next-chip-slot")).toBeHidden();
    await page.evaluate(async () => {
      const { state } = await import("/views/sessions/state.ts");
      state.composer!.clearComposer();
    });
    // A clear that is not a send (schedule, discard, slash command) must bring the strip back over the empty box.
    await expect(chip(page).first()).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __draftActivity: number }).__draftActivity)).toBe(0);
  });

  // send() empties the box before the daemon has answered, and the chat still reads as finished until then: the
  // strip must stay hidden through that window for an image send exactly as it does for a text send.
  test("sending an image alone keeps the chips hidden while the send is in flight", async ({ page }) => {
    await mountChat(page, {}, { paste_attachment: "C:/tmp/pasted.png" });
    await attach(page);
    await page.locator("#session-pane .composer-attachments .attachment").first().waitFor();
    await page.waitForFunction(() => document.querySelectorAll(".composer-attachments .attachment.uploading").length === 0);
    await box(page).press("Enter");
    await expect(page.locator("#session-pane .composer-attachments .attachment")).toHaveCount(0);
    await page.waitForTimeout(400);
    await expect(page.locator("#session-pane .next-chip-slot")).toBeHidden();
  });

  test("the message box stays where it was when the chips hide", async ({ page }) => {
    await mountChat(page, {}, { paste_attachment: "C:/tmp/pasted.png" });
    await expect(chip(page).first()).toBeVisible();
    const before = (await page.locator("#session-pane .composer-shell").boundingBox())!;
    await box(page).pressSequentially("it");
    await expect(page.locator("#session-pane .next-chip-slot")).toBeHidden();
    const after = (await page.locator("#session-pane .composer-shell").boundingBox())!;
    expect(after.y + after.height).toBeCloseTo(before.y + before.height, 0);
  });

  test("a chip filling the box hides the strip like typing does", async ({ page }) => {
    await mountChat(page);
    await chip(page).first().click();
    await expect(page.locator("#session-pane .next-chip-slot")).toBeHidden();
  });

  for (const [label, over] of [
    ["mid-turn", { busy: true, awaiting: null }],
    ["waiting on a question", { awaiting: "question" }],
  ] as const) {
    test(`no chip while the chat is ${label}`, async ({ page }) => {
      await mountChat(page, over);
      await expect(page.locator("#session-pane .next-chip-slot")).toBeHidden();
    });
  }

  test("no chip with the setting off", async ({ page }) => {
    await mountChat(page, {}, { get_settings: { nextActionChips: false } });
    await expect(page.locator("#session-pane .next-chip-slot")).toBeHidden();
  });
});

test.describe("quick reply chips written by the model", () => {
  const proposal = PROPOSAL;

  test("a model-written /close is dropped from its replies", async ({ page }) => {
    await mountChat(page, {}, { load_history_page: proposal });
    await expect(chip(page)).toHaveText(REPLIES);
  });

  test("a message whose only reply is /close offers no chip", async ({ page }) => {
    await mountChat(page, {}, { load_history_page: transcript(userEvent("plan it"), sendMessageEvent("Done.", ["/close it worked"])) });
    await expect(chip(page)).toHaveCount(0);
  });

  test("a reply fills an empty box, Shift+click on an empty box sends it", async ({ page }) => {
    await mountChat(page, {}, { load_history_page: proposal });
    await chip(page).filter({ hasText: "Yes, implement this" }).click();
    await expect(box(page)).toHaveValue("Yes, implement this");
    await box(page).fill("");
    await chip(page).filter({ hasText: "Yes, implement this" }).click({ modifiers: ["Shift"] });
    await expect.poll(async () => (await invokeCalls(page)).some((c) => JSON.stringify(c.args ?? "").includes("Yes, implement this"))).toBe(true);
  });

  test("every chip is hidden once the draft has text, so a reply cannot land on typed words", async ({ page }) => {
    await mountChat(page, {}, { load_history_page: proposal });
    await box(page).fill("but keep the old name");
    await expect(page.locator("#session-pane .next-chip-slot")).toBeHidden();
  });

  test("the replies are gone once Joe has written after them", async ({ page }) => {
    await mountChat(page, {}, { load_history_page: transcript(...proposal.events, userEvent("ok go")) });
    await expect(chip(page)).toHaveCount(0);
  });

  test("only the newest message counts: an older proposal does not outlive the message that replaced it", async ({ page }) => {
    await mountChat(page, {}, { load_history_page: transcript(userEvent("plan it"), sendMessageEvent("Plan ready.", ["Go"]), sendMessageEvent("Done.")) });
    await expect(chip(page)).toHaveCount(0);
  });
});

// A main chat and a sub show the model's replies like any chat, and never a /close: it is not a command.
for (const [label, size] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 393, height: 852 }]] as const) {
  test.describe(`quick reply chips in a main chat and a sub (${label})`, () => {
    const MAIN = sessionInstance({ session_id: "main", name: "CV redesign", pid: 101, awaiting: "done" });
    // Finished a minute ago: sub-list.ts folds a finished sub older than an hour (or undated) under "+N earlier",
    // and the test clicks its row in the popover.
    const SUB = sessionInstance({
      session_id: "sub-1", name: "Footer", pid: 102, subchat_of: "main", awaiting: "done", subchat_finished: true,
      progress: { plan: null, state_since: new Date(Date.now() - 60_000).toISOString() } as never,
    });
    const PLAIN = sessionInstance({ session_id: "plain", name: "Plain chat", pid: 103, awaiting: "done" });
    const asks = transcript(userEvent("plan it"), sendMessageEvent("Spawn the header?", ["Yes, spawn it", "/close"]));

    async function mountFamily(page: Page, history: unknown = EMPTY_TRANSCRIPT): Promise<void> {
      await page.setViewportSize(size);
      const rows = [MAIN, SUB, PLAIN];
      await mountView(page, {
        view: "sessions",
        invoke: {
          ...SESSIONS_BASE_INVOKE,
          list_instances: rows,
          get_active_sessions: rows,
          list_subchats_on: ["main"],
          load_history_page: history,
          get_session_drafts: { composer: null, auq: null, held: [], held_updated_at: null },
          send_message: null,
          list_auto_accept: [],
        },
      });
      await page.locator("#sessions-list li[data-session-id]").first().waitFor();
      // The mode flags hydrate after boot and redraw the strip.
      await page.waitForTimeout(250);
    }
    const open = async (page: Page, id: string) => {
      await page.evaluate(() => document.querySelector(".view-sessions")?.setAttribute("data-mobile-pane", "list"));
      await page.locator(`#sessions-list li[data-session-id="${id}"]`).click();
      await page.locator("#session-pane .session-composer").first().waitFor();
    };

    test("a main chat and a plain chat show no chip of their own", async ({ page }) => {
      await mountFamily(page);
      await open(page, "main");
      await expect(chip(page)).toHaveCount(0);
      await open(page, "plain");
      await expect(chip(page)).toHaveCount(0);
    });

    test("a main chat drops the /close its own latest reply asks for", async ({ page }) => {
      await mountFamily(page, asks);
      await open(page, "main");
      await expect(chip(page)).toHaveText(["Yes, spawn it"]);
    });

    test("a main chat keeps the model's replies", async ({ page }) => {
      await mountFamily(page, transcript(userEvent("plan it"), sendMessageEvent("Spawn the header?", ["Yes, spawn it"])));
      await open(page, "main");
      await expect(chip(page)).toHaveText(["Yes, spawn it"]);
    });

    test("a sub's in-place view drops the /close the sub asked for", async ({ page }) => {
      await mountFamily(page, asks);
      await open(page, "main");
      await page.locator("#session-pane .session-header .sub-count-btn").click();
      await page.locator('.sub-list-popover .sub-row[data-sub-id="sub-1"]').click();
      await expect(page.locator("#session-pane .session-header .sub-back-btn")).toBeVisible();
      await expect(chip(page)).toHaveText(["Yes, spawn it"]);
    });
  });
}

test.describe("quick reply chips on the phone", () => {
  test.use({ viewport: { width: 390, height: 780 } });

  test("an image alone hides the row on the phone too", async ({ page }) => {
    await mountChat(page, {}, { paste_attachment: "C:/tmp/pasted.png" });
    await expect(chip(page).first()).toBeVisible();
    await page.locator("#session-pane .session-composer > .composer-row .composer-file-input").setInputFiles([
      { name: "shot.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64") },
    ]);
    await page.locator("#session-pane .composer-attachments .attachment").first().waitFor();
    await expect(page.locator("#session-pane .next-chip-slot")).toBeHidden();
  });

  test("the row stays inside the screen", async ({ page }) => {
    await mountChat(page);
    await expect(chip(page)).toHaveText(REPLIES);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
