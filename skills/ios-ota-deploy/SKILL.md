---
name: ios-ota-deploy
description: Deploy signed iOS, CarPlay, and WidgetKit physical-device builds remotely Over-The-Air (OTA) via Apple itms-services:// and Cloudflare Workers Static Assets — no VPN, no R2 bucket, and no TestFlight wait.
---

# iOS Remote Over-The-Air (OTA) Deploy

Deliver signed iOS, CarPlay, and WidgetKit development builds directly to a registered physical iPhone over HTTPS using Apple's `itms-services://` manifest installer and Cloudflare Workers Static Assets (\$0 free tier, no Worker script, no R2 bucket, no VPN/Tailscale client).

Strictly **never commit or log** secret URL tokens (`ota_token.txt`), Cloudflare credentials, provisioning profiles, or personal device IDs in tracked documentation.

## 1. When to Use & Prerequisites
- Use when `xcrun devicectl` or `xcodebuild` fails with `CoreDeviceError 1011 (This device is not currently reachable)`, when the iPhone is unplugged/remote, or when skipping TestFlight processing delays for fast device testing.
- **Signing:** Standard `"Apple Development"` certificate (`CODE_SIGN_STYLE = Automatic`) works — `Apple Distribution` is **not** required.
- **Registered Device & Developer Mode:** Target physical iPhone UDID must be included in `ProvisionedDevices` of `embedded.mobileprovision` for the main `.app` **and every embedded `.appex`** (e.g., WidgetKit extensions). Developer Mode must be enabled on the iPhone.
- **Xcode Path:** Always run Xcode CLI tools with `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`.
- **File Size Cap:** Cloudflare Workers Static Assets allows up to **25 MiB per file**. For larger IPAs, switch `appURL` to Cloudflare R2 (or another HTTPS binary host).
- **Cloudflare CLI:** Authenticated `cf` CLI (`^1.4.0`) with a custom domain zone on Cloudflare.

## 2. Project Setup
Copy the template files from this plugin/skill's `templates/` directory into `<ios-project>/scripts/`:

```text
<ios-project>/scripts/
  ota/
    package.json
    cloudflare.config.ts
  make_qr.swift
  publish_ota.sh
```

Ensure `<repo>/.gitignore` ignores:
- `.build/` and `.build*/`
- `*.xcarchive`, `*.ipa`, `*.mobileprovision`
- `ota_token.txt`
- `node_modules/` and `.cloudflare/`

Make the script executable: `chmod +x scripts/publish_ota.sh`.

### Required Environment Variables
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
| `OTA_WORKER_NAME` | `ios-ota-installer` | Cloudflare Worker name (assets-only) |
| `REQUIRED_ENTITLEMENTS` | `com.apple.developer.carplay-driving-task,group.com.example.MyApp` | Optional comma-separated entitlements verified on `.app` |

> **Multi-app note:** `cf deploy <dist_dir>` replaces the Worker's entire static asset bundle. To host multiple apps simultaneously on one domain, stage each app under its own `/<TOKEN>/` subdirectory inside a shared dist directory before deploying, or assign each app its own subdomain.

## 3. Execution Pipeline (`./scripts/publish_ota.sh`)
1. **Token Persistence:** Reads `.build/ota_token.txt` (gitignored); creates a new 128-bit random hex token (`openssl rand -hex 16`, `chmod 600`) if missing. Delete the file to rotate and invalidate previous URLs on the next deploy.
2. **Archive:** Runs `xcodebuild archive -destination 'generic/platform=iOS' -allowProvisioningUpdates`.
3. **Multi-Bundle Preflight:** Verifies required entitlements via `codesign -d --entitlements - --xml` and asserts `$TARGET_UDID` exists in `embedded.mobileprovision` on the main `.app` **and** every `PlugIns/*.appex`. Catching a missing UDID on a WidgetKit extension here avoids iOS's silent 80% `"Unable to Install"` failure.
4. **Export (`method=debugging`):** Generates `.build/ExportOptions-OTA.plist` using `method = debugging` (`development` is deprecated), `destination = export`, `thinning = <none>`, `compileBitcode = false`, and a `manifest` dictionary with a cache-busted `<APP_NAME>-b<BUILD>-<UTC_TS>.ipa` URL.
5. **Static Assets Assembly (`.build/ota-dist/`):**
   - **No root `index.html`** so `GET https://<OTA_DOMAIN>/` returns HTTP `404`.
   - Empty `.assetsignore`.
   - `_headers` setting `X-Robots-Tag: noindex, nofollow`, `Cache-Control: no-store, max-age=0`, `/*.plist` → `application/xml; charset=utf-8`, and `/*.ipa` → `application/octet-stream`.
   - `plutil -lint` check on `manifest.plist`, `sips`-resized `icon-57.png` & `icon-512.png`, crisp `512×512` `qr.png` via `make_qr.swift`, and a light/dark mobile Safari `index.html` linking `itms-services://?action=download-manifest&url=<URL-encoded-manifest-url>`.
6. **Deploy:** Runs `npx cf deploy "$DIST_DIR" --dry-run` followed by `npx cf deploy "$DIST_DIR"`.

## 4. Post-Deploy Verification & Agent Handoff
Verify the live endpoints with `curl` (do not print or commit the token into tracked files):
- `GET https://<OTA_DOMAIN>/` → HTTP **`404`**
- `GET https://<OTA_DOMAIN>/<SECRET_TOKEN>/` → HTTP **`200`** (HTML contains `itms-services://`)
- `GET https://<OTA_DOMAIN>/<SECRET_TOKEN>/manifest.plist` → HTTP **`200`** (`application/xml`, passes `plutil -lint`)
- `GET https://<OTA_DOMAIN>/<SECRET_TOKEN>/<IPA_NAME>` → HTTP **`200`** (`application/octet-stream`, non-zero size)

In **Google Antigravity**, copy `.build/ota-dist/<SECRET_TOKEN>/qr.png` into the conversation's artifact directory so the user can scan it directly from the Artifacts pane. Remind the user to open the URL in **Safari** (not an in-app browser) on their registered iPhone.
