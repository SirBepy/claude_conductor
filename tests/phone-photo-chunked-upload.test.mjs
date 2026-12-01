// @vitest-environment jsdom
// asserts: src/shared/chunked-upload.ts
// asserts: src/shared/chat/composer-attachments.ts
// asserts: src/shared/chat/attachment-chip.ts
// asserts: src/shared/http-transport.ts
//
// Plan B2 of the phone-link audit (2026-12-01): a phone photo went up as one
// all-or-nothing request over a link that dropped every 14-20 s, so it restarted
// from zero each time and took a minute. Now it goes up in chunks the PC
// acknowledges (daemon: src-tauri/src/daemon/attachment_upload.rs): a redial
// resumes from the PC's offset, a chunk sent twice never lands twice, the chip
// shows how far it got, and a link that stays down ends in a chip with Retry
// instead of a silent wait.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { invokeMock, mode } = vi.hoisted(() => ({ invokeMock: vi.fn(), mode: { remote: true } }));
vi.mock("../src/shared/ipc.ts", () => ({ invoke: invokeMock }));
vi.mock("../src/shared/transport.ts", async (importOriginal) => ({ ...(await importOriginal()), isRemote: () => mode.remote }));

const { uploadInChunks, UploadFailed, UploadMirrored, UploadCancelled, MAX_CHUNK_BYTES, MIN_CHUNK_BYTES, START_CHUNK_BYTES, MAX_LINK_RETRIES } =
  await import("../src/shared/chunked-upload.ts");
const { LinkError, HttpTransport } = await import("../src/shared/http-transport.ts");
const { ComposerAttachments } = await import("../src/shared/chat/composer-attachments.ts");

const UPLOADED = "/data/chat-attachments/sess-1/up.png";

/** The PC's rules from attachment_upload.rs: append only at the held length, answer where it stands otherwise. */
function fakePc() {
  const pc = {
    held: new Uint8Array(0),
    done: false,
    calls: 0,
    ids: new Set(),
    handle(req) {
      pc.calls++;
      pc.ids.add(req.uploadId);
      if (pc.done) return { status: "complete", path: UPLOADED };
      if (req.offset !== pc.held.length) return { status: "offset_mismatch", offset: pc.held.length };
      const next = new Uint8Array(pc.held.length + req.bytes.length);
      next.set(pc.held);
      next.set(req.bytes, pc.held.length);
      pc.held = next;
      if (next.length === req.size) {
        pc.done = true;
        return { status: "complete", path: UPLOADED };
      }
      return { status: "partial", offset: next.length };
    },
  };
  return pc;
}

const pattern = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) % 256);
const noSleep = () => Promise.resolve();

describe("uploadInChunks", () => {
  it("sends the file in order and ends with the PC's path", async () => {
    const pc = fakePc();
    const bytes = pattern(300_000);
    const progress = [];
    const path = await uploadInChunks({ uploadId: "u1", mime: "image/jpeg", bytes, sendChunk: async (r) => pc.handle(r), onProgress: (s) => progress.push(s), sleep: noSleep });
    expect(path).toBe(UPLOADED);
    expect(pc.held).toEqual(bytes);
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(300_000);
    expect(progress, "progress only moves forward").toEqual([...progress].sort((a, b) => a - b));
  });

  it("a redial mid-upload resumes from what the PC holds instead of restarting", async () => {
    const pc = fakePc();
    const bytes = pattern(400_000);
    let call = 0;
    const offsets = [];
    const sendChunk = async (r) => {
      call++;
      offsets.push(r.offset);
      // The 4th call loses its request on the way, the 6th loses only its reply.
      if (call === 4) throw new LinkError("upload: could not reach your PC");
      const reply = pc.handle(r);
      if (call === 6) throw new LinkError("upload: your PC did not answer for 45s");
      return reply;
    };
    const path = await uploadInChunks({ uploadId: "u1", mime: "image/jpeg", bytes, sendChunk, sleep: noSleep });
    expect(path).toBe(UPLOADED);
    expect(pc.held, "every byte once, in order").toEqual(bytes);
    expect(offsets.filter((o) => o === 0), "never started over").toHaveLength(1);
    expect(pc.ids.size, "one upload id for the whole file").toBe(1);
  });

  it("a chunk whose reply was lost and is sent again does not duplicate bytes", async () => {
    const pc = fakePc();
    const bytes = pattern(100_000);
    let lost = false;
    const sendChunk = async (r) => {
      const reply = pc.handle(r);
      if (!lost && r.offset > 0) {
        lost = true;
        throw new LinkError("upload: lost reply");
      }
      return reply;
    };
    await uploadInChunks({ uploadId: "u1", mime: "image/jpeg", bytes, sendChunk, sleep: noSleep });
    expect(pc.held.length).toBe(100_000);
    expect(pc.held).toEqual(bytes);
  });

  it("follows the PC's offset when it holds more than the page thinks", async () => {
    const pc = fakePc();
    const bytes = pattern(200_000);
    // An earlier attempt of the same upload (a retry after the page reloaded) left bytes on the PC.
    pc.held = bytes.slice(0, 120_000);
    const sent = [];
    await uploadInChunks({ uploadId: "u1", mime: "image/jpeg", bytes, sendChunk: async (r) => (sent.push(r.offset), pc.handle(r)), sleep: noSleep });
    expect(pc.held).toEqual(bytes);
    expect(sent[0]).toBe(0);
    expect(sent[1], "jumped to the PC's offset after one mismatch").toBe(120_000);
  });

  it("gives up with a link-down failure after bounded retries, waiting longer each time", async () => {
    const waits = [];
    const bytes = pattern(50_000);
    const err = await uploadInChunks({
      uploadId: "u1",
      mime: "image/jpeg",
      bytes,
      sendChunk: async () => {
        throw new LinkError("upload: could not reach your PC");
      },
      sleep: async (ms) => void waits.push(ms),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadFailed);
    expect(err.linkDown).toBe(true);
    expect(waits).toHaveLength(MAX_LINK_RETRIES);
    expect(waits).toEqual([...waits].sort((a, b) => a - b));
    expect(waits.at(-1)).toBeLessThanOrEqual(4000);
  });

  it("does not retry a refusal from the PC", async () => {
    let calls = 0;
    const err = await uploadInChunks({
      uploadId: "u1",
      mime: "image/jpeg",
      bytes: pattern(10),
      sendChunk: async () => {
        calls++;
        throw new Error("attachment or chunk too large");
      },
      sleep: noSleep,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadFailed);
    expect(err.linkDown).toBe(false);
    expect(calls).toBe(1);
  });

  it("stops when the PC keeps refusing the position", async () => {
    let calls = 0;
    const err = await uploadInChunks({
      uploadId: "u1",
      mime: "image/jpeg",
      bytes: pattern(100_000),
      sendChunk: async () => (calls++, { status: "offset_mismatch", offset: 0 }),
      sleep: noSleep,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadFailed);
    expect(calls).toBeLessThan(10);
  });

  it("reports a chat on a paired machine so the caller can upload another way", async () => {
    await expect(
      uploadInChunks({ uploadId: "u1", mime: "image/jpeg", bytes: pattern(10), sendChunk: async () => ({ status: "mirrored" }), sleep: noSleep }),
    ).rejects.toBeInstanceOf(UploadMirrored);
  });

  it("stops sending once the caller no longer wants the upload", async () => {
    const pc = fakePc();
    let want = true;
    let calls = 0;
    const err = await uploadInChunks({
      uploadId: "u1",
      mime: "image/jpeg",
      bytes: pattern(500_000),
      sendChunk: async (r) => {
        calls++;
        want = false;
        return pc.handle(r);
      },
      isCancelled: () => !want,
      sleep: noSleep,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(UploadCancelled);
    expect(calls).toBe(1);
  });

  it("sizes chunks by how long the last call took: grows on a fast link, shrinks on a slow one or after a drop", async () => {
    const sizes = [];
    let t = 0;
    const fast = fakePc();
    await uploadInChunks({
      uploadId: "u1",
      mime: "image/jpeg",
      bytes: pattern(1_000_000),
      sendChunk: async (r) => (sizes.push(r.bytes.length), (t += 100), fast.handle(r)),
      now: () => t,
      sleep: noSleep,
    });
    expect(sizes[0]).toBe(START_CHUNK_BYTES);
    expect(Math.max(...sizes)).toBe(MAX_CHUNK_BYTES);

    const slowSizes = [];
    const slow = fakePc();
    t = 0;
    await uploadInChunks({
      uploadId: "u2",
      mime: "image/jpeg",
      bytes: pattern(200_000),
      sendChunk: async (r) => (slowSizes.push(r.bytes.length), (t += 12_000), slow.handle(r)),
      now: () => t,
      sleep: noSleep,
    });
    expect(slowSizes[1]).toBeLessThan(slowSizes[0]);
    expect(Math.min(...slowSizes.slice(0, -1))).toBeGreaterThanOrEqual(MIN_CHUNK_BYTES);
  });
});

// A model of the audit's link: 20 KB/s (a relay on a hotspot) that drops every 15 s, where the
// page notices a drop 8 s after it happens and the redial costs 0.5 s. Virtual seconds, not a phone.
function simulatedLink({ bytesPerSecond = 20_000, dropEvery = 15, detect = 8, redial = 0.5 } = {}) {
  const link = { t: 0, nextDrop: dropEvery, drops: 0 };
  link.carry = (n) => {
    const need = n / bytesPerSecond + 0.3;
    if (link.t + need <= link.nextDrop) {
      link.t += need;
      return true;
    }
    // The drop lands mid-call: the call fails after the page's detection window.
    link.t = link.nextDrop + detect + redial;
    link.nextDrop = link.t + dropEvery;
    link.drops++;
    return false;
  };
  return link;
}

describe("a typical phone photo on a lossy link (simulated)", () => {
  it("one all-or-nothing request never finishes where the chunked upload does", async () => {
    const photo = 3_000_000;
    // Baseline: the whole file in one request restarts from zero at every drop.
    const whole = simulatedLink();
    let wholeDone = false;
    for (let attempt = 0; attempt < 20 && !wholeDone; attempt++) wholeDone = whole.carry(photo);
    expect(wholeDone, "150 s of upload cannot fit between drops 15 s apart").toBe(false);

    const link = simulatedLink();
    const pc = fakePc();
    const bytes = pattern(photo);
    const path = await uploadInChunks({
      uploadId: "u1",
      mime: "image/jpeg",
      bytes,
      sendChunk: async (r) => {
        const landed = link.carry(r.bytes.length);
        // A chunk dropped mid-flight may or may not have been appended; the PC's answer decides.
        if (!landed) throw new LinkError("upload: could not reach your PC");
        return pc.handle(r);
      },
      now: () => link.t * 1000,
      sleep: async (ms) => void (link.t += ms / 1000),
    });
    expect(path).toBe(UPLOADED);
    expect(pc.held).toEqual(bytes);
    console.log(`[simulated] 3 MB over 20 KB/s dropping every 15 s, page-only recovery: ${Math.round(link.t)} s with ${link.drops} drops (the single request: never)`);
    expect(link.t).toBeLessThan(600);
  });

  // The tunnel's own replay (plan B1) sends a chunk again on the redialed connection, so the page
  // sees a late answer, not a failure: the drop costs the redial only.
  async function secondsFor(size, link) {
    const pc = fakePc();
    await uploadInChunks({
      uploadId: "u1",
      mime: "image/jpeg",
      bytes: pattern(size),
      sendChunk: async (r) => {
        while (!link.carry(r.bytes.length));
        return pc.handle(r);
      },
      now: () => link.t * 1000,
      sleep: async (ms) => void (link.t += ms / 1000),
    });
    return Math.round(link.t);
  }

  it("prints what the tunnel's replay and the re-encode buy (simulated seconds)", async () => {
    const viaReplay = await secondsFor(3_000_000, simulatedLink({ detect: 0 }));
    const reencoded = await secondsFor(400_000, simulatedLink({ detect: 0 }));
    const reencodedPageOnly = await secondsFor(400_000, simulatedLink());
    console.log(`[simulated] 3 MB with tunnel replay: ${viaReplay} s; a 400 KB re-encode: ${reencoded} s with replay, ${reencodedPageOnly} s page-only`);
    expect(reencoded).toBeLessThan(viaReplay);
  });
});

describe("HttpTransport.uploadChunk", () => {
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock;
    localStorage.setItem("rc_token", "tok");
  });
  afterEach(() => {
    localStorage.clear();
  });

  const args = { sessionId: "s 1", uploadId: "u1", mime: "image/jpeg", size: 10, offset: 4, bytes: new Uint8Array([1, 2, 3]) };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  it("PUTs the raw bytes on the chunk route, marked as safe to send twice, with no base64", async () => {
    fetchMock.mockResolvedValue(json(200, { status: "partial", offset: 7 }));
    const reply = await new HttpTransport().call("attachment_upload_chunk", args);
    expect(reply).toEqual({ status: "partial", offset: 7 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/sessions/s%201/attachments/u1?offset=4&size=10&mime=image%2Fjpeg");
    expect(init.method).toBe("PUT");
    expect(init.body).toBe(args.bytes);
    expect(init.headers["X-Link-Replay"]).toBe("1");
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(init.headers["Content-Type"]).toBe("application/octet-stream");
  });

  it("answers mirrored for a chat the PC will not store here", async () => {
    fetchMock.mockResolvedValue(json(409, { error: "mirrored" }));
    expect(await new HttpTransport().call("attachment_upload_chunk", args)).toEqual({ status: "mirrored" });
  });

  it("a refusal is a plain error (not retried), an unreachable PC is a LinkError (retried)", async () => {
    fetchMock.mockResolvedValue(json(413, { error: "attachment or chunk too large" }));
    const refused = await new HttpTransport().call("attachment_upload_chunk", args).catch((e) => e);
    expect(refused).not.toBeInstanceOf(LinkError);
    expect(refused.message).toBe("attachment or chunk too large");

    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await new HttpTransport().call("attachment_upload_chunk", args).catch((e) => e)).toBeInstanceOf(LinkError);
  });

  it("a busy or gateway-failing PC (5xx, 408, 429) is the link failing, so the chunk is retried", async () => {
    for (const status of [500, 502, 503, 408, 429]) {
      fetchMock.mockResolvedValue(json(status, { error: "busy" }));
      expect(await new HttpTransport().call("attachment_upload_chunk", args).catch((e) => e), String(status)).toBeInstanceOf(LinkError);
    }
  });
});

describe("the attachment chip", () => {
  const png = (n = 300_000, name = "a.png") => new File([pattern(n)], name, { type: "image/png" });

  function controller() {
    const el = document.createElement("div");
    el.innerHTML = '<div class="composer-attachments"></div><input class="composer-file-input" type="file" />';
    document.body.appendChild(el);
    const c = new ComposerAttachments({ getSessionId: () => "sess-1", onChange: () => {} });
    c.bind(el);
    return { c, strip: el.querySelector(".composer-attachments") };
  }

  beforeEach(() => {
    localStorage.clear();
    mode.remote = true;
    invokeMock.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("shows a progress bar that follows the bytes the PC holds", async () => {
    const pc = fakePc();
    const gate = { release: null };
    invokeMock.mockImplementation(async (cmd, a) => {
      if (cmd !== "attachment_upload_chunk") return {};
      // Hold the second chunk so the bar can be read mid-upload.
      if (a.offset > 0 && !gate.release) await new Promise((r) => (gate.release = r));
      return pc.handle(a);
    });
    const { c, strip } = controller();
    const upload = c.attachBlob(png(), "a.png");
    await vi.waitFor(() => expect(gate.release).toBeTruthy());
    const bar = strip.querySelector(".attachment-bar");
    expect(bar, "the chip carries a bar while it uploads").toBeTruthy();
    const pct = Number(bar.getAttribute("aria-valuenow"));
    expect(pct).toBeGreaterThan(0);
    expect(pct).toBeLessThan(100);
    expect(bar.firstElementChild.style.width).toBe(`${pct}%`);
    expect(strip.querySelector(".attachment").title).toBe(`Uploading ${pct}%`);
    gate.release();
    await upload;
    expect(strip.querySelector(".attachment-bar"), "gone when the upload is done").toBeNull();
    expect(c.attachments[0].path).toBe(UPLOADED);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "paste_attachment")).toHaveLength(0);
  });

  it("a link that stays down ends in a Retry chip, blocks the send, and Retry resumes without duplicating", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const pc = fakePc();
    let down = false;
    let lastId = null;
    invokeMock.mockImplementation(async (cmd, a) => {
      if (cmd !== "attachment_upload_chunk") return {};
      lastId = a.uploadId;
      // Two chunks land, then the link is gone until Retry.
      if (pc.calls >= 2) down = true;
      if (down && !pc.retryAllowed) throw new LinkError("upload: could not reach your PC");
      return pc.handle(a);
    });
    const { c, strip } = controller();
    const upload = c.attachBlob(png(900_000), "big.png");
    // Reading the blob takes real macrotasks before the first retry wait is armed, so the
    // fake clock moves a second at a time between them.
    let settled = false;
    void upload.finally(() => (settled = true));
    for (let i = 0; i < 300 && !settled; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      await new Promise((r) => setImmediate(r));
    }
    await upload;
    const chip = strip.querySelector(".attachment");
    expect(chip.classList.contains("upload-failed")).toBe(true);
    expect(chip.title).toMatch(/No link to your PC/);
    expect(c.attachments[0].path, "no path, so a send must not ship it").toBeNull();
    expect(c.hasFailedUpload()).toBe(true);
    expect(c.isUploading()).toBe(false);
    const heldBefore = pc.held.length;
    expect(heldBefore).toBeGreaterThan(0);

    const idBefore = lastId;
    pc.retryAllowed = true;
    strip.querySelector(".attachment-retry").click();
    expect(c.isUploading(), "Retry puts the chip back in the uploading state").toBe(true);
    await c.whenUploaded();
    expect(lastId, "the same upload id, so the PC resumes").toBe(idBefore);
    expect(pc.held.length).toBe(900_000);
    expect(c.attachments[0].path).toBe(UPLOADED);
    expect(c.hasFailedUpload()).toBe(false);
    expect(strip.querySelector(".upload-failed")).toBeNull();
  });

  it("falls back to the one-request upload for a chat the PC says is on a paired machine", async () => {
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "attachment_upload_chunk") return { status: "mirrored" };
      if (cmd === "paste_attachment") return UPLOADED;
      return {};
    });
    const { c } = controller();
    await c.attachBlob(png(), "a.png");
    expect(c.attachments[0].path).toBe(UPLOADED);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "paste_attachment")).toHaveLength(1);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "attachment_upload_chunk")).toHaveLength(1);
  });

  it("a thumbnail copy that cannot be kept does not turn a finished whole-file upload into a failed one", async () => {
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "attachment_upload_chunk") return { status: "mirrored" };
      if (cmd === "paste_attachment") return UPLOADED;
      return {};
    });
    // The copy store is a Map keyed by the uploaded path.
    const realSet = Map.prototype.set;
    const spy = vi.spyOn(Map.prototype, "set").mockImplementation(function (key, value) {
      if (key === UPLOADED) throw new Error("copy store full");
      return realSet.call(this, key, value);
    });
    try {
      const { c } = controller();
      await c.attachBlob(png(), "a.png");
      expect(c.attachments[0].path).toBe(UPLOADED);
      expect(c.hasFailedUpload(), "the bytes are on the PC, so no Retry").toBe(false);
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "paste_attachment")).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("a chat aimed at another machine never uses the chunk route", async () => {
    invokeMock.mockImplementation(async (cmd) => (cmd === "paste_attachment" ? UPLOADED : {}));
    const el = document.createElement("div");
    el.innerHTML = '<div class="composer-attachments"></div>';
    document.body.appendChild(el);
    const c = new ComposerAttachments({ getSessionId: () => "pending-1", getMachineId: () => "mach-b", onChange: () => {} });
    c.bind(el);
    await c.attachBlob(png(), "a.png");
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "attachment_upload_chunk")).toHaveLength(0);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "paste_attachment")).toHaveLength(1);
  });

  it("removing a chip mid-upload stops sending its chunks", async () => {
    const pc = fakePc();
    let release;
    invokeMock.mockImplementation(async (cmd, a) => {
      if (cmd !== "attachment_upload_chunk") return {};
      if (a.offset > 0) await new Promise((r) => (release = r));
      return pc.handle(a);
    });
    const { c, strip } = controller();
    const upload = c.attachBlob(png(900_000), "a.png");
    await vi.waitFor(() => expect(release).toBeTruthy());
    strip.querySelector(".attachment .rm").click();
    const before = pc.calls;
    release();
    await upload;
    expect(c.attachments).toHaveLength(0);
    // The chunk already on the wire may still land; none is sent after it.
    expect(pc.calls, "no chunk after the removal").toBeLessThanOrEqual(before + 1);
  });

  it("the desktop keeps its one-request upload", async () => {
    mode.remote = false;
    invokeMock.mockImplementation(async (cmd) => (cmd === "paste_attachment" ? UPLOADED : {}));
    const { c } = controller();
    await c.attachBlob(png(), "a.png");
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "attachment_upload_chunk")).toHaveLength(0);
    expect(c.attachments[0].path).toBe(UPLOADED);
  });
});
