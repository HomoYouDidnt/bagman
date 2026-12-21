// When the app's server updates the database on start, PostgREST reloads its table list a moment later (bootstrap.sql's
// event trigger). A request in that moment is told a table doesn't exist (PGRST205): seen on the Windows check on
// Dec 21, and the first page after an update could hit it too. This watches PostgREST's own log lines so the start
// can wait until the reload is done before anything is opened. Pure; services.cjs feeds it.
const RELOAD = /Received a schema cache reload message/;
const LOADED = /Schema cache loaded in /;
const UPDATED = /\[bagman\] database updated:/;

function schemaWatch({ now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let pending = false; // a reload asked for and not finished
  let loads = 0; // finished loads
  let since = null; // loads when the app said it changed the database; null: nothing to wait for
  return {
    rest(line) {
      for (const l of String(line).split("\n")) {
        if (RELOAD.test(l)) pending = true;
        else if (LOADED.test(l)) { pending = false; loads++; }
      }
    },
    app(line) {
      if (UPDATED.test(String(line))) since = loads;
    },
    // Settled: no reload pending, and if the app changed the database, a load finished after that. grace: the app's
    // line and PostgREST's reload can come through a moment after the server answers, so it waits that long first and
    // must stay settled that long at the end.
    settled: () => !pending && (since === null || loads > since),
    async wait(ms = 15000, grace = 250) {
      const end = now() + ms;
      await sleep(grace);
      while (now() < end) {
        if (this.settled()) {
          if (since === null && !pending) return true;
          await sleep(grace);
          if (this.settled()) { since = null; return true; }
        }
        await sleep(100);
      }
      return false;
    },
  };
}

module.exports = { schemaWatch };
