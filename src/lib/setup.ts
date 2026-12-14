import "server-only";
import type { Try } from "@/lib/plaid-keys";
// Types are imported by the client checklist; everything else here runs on the server only.
import { Configuration, PlaidApi, PlaidEnvironments } from "plaid";
import * as llmConfig from "@/lib/llm/config";
import { probeLocal, providers } from "@/lib/llm/providers";
import { describe, ENV_KEYS, isPlaceholder, readEnv } from "@/lib/envfile";
import { cardReferralSection } from "@/lib/cards-data";
import { akahuTokens } from "@/lib/providers";
import { akahuGet } from "@/lib/providers/akahu";
import { countryOf } from "@/lib/countries";

export type StepStatus = "done" | "todo" | "error" | "optional";
export type Part = string | { href: string; label: string };
export type Field = { key: string; label: string; secret: boolean; set: boolean; hint: string | null; placeholder?: string; options?: string[]; help?: string };
export type HowTo = { text: string; href?: string; command?: string };
export type AiRow = { id: string; label: string; ready: boolean; reason?: string; howTo?: HowTo[] };
export type Section = {
  id: string;
  kind: "required" | "ai" | "more";
  title: string;
  what: string;
  status: StepStatus;
  note?: string;
  steps?: Part[][];
  fields?: Field[];
  command?: string;
  providers?: AiRow[];
  country?: string; // step 3 only: the saved BAGMAN_COUNTRY, "" when not picked yet
};
export type SetupStatus = { sections: Section[]; ready: boolean; canWrite: boolean; writeNote?: string };

// The merged view the page reasons about: shell env, then .env, then .env.local (what Next loads, in order).
const PICK = Object.keys(ENV_KEYS);
export const currentEnv = () => ({ ...Object.fromEntries(PICK.map((k) => [k, process.env[k]])), ...readEnv() }) as Record<string, string | undefined>;
export const isSet = (v?: string) => !isPlaceholder(v);
// The data server's address and keys. Bagman's desktop app sets these for its own database every time it starts.
export const supabaseReady = () =>
  isSet(process.env.NEXT_PUBLIC_SUPABASE_URL) && isSet(process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) && isSet(process.env.SUPABASE_SERVICE_ROLE_KEY);

const fields = (env: Record<string, string | undefined>, keys: string[], extra: Partial<Record<string, Partial<Field>>> = {}): Field[] => {
  const d = describe(env);
  return keys.map((key) => ({ key, ...d[key], ...extra[key] }));
};

// Live checks with the values passed in, never the module-level clients, so a just-saved key is what gets tested.
export async function checkPlaid(env: Record<string, string | undefined>) {
  if (!isSet(env.PLAID_CLIENT_ID) || !isSet(env.PLAID_SECRET)) return null;
  const mode = env.PLAID_ENV ?? "sandbox";
  const client = new PlaidApi(new Configuration({ basePath: PlaidEnvironments[mode], baseOptions: { headers: { "PLAID-CLIENT-ID": env.PLAID_CLIENT_ID!, "PLAID-SECRET": env.PLAID_SECRET! } } }));
  try {
    await client.institutionsGet({ count: 1, offset: 0, country_codes: ["US" as never] });
    return { ok: true, message: mode === "sandbox" ? "Connected in test mode (sandbox banks)." : `Connected in ${mode} mode.` };
  } catch (e) {
    console.error("[bagman] plaid check:", (e as { response?: { data?: { error_code?: string } } }).response?.data?.error_code ?? "failed");
    return { ok: false, message: `Plaid didn't accept these keys. Use the ${mode} secret from the same Plaid team.` };
  }
}

// Asks Plaid with these keys in Production and in Sandbox, so the assistant can say which secret was pasted.
// Only the error code is kept; keys never reach a log.
export async function tryPlaid(clientId: string, secret: string, mode: "production" | "sandbox"): Promise<Try> {
  const client = new PlaidApi(new Configuration({ basePath: PlaidEnvironments[mode], baseOptions: { timeout: 15000, headers: { "PLAID-CLIENT-ID": clientId, "PLAID-SECRET": secret } } }));
  try {
    await client.institutionsGet({ count: 1, offset: 0, country_codes: ["US" as never] });
    return { ok: true };
  } catch (e) {
    const err = e as { response?: { data?: { error_code?: string } } };
    if (!err.response) return { ok: false, code: null, offline: true };
    return { ok: false, code: err.response.data?.error_code ?? null };
  }
}

export async function detectPlaid(clientId: string, secret: string) {
  const [prod, sandbox] = await Promise.all([tryPlaid(clientId, secret, "production"), tryPlaid(clientId, secret, "sandbox")]);
  return { prod, sandbox };
}

export async function checkAkahu(env: Record<string, string | undefined>) {
  const tok = akahuTokens(env);
  if (!tok) return null;
  try {
    await akahuGet(tok, "/me");
    return { ok: true, message: "Connected. Anyone signed in to this Bagman sees the banks on that Akahu login." };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "Akahu didn't accept these keys." };
  }
}

// AI rows come from the provider layer. The CLI-session agent adds aiProviders(); until then, map the old list.
async function aiRows(): Promise<AiRow[]> {
  const fn = (llmConfig as Record<string, unknown>).aiProviders;
  if (typeof fn === "function") return ((await (fn as () => AiRow[] | Promise<AiRow[]>)()) ?? []) as AiRow[];
  return (await providers()).map((p) => ({ id: p.id, label: p.label, ready: p.ready, reason: p.ready ? undefined : p.reason }));
}

export async function setupStatus(signedIn: boolean): Promise<SetupStatus> {
  const env = currentEnv();
  const [bank, ai, local, akahu] = await Promise.all([checkPlaid(env), aiRows(), probeLocal(), checkAkahu(env)]);

  const plaidSection: Section = {
    id: "plaid", kind: "more",
    title: "US and Canadian banks (Plaid)",
    what: "Start with Plaid's test banks: free, with made-up money. Switch to your real banks whenever you like.",
    status: bank?.ok ? "done" : bank ? "error" : "optional",
    note: bank?.message,
    steps: [
      ["Make a free account at ", { href: "https://dashboard.plaid.com/signup", label: "plaid.com" }, ", then open ", { href: "https://dashboard.plaid.com/developers/keys", label: "Developers → Keys" }, "."],
      ["Copy the client ID and a secret: Production for your real banks, Sandbox for pretend ones. Paste them below and press Save."],
    ],
    fields: fields(env, ["PLAID_CLIENT_ID", "PLAID_SECRET", "PLAID_ENV"], { PLAID_ENV: { options: ["sandbox", "production"] } }),
  };

  const akahuSection: Section = {
    id: "akahu", kind: "more",
    title: "New Zealand banks (Akahu)",
    what: "Akahu reads NZ bank accounts. A free personal app covers the banks on your own Akahu login.",
    status: akahu?.ok ? "done" : akahu ? "error" : "optional",
    note: akahu?.message,
    steps: [
      ["Sign up at ", { href: "https://my.akahu.nz", label: "my.akahu.nz" }, " and connect your banks."],
      ["Open Developers there, create a personal app and copy both tokens."],
    ],
    fields: fields(env, ["AKAHU_APP_TOKEN", "AKAHU_USER_TOKEN"], { AKAHU_APP_TOKEN: { placeholder: "app_token_…" }, AKAHU_USER_TOKEN: { placeholder: "user_token_…" } }),
  };
  const enableSection: Section = {
    id: "enablebanking", kind: "more",
    title: "UK and European banks (Enable Banking)",
    what: "People pick their bank and approve on the bank's own page. Restricted mode covers accounts you link yourself. Other people's accounts need a contract with Enable Banking.",
    status: isSet(env.ENABLE_BANKING_APP_ID) && isSet(env.ENABLE_BANKING_PRIVATE_KEY) ? "done" : "optional",
    steps: [
      ["Sign up at ", { href: "https://enablebanking.com/sign-in/", label: "enablebanking.com" }, " and register an application."],
      [`Add this as the application's redirect URL: http://localhost:3000/api/bank/connect/enablebanking/callback`],
      ["Copy the application ID and paste its private key below."],
    ],
    fields: fields(env, ["ENABLE_BANKING_APP_ID", "ENABLE_BANKING_PRIVATE_KEY"]),
  };
  const basiqSection: Section = {
    id: "basiq", kind: "more",
    title: "Australian banks (Basiq)",
    what: "People approve on Basiq's own page. The sandbox is free with test banks. Real banks may need accreditation or a partner under Australia's Consumer Data Right, so ask Basiq.",
    status: isSet(env.BASIQ_API_KEY) ? "done" : "optional",
    steps: [
      ["Create an API key at ", { href: "https://dashboard.basiq.io", label: "dashboard.basiq.io" }, "."],
      [`In Basiq's dashboard, set the return address to http://localhost:3000/api/bank/connect/basiq/callback`],
    ],
    fields: fields(env, ["BASIQ_API_KEY"]),
  };
  const belvoSection: Section = {
    id: "belvo", kind: "more",
    title: "Brazilian banks (Belvo)",
    what: "Open Finance consent on Belvo's page. People enter their CPF and name first, as Brazil requires. Belvo requires a link to your terms. Production keys come from Belvo support.",
    status: isSet(env.BELVO_SECRET_ID) && isSet(env.BELVO_SECRET_PASSWORD) && isSet(env.BELVO_TERMS_URL) ? "done" : "optional",
    steps: [["Sign up at ", { href: "https://developers.belvo.com", label: "belvo.com" }, " and create sandbox keys under Developer Tools, API Keys."]],
    fields: fields(env, ["BELVO_SECRET_ID", "BELVO_SECRET_PASSWORD", "BELVO_TERMS_URL", "BELVO_ENV"]),
  };

  // Step 3 is the bank feed for where they live (BAGMAN_COUNTRY, asked on this step). No feed there: import a statement.
  // Installs from before the country question keep a working feed as step 3.
  const saved = isSet(env.BAGMAN_COUNTRY) ? env.BAGMAN_COUNTRY! : "";
  const home = saved ? countryOf(saved) : bank?.ok ? countryOf("US") : akahu?.ok ? countryOf("NZ") : null;
  const feeds = [plaidSection, akahuSection, enableSection, basiqSection, belvoSection];
  const homeFeed = feeds.find((f) => f.id === home?.providers[0]);
  const bankStep: Section = !home
    ? { id: "country", kind: "required", title: "Connect banks", what: "Pick where you live. Bagman shows the banks you can link there.", status: "todo", country: "" }
    : homeFeed
      ? { ...homeFeed, kind: "required", title: "Connect banks", what: homeFeed === plaidSection ? homeFeed.what : `${homeFeed.title}. ${homeFeed.what}`, status: homeFeed.status === "optional" ? "todo" : homeFeed.status, country: saved }
      : { id: "country", kind: "required", title: "Connect banks", what: `No bank feed for ${home.name} yet. After you sign in, import a statement from your bank.`, status: "done", country: saved };

  const aiSection: Section = {
    id: "ai", kind: "ai",
    title: "Connect your AI (optional)",
    what: "Ask questions about your money with the AI app you already use. No API keys. You can also do this later.",
    status: ai.some((p) => p.ready && p.id !== "local") ? "done" : "todo",
    note: ai.filter((p) => p.ready && p.id !== "local").map((p) => p.label).join(", ").replace(/(.+)/, "$1 ready") || undefined,
    providers: ai.filter((p) => p.id !== "local"),
  };

  const localRow = ai.find((p) => p.id === "local");
  const more: Section[] = [
    {
      id: "local", kind: "more",
      title: "Local model (private, free)",
      what: "Runs an AI model on this computer with Ollama. Slower, but nothing leaves your machine.",
      status: localRow?.ready ? "done" : "optional",
      note: localRow?.ready ? "Ready." : local.reachable ? "Ollama is running but has no models yet." : undefined,
      steps: localRow?.ready
        ? undefined
        : local.reachable
          ? [["Download a model (a few GB) with the command below, then press Check again."]]
          : [["Install ", { href: "https://ollama.com/download", label: "Ollama" }, " and open it."], ["Download a model with the command below, then press Check again."]],
      command: localRow?.ready ? undefined : "ollama pull llama3.1",
      fields: fields(env, ["LOCAL_LLM_BASE_URL", "LOCAL_LLM_MODEL"], { LOCAL_LLM_BASE_URL: { placeholder: "http://localhost:11434/v1" }, LOCAL_LLM_MODEL: { placeholder: "llama3.1" } }),
    },
    ...feeds.filter((f) => f !== homeFeed),
    {
      id: "devlogin", kind: "more",
      title: "Skip sign-in while testing",
      what: "Adds a Skip login button on this computer only. It never works in a deployed build.",
      status: isSet(env.DEV_LOGIN_EMAIL) ? "done" : "optional",
      fields: fields(env, ["DEV_LOGIN_EMAIL"], { DEV_LOGIN_EMAIL: { placeholder: "you@example.com" } }),
    },
    cardReferralSection(),
  ];

  const required = [bankStep];
  const gate = writeAllowedBasics();
  return { sections: [...required, aiSection, ...more], ready: required.every((s) => s.status === "done"), canWrite: gate.ok, writeNote: gate.reason };
}

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function writeAllowedBasics(): { ok: boolean; reason?: string } {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_SETUP_WRITES !== "1") return { ok: false, reason: "Keys for this site are set where it's hosted, such as your Vercel project's environment variables." };
  return { ok: true };
}

/** Anyone signed in yet? Until then a wrong key can be fixed without a sign-in, which that wrong key would block. Bad keys count as nobody. */
export async function hasUsers() {
  if (!supabaseReady()) return false;
  const { createAdminClient } = await import("@/utils/supabase/admin");
  const { data, error } = await createAdminClient().auth.admin.listUsers({ perPage: 1 });
  return !error && data.users.length > 0;
}

/** Whether keys can be saved from the browser right now, and why not. */
export const canWriteEnv = () => writeAllowedBasics();

// Gate for POST /api/setup/env. Writing secrets to disk: every check must pass.
// ponytail: Host/Origin are client-supplied; the real fence is the dev server listening on 127.0.0.1 only (package.json "dev").
export async function writeGate(req: Request): Promise<string | null> {
  const basics = writeAllowedBasics();
  if (!basics.ok) return basics.reason!;
  if (!LOOPBACK.test(req.headers.get("host") ?? "")) return "Keys can only be saved from this computer (localhost).";
  if (!sameOrigin(req)) return "Request didn't come from this page.";
  if (!req.headers.get("content-type")?.startsWith("application/json")) return "Bad request.";
  return null;
}

/** The request came from a page on this site: Origin matches Host, and the browser didn't flag it cross-site. */
export function sameOrigin(req: Request) {
  const host = req.headers.get("host") ?? "";
  const origin = req.headers.get("origin");
  try {
    if (!origin || new URL(origin).host !== host) return false;
  } catch {
    return false;
  }
  const site = req.headers.get("sec-fetch-site");
  return !site || site === "same-origin";
}

/** The page request came from this computer: the same Host check writeGate uses for saving keys. */
export async function fromLocalhost() {
  const { headers } = await import("next/headers");
  return LOOPBACK.test((await headers()).get("host") ?? "");
}

// Who may see setup status: a signed-in user, or anyone on localhost while developing
// (before the database is up nobody can sign in). Responses never contain key values.
export async function setupAccess() {
  const { headers } = await import("next/headers");
  let signedIn = false;
  if (supabaseReady()) {
    const { createClient } = await import("@/utils/supabase/server");
    signedIn = !!(await (await createClient()).auth.getUser()).data.user;
  }
  const host = (await headers()).get("host") ?? "";
  const localDev = (process.env.NODE_ENV !== "production" || process.env.ALLOW_SETUP_WRITES === "1") && LOOPBACK.test(host);
  return { allowed: signedIn || localDev, signedIn };
}
