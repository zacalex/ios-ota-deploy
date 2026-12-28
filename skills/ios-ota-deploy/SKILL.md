---
name: ios-ota-deploy
description: Deploy signed iOS, CarPlay, and WidgetKit physical-device builds remotely Over-The-Air (OTA) via Apple itms-services:// and Cloudflare Workers — passcode-protected HMAC tickets, automatic 20 MiB multi-chunk streaming (>25 MiB IPAs without R2), no VPN, and no TestFlight wait.
---

# iOS Remote Over-The-Air (OTA) Deploy (`v1.1.0`)

Deliver signed iOS, CarPlay, and WidgetKit development builds directly to a registered physical iPhone over HTTPS using Apple's `itms-services://` manifest installer and Cloudflare Workers + Static Assets (\$0 free tier, no R2 bucket, no VPN/Tailscale client).

- **Zero `25 MiB` IPA Ceiling:** IPAs `> 24 MiB` automatically split into `20 MiB` static chunks (`*.part-0000`, …) and stream through `worker/index.ts` with HTTP `HEAD` + `206 Partial Content` (`Range`) support.
- **Passcode + Ephemeral HMAC-SHA256 Tickets:** `runWorkerFirst: true` blocks all direct static asset access; `GET /<TOKEN>/` shows a passcode lock screen with zero install URLs, sets a 15-min `HttpOnly; Secure; SameSite=Strict` cookie upon unlock, and mints 10-min HMAC-SHA256 tickets for cookie-less iOS `installd`.

Strictly **never commit or log** URL tokens (`ota_token.txt`), passcodes (`ota_passcode.txt`), signing secrets (`ota_signing_secret.txt`), `ota_secrets.json`, Cloudflare credentials, provisioning profiles, or personal device IDs in tracked documentation.

## 1. When to Use & Prerequisites
- Use when `xcrun devicectl` or `xcodebuild` fails with `CoreDeviceError 1011 (This device is not currently reachable)`, when the iPhone is unplugged/remote, or when skipping TestFlight processing delays for fast device testing.
- **Signing:** Standard `"Apple Development"` certificate (`CODE_SIGN_STYLE = Automatic`) works — `Apple Distribution` is **not** required.
- **Registered Device & Developer Mode:** Target physical iPhone UDID must be included in `ProvisionedDevices` of `embedded.mobileprovision` for the main `.app` **and every embedded `.appex`** (e.g., WidgetKit extensions). Developer Mode must be enabled on the iPhone.
- **Xcode Path:** Always run Xcode CLI tools with `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`.
- **Cloudflare CLI:** Authenticated `cf` CLI (`^1.4.0`) with a custom domain zone on Cloudflare.

## 2. Project Setup
Copy the template files from this plugin/skill's `templates/` directory into `<ios-project>/scripts/`:

```text
<ios-project>/scripts/
  ota/
    package.json
    vite.config.ts
    cloudflare.config.ts
    tsconfig.json
    worker/index.ts
    tests/worker.test.mjs
  make_qr.swift
  publish_ota.sh
```

Ensure `<repo>/.gitignore` ignores:
- `.build/` and `.build*/`
- `*.xcarchive`, `*.ipa`, `*.mobileprovision`
- `ota_token.txt`, `ota_passcode.txt`, `ota_signing_secret.txt`, `ota_secrets.json`
- `node_modules/` and `.cloudflare/`

Make the script executable: `chmod +x scripts/publish_ota.sh`.

### Environment Variables
Pass via shell environment or update defaults at the top of `scripts/publish_ota.sh`:

| Variable | Example | Description |
| :--- | :--- | :--- |
| `APP_NAME` | `MyApp` | `.app` bundle & `.xcodeproj` base name |
| `SCHEME` | `MyApp` | Xcode scheme to archive |
| `CONFIGURATION` | `Release` / `CarPlayDevice` | Build configuration carrying required entitlements |
| `APPLE_TEAM_ID` | `ABCDE12345` | 10-character Apple Developer Team ID |
| `TARGET_UDID` | `00008110-...` | Registered physical iPhone UDID |
| `CF_ACCOUNT_ID` | `...` | Cloudflare Account ID |
| `OTA_DOMAIN` | `ota.example.com` | Custom HTTPS domain on Cloudflare |
| `OTA_WORKER_NAME` | `ios-ota-installer` | Cloudflare Worker name |
| `OTA_PASSCODE` | *(optional)* | Override generated 8-char passcode (persisted in `.build/ota_passcode.txt`) |
| `REQUIRED_ENTITLEMENTS` | `com.apple.developer.carplay-driving-task,group.com.example.MyApp` | Optional comma-separated entitlements verified on `.app` |

> **Multi-app note:** `cf deploy` replaces the Worker's static asset bundle. To host multiple apps simultaneously on one domain, stage each app under its own `/<TOKEN>/` subdirectory inside a shared dist directory before deploying, or assign each app its own subdomain.

## 3. Execution Pipeline (`./scripts/publish_ota.sh`)
1. **Secrets Persistence (`chmod 600`, gitignored):** Generates/reuses `.build/ota_token.txt` (128-bit hex), `.build/ota_passcode.txt` (8-char alphanumeric or `$OTA_PASSCODE`), and `.build/ota_signing_secret.txt` (256-bit hex). Writes `.build/ota_secrets.json` in JSON format to avoid dotenv `$VAR` expansion issues.
2. **Archive:** Runs `xcodebuild archive -destination 'generic/platform=iOS' -allowProvisioningUpdates`.
3. **Multi-Bundle Preflight:** Verifies required entitlements via `codesign -d --entitlements - --xml` and asserts `$TARGET_UDID` exists in `embedded.mobileprovision` on the main `.app` **and** every `PlugIns/*.appex`.
4. **Export (`method=debugging`):** Generates `.build/ExportOptions-OTA.plist` using `method = debugging` (`development` is deprecated), `destination = export`, `thinning = <none>`, `compileBitcode = false`, and a `manifest` dictionary with a cache-busted `<APP_NAME>-b<BUILD>-<UTC_TS>.ipa` URL.
5. **Template + Auto-Chunking (`.build/ota-dist/`):**
   - Converts `manifest.plist` into `manifest.template.plist` with `__APP_URL__`, `__ICON_57_URL__`, `__ICON_512_URL__` placeholders (Worker replaces them with XML-escaped `&amp;sig=` signed URLs). Validates with `plutil -lint`.
   - Keeps IPAs `<= 24 MiB` as a single file; automatically splits IPAs `> 24 MiB` into `20 MiB` chunks (`*.part-0000`, …) and writes `build.json` chunk offsets.
   - Generates `qr.png` via `make_qr.swift` and resizes `icon-57.png` / `icon-512.png` with `sips`. Creates **no** static `index.html`.
6. **Deploy:** Runs `npx cf deploy --dry-run` followed by `npx cf deploy --secrets-file "$SECRETS_JSON" --message "OTA Build ${BUILD} (${TS})"`.

## 4. Post-Deploy Verification & Agent Handoff
Verify the live endpoints with `curl` (never print or commit tokens or passcodes into tracked files):
- `GET https://<OTA_DOMAIN>/` → HTTP **`404`**
- `GET https://<OTA_DOMAIN>/<TOKEN>/build.json` → HTTP **`404`**
- `GET https://<OTA_DOMAIN>/<TOKEN>/<IPA_NAME>` (unsigned) → HTTP **`403`**
- `GET https://<OTA_DOMAIN>/<TOKEN>/manifest.plist` (unsigned) → HTTP **`403`**
- `GET https://<OTA_DOMAIN>/<TOKEN>/` (locked) → HTTP **`200`** (Passcode form only; zero `itms-services://`, `.plist`, or `.ipa` strings)
- Unlocked via passcode → `itms-services://` works with cookie-less `installd` fetching signed `manifest.plist` (`application/xml`, `&amp;sig=`) and streaming `.ipa` (`200` / `206 Partial Content`).

In **Google Antigravity**, copy `.build/ota-dist/<TOKEN>/qr.png` into the conversation's artifact directory so the user can scan it directly from the Artifacts pane, and note that their passcode is stored locally in `.build/ota_passcode.txt`. Remind the user to open the URL in **Safari** (not an in-app browser) on their registered iPhone.
