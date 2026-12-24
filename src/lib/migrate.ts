// Applies supabase/migrations/*.sql in name order, once each, recorded in public.schema_migrations.
// Runs against Bagman's own built-in database (SUPABASE_DB_URL, set by the desktop app).
import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

export type MigrationResult = { configured: boolean; connected: boolean; applied: string[]; pending: string[]; total: number; error?: string; held?: string[] };

// Set only by the desktop app while it restores an older backup: the database is brought up to the backup's own
// version first, the backup goes in, and the rest of the migrations run on the next start, on the restored rows.
// Names outside the list are held back (held). Unset: every migration.
function onlyList(): Set<string> | null {
  const v = process.env.BAGMAN_MIGRATE_ONLY;
  if (v === undefined) return null;
  return new Set(v.split(",").map((s) => s.trim()).filter(Boolean));
}

// Projects set up before auto-migrations ran these by hand: a marker table means "already applied".
const MARKERS: Record<string, string> = {
  "0001_init.sql": "categories",
  "0002_tighten_grants.sql": "plaid_items",
  "0003_threads_bookmarks.sql": "chat_threads",
  "0004_budgets.sql": "budgets",
};

// Bagman's database is its own, on this computer. Any other address is refused, so no setting can send data elsewhere.
export function isLocalDb(url: string) {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return h === "127.0.0.1" || h === "localhost" || h === "::1";
  } catch {
    return false;
  }
}

const dir = () => join(process.cwd(), "supabase", "migrations");
export const migrationFiles = async () => (await readdir(dir())).filter((f) => f.endsWith(".sql")).sort();

// Connection errors in plain words; the raw message (never containing the password) goes to the server log only.
function explain(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  console.error("[bagman] database:", msg);
  if (/password authentication failed/i.test(msg)) return "Bagman's database refused its password. Restart Bagman.";
  if (/ENOTFOUND|getaddrinfo|ECONNREFUSED|timeout/i.test(msg)) return "Couldn't reach Bagman's database. Restart Bagman.";
  return "The database rejected an update. Details are in the terminal running Bagman.";
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
type Exec = (sql: string) => Promise<Record<string, unknown>[]>;

// The migration logic, written against "run this SQL, give me rows". Each file and its record commit together or not at all.
async function run(exec: Exec, files: string[], apply: boolean): Promise<MigrationResult> {
  const exists = async (table: string) => (await exec(`select to_regclass(${lit(`public.${table}`)}) is not null as ok`))[0]?.ok === true;
  const fresh = !(await exists("schema_migrations"));
  // Only when it's missing or still open: any DDL makes PostgREST reload its table list (bootstrap.sql), and a request
  // that lands mid-reload is told the table doesn't exist. Run on every start, it did that each time Bagman opened.
  const locked = !fresh && (await exec("select relrowsecurity as ok from pg_class where oid = 'public.schema_migrations'::regclass"))[0]?.ok === true;
  if (!locked) {
    await exec(`create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now());
    alter table public.schema_migrations enable row level security;
    revoke all on public.schema_migrations from anon, authenticated;`);
  }
  if (fresh) {
    for (const f of files) if (MARKERS[f] && (await exists(MARKERS[f]))) await exec(`insert into public.schema_migrations (name) values (${lit(f)}) on conflict do nothing`);
  }
  const done = new Set((await exec("select name from public.schema_migrations")).map((r) => r.name as string));
  const only = onlyList();
  const pending = files.filter((f) => !done.has(f) && (!only || only.has(f)));
  const held = only ? files.filter((f) => !done.has(f) && !only.has(f)) : [];
  if (!apply) return { configured: true, connected: true, applied: [], pending, total: files.length, held };

  const applied: string[] = [];
  for (const f of pending) {
    const sql = await readFile(join(dir(), f), "utf8");
    try {
      await exec(`begin;\n${sql}\n;insert into public.schema_migrations (name) values (${lit(f)});\ncommit;`);
      applied.push(f);
    } catch (e) {
      await exec("rollback").catch(() => {});
      console.error(`[bagman] migration ${f} failed`);
      return { configured: true, connected: true, applied, pending: pending.filter((p) => !applied.includes(p)), total: files.length, error: explain(e), held };
    }
  }
  return { configured: true, connected: true, applied, pending: [], total: files.length, held };
}

// At a start right after the computer wakes or boots, Postgres can take a while to answer: a connect that times out
// or is refused is tried again a few times. A wrong password isn't.
type ConnectOpts = { tries?: number; timeoutMs?: number; waitMs?: number };
async function connect(url: string, { tries = 4, timeoutMs = 5000, waitMs = 2000 }: ConnectOpts = {}) {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    const client = new pg.Client({ connectionString: url, ssl: false, connectionTimeoutMillis: timeoutMs });
    try {
      await client.connect();
      return client;
    } catch (e) {
      last = e;
      await client.end().catch(() => {});
      if (/password authentication failed/i.test(e instanceof Error ? e.message : String(e))) break;
      if (i < tries - 1) {
        console.error(`[bagman] database didn't answer (try ${i + 1} of ${tries}); trying again`);
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }
  throw last;
}

export async function migrate({ apply = true, retry }: { apply?: boolean; retry?: ConnectOpts } = {}): Promise<MigrationResult> {
  const files = await migrationFiles();
  const url = process.env.SUPABASE_DB_URL;
  if (!url) return { configured: false, connected: false, applied: [], pending: files, total: files.length };
  if (!isLocalDb(url)) return { configured: true, connected: false, applied: [], pending: files, total: files.length, error: "Bagman only uses its own database on this computer." };
  // Only the database on this computer: never TLS, never a remote host.
  let client: pg.Client;
  try {
    client = await connect(url, retry);
  } catch (e) {
    return { configured: true, connected: false, applied: [], pending: files, total: files.length, error: explain(e) };
  }
  try {
    await client.query("select pg_advisory_lock(7277368)"); // one runner at a time (dev reloads, two tabs)
    return await run(async (sql) => {
      const r = await client.query(sql);
      return (Array.isArray(r) ? r.at(-1)?.rows : r.rows) ?? [];
    }, files, apply);
  } finally {
    await client.query("select pg_advisory_unlock(7277368)").catch(() => {});
    await client.end().catch(() => {});
  }
}

// Runs at every start of Bagman's server (instrumentation.ts) and leaves the result in the data folder, where the
// desktop app reads it: a failed update of the database is said, not just logged. Plain words only; no keys.
export const STATUS_FILE = "migrations.json";
export async function migrateAndRecord({ retry }: { retry?: ConnectOpts } = {}): Promise<MigrationResult> {
  const r = await migrate({ retry }).catch((e): MigrationResult => {
    console.error("[bagman] migrations:", e instanceof Error ? e.message : e);
    return { configured: true, connected: false, applied: [], pending: [], total: 0, error: "Bagman couldn't update its database. The log says why." };
  });
  if (r.applied.length) console.log(`[bagman] database updated: ${r.applied.join(", ")}`);
  if (r.error) console.error(`[bagman] ${r.error}`);
  const dir = process.env.BAGMAN_DATA_DIR;
  if (dir) {
    const ok = r.configured && r.connected && !r.error;
    const body = JSON.stringify({ at: new Date().toISOString(), ok, applied: r.applied, pending: r.pending, held: r.held ?? [], error: r.error ?? null });
    const file = join(dir, STATUS_FILE);
    try {
      await writeFile(`${file}.tmp`, body, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    } catch (e) {
      console.error("[bagman] couldn't record the database update:", e instanceof Error ? e.message : e);
    }
  }
  return r;
}
