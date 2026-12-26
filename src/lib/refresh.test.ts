// node --no-warnings src/lib/refresh.test.ts
// Sync now with asking (refresh.ts), against fake banks on a fake clock. Every bank and amount here is made up.
import assert from "node:assert/strict";
import {
  ASK_WINDOW_MIN, CREDITS_LINE, KEYS_LINE, WAIT_MS, classify, headline, jobs, planItem, postedOnly, runRefresh, waitForAnswer,
  type Patch, type RefreshItem, type Report, type RunDeps, type Stamp,
} from "./refresh.ts";

const T0 = Date.parse("2026-12-26T15:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const item = (id: string, x: Partial<RefreshItem> = {}): RefreshItem => ({
  id, institution_name: `Sample Bank ${id}`, provider: "plaid", access_token: `access-sandbox-${id}`, status: "ok", last_synced_at: iso(T0 - 36e5),
  refresh_asked_at: null, refresh_blocked: null, refresh_blocked_at: null, refresh_blocked_keys: null, ...x,
});

// A fake bank: answers the ask after `answerMs` (moves last_successful_update, or last_failed_update when `fails`),
// with `rows` new rows waiting for the sync after that. `refuse`: the ask throws that Plaid code. `noStamp`: /item/get
// has no status (seen in Sandbox), so only the peek can tell. `hang`: the ask never returns.
type Bank = { answerMs?: number; rows?: number; fails?: boolean; refuse?: string; noStamp?: boolean; hang?: boolean; had?: number; syncError?: string };
function world(banks: Record<string, Bank>, start = T0) {
  let now = start;
  const asks: string[] = [], syncs: string[] = [], rest: string[][] = [], saves: [string, Patch][] = [], later: string[] = [], phases: string[] = [];
  const askedAt = new Map<string, number>();
  const answered = (id: string) => askedAt.has(id) && now >= askedAt.get(id)! + (banks[id].answerMs ?? 4000);
  const pending = (id: string) => (answered(id) && !banks[id].fails ? banks[id].rows ?? 0 : 0) + (banks[id].had ?? 0);
  const timers: number[] = [];
  const deps: RunDeps = {
    now: () => now,
    sleep: async (ms) => { now += Math.max(0, ms); },
    // A cut-off timer: fires after everything that's already answered (a hung call loses to it, a quick one wins).
    timer: (ms) => (timers.push(ms), new Promise((r) => setImmediate(r))),
    stamp: async (i): Promise<Stamp> => {
      const b = banks[i.id];
      if (b.noStamp) return null;
      const hit = answered(i.id) ? iso(askedAt.get(i.id)! + (b.answerMs ?? 4000)) : null;
      return { ok: !b.fails && hit ? hit : iso(start - 5 * 36e5), failed: b.fails && hit ? hit : null };
    },
    peek: async (i) => pending(i.id) > 0,
    refresh: (i) => {
      asks.push(i.id);
      const b = banks[i.id];
      if (b.hang) return new Promise<void>(() => {});
      if (b.refuse) return Promise.reject({ code: b.refuse });
      askedAt.set(i.id, now);
      return Promise.resolve();
    },
    sync: async (i) => {
      syncs.push(i.id);
      const added = pending(i.id);
      banks[i.id].rows = 0;
      banks[i.id].had = 0;
      return { id: i.id, added, ...(banks[i.id].syncError ? { error: banks[i.id].syncError } : {}) };
    },
    syncRest: async (skip) => {
      const ids = Object.keys(banks).filter((id) => !skip.has(id));
      rest.push(ids);
      return Promise.all(ids.map((id) => deps.sync({ id } as RefreshItem)));
    },
    save: async (id, p) => void saves.push([id, p]),
    later: (i) => void later.push(i.id),
    progress: (p) => void phases.push(p),
  };
  return { deps, asks, syncs, rest, saves, later, phases, timers, now: () => now };
}
const on = { now: T0, on: true, keys: "keys-a" };
const run = (items: RefreshItem[], w: ReturnType<typeof world>, o: Partial<typeof on & { waitMs: number }> = {}) => runRefresh(items, { ...on, ...o }, w.deps);
const line = (r: Report, name: string) => r.lines.find((l) => l.includes(name));

// New rows: asked, the bank answers, its rows come in, then the normal sync for the rest (not this bank again).
{
  const w = world({ a: { answerMs: 7000, rows: 3 } });
  const r = await run([item("a")], w);
  assert.deepEqual(w.asks, ["a"]);
  assert.equal(r.added, 3);
  assert.equal(line(r, "Sample Bank a"), "Asked Sample Bank a; 3 new.");
  assert.deepEqual(w.rest, [[]], "the normal sync still runs, without the bank that was just synced");
  assert.deepEqual(w.syncs, ["a"]);
  assert.ok(w.now() - T0 < 15_000, "it stops waiting as soon as the bank answers");
  assert.equal(w.saves[0][1].refresh_asked_at, iso(T0), "the ask is remembered, for the 15 minute window");
  assert.deepEqual(w.phases, ["asking", "syncing"]);
  assert.equal(headline(r), "3 new");
}

// Nothing new: the bank answered (last_successful_update moved) with nothing; USAA gets the pending note.
{
  const w = world({ u: { answerMs: 5000, rows: 0 } });
  const r = await run([item("u", { institution_name: "USAA" })], w);
  assert.equal(r.lines[0], "Asked USAA; nothing new yet. USAA sends charges once they post, not while pending.");
  assert.ok(w.now() - T0 < 20_000, "an answer with nothing in it ends the wait too, after one short extra look");
  const w2 = world({ b: { answerMs: 5000 } });
  assert.equal((await run([item("b")], w2)).lines[0], "Asked Sample Bank b; nothing new yet.", "only banks known to skip pending get the note");
  assert.equal(postedOnly("USAA Federal Savings Bank"), true);
  assert.equal(postedOnly("Sample Credit Union"), false);
  assert.equal(headline({ added: 0 }), "Up to date");
}

// No status on /item/get (Sandbox): the peek at /transactions/sync is the signal.
{
  const w = world({ s: { answerMs: 9000, rows: 2, noStamp: true } });
  const r = await run([item("s")], w);
  assert.equal(r.lines[0], "Asked Sample Bank s; 2 new.");
  assert.ok(w.now() - T0 < 25_000);
}

// The bank never answers in time: the wait has a ceiling, the normal sync still runs, a follow-up is set.
{
  const w = world({ slow: { answerMs: 10 * 60_000, rows: 4 } });
  const r = await run([item("slow")], w);
  assert.ok(w.now() - T0 >= WAIT_MS && w.now() - T0 < WAIT_MS + 1000, `ceiling: waited ${w.now() - T0} ms`);
  assert.deepEqual(w.rest, [["slow"]], "it's synced by the normal sync");
  assert.deepEqual(w.later, ["slow"]);
  assert.equal(r.lines[0], "Asked Sample Bank slow; no answer yet. Bagman looks again in a few minutes.");
}

// An ask that hangs is cut off at the ceiling too.
{
  const w = world({ h: { hang: true, had: 1 } });
  const r = await run([item("h")], w);
  assert.ok(w.timers.every((ms) => ms <= WAIT_MS), "every cut-off is inside the ceiling");
  assert.ok(w.timers.includes(WAIT_MS), "the ask itself gets what's left of the ceiling");
  assert.equal(r.lines[0], "Couldn't ask Sample Bank h just now; got what Plaid already had (1 new).");
  assert.equal(r.added, 1);
}

// The bank failed to answer Plaid (last_failed_update moved).
{
  const w = world({ f: { answerMs: 3000, fails: true } });
  const r = await run([item("f")], w);
  assert.equal(r.lines[0], "Asked Sample Bank f, but it didn't answer Plaid; got what Plaid already had.");
  assert.ok(w.now() - T0 < 10_000);
}

// Refusals: this bank doesn't take asks; the keys don't have the add-on; asked too often; a sign-in needed; other.
{
  assert.equal(classify("PRODUCTS_NOT_SUPPORTED"), "bank");
  for (const c of ["INVALID_PRODUCT", "PRODUCT_NOT_ENABLED", "SANDBOX_PRODUCT_NOT_ENABLED"]) assert.equal(classify(c), "keys", c);
  for (const c of ["TRANSACTIONS_REFRESH_LIMIT", "RATE_LIMIT", "RATE_LIMIT_EXCEEDED", "INSTITUTION_RATE_LIMIT"]) assert.equal(classify(c), "rate", c);
  assert.equal(classify("ITEM_LOGIN_REQUIRED"), "signin");
  assert.equal(classify("CREDITS_EXHAUSTED"), "credits");
  assert.equal(classify("INSTITUTION_DOWN"), "error");

  const w = world({ cap: { refuse: "PRODUCTS_NOT_SUPPORTED", had: 2 }, rl: { refuse: "TRANSACTIONS_REFRESH_LIMIT" }, li: { refuse: "ITEM_LOGIN_REQUIRED", syncError: "ITEM_LOGIN_REQUIRED" }, down: { refuse: "INSTITUTION_DOWN" } });
  const r = await run([item("cap"), item("rl"), item("li"), item("down")], w);
  assert.equal(line(r, "Bank cap"), "Sample Bank cap doesn't allow asking on demand; got what Plaid already had (2 new).");
  assert.equal(line(r, "Bank rl"), `Asked Sample Bank rl too often; try again in ${ASK_WINDOW_MIN} minutes; got what Plaid already had.`);
  assert.equal(line(r, "Bank li"), "Sample Bank li needs you to sign in again.");
  assert.equal(line(r, "Bank down"), "Couldn't ask Sample Bank down just now; got what Plaid already had.");
  assert.deepEqual(w.rest, [["cap", "rl", "li", "down"]], "every refused bank still gets the normal sync");
  assert.ok(w.now() - T0 < 1000, "a refusal doesn't wait");
  const saved = Object.fromEntries(w.saves);
  assert.equal(saved.cap.refresh_blocked, "bank");
  assert.equal(saved.rl.refresh_asked_at, iso(T0), "rate limited: the window starts, so the next press doesn't ask");
  assert.equal(saved.li, undefined);
  assert.equal(saved.down, undefined);
}

// The keys don't include the add-on: said once, remembered (not asked on the next press), asked again a day later
// or with other keys.
{
  const w = world({ a: { refuse: "INVALID_PRODUCT" }, b: { refuse: "INVALID_PRODUCT" } });
  const r = await run([item("a"), item("b")], w);
  assert.deepEqual(r.lines, [KEYS_LINE], "one line for the keys, not one per bank");
  const [, p] = w.saves[0];
  assert.deepEqual(p, { refresh_blocked: "keys", refresh_blocked_at: iso(T0), refresh_blocked_keys: "keys-a" });
  const remembered = item("a", p);
  const w2 = world({ a: { refuse: "INVALID_PRODUCT" } }, T0 + 5 * 60_000);
  const r2 = await run([remembered], w2, { now: T0 + 5 * 60_000 });
  assert.deepEqual(w2.asks, [], "not asked again on the next press");
  assert.deepEqual(r2.lines, [KEYS_LINE]);
  assert.deepEqual(planItem(remembered, { now: T0 + 25 * 36e5, on: true, keys: "keys-a" }), { kind: "ask" }, "a day later it's checked again");
  assert.deepEqual(planItem(remembered, { now: T0 + 60_000, on: true, keys: "keys-b" }), { kind: "ask" }, "other keys are asked");
  const w3 = world({ c: { refuse: "CREDITS_EXHAUSTED" } });
  assert.deepEqual((await run([item("c")], w3)).lines, [CREDITS_LINE]);
  // Asked fine later: the remembered no is cleared.
  const w4 = world({ a: { answerMs: 3000 } }, T0 + 25 * 36e5);
  await run([remembered], w4, { now: T0 + 25 * 36e5 });
  assert.deepEqual(w4.saves[0][1], { refresh_asked_at: iso(T0 + 25 * 36e5), refresh_blocked: null, refresh_blocked_at: null, refresh_blocked_keys: null });
}

// A second press inside 15 minutes just syncs, and says when the bank was asked.
{
  const w = world({ a: { had: 1 }, u: {} });
  const r = await run([item("a", { refresh_asked_at: iso(T0 - 4 * 60_000) }), item("u", { institution_name: "USAA", refresh_asked_at: iso(T0 - 20_000) })], w);
  assert.deepEqual(w.asks, []);
  assert.equal(line(r, "Sample"), "Asked Sample Bank a 4 minutes ago; 1 new.");
  assert.equal(line(r, "USAA"), "Asked USAA just now; nothing new yet. USAA sends charges once they post, not while pending.");
  assert.deepEqual(w.phases, ["syncing"], "nothing to ask: straight to the sync");
  assert.deepEqual(planItem(item("a", { refresh_asked_at: iso(T0 - ASK_WINDOW_MIN * 60_000) }), on), { kind: "ask" }, "the window ends");
  assert.deepEqual(planItem(item("a", { refresh_asked_at: iso(T0 + 60_000) }), on), { kind: "ask" }, "a clock that went back doesn't block asking");
}

// Links needing repair aren't asked and keep their repair words; the made-up bank and non-Plaid feeds aren't asked.
{
  const w = world({ s: {}, b: {}, d: {}, f: { had: 2 } });
  const r = await run([
    item("s", { status: "ITEM_LOGIN_REQUIRED" }),
    item("b", { status: "SOMETHING_ODD", error: "the bank changed its site" }),
    item("d", { access_token: "access-sandbox-demo-x" }),
    item("f", { provider: "akahu", access_token: null }),
  ], w);
  assert.deepEqual(w.asks, []);
  assert.equal(line(r, "Bank s"), "Sample Bank s needs you to sign in again.");
  assert.match(line(r, "Bank b")!, /^Sample Bank b stopped syncing.*the bank changed its site/);
  assert.equal(r.lines.length, 2, "no line for the made-up bank or a feed; the count covers them");
  assert.equal(r.added, 2);
}

// Setting off: nothing is asked, it's the plain sync, and the words are just the count.
{
  const w = world({ a: { had: 2 }, b: {} });
  const r = await run([item("a"), item("b")], w, { on: false });
  assert.deepEqual(w.asks, []);
  assert.deepEqual(r.lines, []);
  assert.equal(headline(r), "2 new");
  assert.deepEqual(w.phases, ["syncing"]);
}

// Several banks at once, mixed: asked together (one shared ceiling, not one each), each gets its own words.
{
  const w = world({
    fast: { answerMs: 3000, rows: 2 }, usaa: { answerMs: 6000 }, slow: { answerMs: 30 * 60_000 }, cards: { refuse: "PRODUCTS_NOT_SUPPORTED" },
    late: { answerMs: 20_000, rows: 1 }, broken: {},
  });
  const r = await run([item("fast"), item("usaa", { institution_name: "USAA" }), item("slow"), item("cards"), item("late"), item("broken", { status: "ITEM_LOGIN_REQUIRED" })], w);
  assert.deepEqual(w.asks.sort(), ["cards", "fast", "late", "slow", "usaa"]);
  assert.ok(w.now() - T0 <= WAIT_MS + 1000, `all banks share one ceiling: ${w.now() - T0} ms`);
  assert.deepEqual(r.lines, [
    "Asked Sample Bank fast; 2 new.",
    "Asked USAA; nothing new yet. USAA sends charges once they post, not while pending.",
    "Asked Sample Bank slow; no answer yet. Bagman looks again in a few minutes.",
    "Sample Bank cards doesn't allow asking on demand; got what Plaid already had.",
    "Asked Sample Bank late; 1 new.",
    "Sample Bank broken needs you to sign in again.",
  ]);
  assert.equal(r.added, 3);
  assert.deepEqual(w.rest, [["slow", "cards", "broken"]], "the normal sync covers exactly the ones not synced yet");
}

// A sync that fails after a good ask says so; a save that fails or a refresh that throws oddly never stops the sync.
{
  const w = world({ a: { answerMs: 2000, rows: 1, syncError: "INTERNAL_SERVER_ERROR" } });
  w.deps.save = async () => { throw new Error("database is having a moment"); };
  const r = await run([item("a")], w);
  assert.equal(r.lines[0], "Sample Bank a didn't sync just now; Accounts says why.");
  const w2 = world({ a: { had: 1 } });
  w2.deps.stamp = async () => { throw new Error("boom"); };
  w2.deps.refresh = async () => { throw new Error("no code"); };
  const r2 = await run([item("a")], w2);
  assert.equal(r2.added, 1, "the normal sync ran");
  assert.equal(r2.lines[0], "Couldn't ask Sample Bank a just now; got what Plaid already had (1 new).");
}

// waitForAnswer alone: backoff grows, and the extra look catches rows that land just after the bank answered.
{
  const w = world({ a: { answerMs: 1000 } });
  await w.deps.refresh(item("a"));
  const looks: number[] = [];
  const sleep = w.deps.sleep;
  w.deps.sleep = async (ms) => { looks.push(ms); await sleep(ms); };
  let peeks = 0;
  w.deps.peek = async () => ++peeks >= 2; // the rows show up on the second look
  const before = { ok: iso(T0 - 5 * 36e5), failed: null };
  assert.equal(await waitForAnswer(item("a"), before, w.deps, T0 + WAIT_MS), "new");
  assert.deepEqual(looks, [2000, 3000]);
  const w2 = world({ a: { answerMs: 10 * 60_000 } });
  await w2.deps.refresh(item("a"));
  const gaps: number[] = [];
  const s2 = w2.deps.sleep;
  w2.deps.sleep = async (ms) => { gaps.push(ms); await s2(ms); };
  assert.equal(await waitForAnswer(item("a"), before, w2.deps, T0 + 30_000), "timeout");
  assert.deepEqual(gaps.slice(0, 5), [2000, 3000, 5000, 8000, 8000]);
  assert.equal(gaps.reduce((a, b) => a + b, 0), 30_000, "never past the deadline");
}

// Two presses at once: the second joins the first, so each bank is asked once; after it's done a new press starts anew.
{
  let clock = T0;
  const j = jobs({ now: () => clock });
  const w = world({ a: { answerMs: 3000, rows: 1 } });
  let runs = 0;
  const go = () => j.start("me", (progress) => { runs++; return runRefresh([item("a")], on, { ...w.deps, progress }); });
  const first = go(), second = go();
  assert.equal(second.joined, true);
  assert.equal(second.job, first.job);
  assert.equal(j.running("me"), first.job);
  const [r1, r2] = await Promise.all([first.job.promise, second.job.promise]);
  assert.equal(r1, r2);
  assert.equal(runs, 1);
  assert.deepEqual(w.asks, ["a"], "asked once");
  assert.equal(first.job.phase, "done");
  assert.equal(j.running("me"), null);
  assert.equal(j.get("me", first.job.id), first.job, "the finished run is there for the button to read");
  assert.equal(j.get("me", "someone-elses"), null);
  assert.equal(j.get("other"), null, "one person's run isn't another's");
  clock += 11 * 60_000;
  assert.equal(j.get("me", first.job.id), null, "and forgotten after a while");
  const third = go();
  assert.equal(third.joined, false);
  await third.job.promise;
  assert.equal(runs, 2);
  // A run that throws still ends, with words.
  const bad = j.start("x", async () => { throw new Error("boom"); });
  await bad.job.promise.catch(() => {});
  assert.equal(bad.job.phase, "done");
  assert.match(bad.job.report!.lines[0], /didn't finish/);
}

console.log("refresh: ok");
