# ios-ota-deploy

An open-source **Google Antigravity plugin** and **cross-agent `SKILL.md`** for shipping signed iOS, CarPlay, and WidgetKit development builds directly to a registered physical iPhone Over-The-Air (`itms-services://`) using **Cloudflare Workers + Static Assets**.

No VPN app on your phone. No R2 bucket, KV, or D1 database. No `25 MiB` IPA ceiling. No exposed static bearer URLs. No waiting 15–30 minutes for TestFlight processing. Your Mac's lid can be closed while you install over cellular.

---

## What's New in `v1.1.0`
1. **No `25 MiB` IPA Ceiling (Zero-R2 Multi-Chunk Streaming):**
   - When an exported `.ipa` exceeds `24 MiB`, `publish_ota.sh` automatically splits it into `20 MiB` static asset chunks (`*.part-0000`, `*.part-0001`, …) and writes a `build.json` chunk map.
   - `worker/index.ts` streams overlapping chunks on the fly through a `TransformStream` with zero full-chunk RAM buffering and full HTTP `HEAD` + `206 Partial Content` (`Range: bytes=start-end`) support for iOS `installd`.
2. **Passcode Gate + Ephemeral HMAC-SHA256 Tickets:**
   - `runWorkerFirst: true` sits in front of **all** assets — direct requests to `.ipa`, `*.part-*`, `manifest.template.plist`, or `build.json` are always blocked (`404`/`403`).
   - Opening `/<PATH_TOKEN>/` shows a **Passcode Lock Screen** (`OTA_PASSCODE` stored as an encrypted Cloudflare Worker Secret, checked via HMAC-SHA256 + constant-time comparison) with **zero** `itms-services://`, `.plist`, or `.ipa` URLs in the HTML.
   - Unlocking sets a 15-minute `HttpOnly; Secure; SameSite=Strict` session cookie for Safari and mints **10-minute HMAC-SHA256 signed query tickets** (`?exp=...&sig=...`) so iOS's cookie-less background `installd` daemon can install the app while any leaked ticket auto-expires.
   - Dynamic XML escaping (`&amp;sig=`) keeps `manifest.plist` compliant with Apple's strict `plutil` XML parser.

---

## Why This Exists

Coding agents can write Swift, pass unit tests, and run `xcodebuild archive` autonomously — right up until `xcrun devicectl` fails with:

```text
CoreDeviceError 1011: This device is not currently reachable
```

When your iPhone is locked, unplugged, or in another room, this turns `./scripts/publish_ota.sh` into a passcode-protected HTTPS install page and a scannable QR code in your agent's Artifacts pane.

## How It Compares

| Approach | Mac Awake? | Phone App? | Cloud Infra | Max IPA Size | Access Control | Cost |
| :--- | :---: | :---: | :--- | :---: | :--- | :---: |
| **TestFlight** | No | TestFlight (15–30m wait) | App Store Connect | App Store limit | Apple ID invite | Free (w/ Dev acct) |
| **Tailscale Serve (`svkozak/ios-ota-plugin`)** | Yes | Tailscale VPN | None (local `127.0.0.1`) | Unlimited | Tailnet ACLs | Free |
| **R2 + Custom Worker** | No | Safari | R2 bucket + Worker | 5 TiB | Custom auth | Free tier / usage |
| **`ios-ota-deploy` v1.1.0** | **No** | **Safari only** | **Worker + Static Assets (no R2)** | **Multi-100 MiB+ (20 MiB chunks)** | **Passcode + 10m HMAC tickets + UDID** | **$0** |

---

## What's Inside

- `plugin.json` & `assets/logo.svg` — Ready-to-clone **Google Antigravity** plugin (`v1.1.0`).
- `skills/ios-ota-deploy/SKILL.md` — Cross-agent skill compatible with **Google Antigravity**, **Claude Code**, **Cursor**, and **Codex**.
- `templates/ota/` — Cloudflare Worker + Vite plugin (`cf` `^1.4.0`):
  - `worker/index.ts` — Passcode gate, HMAC-SHA256 cookie & `installd` ticket verifier, XML-escaped dynamic `manifest.plist`, and multi-chunk `Range` streaming (`200`/`206`/`416`/`HEAD`).
  - `cloudflare.config.ts` & `vite.config.ts` — `runWorkerFirst: true`, `ASSETS`, `OTA_PASSCODE`, and `OTA_SIGNING_SECRET` bindings.
  - `tests/worker.test.mjs` — `node --test` suite covering lock screen leakage, passcode/CSRF checks, `plutil -lint`, and bit-for-bit SHA-256 across multi-chunk byte-range requests.
- `templates/make_qr.swift` — Zero-dependency macOS `CoreImage` (`CIQRCodeGenerator`) script outputting a crisp `512×512` PNG QR code.
- `templates/publish_ota.sh` — Parameterized archive → `.app`/`.appex` UDID & entitlement preflight → `method=debugging` export → auto `20 MiB` chunking → `cf deploy --secrets-file` script.

---

## Install

### Option A — Google Antigravity Plugin
```bash
git clone https://github.com/zacalex/ios-ota-deploy.git \
  ~/.gemini/config/plugins/ios-ota-deploy
```

### Option B — Standalone Skill (Antigravity / Claude Code / Cursor / Codex)
Copy `skills/ios-ota-deploy/SKILL.md` into your agent's skills directory (for example `~/.gemini/config/skills/ios-ota-deploy/SKILL.md` or `.claude/skills/ios-ota-deploy/SKILL.md`).

---

## Quick Start (3 Minutes)

1. Copy `templates/` into your Xcode project's `scripts/` directory:
   ```bash
   cp -R templates/* /path/to/your-ios-app/scripts/
   chmod +x /path/to/your-ios-app/scripts/publish_ota.sh
   ```
2. Ensure `.gitignore` excludes `.build/`, `*.xcarchive`, `*.ipa`, `*.mobileprovision`, `ota_token.txt`, `ota_passcode.txt`, `ota_signing_secret.txt`, `ota_secrets.json`, `node_modules/`, and `.cloudflare/`.
3. Authenticate `cf` CLI with your Cloudflare account and run:
   ```bash
   APP_NAME="MyApp" \
   SCHEME="MyApp" \
   CONFIGURATION="Release" \
   APPLE_TEAM_ID="ABCDE12345" \
   TARGET_UDID="00008110-0000000000000000" \
   CF_ACCOUNT_ID="your-cloudflare-account-id" \
   OTA_DOMAIN="ota.example.com" \
   OTA_WORKER_NAME="ios-ota-installer" \
   ./scripts/publish_ota.sh
   ```
   Optional env vars:
   - `OTA_PASSCODE` — Custom unlock passcode (if omitted, generates and persists an 8-char random passcode in gitignored `.build/ota_passcode.txt`).
   - `REQUIRED_ENTITLEMENTS` — Comma-separated entitlements to assert on the main `.app` (e.g. `com.apple.developer.carplay-driving-task,group.com.example.MyApp`).
4. Open the printed URL (or scan `qr.png` with the iPhone Camera) in **Safari** on your registered iPhone, enter your passcode from `.build/ota_passcode.txt`, and tap **Install on iPhone**.

## Local Tests

```bash
cd templates/ota
npm install --no-package-lock
npx tsc --noEmit
npm test
```

## Security Model & Token/Secret Rotation
- **Root `/` and unknown paths** always return HTTP **`404`**.
- **Direct internal assets** (`*.part-*`, `build.json`, `manifest.template.plist`) are blocked by the Worker and always return HTTP **`404`**.
- **Encrypted secrets** (`OTA_PASSCODE`, `OTA_SIGNING_SECRET`) are uploaded via JSON `--secrets-file` (`chmod 600`, gitignored, avoids dotenv `$VAR` expansion) and verified using Web Crypto HMAC-SHA256 + constant-time comparison.
- **Short-lived `installd` tickets:** Safari uses a 15-min `HttpOnly; Secure; SameSite=Strict` cookie; `manifest.plist` and `.ipa` tickets expire after 10 minutes.
- **Rotation:** Delete `.build/ota_token.txt`, `.build/ota_passcode.txt`, or `.build/ota_signing_secret.txt` before re-running `./scripts/publish_ota.sh` to immediately invalidate old URLs, passcodes, or outstanding tickets.

## Honest Limitations
- **Registered devices only:** Works only for UDIDs registered on your Apple Developer account (100 iPhone/iPad limit per device class per year).
- **Cloudflare Static Assets count limits:** Workers Static Assets supports up to `20,000` files per deploy (at `20 MiB`/chunk, plenty for multi-hundred-MiB apps, though very large assets/videos still fit better on R2 or `tailscale serve` where binaries stay local).
- **Safari + Developer Mode:** iOS requires opening the `itms-services://` link in **Safari** (not an in-app browser) with **Developer Mode** enabled in *Settings → Privacy & Security*.
- **Single-app bundle replacement:** `cf deploy` replaces the Worker's static assets. Stage multiple apps under distinct `/<TOKEN>/` folders or give each app its own subdomain.

## License
[MIT](LICENSE)
