// Dec 21 Windows check: the first request after the app updated the database came mid-reload and PostgREST said
// "Could not find the table 'public.accounts' in the schema cache". The start now waits the reload out.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { schemaWatch } = require("../lib/schema-watch.cjs");

// A fake clock: sleep moves time on and lets the test feed lines at set moments.
function rig(events = []) {
  let t = 0;
  const w = schemaWatch({ now: () => t, sleep: async (ms) => { const to = t + ms; for (const e of events.filter((e) => e.at > t && e.at <= to)) e.run(w); t = to; } });
  return { w, at: () => t };
}
const RELOAD = "21/Dec/2026:11:21:18 -0500: Received a schema cache reload message on the \"pgrst\" channel";
const LOADED = "21/Dec/2026:11:21:18 -0500: Schema cache loaded 32 Relations, 47 Relationships, 16 RPCs\n21/Dec/2026:11:21:18 -0500: Schema cache loaded in 0.4 milliseconds";
const UPDATED = "[bagman] database updated: 0048_tracked.sql";

test("nothing updated and nothing reloading: goes on after the short grace", async () => {
  const { w, at } = rig();
  w.rest(LOADED); // the first load at PostgREST's own start
  assert.equal(await w.wait(), true);
  assert.equal(at(), 250);
});

test("the app updated the database: waits until PostgREST has reloaded, however long it takes (the Dec 21 case)", async () => {
  const { w, at } = rig([
    { at: 900, run: (x) => x.rest(RELOAD) },
    { at: 1400, run: (x) => x.rest(LOADED) },
  ]);
  w.rest(LOADED);
  w.app(UPDATED);
  assert.equal(w.settled(), false, "the load before the update doesn't count");
  assert.equal(await w.wait(), true);
  assert.ok(at() >= 1400, `opened at ${at()} ms, before the reload finished at 1400`);
});

test("the app's line arrives a moment after the server answers: still caught", async () => {
  const { w, at } = rig([
    { at: 100, run: (x) => x.app(UPDATED) },
    { at: 300, run: (x) => x.rest(RELOAD) },
    { at: 800, run: (x) => x.rest(LOADED) },
  ]);
  w.rest(LOADED);
  assert.equal(await w.wait(), true);
  assert.ok(at() >= 800, `opened at ${at()}`);
});

test("a reload pending with no update line (some other change): waited out too", async () => {
  const { w, at } = rig([{ at: 600, run: (x) => x.rest(LOADED) }]);
  w.rest(RELOAD);
  assert.equal(await w.wait(), true);
  assert.ok(at() >= 600);
});

test("two reloads in a row (several migrations): waits for the last", async () => {
  const { w, at } = rig([
    { at: 200, run: (x) => x.rest(LOADED) },
    { at: 300, run: (x) => x.rest(RELOAD) },
    { at: 1000, run: (x) => x.rest(LOADED) },
  ]);
  w.app(UPDATED);
  w.rest(RELOAD);
  assert.equal(await w.wait(), true);
  assert.ok(at() >= 1000, `opened at ${at()}, mid second reload`);
});

test("a reload that never finishes: gives up after the limit instead of hanging the start", async () => {
  const { w, at } = rig();
  w.app(UPDATED);
  w.rest(RELOAD);
  assert.equal(await w.wait(2000), false);
  assert.ok(at() >= 2000 && at() < 2600);
});
