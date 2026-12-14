import { NextResponse } from "next/server";
import { isPlaceholder, validate, writeEnvLocal } from "@/lib/envfile";
import { explainKeys, tidyKeys, type Want } from "@/lib/plaid-keys";
import { currentEnv, detectPlaid, hasUsers, setupAccess, writeGate } from "@/lib/setup";

// The setup assistant's key step: tidy what was pasted, ask Plaid which environment it belongs to, and save only keys that work.
// Values are never echoed back or logged.
export async function POST(req: Request) {
  const { signedIn } = await setupAccess();
  const refused = await writeGate(req);
  if (refused) return NextResponse.json({ error: refused }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { clientId?: unknown; secret?: unknown; want?: unknown } | null;
  const want: Want = body?.want === "practice" ? "practice" : "real";
  const { id, secret, problem } = tidyKeys(String(body?.clientId ?? ""), String(body?.secret ?? ""));
  if (problem) return NextResponse.json({ ok: false, message: problem });
  const saved = currentEnv();
  if (!signedIn && !isPlaceholder(saved.PLAID_SECRET ?? "") && (await hasUsers())) return NextResponse.json({ error: "Sign in to change saved keys." }, { status: 403 });

  const { prod, sandbox } = await detectPlaid(id, secret);
  const verdict = explainKeys(want, prod, sandbox);
  if (!verdict.ok || !verdict.env) return NextResponse.json({ ok: false, message: verdict.message });

  const { clean, errors } = validate({ PLAID_CLIENT_ID: id, PLAID_SECRET: secret, PLAID_ENV: verdict.env });
  if (Object.keys(errors).length) return NextResponse.json({ ok: false, message: "Bagman couldn't save those keys." }, { status: 400 });
  writeEnvLocal(clean);
  for (const [k, v] of Object.entries(clean)) process.env[k] = v;
  return NextResponse.json({ ok: true, env: verdict.env, message: verdict.message });
}
