# Bagman

Personal finance app. Next.js 15 (app router) inside an Electron desktop app, with its own built-in Postgres (row-level security), Plaid and other bank feeds.

There is no Supabase service. The desktop app (`desktop/`) runs its own Postgres, PostgREST and a small sign-in service, behind a local gateway that speaks Supabase's API. The app talks to it with the `@supabase/supabase-js` client library, which is only a client: it reaches nothing but that local gateway. The `NEXT_PUBLIC_SUPABASE_*` and `SUPABASE_*` names are what that library expects; the desktop app sets them every start and no page can change them.

## Rules for any change

- **Bank data stays private.** Every AI path goes through `src/lib/llm/gate.ts`. A cloud model gets the summary only: rounded amounts, names replaced by tokens. Full detail goes only to a local model. Never add another path.
- **No AI API keys.** AI runs on the person's own signed-in app (Claude Code, Codex, Gemini CLI, opencode), a local model, or their OpenRouter sign-in.
- **A local model is local.** Its address must be on this computer or the home network (`src/lib/llm/local-address.ts`), because it gets full detail.
- **Nothing phones home.** Next.js runs through `scripts/next.mjs` (usage reporting off), fonts ship in `src/fonts`, and outside hosts are only the ones in `desktop/lib/outbound.cjs`. `src/lib/no-phone-home.test.ts` checks the first two.
- **Every table has row-level security.** Secrets like `plaid_items.access_token` have no policies, so only the server's secret key reads them.
- **Advice depends on country.** Use `countryOf` and the tax modules in `src/lib/countries.ts`. Never assume the US.
- **Never show test data to someone on real banks.**
- **Tests use throwaway `@bagman.test` users**, created and deleted with the admin client. Never read a real person's rows to test.

## Writing

Sentence case. Plain short sentences. No em dashes.

## Working here

- Run it: `cd desktop && npm run prepare-app && npm start`. Keys go in on the setup page.
- Database changes: add the next numbered file in `supabase/migrations/`. It applies on the next start.
- Checks: `npm run lint`, `npx tsc --noEmit`, and pure libraries with `node src/lib/<name>.test.ts`.
- `desktop/test/e2e-postgrest.test.cjs` runs the real app on a throwaway database.
- Never point the app at an outside database or add a Supabase service back; `src/lib/no-supabase.test.ts` checks for it.
