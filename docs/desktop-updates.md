# Desktop updates with admin approval

Luczor installations on Windows, Linux (DEB) and macOS update themselves from
releases that an administrator published in the admin area. A build that was
only uploaded is a **draft** and invisible to every client.

```
GitHub Actions "Desktop release (draft)"
  └─ builds and signs Windows NSIS, Linux DEB, macOS app for Apple Silicon
  └─ uploads them as a draft (API key with ability desktop.releases.write)
Admin area → Desktop-Versionen
  └─ "Freigeben" with mode "Anbieten" or "Automatisch"   ← only this makes it visible
Server
  └─ broadcasts desktop.release.published to all devices (Reverb)
Luczor app
  └─ checks at start, every 6 hours and on that broadcast
  └─ downloads, verifies the signature, installs, restarts
```

## One-time setup

1. **Signing key.** On a trusted machine run `pnpm tauri signer generate -w luczor-updater.key`
   and choose a password. Keep the private key and password in a password manager
   and an offline backup. If the key is lost, installed apps can no longer verify
   any update and must be reinstalled manually.
2. **GitHub repository settings** (Settings → Secrets and variables → Actions):
   - Secrets: `TAURI_SIGNING_PRIVATE_KEY` (content of `luczor-updater.key`),
     `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, `LUCZOR_RELEASE_UPLOAD_TOKEN`.
   - Variable: `LUCZOR_UPDATER_PUBKEY` (content of `luczor-updater.key.pub`, one line).
   - Optional variable: `LUCZOR_VOICE_MANIFEST_PUBLIC_KEY_B64` (same value as the local
     `.env.voice`). The local-model signing key is intentionally not pinned; the app
     fetches it over HTTPS, so no variable is needed for it.
3. **Upload token.** In the admin area create an API key for a technical admin
   account with only the ability `desktop.releases.write` and store it as
   `LUCZOR_RELEASE_UPLOAD_TOKEN`. Device keys never receive this ability.
4. **Server.** Deploy `admin_api_app` and run its migrations. Release files are
   stored outside the web root in `storage/app/private/desktop-releases`
   (`LUCZOR_DESKTOP_RELEASES_DIRECTORY`); each version needs about 0.5 GB.
   Signed download links depend on `APP_URL` and the proxy configuration; verify
   one download after the first release.

Builds without `LUCZOR_UPDATER_PUBKEY` (local test builds, development) have the
updater switched off. The `Luczor Local Test` identity never updates itself.

## Releasing a version

```sh
pnpm bump 2.9.7
git commit -am "release 2.9.7"
git tag -a v2.9.7 -m "Änderungshinweise für die App"
git push --follow-tags
```

1. Pushing the tag `vX.Y.Z` starts **Desktop release (draft)** automatically. The
   tag must equal the version in `package.json`, and the version must be above
   every earlier `v*` tag, otherwise the build stops before compiling.
2. The tag message becomes the release notes (a tag without message: no notes;
   they can be added in the admin area). About 25 minutes later the draft with all
   platforms appears under **Desktop-Versionen**.
3. Admin area → **Desktop-Versionen**: check the platforms, adjust the notes,
   choose the mode and click **Freigeben**. Only this step reaches the apps.

Ordinary commits never trigger a build. The workflow can still be started by hand
(Actions → Desktop release (draft) → Run workflow) for a branch, with notes as input;
then tag the delivered commit afterwards so the version check knows about it.

Local fallback (e.g. a Windows build made on a workstation): build with
`pnpm tauri build --bundles nsis --config src-tauri/tauri.updater.conf.json --config src-tauri/tauri.updater-key.conf.json`
(the second file contains only `{"plugins":{"updater":{"pubkey":"<content of luczor-updater.key.pub>"}}}` and is ignored by git)
with `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` and
`LUCZOR_UPDATER_PUBKEY` set, then upload the bundle and its `.sig`:

```sh
LUCZOR_RELEASE_UPLOAD_TOKEN=... node scripts/upload-desktop-release.mjs \
  --artifact windows-x86_64-nsis=src-tauri/target/release/bundle/nsis/Luczor_X.Y.Z_x64-setup.exe
```

## Modes and behaviour in the app

|             | Anbieten (`offer`)                                                                                                                                                                                                              | Automatisch (`auto`)                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Windows     | notice; **Installieren und neu starten** quits gracefully, the NSIS installer runs with a progress bar (no UAC, per-user install) and restarts Luczor. **Später** keeps the download and installs at the next tray **Beenden**. | downloads in the background, installs at the next tray **Beenden**, or earlier when no job runs and the app was unused for 15 minutes. |
| Linux (DEB) | notice; **Jetzt installieren** runs `pkexec apt-get install`, which asks once for the administrator password and also installs new dependencies. Luczor keeps running and then offers **Jetzt neu starten**.                    | downloads in the background, then waits for **Jetzt installieren**, because the password prompt must follow a user action.             |
| macOS       | notice; **Jetzt installieren** replaces the app bundle, then **Jetzt neu starten**.                                                                                                                                             | downloads and installs in the background, restarts when no job runs and the app is idle.                                               |

Running chats, agents and workflows are never interrupted by an automatic step.
A restart always goes through the same graceful path as the tray menu **Beenden**.

**Withdrawing** a release stops further distribution; already updated apps keep
the version (the app only accepts higher versions). Ship a fix as a new version.

## Security properties

- Every bundle is verified against the compiled-in minisign public key before it
  is installed; the HTTPS download alone is not trusted.
- The update check uses the device key; the download uses a signed, time-limited
  URL issued with that check. Draft and withdrawn releases are never served.
- The app ignores updates for development builds, test identities and installation
  types the server does not distribute (AppImage, RPM, MSI).

## Known limits

- macOS is built for Apple Silicon only. Intel Macs are never offered an update
  until an `x86_64-apple-darwin` job (platform `darwin-x86_64-app`) is added.
- macOS builds are not signed with an Apple Developer ID and not notarized.
  First installs need the usual Gatekeeper confirmation; in-place updates were
  not yet tested on a Mac.
- Windows installers carry no Authenticode signature yet; SmartScreen may warn on
  a manual first install. The production readiness gate still requires the
  Windows certificate secrets.
- Several devices behind one IP address share the download rate limit
  (120 downloads per minute).
