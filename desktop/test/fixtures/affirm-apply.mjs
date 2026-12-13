// Runs the Gmail reader's database step (applyPlans in src/lib/affirm-sync.ts) against a running Bagman database, for
// the end-to-end test. Reads SUPABASE_URL, SERVICE_KEY, USER_ID, TODAY; prints the result as JSON.
import { createJiti } from "jiti";
import { createClient } from "@supabase/supabase-js";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { "@/": join(root, "src") + "/", "server-only": join(root, "desktop/test/fixtures/stubs/server-only.js") } });
const { applyPlans } = await jiti.import(join(root, "src/lib/affirm-sync.ts"));
const admin = createClient(process.env.SUPABASE_URL, process.env.SERVICE_KEY, { auth: { persistSession: false } });
console.log(JSON.stringify(await applyPlans(admin, process.env.USER_ID, process.env.TODAY)));
