// Background work while Bagman sits in the tray: sync banks, warn the day before a bill, back up once a day.
const money = (n) => {
  const v = Math.round(Number(n) * 100) / 100;
  const s = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${v < 0 ? "-" : ""}$${s}`;
};

async function callTick({ siteUrl, key, tz, sync = true, timeoutMs = 180000 }) {
  const r = await fetch(`${siteUrl}/api/desktop/tick`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-bagman-desktop-key": key },
    body: JSON.stringify({ sync, tz }),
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

module.exports = { money, callTick, newReminders, reminderText, leftLine, syncNote, newLinkAlerts, linkAlertText };
