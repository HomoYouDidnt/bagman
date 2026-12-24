type Result = { data: unknown[] | null; error: { message: string } | null };
// What a page callback returns: a supabase-js query (a PostgrestFilterBuilder) with .order() and .range() applied.
// Only its url (protected in supabase-js's types, there at run time) and gt() are used here, and only when it has
// them; a plain promise of rows still pages by offset.
type Page = PromiseLike<Result> & { gt?: (column: string, value: string) => Page; url?: unknown };
type Keyed = { added: boolean }; // added: id wasn't in the select, so it is asked for and taken off each row

// PostgREST returns at most 1000 rows per request (db-max-rows), and asking for more gets 1000 with no error; this asks
// page by page until a short one. The query needs a stable order. No "@/" imports, so the bank and mail readers
// (amazon-sync, receipt-sync) can use it without the page helpers. src/lib/row-cap.test.ts makes every big read page.
//
// A read ordered by id alone (.order("id")) pages by key: each page after the first asks for the next 1000 with
// id > the last id seen. The database starts each page in the primary key instead of walking past every earlier row
// (offset paging costs grow with the square of the rows), and a sync that adds or removes rows mid-read can't make a
// row come twice or go missing. If the select leaves id out, id is asked for too and taken off each row again, so the
// rows are exactly what the select names. Any other order (date then id, message_id) pages by offset, as before.
// src/lib/all-rows.test.ts checks both against supabase-js's own query builder.
export async function allRows<T>(page: (from: number, to: number) => PromiseLike<Result>) {
  const out: T[] = [];
  let keyed: Keyed | null | undefined; // decided by the first page's query
  let after: string | null = null;
  for (let from = 0; ; from += 1000) {
    const start = keyed ? 0 : from;
    let q = page(start, start + 999) as Page;
    if (keyed === undefined) keyed = byId(q);
    if (keyed) {
      if (keyed.added) addId(q);
      if (after !== null) q = q.gt!("id", after);
    }
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Record<string, unknown>[];
    if (keyed && rows.length) {
      const id = rows[rows.length - 1].id;
      if (typeof id !== "string" && typeof id !== "number") throw new Error("allRows: a row came back without its id");
      after = String(id);
      if (keyed.added) for (const r of rows) delete r.id;
    }
    out.push(...(rows as T[]));
    if (rows.length < 1000) return out;
  }
}

// The query's parameters: supabase-js keeps the request's URL on the builder.
function params(q: Page): URLSearchParams | null {
  return q && q.url instanceof URL && typeof q.gt === "function" ? q.url.searchParams : null;
}

// The select's own columns: the top level, not the ones inside an embed's parentheses.
function topColumns(select: string) {
  const cols: string[] = [];
  let depth = 0, cur = "";
  for (const ch of select) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      cols.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  cols.push(cur.trim());
  return cols;
}

// Keyset paging when the order is id ascending and nothing else; null pages by offset.
function byId(q: Page): Keyed | null {
  const p = params(q);
  if (!p || p.get("order") !== "id.asc") return null;
  const cols = topColumns(p.get("select") ?? "*");
  if (cols.includes("*") || cols.includes("id")) return { added: false };
  // Something else already comes back as "id" (an alias, id:other): leave it to offset paging.
  if (cols.some((c) => c.split(/[:(!]/)[0].trim() === "id")) return null;
  return { added: true };
}

function addId(q: Page) {
  const p = params(q)!;
  p.set("select", `${p.get("select") ?? "*"},id`);
}
