#!/usr/bin/env bash
set -euo pipefail

export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
IOS_DIR="${IOS_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"

# --- Project configuration (override via environment variables) ---
APP_NAME="${APP_NAME:-MyApp}"
SCHEME="${SCHEME:-$APP_NAME}"
PROJECT_PATH="${PROJECT_PATH:-$IOS_DIR/${APP_NAME}.xcodeproj}"
CONFIGURATION="${CONFIGURATION:-Release}"
APPLE_TEAM_ID="${APPLE_TEAM_ID:-YOUR_APPLE_TEAM_ID}"
TARGET_UDID="${TARGET_UDID:-YOUR_DEVICE_UDID}"
CF_ACCOUNT_ID="${CF_ACCOUNT_ID:-YOUR_CLOUDFLARE_ACCOUNT_ID}"
OTA_DOMAIN="${OTA_DOMAIN:-ota.example.com}"
OTA_WORKER_NAME="${OTA_WORKER_NAME:-ios-ota-installer}"
APP_ICON_SRC="${APP_ICON_SRC:-$IOS_DIR/${APP_NAME}/Assets.xcassets/AppIcon.appiconset/AppIcon.png}"
# Comma-separated list of entitlements to verify on the main .app (optional).
# Example: REQUIRED_ENTITLEMENTS="com.apple.developer.carplay-driving-task,group.com.example.MyApp"
REQUIRED_ENTITLEMENTS="${REQUIRED_ENTITLEMENTS:-}"
DISPLAY_NAME="${DISPLAY_NAME:-$APP_NAME}"
BADGE_LABEL="${BADGE_LABEL:-Signed Development Build}"

# Guard against placeholder defaults
for pair in \
  "APPLE_TEAM_ID:$APPLE_TEAM_ID:YOUR_APPLE_TEAM_ID" \
  "TARGET_UDID:$TARGET_UDID:YOUR_DEVICE_UDID" \
  "CF_ACCOUNT_ID:$CF_ACCOUNT_ID:YOUR_CLOUDFLARE_ACCOUNT_ID" \
  "OTA_DOMAIN:$OTA_DOMAIN:ota.example.com"; do
  IFS=: read -r name val bad <<< "$pair"
  if [[ -z "$val" || "$val" == "$bad" ]]; then
    echo "ERROR: Set $name before running publish_ota.sh (current value: '$val')." >&2
    exit 1
  fi
done

BUILD_DIR="$IOS_DIR/.build"
OTA_WORKER_DIR="$SCRIPT_DIR/ota"
TOKEN_FILE="$BUILD_DIR/ota_token.txt"
ARCHIVE_PATH="$BUILD_DIR/${APP_NAME}-OTA.xcarchive"
EXPORT_DIR="$BUILD_DIR/Export-OTA"
EXPORT_OPTIONS="$BUILD_DIR/ExportOptions-OTA.plist"
DIST_DIR="$BUILD_DIR/ota-dist"
DERIVED_DATA="$BUILD_DIR/DerivedDataArchive"

mkdir -p "$BUILD_DIR"

if [[ -f "$TOKEN_FILE" ]]; then
  TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
else
  TOKEN="$(openssl rand -hex 16)"
  printf "%s" "$TOKEN" > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
fi

if [[ -z "$TOKEN" ]]; then
  echo "ERROR: Empty OTA token." >&2
  exit 1
fi

echo "=== 1. Archiving ${APP_NAME} (${CONFIGURATION}) ==="
rm -rf "$ARCHIVE_PATH" "$EXPORT_DIR" "$DIST_DIR"
xcodebuild archive \
  -project "$PROJECT_PATH" \
  -scheme "$SCHEME" \
  -configuration "$CONFIGURATION" \
  -destination 'generic/platform=iOS' \
  -archivePath "$ARCHIVE_PATH" \
  -derivedDataPath "$DERIVED_DATA" \
  -allowProvisioningUpdates

APP_BUNDLE="$ARCHIVE_PATH/Products/Applications/${APP_NAME}.app"
[[ -d "$APP_BUNDLE" ]] || {
  echo "ERROR: App bundle not found at $APP_BUNDLE" >&2
  exit 1
}

VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP_BUNDLE/Info.plist")"
BUILD="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP_BUNDLE/Info.plist")"
echo "=== 2. Verifying v${VERSION} (Build ${BUILD}) entitlements & device UDID ==="

if [[ -n "$REQUIRED_ENTITLEMENTS" ]]; then
  APP_ENT="$(codesign -d --entitlements - --xml "$APP_BUNDLE" 2>/dev/null)"
  IFS=',' read -ra ENT_LIST <<< "$REQUIRED_ENTITLEMENTS"
  for ent in "${ENT_LIST[@]}"; do
    ent="$(echo "$ent" | xargs)"
    [[ -z "$ent" ]] && continue
    echo "$APP_ENT" | grep -q "$ent" || {
      echo "ERROR: Missing required entitlement '$ent' on $APP_BUNDLE" >&2
      exit 1
    }
  done
  echo "Verified required entitlements on main app bundle."
fi

# Verify target UDID is provisioned in the main .app AND every embedded .appex
check_udid() {
  local bundle="$1"
  local profile="$bundle/embedded.mobileprovision"
  if [[ ! -f "$profile" ]]; then
    echo "ERROR: Missing embedded.mobileprovision in $bundle" >&2
    exit 1
  fi
  security cms -D -i "$profile" | plutil -p - | grep -q "$TARGET_UDID" || {
    echo "ERROR: Target UDID $TARGET_UDID missing from $profile" >&2
    exit 1
  }
}

check_udid "$APP_BUNDLE"
APPEX_COUNT=0
if [[ -d "$APP_BUNDLE/PlugIns" ]]; then
  while IFS= read -r -d '' appex; do
    check_udid "$appex"
    APPEX_COUNT=$((APPEX_COUNT + 1))
  done < <(find "$APP_BUNDLE/PlugIns" -maxdepth 1 -name '*.appex' -print0)
fi
echo "Verified UDID $TARGET_UDID on main .app and ${APPEX_COUNT} embedded .appex extension(s)."

TS="$(date -u +%Y%m%d%H%M%S)"
PUBLISH_TIME_LOCAL="$(date '+%b %d, %Y · %I:%M %p %Z')"
IPA_NAME="${APP_NAME}-b${BUILD}-${TS}.ipa"
BASE_URL="https://${OTA_DOMAIN}/${TOKEN}"
MANIFEST_URL="${BASE_URL}/manifest.plist"
ENCODED_MANIFEST_URL="$(python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$MANIFEST_URL")"
ITMS_URL="itms-services://?action=download-manifest&url=${ENCODED_MANIFEST_URL}"

cat > "$EXPORT_OPTIONS" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>method</key>
	<string>debugging</string>
	<key>destination</key>
	<string>export</string>
	<key>signingStyle</key>
	<string>automatic</string>
	<key>teamID</key>
	<string>${APPLE_TEAM_ID}</string>
	<key>thinning</key>
	<string>&lt;none&gt;</string>
	<key>compileBitcode</key>
	<false/>
	<key>manifest</key>
	<dict>
		<key>appURL</key>
		<string>${BASE_URL}/${IPA_NAME}</string>
		<key>displayImageURL</key>
		<string>${BASE_URL}/icon-57.png</string>
		<key>fullSizeImageURL</key>
		<string>${BASE_URL}/icon-512.png</string>
	</dict>
</dict>
</plist>
EOF

echo "=== 3. Exporting OTA IPA & manifest.plist (method=debugging) ==="
xcodebuild -exportArchive \
  -archivePath "$ARCHIVE_PATH" \
  -exportOptionsPlist "$EXPORT_OPTIONS" \
  -exportPath "$EXPORT_DIR" \
  -allowProvisioningUpdates

[[ -f "$EXPORT_DIR/${APP_NAME}.ipa" ]] || {
  echo "ERROR: Exported IPA not found at $EXPORT_DIR/${APP_NAME}.ipa" >&2
  exit 1
}
[[ -f "$EXPORT_DIR/manifest.plist" ]] || {
  echo "ERROR: Exported manifest.plist not found at $EXPORT_DIR/manifest.plist" >&2
  exit 1
}

IPA_BYTES="$(wc -c < "$EXPORT_DIR/${APP_NAME}.ipa" | tr -d '[:space:]')"
if (( IPA_BYTES > 26214400 )); then
  echo "ERROR: Exported IPA is ${IPA_BYTES} bytes, exceeding Cloudflare Workers Static Assets 25 MiB per-file limit." >&2
  echo "Host the IPA in Cloudflare R2 (or another HTTPS store) and update appURL in manifest.plist." >&2
  exit 1
fi

echo "=== 4. Building static OTA dist folder ==="
mkdir -p "$DIST_DIR/$TOKEN"
: > "$DIST_DIR/.assetsignore"

# Note: No root index.html is created so GET https://<OTA_DOMAIN>/ returns HTTP 404.
cat > "$DIST_DIR/_headers" <<EOF
/*
  X-Robots-Tag: noindex, nofollow
  Cache-Control: no-store, max-age=0

/*.plist
  Content-Type: application/xml; charset=utf-8

/*.ipa
  Content-Type: application/octet-stream
EOF

cp "$EXPORT_DIR/${APP_NAME}.ipa" "$DIST_DIR/$TOKEN/$IPA_NAME"
cp "$EXPORT_DIR/manifest.plist" "$DIST_DIR/$TOKEN/manifest.plist"
plutil -lint "$DIST_DIR/$TOKEN/manifest.plist"

if [[ -f "$APP_ICON_SRC" ]]; then
  sips -z 57 57 "$APP_ICON_SRC" --out "$DIST_DIR/$TOKEN/icon-57.png" >/dev/null
  sips -z 512 512 "$APP_ICON_SRC" --out "$DIST_DIR/$TOKEN/icon-512.png" >/dev/null
  ICON_TAG="<img class=\"icon\" src=\"./icon-512.png\" alt=\"${DISPLAY_NAME} icon\">"
else
  echo "WARN: App icon not found at $APP_ICON_SRC; skipping icon resize." >&2
  ICON_TAG=""
fi

swift "$SCRIPT_DIR/make_qr.swift" "${BASE_URL}/" "$DIST_DIR/$TOKEN/qr.png"
IPA_SIZE_MB="$(python3 -c 'import os,sys; print(f"{os.path.getsize(sys.argv[1])/1024/1024:.1f} MB")' "$DIST_DIR/$TOKEN/$IPA_NAME")"

cat > "$DIST_DIR/$TOKEN/index.html" <<EOF
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${DISPLAY_NAME} — Private iPhone Install</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f7f6f2;
      --card: #ffffff;
      --ink: #161616;
      --muted: #5c5c57;
      --line: rgba(22, 22, 22, 0.12);
      --btn-bg: #161616;
      --btn-ink: #ffffff;
      --accent: #29784f;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111316;
        --card: #1b1e22;
        --ink: #f2f2ed;
        --muted: #abafb8;
        --line: rgba(255, 255, 255, 0.12);
        --btn-bg: #f2f2ed;
        --btn-ink: #111316;
        --accent: #3ea36d;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
    }
    .card {
      width: 100%;
      max-width: 400px;
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 14px;
      padding: 24px;
      text-align: center;
      box-shadow: 0 12px 36px rgba(0, 0, 0, 0.10);
    }
    .icon {
      width: 76px;
      height: 76px;
      border-radius: 18px;
      border: 1px solid var(--line);
      margin-bottom: 12px;
    }
    .eyebrow {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: var(--muted);
      margin: 0 0 4px;
    }
    h1 {
      font-family: ui-serif, Georgia, serif;
      font-size: 26px;
      margin: 0 0 6px;
    }
    .meta {
      font-size: 13px;
      color: var(--muted);
      margin: 0 0 18px;
      line-height: 1.45;
    }
    .install-btn {
      display: block;
      width: 100%;
      padding: 14px 16px;
      border-radius: 10px;
      background: var(--btn-bg);
      color: var(--btn-ink);
      text-decoration: none;
      font-weight: 700;
      font-size: 15px;
      margin-bottom: 14px;
    }
    .badge {
      display: inline-block;
      font-size: 11px;
      font-weight: 600;
      color: var(--accent);
      margin-bottom: 16px;
    }
    .steps {
      text-align: left;
      font-size: 12.5px;
      color: var(--muted);
      line-height: 1.55;
      border-top: 1px solid var(--line);
      padding-top: 14px;
      margin: 0 0 16px;
    }
    .steps ol {
      margin: 6px 0 0;
      padding-left: 18px;
    }
    .qr-wrap {
      border-top: 1px solid var(--line);
      padding-top: 14px;
    }
    .qr {
      width: 148px;
      height: 148px;
      border-radius: 8px;
      background: #fff;
      padding: 4px;
    }
    .foot {
      font-size: 11px;
      color: var(--muted);
      margin: 12px 0 0;
    }
  </style>
</head>
<body>
  <main class="card">
    ${ICON_TAG}
    <p class="eyebrow">Private Development Build</p>
    <h1>${DISPLAY_NAME}</h1>
    <p class="meta">Version ${VERSION} (Build ${BUILD}) · ${IPA_SIZE_MB}<br>${PUBLISH_TIME_LOCAL}</p>
    <a class="install-btn" href="${ITMS_URL}">Install on iPhone</a>
    <div class="badge">${BADGE_LABEL}</div>
    <section class="steps">
      <strong>Install steps:</strong>
      <ol>
        <li>Open this page in <strong>Safari</strong> on your registered iPhone.</li>
        <li>Tap <strong>Install on iPhone</strong> above.</li>
        <li>Tap <strong>Install</strong> in the prompt and check your Home Screen.</li>
      </ol>
    </section>
    <section class="qr-wrap">
      <p class="eyebrow" style="margin-bottom:8px;">Scan from iPhone Camera</p>
      <img class="qr" src="./qr.png" alt="QR code to install ${DISPLAY_NAME}">
    </section>
    <p class="foot">Developer Mode must be enabled on the target iPhone.</p>
  </main>
</body>
</html>
EOF

echo "=== 5. Deploying to Cloudflare Workers Static Assets ==="
if [[ ! -d "$OTA_WORKER_DIR/node_modules/cf" ]]; then
  echo "Installing cf devDependency in $OTA_WORKER_DIR..."
  (cd "$OTA_WORKER_DIR" && npm install --prefer-offline --no-audit --no-fund)
fi

export CF_ACCOUNT_ID OTA_DOMAIN OTA_WORKER_NAME
(cd "$OTA_WORKER_DIR" && npx cf deploy "$DIST_DIR" --dry-run)
(cd "$OTA_WORKER_DIR" && npx cf deploy "$DIST_DIR" --message "OTA Build ${BUILD} (${TS})")

echo ""
echo "========================================"
echo "OTA Install URL: ${BASE_URL}/"
echo "Manifest URL:    ${MANIFEST_URL}"
echo "IPA:             ${IPA_NAME} (${IPA_SIZE_MB})"
echo "QR Code:         ${DIST_DIR}/${TOKEN}/qr.png"
echo "========================================"
