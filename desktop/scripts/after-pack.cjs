// electron-builder never copies node_modules folders inside extraResources, so Bagman's built server would ship
// without its packages. Copy them in after packing.
const { cpSync, existsSync } = require("node:fs");
const { join } = require("node:path");

exports.default = async function afterPack(context) {
  const from = join(__dirname, "..", "app-server", "node_modules");
  if (!existsSync(from)) throw new Error("app-server/node_modules is missing: run npm run prepare-app first.");
  const resources = context.electronPlatformName === "darwin"
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
    : join(context.appOutDir, "resources");
  cpSync(from, join(resources, "app-server", "node_modules"), { recursive: true, dereference: true });
};
