// @vitest-environment jsdom
// asserts: src/shared/chat/composer.ts

// The idle placeholder says only what the box is for, on desktop and phone alike.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mountComposer, destroyMounted, tauriMock } from "./helpers/composer-mount.mjs";

// The first mount imports the whole Composer module graph.
vi.setConfig({ testTimeout: 30000 });

beforeEach(() => {
  localStorage.clear();
  tauriMock();
});
afterEach(() => {
  destroyMounted();
  vi.unstubAllGlobals();
});

describe("the idle placeholder", () => {
  for (const phone of [false, true]) {
    it(`reads "Type a message" on a ${phone ? "phone" : "desktop"}`, async () => {
      vi.stubGlobal("matchMedia", () => ({ matches: phone, addEventListener: () => {}, removeEventListener: () => {} }));
      const { textarea } = await mountComposer();
      expect(textarea.placeholder).toBe("Type a message");
    });
  }
});
