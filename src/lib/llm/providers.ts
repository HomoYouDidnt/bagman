import "server-only";
import OpenAI from "openai";
import { aiProviders, localBase, probeLocal, type ProviderInfo } from "@/lib/llm/config";
import { OPENROUTER_FREE } from "@/lib/llm/models";
import { keyOf, openRouterClient, openRouterInfo } from "@/lib/llm/openrouter";

export type { ProviderId, ProviderInfo } from "@/lib/llm/config";
export { aiProviders, probeLocal };
/** @deprecated use aiProviders */
export const providers = aiProviders;

// Ollama / LM Studio speak the OpenAI API locally; the key is ignored.
export const localClient = () => new OpenAI({ apiKey: "local", baseURL: localBase() });


/** What this user can pick: their OpenRouter connection, plus the AI apps and local model on this computer. */
export async function providersFor(userId: string, fresh = false): Promise<ProviderInfo[]> {
  const [key, here] = await Promise.all([keyOf(userId).catch(() => null), aiProviders(fresh)]);
  return [openRouterInfo(!!key), ...here];
}

/** The client and model for a provider that speaks the OpenAI API: OpenRouter (their key) or the local model. */
export async function compatRun(provider: { id: string; use?: string; model: string | null }, userId: string) {
  if (provider.id !== "openrouter") return { client: localClient(), model: provider.model! };
  const key = await keyOf(userId);
  if (!key) throw new Error("OpenRouter isn't connected");
  return { client: openRouterClient(key), model: provider.use ?? OPENROUTER_FREE };
}
