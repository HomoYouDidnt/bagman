import { redirect } from "next/navigation";
import { setupAccess, setupStatus } from "@/lib/setup";
import { SetupChecklist } from "./SetupChecklist";

export const dynamic = "force-dynamic";


// The checklist loads from /api/setup/status in the browser. Keeping provider calls out of this
// server component means none of their request details end up in the page payload.
export default async function Setup() {
  const access = await setupAccess();
  if (!access.allowed) redirect("/login");
  // Set up and signed in: the checklist is done, settings live inside the app.
  if (access.signedIn && (await setupStatus(true)).ready) redirect("/settings");
  return (
    <SetupChecklist signedIn={access.signedIn} />
  );
}
