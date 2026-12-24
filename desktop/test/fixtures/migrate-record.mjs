// Runs the server's start-up database update the way instrumentation.ts does, in the current folder (its
// supabase/migrations), and prints the result. Test only: SUPABASE_DB_URL and BAGMAN_DATA_DIR come from the test.
import { migrateAndRecord } from "../../../src/lib/migrate.ts";

const retry = process.env.TEST_RETRY ? JSON.parse(process.env.TEST_RETRY) : undefined;
console.log(JSON.stringify(await migrateAndRecord({ retry })));
