# Bagman

See where your money goes, get a plan for it, and ask your own AI about it. Your bank data stays in Bagman's own built-in database, on your own computer. No Supabase, no Docker, no cloud database.

Bagman started from an MIT-licensed project by NextWork; their notice is kept in `LICENSE`. Its desktop app refuses outside connections except Plaid, an AI you connect and its own update check on GitHub, which you can turn off.

## The desktop app (Windows)

`desktop/` holds the Windows app: one window, a tray icon, its own database (no Docker), bank sync every few hours, bill reminders the day before, a daily backup and what's left this month in the tray.

```bash
cd desktop && npm install && npm run dist
```

Before the first build, put `postgrest.exe` in `desktop/vendor/postgrest` (which release and its hash are in `SOURCE.txt` there). That writes a zip to `desktop/dist`. Unzip it anywhere and open `Bagman.exe`. On first start it sets up its own database, then asks for your Plaid keys on the setup page.

Data lives in `%APPDATA%\Bagman`: the database, settings, keys (locked to your Windows sign-in), logs and daily backups.

**Outside connections:** Bagman's server only talks to `plaid.com` and `openrouter.ai`; the app itself only reaches `github.com` for its update check. Anything else is refused and written to the log as `[blocked]`. To allow another host, add it to `allowHosts` in `%APPDATA%\Bagman\settings.json`.

### Installing it (for someone you're sharing it with)

1. Download `Bagman-<version>-win.zip` from the latest release on this repo's Releases page.
2. Unzip it anywhere you like, for example your Downloads or Documents folder, and open `Bagman.exe` in it.
3. The first time, Windows may say **"Windows protected your PC"**, because Bagman isn't signed with a paid code-signing certificate. Click **More info**, then **Run anyway**. You only see this once: updates Bagman downloads itself don't trigger it.
4. Bagman sets up its own database, then shows the setup page.

Your data isn't in that folder, so moving or replacing the folder never touches it.

### Updates

About two minutes after it starts, and then twice a day, Bagman asks this repo's GitHub Releases for a newer version. That's the only thing it asks: no account, no token, nothing about you or your money is sent. When one is found it downloads in the background, and the tray shows **Restart to update to x.y.z**. Choosing it backs up your data, closes Bagman, swaps in the new version, keeps the last version beside it as `<folder>-before-<version>`, and opens Bagman again. If anything goes wrong, the last version is put back.

Every release is signed. The app holds only the public key (`desktop/build/update-key.pem`); a release that isn't signed with the matching private key, or whose zip doesn't match its signed size and hash, is refused. Turn checking off with **Check for updates on its own** in the tray, or check by hand with **Check for updates**. A build with no repo named in `desktop/package.json` (`"bagman": { "updateRepo": "owner/name" }`) or no public key never checks.

### Making a release

Releases are built and signed by GitHub (`.github/workflows/release.yml`). Raise `version` in `desktop/package.json`, commit, and push a tag `v<version>`: the workflow runs the tests, builds the Windows zip, signs it and publishes the release with its three files.

The private signing key lives only in the repository secret `BAGMAN_UPDATE_KEY`; the matching public key is `desktop/build/update-key.pem`. To make a key pair without writing the private key to a file, see `node scripts/release.mjs` (`keygen` writes it to a folder you choose, for signing by hand with `sign <file>`). Without the private key, people have to download the next version by hand. The repo has to be public for the app to read its releases without a token.

## Changing it

Open the folder and tell your AI app what you want (`claude`, `codex` or `opencode`). `CLAUDE.md` holds the privacy rules. `cd desktop && npm run prepare-app && npm start` runs your changes in the app.

## Banks

Plaid (US, Canada), Akahu (New Zealand), Enable Banking (UK, Europe), Basiq (Australia), Belvo (Brazil), each with keys on the Setup page. Anywhere else, import a CSV, OFX, QIF or PDF statement. In Plaid test mode, use username `user_good` and password `pass_good`.

## How AI stays private

Every AI path goes through one gate. A cloud model gets a summary: rounded amounts, names replaced by tokens. Full detail goes only to a local model. You can turn AI off in Settings. Each answer runs with no way to change your data.

## Tests

- Desktop: `cd desktop && node --test --test-concurrency=1 test/*.test.cjs` (set `BAGMAN_TEST_POSTGREST` to a PostgREST binary for the end-to-end test).
- App: `node src/lib/<name>.test.ts` for each unit test.

## Licence

MIT. Bagman's changes are under the same licence; NextWork's notice stays in `LICENSE`.
