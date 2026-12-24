# Bagman

Bagman shows where your money goes, makes a plan for it, and lets you ask your own AI about it. Your bank data stays in Bagman's built-in database, on your own computer. There's no cloud database, and nothing is sent anywhere you didn't choose.

Based on broke by NextWork (MIT).

## The desktop app (Windows)

`desktop/` holds the Windows app: one window, a tray icon, its own database (no Docker), bank sync every few hours, bill reminders the day before, a daily backup and what's left this month in the tray.

```bash
cd desktop && npm install && npm run dist
```

Before the first build, put `postgrest.exe` in `desktop/vendor/postgrest` (which release and its hash are in `SOURCE.txt` there). That writes a zip to `desktop/dist`. Unzip it anywhere and open `Bagman.exe`. On first start it sets up its own database, then asks for your Plaid keys on the setup page.

Data lives in `%APPDATA%\Bagman`: the database, settings, keys (locked to your Windows sign-in), logs and daily backups.

**Outside connections.** Bagman refuses every outside host except these, and writes anything else to the log as `[blocked]`:

- `plaid.com`: bank data, Plaid Link and bank logos.
- `openrouter.ai`: only once you connect OpenRouter. It gets the summary only (see below).
- `oauth2.googleapis.com` and `gmail.googleapis.com`: only once you connect Gmail in Settings, to read receipts.
- `github.com` (and GitHub's download hosts): the app's update check. Turn it off in the tray.
- This computer and your home network: Bagman's own servers and a local model.

The other bank feeds (Akahu, Enable Banking, Basiq, Belvo) need their host added first: put it in `allowHosts` in `%APPDATA%\Bagman\settings.json`. Next.js's usage reporting is off everywhere (`scripts/next.mjs` for `npm run dev`, `build` and `start`), and the Figtree font ships in the app (`src/fonts`), so no page load or build fetches it.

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

The private signing key lives only in the repository secret `BAGMAN_UPDATE_KEY`; the matching public key is `desktop/build/update-key.pem`. To make a key pair without writing the private key to a file, see `desktop/scripts/release.mjs` (`keygen` writes it to a folder you choose, for signing by hand with `sign <file>`). Without the private key, people have to download the next version by hand. The repo has to be public for the app to read its releases without a token.

## Changing it

Open the folder and tell your AI app what you want (`claude`, `codex` or `opencode`). `CLAUDE.md` holds the privacy rules. `npm install`, then `cd desktop && npm install && npm run prepare-app && npm start` runs the changes in the app.

## Banks

Plaid (US, Canada), Akahu (New Zealand), Enable Banking (UK, Europe), Basiq (Australia), Belvo (Brazil), each with keys on the Setup page. Anywhere else, import a CSV, OFX, QIF or PDF statement. In Plaid test mode, use username `user_good` and password `pass_good`.

## How AI stays private

Every AI path goes through one gate. A cloud model gets a summary: rounded amounts, names replaced by tokens. Full detail goes only to a local model, and a local model's address has to be on this computer or your home network (Bagman refuses any other). You can turn AI off in Settings. Each answer runs with no way to change your data.

## Tests

- Desktop: `cd desktop && node --test --test-concurrency=1 test/*.test.cjs` (set `BAGMAN_TEST_POSTGREST` to a PostgREST binary for the end-to-end test).
- App: `node src/lib/<name>.test.ts` for each unit test.

## Licence

MIT, in `LICENSE`, which keeps NextWork's original notice. Bundled with it: PostgREST (MIT, `desktop/vendor/postgrest/LICENSE`) and the Figtree font (SIL Open Font License 1.1, `src/fonts/OFL.txt`).
