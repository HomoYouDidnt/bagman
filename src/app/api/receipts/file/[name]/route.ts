import { FILE_NAME, MIME, safeName } from "@/lib/receipts";
import { readStored } from "@/lib/receipt-store";
import type { FileRef } from "@/lib/receipt-sync";
import { createClient } from "@/utils/supabase/server";

// One receipt file, for its owner only: the name must be on one of their receipts. A kept email shows with nothing
// that runs or loads from outside (no tracking pictures); ?download=1 saves it instead.
export async function GET(request: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  if (!FILE_NAME.test(name)) return new Response("Not found", { status: 404 });
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return new Response("Not signed in", { status: 401 });
  const { data: rows } = await supabase.from("receipts").select("files").contains("files", JSON.stringify([{ file: name }])).limit(1);
  const ref = ((rows?.[0]?.files ?? []) as FileRef[]).find((f) => f.file === name);
  const data = ref ? readStored(name) : null;
  if (!ref || !data) return new Response("Not found", { status: 404 });
  const ext = name.split(".").pop() as keyof typeof MIME;
  const download = new URL(request.url).searchParams.get("download") === "1" || ext === "heic";
  const file = safeName(ref.name.replace(/\.[a-z0-9]{2,5}$/i, ""), 80) + "." + ext;
  const headers: Record<string, string> = {
    "content-type": ext === "html" ? "text/html; charset=utf-8" : MIME[ext],
    "content-disposition": `${download ? "attachment" : "inline"}; filename="${file.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(file)}`,
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    "referrer-policy": "no-referrer",
  };
  if (ext === "html") headers["content-security-policy"] = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; sandbox";
  return new Response(new Uint8Array(data), { headers });
}
