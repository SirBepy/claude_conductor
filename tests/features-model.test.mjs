// @vitest-environment jsdom
// asserts: src/shared/chat/dashboard/features-model.ts, src/views/sessions/chat-dashboard/features-html.ts, src/shared/chat/dashboard/dashboard-model.ts, src/views/sessions/chat-dashboard/done-history-modal.ts

// The merged Plan card's lines: a main chat's subs grouped into one line per feature, each drawn as
// a trail of one icon per chat, with the name taking the room the trail leaves and no ids on the line.
// Doing holds the features with a chat left to follow, Done the finished ones by day.

import { describe, it, expect } from "vitest";

const { buildFeatures, buildDoneFeatures, leadingPhrase, activeChatOf, foldTrail, trailSlots, shortAge, dayOf, waitsOf } = await import("../src/shared/chat/dashboard/features-model.ts");
const { listHtml, lineHtml, switchHtml, DONE_SHOWN } = await import("../src/views/sessions/chat-dashboard/features-html.ts");
const { deriveDashboard, deriveFeatures } = await import("../src/shared/chat/dashboard/dashboard-model.ts");
const { renderPlan, initialPlanUi } = await import("../src/views/sessions/chat-dashboard/plan-card.ts");
const { historyDays } = await import("../src/views/sessions/chat-dashboard/done-history-modal.ts");

const at = (min) => new Date(Date.UTC(2026, 10, 23, 10, min)).toISOString();
const DAY = 86_400_000;

const item = (id, name, kind, startMin, extra = {}) => ({
  id, name, kind, closing: false, model: "claude-sonnet-5-5", effort: "high", progress: kind === "working" ? "step 2 of 4" : kind,
  startedAt: startMin === null ? null : at(startMin), finishedAt: kind === "finished" ? Date.parse(at(59)) : null, ring: null, hover: null, ...extra,
});

const src = (it, extra = {}) => ({ item: it, todoId: null, title: it.name, ...extra });
const record = (id, name, finishedAt, extra = {}) => ({ sub_id: id, name, finished_at: finishedAt, verdict: "Done", ...extra });

describe("grouping subs into features", () => {
  it("puts the chats of one todo on one line, done then asking, working and queued, the first chat to start naming it", () => {
    const state = buildFeatures([
      src(item("b", "pc-1804 review", "working", 20), { todoId: "pc-1804", title: "Review" }),
      src(item("a", "pc-1804 build", "finished", 5), { todoId: "pc-1804", title: "Build run lanes" }),
      src(item("d", "pc-1804 docs", "queued", null), { todoId: "pc-1804", title: "Docs" }),
      src(item("c", "pc-1804 fix", "asking", 40), { todoId: "pc-1804", title: "Fix" }),
    ]);
    expect(state.rows).toHaveLength(1);
    const row = state.rows[0];
    expect(row.key).toBe("todo:pc-1804");
    expect(row.title).toBe("Build run lanes");
    expect(row.chats.map((c) => c.id)).toEqual(["a", "c", "b", "d"]);
    expect(row.chats.map((c) => c.state)).toEqual(["done", "asking", "working", "queued"]);
  });

  it("keeps a feature whose every chat finished out of Doing", () => {
    expect(buildFeatures([src(item("a", "x", "finished", 1))])).toBeNull();
    // A finished chat beside a working one of the same job stays in that job's trail, at its start.
    const mixed = buildFeatures([src(item("a", "x", "finished", 1), { todoId: "pc-3" }), src(item("b", "y", "working", 2), { todoId: "pc-3" })]);
    expect(mixed.rows).toHaveLength(1);
    expect(mixed.rows[0].chats.map((c) => c.state)).toEqual(["done", "working"]);
    // A finished chat alone on its line leaves the Doing lines.
    expect(buildFeatures([src(item("a", "x", "finished", 1)), src(item("b", "y", "working", 2))]).rows.map((r) => r.title)).toEqual(["y"]);
  });

  it("lists the running features by when they started, then the Queued ones", () => {
    const state = buildFeatures([
      src(item("w2", "later job", "working", 30)),
      src(item("q1", "waiting job", "queued", null)),
      src(item("w1", "earlier job", "working", 10)),
    ]);
    expect(state.rows.map((r) => r.chats[0].id)).toEqual(["w1", "w2", "q1"]);
    expect(state.rows.map((r) => r.inQueue)).toEqual([false, false, true]);
    expect(state.rows[2].startedAt).toBeNull();
  });

  it("reads a ticket id from a sub's name and groups on it", () => {
    const state = buildFeatures([
      src(item("a", "sc-56709 invite modal", "working", 1)),
      src(item("b", "review sc-56709", "working", 2)),
    ], (t) => (t.id === "sc-56709" ? "https://app.shortcut.com/acme/story/56709" : null));
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].ticket).toEqual({ id: "sc-56709", tracker: "shortcut", url: "https://app.shortcut.com/acme/story/56709" });
  });

  it("names a ticket feature without its id: the id is an icon under the name", () => {
    const state = buildFeatures([src(item("a", "sc-56709 invite modal", "working", 1), { title: "Sc 56709 Invite modal" })]);
    expect(state.rows[0].title).toBe("Invite modal");
    // A name that is only the id stays whole.
    expect(buildFeatures([src(item("b", "sc-56710", "working", 1), { title: "Sc 56710" })]).rows[0].title).toBe("Sc 56710");
  });

  it("shows the chat that needs Joe, else a working one, else a queued one", () => {
    const state = buildFeatures([
      src(item("a", "job one", "queued", null), { todoId: "pc-1", title: "Job" }),
      src(item("b", "job two", "working", 3), { todoId: "pc-1", title: "Job" }),
      src(item("c", "job three", "asking", 4), { todoId: "pc-1", title: "Job" }),
    ]);
    expect(activeChatOf(state.rows[0]).id).toBe("c");
    state.rows[0].chats = state.rows[0].chats.filter((c) => c.id !== "c");
    expect(activeChatOf(state.rows[0]).id).toBe("b");
  });

  it("takes the kind the daemon stored, else the one the name suggests", () => {
    const state = buildFeatures([
      src(item("a", "review the header", "working", 1), { storedKind: "gate", todoId: "pc-9", title: "T" }),
      src(item("b", "review the footer", "working", 2), { todoId: "pc-9", title: "T" }),
    ]);
    expect(state.rows[0].chats.map((c) => c.kind)).toEqual(["gate", "review"]);
  });
});

describe("the Queued lines", () => {
  const waiting = (id, name, on, words, startMin = 1) => src(item(id, name, "waiting", startMin, { waitsOn: on ? [on] : undefined, hover: { waitsFor: words, queue: null } }));
  const queued = (id, name, on, waitingFor) => src(item(id, name, "queued", null, { waitsOn: on, hover: { queue: { waitingFor, place: null, behind: null } } }));
  const keys = (rows) => rows.map((r) => r.chats[0].id);

  it("takes a line only while nothing in it works or asks and Joe did not pause it", () => {
    const line = (...chats) => buildFeatures(chats.map(([id, kind, extra]) => src(item(id, id, kind, 1, extra), { todoId: "pc-9", title: "Job" }))).rows[0];
    expect(line(["a", "waiting"], ["b", "finished"]).inQueue).toBe(true);
    expect(line(["a", "queued"], ["b", "stopped"]).inQueue).toBe(true);
    expect(line(["a", "queued"], ["b", "working"]).inQueue).toBe(false);
    expect(line(["a", "waiting"], ["b", "asking"]).inQueue).toBe(false);
    expect(line(["a", "waiting", { pausedByYou: true }]).inQueue).toBe(false);
    expect(line(["a", "paused"]).inQueue).toBe(false);
    expect(line(["a", "stopped"]).inQueue).toBe(false);
  });

  it("links each to the lines it waits for, and a pointed-at line to what it waits for or what is behind it", () => {
    const state = buildFeatures([
      src(item("lost", "message lost", "working", 1)),
      waiting("gate", "release gate", "lost", "message lost", 2),
      queued("phone", "phone pages", ["gate"], "waiting for release gate"),
    ]);
    // A line that has started and now waits stands above one that never started.
    expect(keys(state.rows)).toEqual(["lost", "gate", "phone"]);
    const of = (id) => state.rows.find((r) => r.chats[0].id === id);
    expect(of("gate").after).toEqual([of("lost").key]);
    expect(of("phone").after).toEqual([of("gate").key]);
    // A line that waits shows only what it waits for, though phone is queued up behind the gate.
    expect(keys(waitsOf(state.rows, of("gate").key).lit)).toEqual(["lost"]);
    expect(waitsOf(state.rows, of("gate").key).tip).toBeNull();
    // A line that waits for nothing shows who is behind it.
    expect(keys(waitsOf(state.rows, of("lost").key).lit)).toEqual(["gate"]);
    expect(waitsOf(state.rows, "nowhere")).toEqual({ lit: [], tip: null });
  });

  it("names in a tip a wait no line holds: outside the app, or a sub of another chat", () => {
    const state = buildFeatures([
      waiting("mac", "mac build", null, "the CI run on master"),
      queued("w", "writer", ["elsewhere"], "waiting for another chat's sub"),
    ]);
    const tipOf = (id) => waitsOf(state.rows, state.rows.find((r) => r.chats[0].id === id).key);
    expect(tipOf("mac")).toEqual({ lit: [], tip: "Waits for the CI run on master" });
    expect(tipOf("w")).toEqual({ lit: [], tip: "Waits for another chat's sub" });
  });

  it("lights no line for a sub that already finished, among several a start waits for", () => {
    const state = buildFeatures([
      src(item("build", "build", "finished", 1), { todoId: "pc-1", title: "Header" }),
      src(item("fix", "fix", "working", 2), { todoId: "pc-1", title: "Header" }),
      src(item("lost", "message lost", "working", 3)),
      queued("gate", "release gate", ["build", "lost"], "waiting for build, message lost"),
    ]);
    const gate = state.rows.find((r) => r.chats[0].id === "gate");
    expect(gate.after).toEqual([state.rows.find((r) => r.chats[0].id === "lost").key]);
    expect(waitsOf(state.rows, gate.key).tip).toBeNull();
  });

  it("draws them under a counted Queued row, without a time", () => {
    const state = buildFeatures([src(item("w", "running", "working", 1)), waiting("g", "gate", "w", "running")]);
    const el = document.createElement("div");
    el.innerHTML = listHtml("doing", state, { open: null, selOf: activeChatOf });
    expect([...el.children].map((c) => c.className)).toEqual(["pf-feat", "pf-queue"]);
    expect(el.querySelector(".pf-qhd").textContent).toBe("Queued1");
    expect(el.querySelector(".pf-queue .pf-title").textContent).toBe("gate");
    expect(el.querySelector(".pf-queue .pf-when")).toBeNull();
    expect(el.querySelectorAll(".pf-when")).toHaveLength(1);
  });
});

describe("a line Joe paused", () => {
  const line = (...chats) => buildFeatures(chats.map(([id, kind, extra]) => src(item(id, id, kind, 1, extra), { todoId: "pc-9", title: "Job" }))).rows[0];
  const mine = { pausedByYou: true };
  const draw = (row) => listHtml("doing", { rows: [row] }, { open: null, selOf: activeChatOf });

  it("shows a pause mark where its time is once nothing in it works, a paused queued chat included", () => {
    expect(line(["a", "paused", mine], ["b", "finished"]).paused).toBe(true);
    const html = draw(line(["a", "queued", mine]));
    expect(html).toContain('data-tip="Paused" aria-label="Paused"><i class="ph ph-pause pf-nodate">');
    expect(html).not.toContain("pf-ago");
  });

  it("keeps the time while a chat of it works, and when the pause is not Joe's", () => {
    expect(line(["a", "paused", mine], ["b", "working"]).paused).toBe(false);
    const app = line(["a", "paused"]);
    expect(app.paused).toBe(false);
    expect(draw(app)).toContain("pf-ago");
  });
});

describe("grouping by a named feature and by a shared name prefix", () => {
  // Joe saw "bridge sub 1..6" as six lines because the key was the exact title.
  it("puts subs that name the same feature on one line titled with it, whatever the subs are called", () => {
    const state = buildFeatures([
      src(item("a", "repro build", "working", 1), { storedFeature: "Bridge repro" }),
      src(item("b", "second pass", "working", 2), { storedFeature: "bridge  repro" }),
      src(item("c", "unrelated name", "queued", null), { storedFeature: " Bridge repro " }),
    ]);
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].key).toBe("feature:bridge repro");
    expect(state.rows[0].title).toBe("Bridge repro");
    expect(state.rows[0].chats.map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  it("keeps different features apart, and a feature ahead of an identical title", () => {
    const state = buildFeatures([
      src(item("a", "build", "working", 1), { storedFeature: "Header" }),
      src(item("b", "build", "working", 2), { storedFeature: "Footer" }),
      src(item("c", "build", "working", 3)),
    ]);
    expect(state.rows.map((r) => r.key)).toEqual(["feature:header", "feature:footer", "task:build"]);
  });

  it("titles the line with the feature, not the first sub's title", () => {
    const state = buildFeatures([
      src(item("a", "plan the thing", "working", 1), { storedFeature: "Rate limits", title: "Plan the thing" }),
      src(item("b", "build the thing", "working", 2), { storedFeature: "Rate limits", title: "Build the thing" }),
    ]);
    expect(state.rows[0].title).toBe("Rate limits");
  });

  it("without a feature, subs sharing a leading phrase before sub/step/part/round N or N of M are one line", () => {
    const names = ["bridge-sub-1-repro", "Bridge sub 2", "bridge: step 3 detector", "bridge part 4", "bridge round 5", "bridge 6 of 6"];
    const state = buildFeatures(names.map((n, i) => src(item(`s${i}`, n, "working", i + 1), { title: n })));
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].key).toBe("task:bridge");
    expect(state.rows[0].title).toBe("Bridge");
    expect(state.rows[0].chats).toHaveLength(6);
  });

  it("keeps two phrases apart, leaves a plain name alone, and joins a plain sub named exactly the phrase", () => {
    const state = buildFeatures([
      src(item("a", "bridge sub 1", "working", 1)),
      src(item("b", "header sub 1", "working", 2)),
      src(item("c", "fix the footer", "working", 3)),
      src(item("d", "Bridge", "working", 4)),
    ]);
    expect(state.rows.map((r) => [r.key, r.chats.map((c) => c.id)])).toEqual([["task:bridge", ["a", "d"]], ["task:header", ["b"]], ["task:fix the footer", ["c"]]]);
  });

  it("reads no phrase from a name that starts with its marker", () => {
    expect(leadingPhrase("step 3 of 5 bridge")).toBeNull();
    expect(leadingPhrase("sub 2 bridge")).toBeNull();
    expect(leadingPhrase("bridge")).toBeNull();
    expect(leadingPhrase("substep thing")).toBeNull();
    expect(leadingPhrase("bridge-sub-3-blocked-on-joe")).toBe("Bridge");
  });

  it("reads no phrase from a lone job-type word or a date, so unrelated jobs do not meet", () => {
    expect(leadingPhrase("review round 2")).toBeNull();
    expect(leadingPhrase("fix sub 3")).toBeNull();
    expect(leadingPhrase("update 11/26 notes")).toBeNull();
    expect(leadingPhrase("Fix 1 of 3 bugs")).toBeNull();
    const state = buildFeatures([src(item("a", "review round 2", "working", 1)), src(item("b", "review round 3", "working", 2))]);
    expect(state.rows).toHaveLength(2);
  });

  it("joins a sub with no feature to the feature line of a sibling whose name leads with the same phrase", () => {
    const state = buildFeatures([
      src(item("a", "bridge-sub-1", "working", 1), { storedFeature: "Bridge repro" }),
      src(item("b", "bridge-sub-2", "working", 2)),
    ]);
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].key).toBe("feature:bridge repro");
    expect(state.rows[0].title).toBe("Bridge repro");
  });

  it("brings the siblings that share a todo or ticket id onto the feature's line", () => {
    const withTodo = buildFeatures([
      src(item("a", "pc-1804 build", "working", 1), { todoId: "pc-1804", storedFeature: "Run lanes" }),
      src(item("b", "review", "working", 2), { todoId: "pc-1804" }),
    ]);
    expect(withTodo.rows.map((r) => [r.key, r.title, r.chats.length])).toEqual([["feature:run lanes", "Run lanes", 2]]);
    // The id shows in only one sub (its finish verdict): its siblings with the feature stay on its line.
    const shared = buildFeatures([
      src(item("c", "lanes one", "working", 1), { storedFeature: "Lanes" }),
      src(item("d", "lanes two", "working", 2), { storedFeature: "Lanes", todoId: "pc-9" }),
    ]);
    expect(shared.rows.map((r) => [r.key, r.todoId, r.chats.length])).toEqual([["feature:lanes", "pc-9", 2]]);
  });

  it("never merges two features through an id, one a verdict only mentions included", () => {
    const rows = buildFeatures([
      src(item("a", "D2-01 sc-100 login", "working", 1), { storedFeature: "ZNG day 2" }),
      src(item("b", "score window", "working", 2), { storedFeature: "Android score", verdict: "Done, sc-100 tracks the rest" }),
      src(item("c", "sc-100 review", "working", 3)),
    ]).rows;
    expect(rows.map((r) => [r.title, r.chats.map((c) => c.id)])).toEqual([["ZNG day 2", ["a", "c"]], ["Android score", ["b"]]]);
    // A name claims the id even when the verdict that mentions it is older.
    const later = buildFeatures([
      src(item("b", "score window", "working", 1), { storedFeature: "Android score", verdict: "Done, sc-100 tracks the rest" }),
      src(item("a", "D2-01 sc-100 login", "working", 2), { storedFeature: "ZNG day 2" }),
      src(item("c", "sc-100 review", "working", 3)),
    ]).rows;
    expect(later.map((r) => [r.title, r.chats.map((c) => c.id)])).toEqual([["Android score", ["b"]], ["ZNG day 2", ["a", "c"]]]);
  });

  it("keeps a sub with no feature on the older job's line once that job's sub is only history", () => {
    const older = src(item("old", "sc-700 one", "finished", null, { finishedAt: Date.parse(at(0)) }), { gone: true, storedFeature: "First" });
    const live = [src(item("new", "sc-700 two", "working", 5), { storedFeature: "Second" }), src(item("plain", "sc-700 check", "working", 6))];
    const rows = buildFeatures(live, undefined, [older]).rows;
    // Rows sort by live start time, so "First" (earliest live start 6) lists after "Second" (5).
    expect(rows.map((r) => [r.title, r.chats.map((c) => c.id)])).toEqual([["Second", ["new"]], ["First", ["old", "plain"]]]);
  });

  // pc-1881: ten Done rows all titled "ZNG day 2 Dec", split by the ticket id each sub carried.
  it("puts one feature on one line whatever ticket and todo ids its subs carry (Joe 2026-12-05)", () => {
    const zng = (id, name, kind, min, extra = {}) => src(item(id, name, kind, min), { storedFeature: "ZNG day 2 Dec", ...extra });
    const subs = [
      zng("a", "D2-01 sc-100 login", "finished", 1),
      zng("b", "D2-02 sc-200 footer", "finished", 2),
      zng("c", "D2-03 header", "finished", 3, { todoId: "pc-7" }),
      zng("d", "D2-04 notes", "finished", 4),
    ];
    const done = buildDoneFeatures(subs);
    expect(done.map((r) => [r.title, r.chats.length])).toEqual([["ZNG day 2 Dec", 4]]);
    const going = [...subs, zng("e", "D2-05 sc-300 search", "working", 5)];
    expect(buildFeatures(going).rows.map((r) => [r.title, r.chats.length])).toEqual([["ZNG day 2 Dec", 5]]);
    expect(buildDoneFeatures(going)).toEqual([]);
  });

  it("holds a feature the history knows part of on one line: Doing while a chat is left, else one Done line", () => {
    const now = Date.parse(at(59));
    const gone = (id, when, extra = {}) => src(item(id, id, "finished", null, { finishedAt: when }), { gone: true, storedFeature: "Header", ...extra });
    const history = [gone("today", now), gone("older", now - 3 * DAY, { todoId: "pc-8" })];
    const done = buildDoneFeatures([], undefined, history);
    expect(done.map((r) => [r.title, r.day, r.chats.map((c) => c.id)])).toEqual([["Header", dayOf(now), ["older", "today"]]]);
    const live = [src(item("w", "header fix", "working", 5), { storedFeature: "header" }), src(item("p", "pc-8 review", "working", 6), { todoId: "pc-8" })];
    const going = buildFeatures(live, undefined, history);
    expect(going.rows.map((r) => r.chats.map((c) => c.id))).toEqual([["older", "today", "w", "p"]]);
    expect(buildDoneFeatures(live, undefined, history)).toEqual([]);
    // The card's own derive hands the history to the Doing lines too.
    const f = deriveFeatures({
      messages: [], plans: [], busy: false, now, sessionId: "main", mainChat: true,
      subs: [item("w", "header fix", "working", 5)], subFeatures: new Map([["w", "Header"]]),
      doneHistory: [record("z", "header polish", now - 5 * DAY, { feature: "Header" })],
    });
    expect(f.rows.map((r) => r.chats.map((c) => c.id))).toEqual([["z", "w"]]);
    expect(f.done).toEqual([]);
    // History alone makes no Doing line.
    expect(buildFeatures([], undefined, history)).toBeNull();
  });
});

describe("the Done lines by day", () => {
  it("keep the line's key and title, under the day it finished on", () => {
    const done = buildDoneFeatures([
      src(item("a", "bridge sub 1", "finished", 1)),
      src(item("b", "bridge sub 2", "finished", 2)),
    ]);
    expect(done).toHaveLength(1);
    expect([done[0].key, done[0].title]).toEqual([`done:${dayOf(Date.parse(at(59)))}:task:bridge`, "Bridge"]);
  });

  it("list a feature once per day it finished chats on, newest day first and an undated one last", () => {
    const now = Date.parse(at(59));
    const gone = (id, when) => src(item(id, "bridge sub 1", "finished", null, { finishedAt: when }), { gone: true });
    const done = buildDoneFeatures([], undefined, [gone("old", now - 3 * DAY), gone("never", null), gone("new", now)]);
    expect(done.map((r) => r.chats.map((c) => c.id))).toEqual([["new"], ["old"], ["never"]]);
    expect(done.map((r) => r.day)).toEqual([dayOf(now), dayOf(now - 3 * DAY), 0]);
  });

  // The instance list drops a finished sub after 12 hours; the daemon's history still has it.
  it("keep a sub older than the 12 hour auto-close, which only the done history knows", () => {
    const now = Date.parse(at(59));
    const f = deriveFeatures({
      messages: [], plans: [], busy: false, now, sessionId: "main", mainChat: true, subs: [],
      doneHistory: [record("z", "pc-7 header polish", now - 5 * DAY, { feature: "Header", kind: "build" })],
    });
    expect(f.rows).toEqual([]);
    expect(f.done).toHaveLength(1);
    expect(f.done[0].day).toBe(dayOf(now - 5 * DAY));
    expect(f.done[0].chats[0]).toMatchObject({ id: "z", gone: true, state: "done", kind: "build", verdict: "Done" });
  });

  it("take a sub the instance list still holds once, as the live one", () => {
    const now = Date.parse(at(59));
    const f = deriveFeatures({
      messages: [], plans: [], busy: false, now, sessionId: "main", mainChat: true,
      subs: [item("a", "pc-5 build", "finished", 1, { finishedAt: null })],
      doneHistory: [record("a", "pc-5 build", now - DAY)],
    });
    expect(f.done).toHaveLength(1);
    expect(f.done[0].chats).toHaveLength(1);
    // With no finish card loaded, the history dates it.
    expect(f.done[0].day).toBe(dayOf(now - DAY));
    expect(f.done[0].chats[0].gone).toBe(false);
  });

  it("are grouped under day headings in the full history, filtered by every word of a search", () => {
    const now = Date.parse(at(59));
    const gone = (id, name, when) => src(item(id, name, "finished", null, { finishedAt: when }), { gone: true, verdict: `${name} built` });
    const rows = buildDoneFeatures([], undefined, [gone("a", "header polish", now), gone("b", "footer links", now - DAY), gone("c", "header colours", now - DAY), gone("d", "old thing", null)]);
    expect(historyDays(rows, "", now).map((d) => [d.label, d.rows.length])).toEqual([["Today", 1], ["Yesterday", 2], ["No date", 1]]);
    expect(historyDays(rows, "HEADER built", now).flatMap((d) => d.rows.map((r) => r.chats[0].id))).toEqual(["a", "c"]);
    expect(historyDays(rows, "nothing here", now)).toEqual([]);
  });
});

describe("a line's age", () => {
  it("is short: now, minutes, hours, days, months, years", () => {
    const now = 1_000 * DAY;
    const ago = (ms) => shortAge(now - ms, now);
    expect([ago(20_000), ago(12 * 60_000), ago(5 * 3_600_000), ago(DAY + 3_600_000), ago(75 * DAY), ago(400 * DAY)]).toEqual(["now", "12m", "5h", "1d", "2mo", "1y"]);
  });
});

describe("the lines as markup", () => {
  const ctx = (over = {}) => ({ open: null, selOf: activeChatOf, ...over });
  const draw = (row, over) => listHtml("doing", { rows: [row] }, ctx(over));

  const feature = (n) => buildFeatures(Array.from({ length: n }, (_, i) => src(item(`c${i}`, `pc-77 chat ${i}`, i === n - 1 ? "working" : "finished", i + 1), { todoId: "pc-77", title: "Header work" }))).rows[0];

  it("draws one icon per chat, coloured by its state, each carrying the chat menu", () => {
    const html = draw(feature(3));
    expect(html.match(/class="pf-ti[ "]/g)).toHaveLength(3);
    expect(html).toContain('data-st="done"');
    expect(html).toContain('data-st="working"');
    expect(html.match(/data-chat-menu-id="c\d"/g)).toHaveLength(3);
  });

  it("gives a chat only the history knows its name on hover instead of a chat menu", () => {
    const [row] = buildDoneFeatures([], undefined, [src(item("z", "old build", "finished", 1), { gone: true })]);
    const html = listHtml("done", { rows: [], done: [row] }, ctx());
    expect(html).not.toContain("data-chat-menu-id");
    expect(html).toContain('title="old build"');
  });

  // A line of n chats: finished (oldest first), then working, asking and queued as named.
  const mixed = (n) => {
    const total = n.finished + n.working + n.asking + n.queued;
    return buildFeatures([...Array.from({ length: total }, (_, i) => {
      const k = i < n.finished ? "finished" : i < n.finished + n.working ? "working" : i < n.finished + n.working + n.asking ? "asking" : "queued";
      return src(item(`c${i}`, `pc-88 chat ${i}`, k, k === "queued" ? null : i + 1, k === "finished" ? { finishedAt: Date.parse(at(i + 1)) } : {}), { todoId: "pc-88", title: "Many" });
    }), ...(n.finished === total ? [src(item("live", "pc-88 live", "working", 50), { todoId: "pc-88", title: "Many" })] : [])]).rows[0];
  };

  it("keeps a line of up to five chats as one icon each, finished ones included", () => {
    const html = draw(mixed({ finished: 3, working: 1, asking: 1, queued: 0 }), { slots: 5 });
    expect(html.match(/class="pf-ti[ "]/g)).toHaveLength(5);
    expect(html).not.toContain("pf-fold");
  });

  it("orders a line done (oldest first), asking, working, queued", () => {
    const row = mixed({ finished: 2, working: 1, asking: 1, queued: 1 });
    expect(row.chats.map((c) => [c.id, c.state])).toEqual([["c0", "done"], ["c1", "done"], ["c3", "asking"], ["c2", "working"], ["c4", "queued"]]);
    const html = draw(row, { slots: 5 });
    expect([...html.matchAll(/data-act="pf-chat"[^>]*data-chat="(c\d+)"/g)].map((m) => m[1])).toEqual(["c0", "c1", "c3", "c2", "c4"]);
  });

  it("folds the oldest finished chats into a green +N at the start of the trail, keeping the newest", () => {
    const row = mixed({ finished: 9, working: 2, asking: 1, queued: 0 });
    const html = draw(row, { slots: 8 });
    expect(html).toContain(">+5</button>");
    expect(html).toContain("5 more chats: 5 finished");
    expect(html.indexOf("pf-fold")).toBeLessThan(html.indexOf('class="pf-ti"'));
    expect(html).toMatch(/class="pf-fold" data-st="done"/);
    const f = foldTrail(row.chats, 8);
    expect(f.rest.map((c) => c.id)).toEqual(["c0", "c1", "c2", "c3", "c4"]);
    expect(f.shown.map((c) => c.id)).toEqual(["c5", "c6", "c7", "c8", "c11", "c9", "c10"]);
  });

  it("folds every finished chat before the last queued ones, then the working, and the asking last", () => {
    const row = mixed({ finished: 2, working: 3, asking: 1, queued: 4 });
    const ids = (list) => list.map((c) => c.state);
    // 7 slots: the +N takes one, so 4 fold: both finished and the last two queued.
    let f = foldTrail(row.chats, 7);
    expect(ids(f.shown)).toEqual(["asking", "working", "working", "working", "queued", "queued"]);
    expect(f.rest.map((c) => c.id)).toEqual(["c0", "c1", "c8", "c9"]);
    // Room for the question alone: the working fold after every queued one.
    f = foldTrail(row.chats, 3);
    expect(ids(f.shown)).toEqual(["asking", "working"]);
    f = foldTrail(row.chats, 2);
    expect(ids(f.shown)).toEqual(["asking"]);
    const html = draw(row, { slots: 2 });
    expect(html).toContain("9 more chats: 2 finished, 3 working, 4 queued");
    expect(html).toMatch(/class="pf-fold" data-st="working"/);
  });

  it("never draws more than its slots, and never hides a question while anything else can fold", () => {
    for (const slots of [5, 7, 8]) {
      for (const n of [{ finished: 11, working: 4, asking: 1, queued: 4 }, { finished: 0, working: 12, asking: 2, queued: 6 }, { finished: 4, working: 1, asking: 9, queued: 2 }, { finished: 0, working: 0, asking: 0, queued: 8 }, { finished: 6, working: 0, asking: 0, queued: 1 }]) {
        const { chats } = mixed(n);
        const f = foldTrail(chats, slots);
        const label = `${JSON.stringify(n)} at ${slots}`;
        expect(f.shown.length + (f.rest.length ? 1 : 0), label).toBeLessThanOrEqual(slots);
        expect(f.shown.length + f.rest.length, label).toBe(chats.length);
        if (f.rest.some((c) => c.state === "asking")) expect(f.shown.every((c) => c.state === "asking"), label).toBe(true);
      }
    }
  });

  it("takes the +N's colour from its most urgent chat", () => {
    const html = draw(mixed({ finished: 0, working: 1, asking: 0, queued: 8 }), { slots: 5 });
    expect(html).toMatch(/class="pf-fold" data-st="queued" data-act="pf-fold"/);
    expect(html).toContain("5 more chats: 5 queued");
    expect([...html.matchAll(/data-act="pf-chat"[^>]*data-chat="(c\d+)"/g)].map((m) => m[1])).toEqual(["c0", "c1", "c2", "c3"]);
  });

  // Joe: the trail never wraps or moves when a line opens.
  it("draws the same trail opened or shut, marking the shown chat or the +N that holds it", () => {
    const row = mixed({ finished: 9, working: 2, asking: 1, queued: 0 });
    const count = (html) => [html.match(/class="pf-ti[ "]/g).length, html.match(/class="pf-fold[ "]/g).length];
    const shut = draw(row, { slots: 5 });
    const open = draw(row, { slots: 5, open: row.key });
    expect(count(open)).toEqual(count(shut));
    expect(open).toContain('class="pf-ti is-sel" data-st="asking"');
    expect(draw(row, { slots: 5, open: row.key, selOf: (r) => r.chats[0] })).toContain('class="pf-fold is-sel"');
  });

  it("gives a few more icons the wider the card is", () => {
    expect([trailSlots(0), trailSlots(506), trailSlots(386), trailSlots(326)]).toEqual([8, 8, 7, 5]);
  });

  // Joe: no ticket or todo control on a line; its ids are read from the right-click menu (features-menu.test).
  it("draws the name alone on a line that carries a todo and a ticket: no id icons, words or links", () => {
    const row = buildFeatures([src(item("a", "sc-5001 something", "working", 1), { todoId: "pc-77", title: "Something" })], () => "https://app.shortcut.com/acme/story/5001").rows[0];
    const box = document.createElement("div");
    box.innerHTML = draw(row, { open: row.key });
    expect(box.querySelector(".pf-rmain").textContent).toBe("Something");
    expect(box.querySelectorAll(".pf-rmain > *")).toHaveLength(1);
    expect(box.querySelectorAll(".pf-row a, .pf-row svg, .pf-row .ph-check-square-offset")).toHaveLength(0);
  });

  it("leaves the time column to the card's patcher and gives a started line its full date on hover", () => {
    const html = draw(feature(2));
    expect(html).toMatch(/class="pf-when" data-tip="Started \d+ Nov - \d+:\d\d(AM|PM)"/);
    expect(html).toContain('class="pf-ago" data-ms=');
  });

  it("names a line's own verb on hover", () => {
    const row = { ...feature(2), startedAt: Date.parse(at(2)) };
    expect(lineHtml(row, { act: "x", open: false, trail: "", verb: "Asked" })).toMatch(/data-tip="Asked \d+ Nov - \d+:\d\d(AM|PM)"/);
  });

  it("draws the way into the full history only when it holds more than the lines listed", () => {
    const gone = (n) => buildDoneFeatures([], undefined, Array.from({ length: n }, (_, i) => src(item(`g${i}`, `job ${i}`, "finished", null, { finishedAt: Date.parse(at(1)) - i * DAY }), { gone: true })));
    const button = (state) => {
      const box = document.createElement("div");
      box.innerHTML = listHtml("done", state, ctx());
      return box.querySelector(".pf-hist");
    };
    expect(button({ rows: [], done: gone(3) })).toBeNull();
    expect(button({ rows: [], done: gone(DONE_SHOWN) })).toBeNull();
    expect(button({ rows: [], done: gone(3), olderDone: true })).not.toBeNull();
    expect(button({ rows: [], done: [], olderDone: true })).not.toBeNull();
  });

  it("lists the latest Done lines and ends them with the way into the full history", () => {
    const done = buildDoneFeatures([], undefined, Array.from({ length: DONE_SHOWN + 5 }, (_, i) => src(item(`g${i}`, `job ${i}`, "finished", null, { finishedAt: Date.parse(at(1)) - i * DAY }), { gone: true })));
    const box = document.createElement("div");
    box.innerHTML = listHtml("done", { rows: [], done }, ctx());
    expect(box.querySelectorAll(".pf-dl .pf-feat")).toHaveLength(DONE_SHOWN);
    expect(box.querySelector(".pf-dl + .pf-hist[data-act='pf-history']").textContent).toContain("Full history");
    expect(listHtml("done", { rows: [] }, ctx())).toContain("Nothing finished yet.");
    expect(listHtml("doing", { rows: [] }, ctx())).toContain("No chats in progress.");
  });

  it("switches between Doing and Done with no counts, the working dot on Doing", () => {
    const box = document.createElement("div");
    box.innerHTML = switchHtml("done", true);
    expect([...box.querySelectorAll(".pf-tab")].map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([["Doing", "false"], ["Done", "true"]]);
    expect(box.querySelector('[data-tab="doing"] .pf-tdot.is-on')).not.toBeNull();
    expect(box.querySelector('[data-tab="doing"] i').className).toBe("ph ph-circle-half");
    expect(box.querySelector('[data-tab="done"] i').className).toBe("ph-fill ph-check-circle");
  });

  it("marks an empty Doing with a dashed circle and says so", () => {
    const box = document.createElement("div");
    box.innerHTML = switchHtml("done", false, true);
    const doing = box.querySelector('[data-tab="doing"]');
    expect(doing.classList.contains("is-empty")).toBe(true);
    expect(doing.querySelector("i").className).toBe("ph ph-circle-dashed");
    expect(doing.title).toBe("Nothing queued or in progress");
  });

  it("draws a stamp-less missed question with the same time on every draw", () => {
    const d = deriveDashboard({ messages: [], plans: [], busy: false, now: Date.parse(at(30)), sessionId: "main", mainChat: true, subs: [] });
    const s = { ...d.right.find((z) => z.id === "plan").state, questions: [{ id: "qx", title: "Tabs?", at: null }] };
    const a = renderPlan(s, { ui: initialPlanUi(), busy: false, idleAt: null, card: () => "", now: 1_000_000 });
    const b = renderPlan(s, { ui: initialPlanUi(), busy: false, idleAt: null, card: () => "", now: 2_000_000 });
    expect(a).toContain('data-ms="1000000"');
    expect(b).toBe(a);
  });
});

describe("what a main chat's dashboard draws", () => {
  const base = { messages: [], plans: [], busy: false, now: Date.parse(at(30)), sessionId: "main" };
  const subs = [item("s1", "pc-5 build", "working", 1), item("s2", "other thing", "queued", null)];
  const zones = (d) => [...d.left, ...d.right].map((z) => z.id);

  it("draws feature lines in the Plan card and hides Attachments", () => {
    const d = deriveDashboard({ ...base, subs, mainChat: true, images: [{ index: 0, title: "shot", label: "", size: 1 }] });
    const plan = d.right.find((z) => z.id === "plan").state;
    expect(plan.features.rows).toHaveLength(2);
    expect(zones(d)).not.toContain("links");
  });

  it("leaves a chat that is not a main chat with its Attachments card and no lines", () => {
    const d = deriveDashboard({ ...base, subs, images: [{ index: 0, title: "shot", label: "", size: 1 }] });
    const plan = d.right.find((z) => z.id === "plan").state;
    expect(plan.features).toBeNull();
    expect(zones(d)).toContain("links");
  });

  it("keeps the finished subs as the Plan card's Done lines", () => {
    const d = deriveDashboard({ ...base, subs: [item("a", "pc-5 build", "finished", 1)], mainChat: true });
    const plan = d.right.find((z) => z.id === "plan").state;
    expect(plan.features.rows).toEqual([]);
    expect(plan.features.done).toHaveLength(1);
  });
});

describe("a main chat with no chat in progress", () => {
  const base = { messages: [], plans: [], busy: false, now: Date.parse(at(30)), sessionId: "main", mainChat: true };
  const planOf = (d) => d.right.find((z) => z.id === "plan").state;
  const draw = (s) => { const el = document.createElement("div"); el.innerHTML = renderPlan(s, { ui: initialPlanUi(), busy: false, idleAt: null, card: () => "" }); return el; };

  it("still draws the merged Plan card, and never the Attachments card, with no sub at all", () => {
    const d = deriveDashboard({ ...base, subs: [], images: [{ index: 0, title: "shot", label: "", size: 1 }] });
    expect(planOf(d).features).toEqual({ rows: [] });
    expect([...d.left, ...d.right].map((z) => z.id)).not.toContain("links");
    const card = draw(planOf(d));
    expect(card.querySelector(".cdash-plan.is-features > .pf-top + .pf-host")).not.toBeNull();
  });

  it("draws only the switch and the lines: no history, steps, summary, result or resting foot", () => {
    const msgs = [
      { kind: "assistant", role: "assistant", text: "Review started: a read-only sub is listing everything.", ts: 5 },
    ];
    const plans = [
      { steps: [{ label: "Inventory", status: "done" }, { label: "Capture rounds", status: "active" }], at: 0, lastAt: 1, startedAt: 1, id: "p1" },
      { steps: [{ label: "Older step", status: "done" }], at: 0, lastAt: 1, startedAt: 0, id: "p0" },
    ];
    const state = planOf(deriveDashboard({ ...base, messages: msgs, plans, subs: [item("a", "going", "working", 1)] }));
    // The data is still derived: the plan, its history and the status are there for other readers.
    expect(state.job).not.toBeNull();
    expect(state.earlier.length).toBeGreaterThan(0);
    const card = draw(state);
    expect(card.querySelector(".cdash-pnav")).toBeNull();
    expect(card.querySelector(".cdash-steps, .cdash-step")).toBeNull();
    expect(card.querySelector(".cdash-plan-lead, .cdash-plan-body, .cdash-result, .cdash-rsum")).toBeNull();
    expect(card.querySelector(".cdash-status, .cdash-pstatus")).toBeNull();
    expect(card.textContent).not.toContain("Capture rounds");
    expect(card.querySelector(".pf-host")).not.toBeNull();
  });
});
