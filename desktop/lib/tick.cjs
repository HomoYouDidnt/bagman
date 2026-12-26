// Background work while Bagman sits in the tray: sync banks, warn the day before a bill, back up once a day.
const money = (n) => {
  const v = Math.round(Number(n) * 100) / 100;
  const s = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${v < 0 ? "-" : ""}$${s}`;
};

// refresh: ask the banks for anything new first (Plaid's /transactions/refresh), only when a person pressed Sync in the
// tray. The timed background sync never asks: Plaid checks each bank 1 to 4 times a day itself, and asks are billed.
async function callTick({ siteUrl, key, tz, sync = true, refresh = false, timeoutMs = 180000 }) {
  const r = await fetch(`${siteUrl}/api/desktop/tick`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-bagman-desktop-key": key },
    body: JSON.stringify(refresh && sync ? { sync, tz, refresh: true } : { sync, tz }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`tick ${r.status}`);
  return r.json();
}

// Bills due tomorrow that haven't been shown yet. notified maps a reminder key to the day it was shown.
function newReminders(result, notified, today) {
  const fresh = [];
  const seen = { ...notified };
  for (const d of result?.due ?? []) {
    if (d.kind === "income") continue;
    const k = `${result.tomorrow}:${d.key}`;
    if (seen[k]) continue;
    seen[k] = today;
    fresh.push(d);
  }
  return { fresh, notified: seen };
}

// One notification for one bill, or one for several.
function reminderText(items) {
  if (!items.length) return null;
  if (items.length === 1) {
    const d = items[0];
    return { title: `${d.name} is due tomorrow`, body: `${money(d.amount)}${d.note ? `, ${d.note}` : ""}.` };
  }
  const total = items.reduce((s, d) => s + Number(d.amount || 0), 0);
  const names = items.slice(0, 3).map((d) => d.name).join(", ") + (items.length > 3 ? ` and ${items.length - 3} more` : "");
  return { title: `${items.length} bills are due tomorrow`, body: `${money(total)} in all: ${names}.` };
}

// The tray's hover text and its menu line.
function leftLine(left) {
  if (!left || typeof left.left !== "number") return null;
  if (left.left < 0) return `Bills and card payments due are ${money(-left.left)} more than your checking`;
  return `Left this month: ${money(left.left)}${left.daysLeft ? ` (safe to spend ${money(left.perDay)} a day)` : ""}`;
}

// Older servers send no links list; fall back to the count of failed syncs.
const syncNote = (result) => {
  if (Array.isArray(result?.links)) {
    const n = result.links.length;
    if (!n) return null;
    return n === 1 ? result.links[0].text : `${n} bank connections need you`;
  }
  const s = result?.synced;
  if (!s || !(s.errors > 0)) return null;
  return `${s.errors} bank${s.errors === 1 ? " needs" : "s need"} you to sign in again`;
};

// Bank connection problems not yet shown. told maps "id:kind" to the day it was shown; a problem that's fixed drops
// out, so if it comes back it's shown again. A problem is shown once, not every sync.
function newLinkAlerts(result, told, today) {
  const links = Array.isArray(result?.links) ? result.links : [];
  const now = new Set(links.map((l) => `${l.id}:${l.kind}`));
  const kept = Object.fromEntries(Object.entries(told ?? {}).filter(([k]) => now.has(k)));
  const fresh = links.filter((l) => !kept[`${l.id}:${l.kind}`]);
  for (const l of fresh) kept[`${l.id}:${l.kind}`] = today;
  return { fresh, told: kept };
}

function linkAlertText(items) {
  if (!items.length) return null;
  if (items.length === 1) return { title: items[0].kind === "expiring" ? "A bank connection is ending soon" : "A bank needs you", body: items[0].text };
  return { title: `${items.length} bank connections need you`, body: items.slice(0, 3).map((l) => l.name).join(", ") + (items.length > 3 ? ` and ${items.length - 3} more` : "") + ". Open Accounts to fix them." };
}

// Big purchases (your red flag) not shown yet. told: what was shown, as { id, account, store, amount, date, pending, used, day },
// kept 10 days (a charge stays in the server's list for 5).
function newBigAlerts(result, told, today) {
  const hits = Array.isArray(result?.big?.hits) ? result.big.hits : [];
  const keepFrom = new Date(Date.parse(`${today}T00:00:00Z`) - 10 * 864e5).toISOString().slice(0, 10);
  const kept = (Array.isArray(told) ? told : []).filter((t) => t && t.day >= keepFrom);
  const fresh = [];
  const dayAfter = (d) => new Date(Date.parse(`${d}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
  const near = (a, b) => Math.abs(a - b) <= Math.max(1, a * 0.1);
  for (const h of hits) {
    const amount = Number(h.amount);
    // Shown before: the same row. A pending row that posts comes back with a new id, often a new name and a slightly
    // different amount (a tip), so it counts as shown if a pending one on that account was shown at about that amount;
    // that pending entry is then used up, so a second real purchase there still gets its own alert.
    if (kept.some((t) => t.id === h.key)) continue;
    // A posting is never dated before its pending row (a day's slack for time zones); the same store wins a tie.
    const could = h.pending ? [] : kept.filter((t) => t.pending && !t.used && t.account === h.account && near(t.amount, amount)
      && (!t.date || !h.date || t.date <= dayAfter(h.date)));
    const was = could.find((t) => t.store === h.store) ?? could[0];
    if (was) { was.used = true; kept.push({ id: h.key, account: h.account, store: h.store, amount, date: h.date, day: today }); continue; }
    kept.push({ id: h.key, account: h.account, store: h.store, amount, date: h.date, pending: !!h.pending, day: today });
    fresh.push(h);
  }
  return { fresh, told: kept };
}

// One notification for one charge (its own words and the budget line), or one for several.
function bigAlertText(items, budget) {
  if (!items.length) return null;
  const tail = budget ? ` ${budget}` : "";
  if (items.length === 1) return { title: items[0].title, body: `${items[0].body}${tail}`, path: items[0].path };
  const total = items.reduce((s, h) => s + Number(h.amount || 0), 0);
  const names = items.slice(0, 3).map((h) => h.title).join("; ") + (items.length > 3 ? `; and ${items.length - 3} more` : "");
  return { title: `${items.length} big purchases, ${money(total)} in all`, body: `${names}.${tail}`, path: "/transactions" };
}

// Sign-ins that lapsed (src/lib/signin-health.ts): told maps a key ("ai", "gmail") to the day it was shown. Shown once
// per drop: fixed, it drops out, so a second drop is shown again. An older server sends no list: nothing changes.
function newSigninAlerts(result, told, today) {
  if (!Array.isArray(result?.signins)) return { fresh: [], told: told ?? {} };
  const now = new Set(result.signins.map((x) => x.key));
  const kept = Object.fromEntries(Object.entries(told ?? {}).filter(([k]) => now.has(k)));
  const fresh = result.signins.filter((x) => !kept[x.key]);
  for (const x of fresh) kept[x.key] = today;
  return { fresh, told: kept };
}

function signinAlertText(items) {
  if (!items.length) return null;
  if (items.length === 1) return { title: items[0].title, body: items[0].text, path: items[0].path };
  return { title: `${items.length} sign-ins need you`, body: `${items.map((x) => x.title).join("; ")}. Open Settings to fix them.`, path: items[0].path };
}

// Banks that went quiet (src/lib/quiet-bank.ts): told maps a spell's key ("acct:<id>:<last day with something>", or
// "item:<id>:<day it last synced>") to the day it was shown. Shown once per quiet spell: new activity starts a new key,
// so the next spell is shown again. A key is kept 45 days even after it drops out, so a spell that dips under the line
// and back over it isn't shown twice. An older server sends no list: nothing changes.
const QUIET_KEEP_DAYS = 45;
function newQuietAlerts(result, told, today) {
  const keepFrom = new Date(Date.parse(`${today}T00:00:00Z`) - QUIET_KEEP_DAYS * 864e5).toISOString().slice(0, 10);
  const kept = Object.fromEntries(Object.entries(told ?? {}).filter(([, day]) => typeof day === "string" && day >= keepFrom));
  if (!Array.isArray(result?.quiet)) return { fresh: [], told: kept };
  const fresh = result.quiet.filter((x) => x?.key && !kept[x.key]);
  for (const x of fresh) kept[x.key] = today;
  return { fresh, told: kept };
}

function quietAlertText(items) {
  if (!items.length) return null;
  if (items.length === 1) return { title: items[0].title, body: items[0].text, path: items[0].path || "/accounts#quiet" };
  const names = items.slice(0, 3).map((x) => (x.account ? `${x.bank} · ${x.account}` : x.bank)).join(", ") + (items.length > 3 ? ` and ${items.length - 3} more` : "");
  return { title: `${items.length} banks went quiet`, body: `Nothing new from ${names}. Open Accounts to check them.`, path: "/accounts#quiet" };
}

// The tray's line for one: short enough for a menu.
function quietLine(x) {
  const s = x.account ? `${x.account} at ${x.bank}: nothing new for ${x.days} business days` : `${x.bank} stopped syncing`;
  return s.length > 90 ? `${s.slice(0, 89)}…` : s;
}

// Bagman wasn't running long enough to miss syncs (a restart with start-at-sign-in off, Dec 16): a day and a half, or
// three sync gaps, whichever is longer. Returns the gap in ms, or null.
function offGap(lastTick, now, syncHours) {
  if (!lastTick) return null;
  const gap = now - Date.parse(lastTick);
  if (!Number.isFinite(gap)) return null;
  return gap >= Math.max(1.5 * 864e5, 3 * (Number(syncHours) || 4) * 3600e3) ? gap : null;
}

// Said once, after the first sync back. loginOn: Bagman already starts with Windows, so the tip is left out.
function offNote(gap, lastTick, loginOn) {
  const days = gap / 864e5;
  const since = new Date(lastTick).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const span = days >= 2 ? `${Math.round(days)} days` : "more than a day";
  return {
    title: "Bagman has caught up",
    body: `It was closed for ${span} (last sync ${since}), so nothing synced then. It's up to date now.` + (loginOn ? "" : " Tick \"Start Bagman when I sign in to Windows\" in the tray menu so a restart doesn't stop it."),
  };
}

module.exports = { money, callTick, newReminders, reminderText, leftLine, syncNote, newLinkAlerts, linkAlertText, newBigAlerts, bigAlertText, newSigninAlerts, signinAlertText, newQuietAlerts, quietAlertText, quietLine, offGap, offNote };
