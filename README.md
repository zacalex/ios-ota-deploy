# ios-ota-deploy

An open-source **Google Antigravity plugin** and **cross-agent `SKILL.md`** for shipping signed iOS, CarPlay, and WidgetKit development builds directly to a registered physical iPhone Over-The-Air (`itms-services://`) using **Cloudflare Workers Static Assets**.

No VPN app on your phone. No R2 bucket or Worker JS code. No waiting 15–30 minutes for TestFlight processing. Your Mac's lid can be closed while you install over cellular.

---

## Why This Exists

Coding agents can write Swift, pass unit tests, and run `xcodebuild archive` autonomously — right up until `xcrun devicectl` fails with:

```text
CoreDeviceError 1011: This device is not currently reachable
```

When your iPhone is locked, unplugged, or in another room, your options are usually slow or fiddly. This skill turns a single command (`./scripts/publish_ota.sh`) into a private HTTPS install page and a scannable QR code in your agent's Artifacts pane.

## How It Compares

| Approach | Mac Awake Required? | Phone App Required? | Extra Cloud Infra | Apple Cert Needed | Cost |
| :--- | :---: | :---: | :--- | :--- | :---: |
| **TestFlight** | No | TestFlight (15–30 min processing) | App Store Connect | Distribution | Free (w/ Dev acct) |
| **Tailscale OTA (`svkozak/ios-ota-plugin`)** | Yes | Tailscale connected | None (local `127.0.0.1`) | Development | Free |
| **R2 + Custom Worker** | No | Safari | R2 bucket + Worker JS | Ad-Hoc / Dev | Free tier / usage |
| **`ios-ota-deploy` (this repo)** | **No** | **Safari only** | **Static Assets only (no Worker JS, no R2)** | **`Apple Development` (`method=debugging`)** | **$0** (<25 MiB/file) |

## What's Inside

- `plugin.json` & `assets/logo.svg` — Ready-to-use **Google Antigravity** plugin manifest.
- `skills/ios-ota-deploy/SKILL.md` — Cross-agent skill compatible with **Google Antigravity**, **Claude Code**, **Cursor**, and **Codex**.
- `templates/ota/package.json` & `templates/ota/cloudflare.config.ts` — Assets-only Cloudflare Worker configuration using the `cf` CLI (`^1.4.0`).
- `templates/make_qr.swift` — Zero-dependency macOS `CoreImage` (`CIQRCodeGenerator`) script that outputs a crisp `512×512` PNG QR code.
- `templates/publish_ota.sh` — Parameterized archive → preflight → export → deploy script:
  - Checks required entitlements via `codesign` on the main `.app`.
  - Verifies `TARGET_UDID` is present in `embedded.mobileprovision` for the main `.app` **and every embedded `.appex`** (catching missing WidgetKit UDIDs before upload).
  - Exports using `method=debugging` (not deprecated `development`) with cache-busted filenames.
  - Serves `manifest.plist` (`application/xml`) and `.ipa` (`application/octet-stream`) with `no-store` and `noindex, nofollow`.
  - Omits root `index.html` so `GET https://ota.example.com/` returns HTTP **`404`**.

---

## Install

### Option A — Google Antigravity Plugin
Clone into your global Antigravity plugins directory:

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
2. Ensure `.gitignore` excludes `.build/`, `*.xcarchive`, `*.ipa`, `*.mobileprovision`, `ota_token.txt`, `node_modules/`, and `.cloudflare/`.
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
   Optional: pass `REQUIRED_ENTITLEMENTS="com.apple.developer.carplay-driving-task,group.com.example.MyApp"` to assert entitlements before export.
4. Open the printed URL (or scan `qr.png` with the iPhone Camera) in **Safari** on your registered iPhone and tap **Install on iPhone**.

## Security Model & Token Rotation
- Root `https://ota.example.com/` intentionally has **no `index.html`** and returns HTTP **`404`**.
- Each project persists a random 128-bit hex path token in gitignored `.build/ota_token.txt` (`chmod 600`).
- Responses include `X-Robots-Tag: noindex, nofollow` and `Cache-Control: no-store, max-age=0`.
- Delete `.build/ota_token.txt` before running `./scripts/publish_ota.sh` to rotate the token and immediately invalidate old URLs.

## Honest Limitations
- **Registered devices only:** Works only for UDIDs registered on your Apple Developer account (100 iPhone/iPad limit per device class per year).
- **25 MiB per-file limit:** Cloudflare Workers Static Assets caps individual files at `25 MiB`. Native SwiftUI/CarPlay/WidgetKit apps are typically `1–10 MiB`; if your IPA exceeds `25 MiB`, host the binary on Cloudflare R2 instead.
- **Safari + Developer Mode:** iOS requires opening the `itms-services://` link in **Safari** (not an in-app browser) with **Developer Mode** enabled in *Settings → Privacy & Security*.
- **Single-app bundle replacement:** `cf deploy <dist_dir>` replaces the Worker's static assets. Stage multiple apps under distinct `/<TOKEN>/` folders or give each app its own subdomain.

## License
[MIT](LICENSE)
