// Runs once when the server starts: bring the database up to date before the first request.
// The import sits inside the NEXT_RUNTIME check so the edge bundle drops it (pg needs Node's fs/net).
// The result is also left in the data folder (migrations.json), where the desktop app reads it.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { migrateAndRecord } = await import("./lib/migrate");
    await migrateAndRecord();
  }
}
