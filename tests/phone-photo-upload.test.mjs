// @vitest-environment jsdom
// asserts: src/shared/chat/composer-attachments.ts
// asserts: src/shared/chat/attachment-hydrator.ts
// asserts: src/shared/chat/attachment-local-copy.ts
//
// The phone's photo took a minute and more (2026-12-01): the whole 2.9-3.8 MB
// original went up as one base64 request, and the sent message then read its
// own photo back (a second 4.9 MB transfer). Now an oversized image is
// re-encoded before it leaves the phone, and the thumbnail is drawn from the
// bytes the phone already holds. The desktop keeps both original bytes and the
// daemon read, since its link is loopback.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { invokeMock, mode } = vi.hoisted(() => ({ invokeMock: vi.fn(), mode: { remote: true } }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));
vi.mock("../src/shared/transport.ts", async (importOriginal) => ({ ...(await importOriginal()), isRemote: () => mode.remote }));

const { ComposerAttachments, PHONE_PHOTO_TARGET_BYTES, blobToBase64 } = await import("../src/shared/chat/composer-attachments.ts");
const { hydrateAttachments } = await import("../src/shared/chat/attachment-hydrator.ts");
const { rememberAttachmentCopy, localAttachmentCopy, resetAttachmentCopiesForTests } = await import("../src/shared/chat/attachment-local-copy.ts");

const UPLOADED = "/data/chat-attachments/sess-1/abc.jpg";
const SMALL_BYTES = 400_000;

/** jsdom has no image decoding: a 4000x3000 bitmap and a canvas whose JPEG is SMALL_BYTES. */
function stubImagePlatform() {
  globalThis.createImageBitmap = vi.fn().mockResolvedValue({ width: 4000, height: 3000, close: vi.fn() });
  HTMLCanvasElement.prototype.getContext = () => ({ drawImage: vi.fn() });
  HTMLCanvasElement.prototype.toBlob = function (cb, type) {
    cb(new Blob([new Uint8Array(SMALL_BYTES)], { type }));
  };
}

const photo = (bytes, name = "IMG_0001.heic", type = "image/heic") => new File([new Uint8Array(bytes)], name, { type });
const uploads = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "paste_attachment");

function controller() {
  const c = new ComposerAttachments({ getSessionId: () => "sess-1", onChange: () => {} });
  return c;
}

beforeEach(() => {
  localStorage.clear();
  resetAttachmentCopiesForTests();
  mode.remote = true;
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd) => (cmd === "paste_attachment" ? UPLOADED : {}));
  stubImagePlatform();
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("phone photo upload", () => {
  it("re-encodes an oversized photo before it leaves the phone", async () => {
    const c = controller();
    await c.attachBlob(photo(3_000_000), "IMG_0001.heic");
    expect(uploads()).toHaveLength(1);
    const { base64Data, mime } = uploads()[0][1];
    expect(mime).toBe("image/jpeg");
    expect(base64Data.length).toBeLessThan(Math.ceil((SMALL_BYTES * 4) / 3) + 8);
    expect(c.attachments[0].filename, "a JPEG must not keep a .heic name").toBe("IMG_0001.jpg");
    expect(c.attachments[0].mime).toBe("image/jpeg");
  });

  it("leaves a photo that is already small alone", async () => {
    const c = controller();
    const small = photo(PHONE_PHOTO_TARGET_BYTES - 1, "a.jpg", "image/jpeg");
    await c.attachBlob(small, "a.jpg");
    const { base64Data, mime } = uploads()[0][1];
    expect(mime).toBe("image/jpeg");
    expect(base64Data).toBe(await blobToBase64(small));
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
  });

  it("never flattens a big PNG or GIF into an opaque JPEG", async () => {
    const c = controller();
    for (const [name, type] of [["shot.png", "image/png"], ["loop.gif", "image/gif"], ["a.webp", "image/webp"]]) {
      const file = photo(3_000_000, name, type);
      await c.attachBlob(file, name);
      expect(uploads().at(-1)[1].mime).toBe(type);
      expect(uploads().at(-1)[1].base64Data).toBe(await blobToBase64(file));
    }
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
  });

  it("keeps the original bytes on the desktop, whose link is loopback", async () => {
    mode.remote = false;
    const c = controller();
    const big = photo(3_000_000, "shot.png", "image/png");
    await c.attachBlob(big, "shot.png");
    const { base64Data, mime } = uploads()[0][1];
    expect(mime).toBe("image/png");
    expect(base64Data).toBe(await blobToBase64(big));
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
  });

  it("never shrinks a file that is not an image", async () => {
    const c = controller();
    await c.attachBlob(new File([new Uint8Array(3_000_000)], "a.pdf", { type: "application/pdf" }), "a.pdf");
    expect(uploads()[0][1].mime).toBe("application/pdf");
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
  });

  it("keeps the uploaded copy for the sent message on the phone only", async () => {
    const phone = controller();
    await phone.attachBlob(photo(3_000_000), "IMG_0001.heic");
    expect(localAttachmentCopy(UPLOADED)?.mime).toBe("image/jpeg");

    resetAttachmentCopiesForTests();
    mode.remote = false;
    await controller().attachBlob(photo(3_000_000, "b.png", "image/png"), "b.png");
    expect(localAttachmentCopy(UPLOADED)).toBeNull();
  });
});

describe("the sent thumbnail", () => {
  function chipFor(path) {
    const el = document.createElement("div");
    el.innerHTML = `<div class="attachment-chip loading" data-attachment-path="${path}" data-filename="p.jpg"></div>`;
    document.body.appendChild(el);
    return el;
  }

  it("is drawn from the phone's own copy without reading the file back", async () => {
    rememberAttachmentCopy(UPLOADED, "image/jpeg", "QUJD");
    const el = chipFor(UPLOADED);
    await hydrateAttachments(el, "sess-1");
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "read_attachment")).toHaveLength(0);
    expect(el.querySelector(".sent-attachment-thumb img").getAttribute("src")).toBe("data:image/jpeg;base64,QUJD");
  });

  it("still reads a file the phone never uploaded (an older message, another device)", async () => {
    invokeMock.mockImplementation(async (cmd) => (cmd === "read_attachment" ? { mime: "image/png", base64: "REVG" } : {}));
    const el = chipFor("/data/chat-attachments/sess-1/other.png");
    await hydrateAttachments(el, "sess-1");
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "read_attachment")).toHaveLength(1);
    expect(el.querySelector(".sent-attachment-thumb img")).toBeTruthy();
  });
});

describe("the kept copies", () => {
  it("stay bounded: the oldest goes first", () => {
    for (let i = 0; i < 10; i++) rememberAttachmentCopy(`/p/${i}`, "image/jpeg", "QUJD");
    expect(localAttachmentCopy("/p/0")).toBeNull();
    expect(localAttachmentCopy("/p/1")).toBeNull();
    expect(localAttachmentCopy("/p/9")).not.toBeNull();
  });

  it("hold images only", () => {
    rememberAttachmentCopy("/p/pdf", "application/pdf", "QUJD");
    expect(localAttachmentCopy("/p/pdf")).toBeNull();
  });
});
