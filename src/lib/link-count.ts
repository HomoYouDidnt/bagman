import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { linkedBefore, linksUsed, type LogRow } from "@/lib/link-guard";
import { clientTag } from "@/lib/link-tag";

export type LinkCount = { live: boolean; used: number; before: string[] };

/** The free-link count for the Plaid keys in use. Only real banks count; test mode shows nothing. */
export async function linkCount(supabase: SupabaseClient): Promise<LinkCount> {
  const live = process.env.PLAID_ENV === "production";
  if (!live) return { live, used: 0, before: [] };
  const { data } = await supabase.from("plaid_link_log").select("env, plaid_client, institution_name, institution_id");
  const log = (data ?? []) as LogRow[];
  const tag = clientTag(process.env.PLAID_CLIENT_ID);
  return { live, used: linksUsed(log, tag), before: linkedBefore(log, tag) };
}
