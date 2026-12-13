// Applies the app's migrations to the test database in SUPABASE_DB_URL, the same way the app does on start.
import { migrate } from "../../../src/lib/migrate.ts";

const r = await migrate();
if (!r.configured || r.error) {
  console.error(r.error ?? "SUPABASE_DB_URL is not set.");
  process.exit(1);
}
console.log(r.applied.length ? `Applied: ${r.applied.join(", ")}` : `Database is up to date (${r.total} migrations).`);
