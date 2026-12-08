// Reviewed 2026-12-01 (project groups, step 7: project settings rows gained from-group tags and a Broker services row): nothing this spec asserts changed, and it passes.
// Reviewed 2026-11-23 (project settings gained a Payment group block; Models & providers' role sheet now mounts through sheet-controller.ts): nothing this spec asserts changed, and it passes in the run of every spec that depends on those files.
// Reviewed 2026-11-13 (project settings lost the Check a sub's work row, Connectors became 'claude.ai connectors' with a hint, a group's divider skips hidden groups, a draft's rail holds only This chat): nothing this spec asserts changed, and it passes.
import { expect, test, type Page } from "@playwright/test";
// Reviewed 2026-11-12 (compaction): project-settings.ts gained a Compaction group of two .ps-line rows (a switch and a number); they draw no divider lines either and this spec passes.
// Reviewed 2026-11-05: project-settings.ts gained a Subchats group (a heading and two selects, no divider lines of its own beyond the existing group rule); the .ps-line rows this spec measures are untouched, and it passed after the change.
// Reviewed 2026-11-02: settings rows and the shortcut Rebind button now size from --control-h; this spec asserts divider lines, not heights, and passes.
// Reviewed 2026-10-30: project-config/project-settings.ts (formerly automation.ts, its Automation section is gone) lays its rows out as .ps-line (label + toggle) instead of the Settings .option rows; the popup test below checks the new rows for dividers. Passed after the change.
import path from "node:path";
import { mountView } from "./harness";
import { shotDir } from "./shot-dir";

// asserts: src/styles/settings-sections.css, src/views/settings/subviews/shortcuts/shortcuts.css, src/views/settings/subviews/permissions/permissions.css, src/views/characters/character-detail.css, src/views/sessions/project-dashboard/project-config/project-settings.ts
// Rechecked with the project Browser setting (2026-12-08): this contract is unchanged.
// Settings cards draw no hairline between rows. The kit's per-row divider
// skipped only a card's :last-of-type row, so a row followed by a caption or a
// button kept its line and cards showed lines under some rows and not others.
// Shortcuts, Permissions and Character detail style their own row classes, so
// each needs its own check: the kit rule does not reach them.
// The project settings popup's own .ps-line rows go without lines too.

const SHOT_DIR = shotDir();
const LABEL = process.env.CC_SHOT_LABEL ?? "after";

async function rowBorders(page: Page, selector: string) {
  return page.locator(selector).evaluateAll((els) =>
    els.map((el) => {
      const cs = getComputedStyle(el);
      return {
        label: el.textContent?.trim().slice(0, 40) || el.className,
        top: cs.borderTopWidth,
        bottom: cs.borderBottomWidth,
      };
    }),
  );
}

function expectNoDividers(rows: { label: string; top: string; bottom: string }[], minRows: number) {
  expect(rows.length).toBeGreaterThanOrEqual(minRows);
  for (const r of rows) {
    expect(r.bottom, `row "${r.label}" bottom border`).toBe("0px");
    expect(r.top, `row "${r.label}" top border`).toBe("0px");
  }
}

test("settings rows draw no divider lines", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  await mountView(page, { view: "settings-appearance" });
  await page.locator(".kit-row").first().waitFor();

  const rows = await page.locator(".kit-row, .option").evaluateAll((els) =>
    els.map((el) => {
      const cs = getComputedStyle(el);
      return {
        label: el.querySelector(".kit-row-label")?.textContent?.trim() ?? el.className,
        top: cs.borderTopWidth,
        bottom: cs.borderBottomWidth,
      };
    }),
  );
  await page.screenshot({ path: path.join(SHOT_DIR, `settings-no-row-dividers-${LABEL}.png`), fullPage: true });

  expect(rows.length).toBeGreaterThan(1);
  for (const r of rows) {
    expect(r.bottom, `row "${r.label}" bottom border`).toBe("0px");
    expect(r.top, `row "${r.label}" top border`).toBe("0px");
  }
});

test("shortcut rows draw no divider lines", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  await mountView(page, { view: "settings-shortcuts" });
  await page.locator(".shortcut-row").first().waitFor();

  expectNoDividers(await rowBorders(page, ".shortcut-row"), 2);
});

test("permission rule rows draw no divider lines", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  await mountView(page, {
    view: "settings-permissions",
    invoke: {
      // Rules are stored as "<Tool>::<pattern>" under their project's cwd.
      get_settings: {
        projectPermissionRules: {
          "C:/work/demo": ["Bash::git status", "Bash::pnpm test", "Read::C:/work/demo/a.txt"],
        },
      },
    },
  });
  await page.locator(".perm-rule").first().waitFor();

  expectNoDividers(await rowBorders(page, ".perm-rule"), 2);
});

test("character detail slot rows draw no divider lines", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  const slots = Object.fromEntries(
    ["work_finished", "question_asked", "ready"].map((s) => [s, [`${s}-voice.mp3`]]),
  );
  await mountView(page, {
    view: "characters",
    invoke: {
      character_asset_url: null,
      get_characters_dir: "/tmp/characters",
      preview_character_file: null,
      stop_character_preview: null,
      list_characters: [
        { id: "diablo", label: "Diablo", version: 3, icon: "icon.png", game: "diablo", game_label: "Diablo", slots },
      ],
    },
  });
  await page.locator('.char-card:has-text("Diablo")').click();
  await page.locator(".char-slot-row").first().waitFor();

  expectNoDividers(await rowBorders(page, ".char-slot-row"), 2);
});

test("project settings rows draw no divider lines", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  const cwd = "C:/work/demo";
  await mountView(page, {
    view: "settings-appearance",
    invoke: {
      list_accounts: [],
      resolve_project_account: null,
      get_ticket_tracker: null,
      list_projects: [{ id: "p1", path: cwd }],
    },
  });
  await page.locator(".kit-row").first().waitFor();

  await page.evaluate(async (projectCwd) => {
    const { renderProjectSettings } = await import("/views/sessions/project-dashboard/project-config/project-settings.ts");
    const host = document.createElement("div");
    host.id = "project-config-host";
    document.body.appendChild(host);
    await renderProjectSettings(host, projectCwd);
  }, cwd);
  await page.locator("#project-config-host #chatDefaultModelControl .vs").waitFor({ state: "visible" });

  expectNoDividers(await rowBorders(page, "#project-config-host .ps-line"), 2);
});
