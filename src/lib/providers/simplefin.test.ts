// SimpleFIN against a stand-in of its protocol (v2, read 2026-12-31). Made-up data throughout.
// Run: node --no-warnings src/lib/providers/simplefin.test.ts
import assert from "node:assert/strict";
import { claim, connectionRef, fetchAccounts, kindOf, mapSet, mayAsk, MIN_GAP_MS, openAccess, parseAccess, PER_DAY, readToken, sealAccess, window, WINDOW_DAYS, type SfAccountSet } from "./simplefin.ts";
import { maskFromName } from "../handover-match.ts";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const ACCESS = "https://user-abc:pa55word-xyz@bridge.example.test/simplefin";
const PASSWORD = "pa55word-xyz";
const reject = async (p: Promise<unknown> | (() => unknown), code: string, words?: RegExp) => {
  try { await (typeof p === "function" ? p() : p); } catch (e) {
    assert.equal((e as { code?: string }).code, code);
    if (words) assert.match((e as Error).message, words);
    assert.ok(!(e as Error).message.includes(PASSWORD), "never the password in a message");
    return;
  }
  assert.fail(`expected ${code}`);
};

// 1. Reading what was pasted: the setup token, with the slips people make.
assert.deepEqual(readToken(b64("https://bridge.example.test/simplefin/claim/DEMO-123")), { claim: "https://bridge.example.test/simplefin/claim/DEMO-123" });
assert.deepEqual(readToken(`  ${b64("https://bridge.example.test/simplefin/claim/ABC")}\n`), { claim: "https://bridge.example.test/simplefin/claim/ABC" }, "spaces and a line break from copying");
assert.deepEqual(readToken(ACCESS), { access: ACCESS }, "an access URL from another app is taken as it is");
await reject(() => readToken(""), "SFIN_EMPTY", /Paste the setup token/);
await reject(() => readToken("https://beta-bridge.simplefin.org/"), "SFIN_URL", /web address, not a setup token/);
await reject(() => readToken("not a token!"), "SFIN_SHAPE", /doesn't look like a SimpleFIN setup token/);
await reject(() => readToken(b64("hello world")), "SFIN_SHAPE");
await reject(() => readToken(b64("http://bridge.example.test/simplefin/claim/x")), "SFIN_SHAPE", undefined); // sent in the clear: refused
await reject(() => readToken("http://u:p@bridge.example.test/simplefin"), "SFIN_URL"); // the same for an access URL
assert.deepEqual(readToken(b64("http://127.0.0.1:5555/simplefin/claim/t")), { claim: "http://127.0.0.1:5555/simplefin/claim/t" }, "this computer (the test stand-in) is allowed");

// 2. Claiming: once. A second claim is 403 and says to make a new token.
const said: { url: string; init?: RequestInit }[] = [];
const stand = (status: number, body: string): typeof fetch => (async (url: string | URL | Request, init?: RequestInit) => { said.push({ url: String(url), init }); return new Response(body, { status }); }) as typeof fetch;
assert.equal(await claim("https://bridge.example.test/simplefin/claim/A", stand(200, `${ACCESS}\n`)), ACCESS);
assert.equal(said[0].init?.method, "POST");
await reject(claim("https://bridge.example.test/simplefin/claim/A", stand(403, "Forbidden")), "SFIN_USED", /already used.*make a new one/);
await reject(claim("https://x.test/c", stand(500, "oops")), "SFIN_CLAIM", /Try again in a few minutes with the same token/);
await reject(claim("https://x.test/c", stand(200, "<html>sign in</html>")), "SFIN_CLAIM");
await reject(claim("https://x.test/c", (async () => { throw new TypeError("fetch failed"); }) as typeof fetch), "SFIN_NET", /couldn't reach SimpleFIN/);

// 3. The access URL: split, hashed for the connection's id, sealed. The password never leaves in any of them.
const pa = parseAccess(ACCESS);
assert.equal(pa.base, "https://bridge.example.test/simplefin");
assert.equal(pa.auth, `Basic ${Buffer.from("user-abc:pa55word-xyz").toString("base64")}`);
assert.equal(connectionRef(ACCESS), connectionRef(ACCESS.replace(PASSWORD, "another")), "the same SimpleFIN sign-in, the same connection");
assert.notEqual(connectionRef(ACCESS), connectionRef(ACCESS.replace("user-abc", "user-def")));
assert.ok(!connectionRef(ACCESS).includes("abc"));
const key = Buffer.alloc(32, 7).toString("base64url");
const sealed = sealAccess(ACCESS, key);
assert.ok(sealed.startsWith("sfin1.") && !sealed.includes(PASSWORD) && !sealed.includes("user-abc"));
assert.notEqual(sealAccess(ACCESS, key), sealed, "a fresh nonce every time");
assert.equal(openAccess(sealed, key), ACCESS);
await reject(() => openAccess(sealed, Buffer.alloc(32, 8).toString("base64url")), "SFIN_SEAL", /can't be read/);
await reject(() => openAccess(`${sealed.slice(0, -4)}AAAA`, key), "SFIN_SEAL", undefined); // tampered: refused
await reject(() => sealAccess(ACCESS, undefined), "SFIN_NOKEY", /desktop app/);

// 4. The Bridge's limits: at most once an hour on its own, never more than PER_DAY in 24 hours, even when pressed.
const t0 = Date.parse("2026-12-31T12:00:00Z");
const ago = (ms: number) => new Date(t0 - ms).toISOString();
assert.deepEqual(mayAsk([], t0), { ok: true });
assert.equal(mayAsk([ago(10 * 60e3)], t0).ok, false, "asked 10 minutes ago: wait");
assert.equal(mayAsk([ago(10 * 60e3)], t0, true).ok, true, "a new token's first ask goes ahead");
assert.equal(mayAsk([ago(MIN_GAP_MS + 1)], t0).ok, true);
const full = Array.from({ length: PER_DAY }, (_, i) => ago(60e3 * (i + 1)));
const day = mayAsk(full, t0, true);
assert.equal(day.ok, false, "20 in a day: not even a press");
assert.equal(!day.ok && day.why, "day");
assert.equal(mayAsk(full.map((c) => new Date(Date.parse(c) - 864e5).toISOString()), t0).ok, true, "yesterday's don't count");
assert.ok(PER_DAY < 24, "under the Bridge's 24");
// The window: 89 days the first time, from the last good sync less 5 days after, never longer than 89 days.
const w1 = window(null, t0);
assert.equal((w1.end - w1.start) / 864e2, WINDOW_DAYS);
assert.ok(w1.end > t0 / 1000, "today included");
const w2 = window(new Date(t0 - 2 * 864e5).toISOString(), t0);
assert.equal(Math.round((t0 / 1000 - w2.start) / 864e2), 7, "two days ago, less 5 days of overlap");
assert.equal((window(new Date(t0 - 400 * 864e5).toISOString(), t0).end - window(new Date(t0 - 400 * 864e5).toISOString(), t0).start) / 864e2, WINDOW_DAYS, "a long gap still asks 89 days");

// 5. Asking: one request, version 2, pending included, the sign-in in a header, not the address. 403 and 402 in words.
said.length = 0;
const set: SfAccountSet = { errlist: [], accounts: [] };
await fetchAccounts(ACCESS, w1, stand(200, JSON.stringify(set)));
const asked = new URL(said[0].url);
assert.equal(asked.username + asked.password, "", "no sign-in in the address");
assert.equal(asked.pathname, "/simplefin/accounts");
assert.equal(asked.searchParams.get("version"), "2");
assert.equal(asked.searchParams.get("pending"), "1");
assert.equal(asked.searchParams.get("start-date"), String(w1.start));
assert.equal((said[0].init?.headers as Record<string, string>).Authorization, pa.auth);
await reject(fetchAccounts(ACCESS, w1, stand(403, "Forbidden")), "SFIN_403", /turned this connection off.*new setup token/);
await reject(fetchAccounts(ACCESS, w1, stand(402, "Payment Required")), "SFIN_402", /subscription needs paying/);
await reject(fetchAccounts(ACCESS, w1, stand(200, "not json")), "SFIN_BODY");
await reject(fetchAccounts(ACCESS, w1, (async () => { throw new TypeError(`fetch failed for ${ACCESS}`); }) as typeof fetch), "SFIN_NET");

// 6. Mapping: v2 (connections) and v1 (org); Bagman's sign; pending dated when made; kinds; cards owed as positive.
const sec = (d: string) => Date.parse(`${d}T15:00:00Z`) / 1000;
const v2: SfAccountSet = {
  errlist: [{ code: "con.auth", msg: "Connection to Sample Bank may need attention<script>" }],
  connections: [{ conn_id: "CON-1", name: "Sample Bank", org_name: "Sample Bank" }],
  accounts: [
    { id: "ACT-1", name: "Everyday Checking ...1234", conn_id: "CON-1", currency: "USD", balance: "1520.25", "available-balance": "1500.25", transactions: [
      { id: "T1", posted: sec("2026-12-20"), amount: "-42.10", description: "SAMPLE GROCER #12", payee: "Sample Grocer" },
      { id: "T2", posted: sec("2026-12-22"), amount: "1200.00", description: "PAYROLL" },
      { id: "T3", posted: 0, transacted_at: sec("2026-12-30"), amount: "-9.99", description: "SAMPLE STREAM", pending: true },
      { id: "T4", posted: sec("2026-12-23"), amount: "nope", description: "bad" },
    ] },
    { id: "ACT-2", name: "Rewards Visa (5678)", conn_id: "CON-1", currency: "USD", balance: "-310.40", transactions: [{ id: "T1", posted: sec("2026-12-21"), amount: "-55.00", description: "SAMPLE DINER" }] },
    { id: "ACT-3", name: "Joint", conn_id: "CON-9", currency: "https://example.test/points", balance: "-20" },
  ],
};
const m = mapSet(v2, maskFromName);
assert.deepEqual(m.accounts.map((a) => [a.plaid_account_id, a.type, a.mask, a.official_name, a.current_balance, a.currency]), [
  ["simplefin:ACT-1", "depository", "1234", "Sample Bank", 1520.25, "USD"],
  ["simplefin:ACT-2", "credit", "5678", "Sample Bank", 310.4, "USD"],
  ["simplefin:ACT-3", "credit", null, null, 20, null],
]);
assert.deepEqual(m.accounts.map((a) => a.name), ["Everyday Checking", "Rewards Visa", "Joint"], "the last four live in mask, so the list doesn't show them twice");
assert.equal(mapSet({ accounts: [{ id: "X", name: "1234", balance: "1" }] }, maskFromName).accounts[0].name, "1234", "a name that is only the number keeps it");
assert.deepEqual(m.txns.map((t) => [t.plaid_transaction_id, t.date, t.amount, t.name, t.pending]), [
  ["simplefin:ACT-1:T1", "2026-12-20", 42.1, "Sample Grocer", false],
  ["simplefin:ACT-1:T2", "2026-12-22", -1200, "PAYROLL", false],
  ["simplefin:ACT-1:T3", "2026-12-30", 9.99, "SAMPLE STREAM", true],
  ["simplefin:ACT-2:T1", "2026-12-21", 55, "SAMPLE DINER", false],
], "money out is positive; the same id on two accounts stays two rows; a row with no amount is left out");
assert.deepEqual(m.notices, ["Connection to Sample Bank may need attention script"], "SimpleFIN's words shown, cleaned");
const v1 = mapSet({ errors: ["Connection to Old Bank may need attention"], accounts: [{ id: "A", name: "Savings", org: { name: "Old Bank", domain: "old.example" }, balance: "50", transactions: [] }] }, maskFromName);
assert.equal(v1.accounts[0].official_name, "Old Bank");
assert.equal(v1.accounts[0].subtype, "savings");
assert.deepEqual(v1.notices, ["Connection to Old Bank may need attention"]);
assert.deepEqual(mapSet({}, maskFromName), { accounts: [], txns: [], notices: [] });
assert.deepEqual(kindOf("Home Mortgage", -200000), { type: "loan", subtype: "mortgage" });
assert.deepEqual(kindOf("Auto Loan", -9000), { type: "loan", subtype: "auto" });
assert.deepEqual(kindOf("Roth IRA", 5000), { type: "investment", subtype: "brokerage" });
assert.deepEqual(kindOf("Primary", 50), { type: "depository", subtype: "checking" });

console.log("simplefin ok");
