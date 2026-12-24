// Drives Bagman's own engine (Electron's Chromium, under xvfb) through the Transactions pager the way a person does:
// open Bagman on Home, move to the list inside the app, scroll to the bottom, press "Show N more" with the mouse,
// then change a filter on the same page. Reports what the screen shows after each step.
// Run by e2e-postgrest.test.cjs: electron browser-pager.cjs, with BAGMAN_URL (the list) and BAGMAN_COOKIES ("a=b; c=d").
// BAGMAN_FILTER: a second address on the same page, opened the way the filters open it (router.replace).
// Prints one line: RESULT {json}.
const { app, BrowserWindow, session } = require("electron");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(w, js, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await w.webContents.executeJavaScript(js).catch(() => null);
    if (v || Date.now() > end) return v;
    await wait(100);
  }
}

app.whenReady().then(async () => {
  // Like the app itself (main.cjs): no spell-check dictionary download from Google.
  session.defaultSession.setSpellCheckerDictionaryDownloadURL("http://127.0.0.1:9/");
  session.defaultSession.setSpellCheckerEnabled(false);
  const out = {};
  try {
    const url = new URL(process.env.BAGMAN_URL);
    for (const c of process.env.BAGMAN_COOKIES.split(/;\s*/).filter(Boolean)) {
      const i = c.indexOf("=");
      await session.defaultSession.cookies.set({ url: url.origin, name: c.slice(0, i), value: c.slice(i + 1) });
    }
    const w = new BrowserWindow({ show: true, width: 1280, height: 800 });
    const js = (s) => w.webContents.executeJavaScript(s);
    const rows = "[...document.querySelectorAll('tbody tr')].filter((r) => /PAGERROW/i.test(r.textContent)).length";
    // Home first, then the list inside the app: the way a person arrives, and the move that prefetching and aliasing affect.
    await w.loadURL(url.origin + "/");
    await until(w, "document.readyState === 'complete' && !!window.next?.router");
    await wait(1500); // hydrated, nav links prefetched
    await js(`window.next.router.push(${JSON.stringify(url.pathname + url.search)}); 1`);
    out.arrived = !!(await until(w, `location.search === ${JSON.stringify(url.search)} && ${rows} > 0`));
    out.link = await until(w, "document.querySelector('a[href*=\"limit=\"]')?.textContent ?? ''");
    await wait(1000); // entrance animation done
    out.before = await js(rows);
    // Scroll to the button and press it with real mouse input.
    await js("scrollBy(0, document.querySelector('a[href*=\"limit=\"]').getBoundingClientRect().top - innerHeight / 2)");
    await wait(500);
    const box = await js("(() => { const r = document.querySelector('a[href*=\"limit=\"]').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()");
    for (const type of ["mouseMove", "mouseDown", "mouseUp"]) w.webContents.sendInputEvent({ type, x: box.x, y: box.y, button: "left", clickCount: 1 });
    await until(w, `${rows} > ${out.before}`);
    await wait(500);
    out.after = await js(rows);
    out.url = await js("location.pathname + location.search");
    // The first new row is on screen: the page didn't jump back to the top or away from where the button was.
    out.newRowOnScreen = await js(`(() => { const r = [...document.querySelectorAll('tbody tr')].filter((r) => /PAGERROW/i.test(r.textContent))[${out.before}]; if (!r) return null; const t = r.getBoundingClientRect().top; return t >= 0 && t < innerHeight; })()`);
    if (process.env.BAGMAN_FILTER) {
      const target = process.env.BAGMAN_FILTER;
      await js(`window.next.router.replace(${JSON.stringify(target)}, { scroll: false }); 1`);
      await until(w, `location.pathname + location.search === ${JSON.stringify(target)}`);
      await wait(500);
      out.filterUrl = await js("location.pathname + location.search");
      out.filtered = await js(rows);
    }
  } catch (e) {
    out.error = String(e?.stack ?? e);
  }
  console.log(`RESULT ${JSON.stringify(out)}`);
  app.exit(0);
});
