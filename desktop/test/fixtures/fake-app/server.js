// Stands in for Bagman's built server in services.test.cjs: says how its database update went, the way
// src/lib/migrate.ts migrateAndRecord does, then answers every request. Made-up results only.
const http = require("node:http");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const only = process.env.BAGMAN_MIGRATE_ONLY;
const fail = process.env.FAKE_MIGRATIONS === "fail";
writeFileSync(
  join(process.env.BAGMAN_DATA_DIR, "migrations.json"),
  JSON.stringify({ at: new Date().toISOString(), ok: !fail, applied: [], pending: fail ? ["0002_made_up.sql"] : [], held: [], error: fail ? "The database rejected an update." : null, only: only ?? null }),
);
http.createServer((_req, res) => res.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");
