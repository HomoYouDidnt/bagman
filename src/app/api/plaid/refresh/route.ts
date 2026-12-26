import { NextResponse } from "next/server";
import { userTz } from "@/lib/data";
import { todayIn } from "@/lib/format";
import { headline, type Job } from "@/lib/refresh";
import { startSync, syncJob } from "@/lib/refresh-job";
import { createClient } from "@/utils/supabase/server";

// Sync now on Accounts and Home: POST starts it (asking the banks first, when that's on) or joins the one running, and
// answers at once with its id; the button then reads GET ?id= every second or two until it's done. Nothing waits on
// a long request, so a dropped connection can't leave the button hanging.
const view = (j: Job) => ({
  id: j.id,
  phase: j.phase,
  done: j.phase === "done",
  seconds: Math.round((Date.now() - j.started) / 1000),
  report: j.report && { added: j.report.added, headline: headline(j.report), lines: j.report.lines, asked: j.report.asked },
});

async function me() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return user;
}

export async function POST() {
  const user = await me();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const { job, joined } = startSync(user, todayIn(await userTz()));
  return NextResponse.json({ ...view(job), joined });
}

export async function GET(request: Request) {
  const user = await me();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const job = syncJob(user.id, new URL(request.url).searchParams.get("id"));
  if (!job) return NextResponse.json({ error: "That sync is over. Press Sync now again." }, { status: 404 });
  return NextResponse.json(view(job));
}
