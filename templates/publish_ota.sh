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
PASSCODE_FILE="$BUILD_DIR/ota_passcode.txt"
SIGNING_SECRET_FILE="$BUILD_DIR/ota_signing_secret.txt"
SECRETS_JSON="$BUILD_DIR/ota_secrets.json"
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

if [[ -n "${OTA_PASSCODE:-}" ]]; then
  printf "%s" "$OTA_PASSCODE" > "$PASSCODE_FILE"
  chmod 600 "$PASSCODE_FILE"
elif [[ -f "$PASSCODE_FILE" ]]; then
  OTA_PASSCODE="$(tr -d '[:space:]' < "$PASSCODE_FILE")"
else
  OTA_PASSCODE="$(python3 -c 'import secrets, string; alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; print("".join(secrets.choice(alphabet) for _ in range(8)))')"
  printf "%s" "$OTA_PASSCODE" > "$PASSCODE_FILE"
  chmod 600 "$PASSCODE_FILE"
fi

if [[ -f "$SIGNING_SECRET_FILE" ]]; then
  OTA_SIGNING_SECRET="$(tr -d '[:space:]' < "$SIGNING_SECRET_FILE")"
else
  OTA_SIGNING_SECRET="$(openssl rand -hex 32)"
  printf "%s" "$OTA_SIGNING_SECRET" > "$SIGNING_SECRET_FILE"
  chmod 600 "$SIGNING_SECRET_FILE"
fi

if [[ -z "$TOKEN" || -z "$OTA_PASSCODE" || -z "$OTA_SIGNING_SECRET" ]]; then
  echo "ERROR: Empty OTA token, passcode, or signing secret." >&2
  exit 1
fi

# JSON format avoids dotenv $VAR expansion pitfalls inside cf deploy --secrets-file
export OTA_PASSCODE OTA_SIGNING_SECRET
python3 -c '
import json, os, sys
path = sys.argv[1]
with open(path, "w", encoding="utf-8") as f:
    json.dump({"OTA_PASSCODE": os.environ["OTA_PASSCODE"], "OTA_SIGNING_SECRET": os.environ["OTA_SIGNING_SECRET"]}, f)
os.chmod(path, 0o600)
' "$SECRETS_JSON"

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
BUILD_ID="${BUILD}-${TS}"
PUBLISH_TIME_LOCAL="$(date '+%b %d, %Y · %I:%M %p %Z')"
IPA_NAME="${APP_NAME}-b${BUILD}-${TS}.ipa"
BASE_URL="https://${OTA_DOMAIN}/${TOKEN}"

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
plutil -lint "$EXPORT_DIR/manifest.plist"

echo "=== 4. Building protected static asset bundle (auto 20 MiB chunking > 24 MiB) ==="
mkdir -p "$DIST_DIR/$TOKEN"
: > "$DIST_DIR/.assetsignore"

HAS_ICON="false"
if [[ -f "$APP_ICON_SRC" ]]; then
  sips -z 57 57 "$APP_ICON_SRC" --out "$DIST_DIR/$TOKEN/icon-57.png" >/dev/null
  sips -z 512 512 "$APP_ICON_SRC" --out "$DIST_DIR/$TOKEN/icon-512.png" >/dev/null
  HAS_ICON="true"
else
  echo "WARN: App icon not found at $APP_ICON_SRC; skipping icon resize." >&2
fi

swift "$SCRIPT_DIR/make_qr.swift" "${BASE_URL}/" "$DIST_DIR/$TOKEN/qr.png"

# Build manifest.template.plist with placeholders that the Worker replaces with signed XML-escaped URLs
python3 -c '
import sys
src, dst, base_url, ipa_name = sys.argv[1:5]
with open(src, "r", encoding="utf-8") as f:
    xml = f.read()
xml = xml.replace(f"{base_url}/{ipa_name}", "__APP_URL__")
xml = xml.replace(f"{base_url}/icon-57.png", "__ICON_57_URL__")
xml = xml.replace(f"{base_url}/icon-512.png", "__ICON_512_URL__")
with open(dst, "w", encoding="utf-8") as f:
    f.write(xml)
' "$EXPORT_DIR/manifest.plist" "$DIST_DIR/$TOKEN/manifest.template.plist" "$BASE_URL" "$IPA_NAME"
plutil -lint "$DIST_DIR/$TOKEN/manifest.template.plist"

# Keep single file if <= 24 MiB; split into 20 MiB chunks otherwise
CHUNK_SUMMARY="$(python3 -c '
import json, os, shutil, sys

src_ipa, out_dir, ipa_name, build_id, display_name, version, build, badge_label, publish_time, has_icon = sys.argv[1:11]
THRESHOLD = 24 * 1024 * 1024  # 24 MiB
CHUNK_SIZE = 20 * 1024 * 1024 # 20 MiB (safely under 25 MiB per-file limit)

total = os.path.getsize(src_ipa)
chunks = []
chunked = total > THRESHOLD

if not chunked:
    shutil.copy2(src_ipa, os.path.join(out_dir, ipa_name))
    chunks.append({"name": ipa_name, "offset": 0, "size": total})
else:
    idx = 0
    offset = 0
    with open(src_ipa, "rb") as f:
        while True:
            buf = f.read(CHUNK_SIZE)
            if not buf:
                break
            cname = f"{ipa_name}.part-{idx:04d}"
            with open(os.path.join(out_dir, cname), "wb") as cf:
                cf.write(buf)
            chunks.append({"name": cname, "offset": offset, "size": len(buf)})
            offset += len(buf)
            idx += 1

size_label = f"{total / (1024 * 1024):.1f} MB"
meta = {
    "buildId": build_id,
    "displayName": display_name,
    "version": version,
    "build": build,
    "badgeLabel": badge_label,
    "publishTime": publish_time,
    "ipaName": ipa_name,
    "ipaBytes": total,
    "ipaSizeLabel": size_label,
    "hasIcon": has_icon == "true",
    "chunked": chunked,
    "chunks": chunks,
}
with open(os.path.join(out_dir, "build.json"), "w", encoding="utf-8") as mf:
    json.dump(meta, mf)

label = f"{len(chunks)} x 20 MiB chunks" if chunked else "1 static file"
print(f"{size_label} ({label})")
' "$EXPORT_DIR/${APP_NAME}.ipa" "$DIST_DIR/$TOKEN" "$IPA_NAME" "$BUILD_ID" "$DISPLAY_NAME" "$VERSION" "$BUILD" "$BADGE_LABEL" "$PUBLISH_TIME_LOCAL" "$HAS_ICON")"

echo "Prepared IPA: ${CHUNK_SUMMARY}"

echo "=== 5. Deploying Worker + Static Assets to Cloudflare ==="
if [[ ! -d "$OTA_WORKER_DIR/node_modules/@cloudflare/vite-plugin" || ! -d "$OTA_WORKER_DIR/node_modules/cf" ]]; then
  echo "Installing dependencies in $OTA_WORKER_DIR..."
  (cd "$OTA_WORKER_DIR" && npm install --prefer-offline --no-audit --no-fund)
fi

export CF_ACCOUNT_ID OTA_DOMAIN OTA_WORKER_NAME OTA_DIST_DIR="$DIST_DIR"
(cd "$OTA_WORKER_DIR" && npx cf deploy --dry-run)
(cd "$OTA_WORKER_DIR" && npx cf deploy --secrets-file "$SECRETS_JSON" --message "OTA Build ${BUILD} (${TS})")

echo ""
echo "========================================"
echo "OTA Install URL: ${BASE_URL}/"
echo "IPA Bundle:      ${IPA_NAME} — ${CHUNK_SUMMARY}"
echo "Passcode File:   ${PASSCODE_FILE} (gitignored; never commit)"
echo "QR Code:         ${DIST_DIR}/${TOKEN}/qr.png"
echo "========================================"
