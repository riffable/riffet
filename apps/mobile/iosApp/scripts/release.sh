#!/bin/bash
# Archives Riffet for iOS (iPhone + iPad) and optionally exports an App Store IPA or uploads
# directly to TestFlight / App Store Connect.
#
#   # 1. Verify Release archive without an Apple Developer account:
#   apps/mobile/iosApp/scripts/release.sh --unsigned
#
#   # 2. Signed archive using Xcode's logged-in account (or an App Store Connect API key):
#   RIFFET_TEAM_ID=<TEAMID> apps/mobile/iosApp/scripts/release.sh --archive-only
#
#   # 3. Archive and upload to TestFlight / App Store Connect:
#   RIFFET_TEAM_ID=<TEAMID> apps/mobile/iosApp/scripts/release.sh --upload
#
#   # Optional non-interactive App Store Connect API key (works locally and in CI):
#   RIFFET_TEAM_ID=<TEAMID> \
#   RIFFET_ASC_KEY=/path/to/AuthKey_XXXXXXXXXX.p8 \
#   RIFFET_ASC_KEY_ID=XXXXXXXXXX \
#   RIFFET_ASC_ISSUER=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx \
#   apps/mobile/iosApp/scripts/release.sh --upload
#
# Modes:
#   --archive-only  Build and validate build/Riffet.xcarchive (default)
#   --export        Archive and export App Store .ipa into build/dist/
#   --upload        Archive and upload directly to App Store Connect / TestFlight
#   --unsigned      Build and validate an unsigned Release archive (no Apple account required)
#   --benchmark     Enable -DRIFFET_BENCHMARK telemetry in a Release-optimized archive
#   --skip-archive  Reuse existing build/Riffet.xcarchive for --export or --upload
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IOS="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$IOS/../../.." && pwd)"
ARCHIVE="$IOS/build/Riffet.xcarchive"
OUT="$IOS/build/dist"
DERIVED="$IOS/build/DerivedData-release"

MODE="archive"
UNSIGNED=0
BENCHMARK=0
SKIP_ARCHIVE=0

usage() {
  sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --archive-only) MODE="archive" ;;
    --export) MODE="export" ;;
    --upload) MODE="upload" ;;
    --unsigned) UNSIGNED=1; MODE="archive" ;;
    --benchmark) BENCHMARK=1 ;;
    --skip-archive) SKIP_ARCHIVE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "release: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [[ "$UNSIGNED" -eq 1 && "$MODE" != "archive" ]]; then
  echo "release: --unsigned cannot be combined with --$MODE" >&2
  exit 2
fi
if [[ "$BENCHMARK" -eq 1 && "$MODE" != "archive" ]]; then
  echo "release: --benchmark cannot be combined with --$MODE (benchmark builds must never be exported or uploaded)" >&2
  exit 2
fi

cd "$IOS"
mkdir -p "$IOS/build"

VERSION="$(node -p "require('$REPO/package.json').version")"
EXPECTED_SHORT="${VERSION%%-*}"
EXPECTED_BUILD="$(node -p "require('$REPO/package.json').buildNumber")"

auth_flags=()
if [[ -n "${RIFFET_ASC_KEY:-}" ]]; then
  [[ -f "$RIFFET_ASC_KEY" ]] || { echo "release: RIFFET_ASC_KEY file not found: $RIFFET_ASC_KEY" >&2; exit 1; }
  auth_flags=(
    -authenticationKeyPath "$RIFFET_ASC_KEY"
    -authenticationKeyID "${RIFFET_ASC_KEY_ID:?set RIFFET_ASC_KEY_ID}"
    -authenticationKeyIssuerID "${RIFFET_ASC_ISSUER:?set RIFFET_ASC_ISSUER}"
  )
fi

if [[ "$SKIP_ARCHIVE" -eq 0 ]]; then
  xcodegen generate --quiet
  if [[ -z "${RIFFET_EXTENSIONS_FRAMEWORK:-}" ]]; then
    # XcodeGen still emits an Embed Frameworks phase for the empty optional framework variable.
    # Xcode then copies the iosApp source directory into the app and fails with a path-too-long error.
    python3 - "$IOS/Riffet.xcodeproj/project.pbxproj" <<'PY'
import re
import sys
from pathlib import Path

path = Path(sys.argv[1])
text = path.read_text()
match = re.search(r'^\t\t([0-9A-F]{24}) /\* Embed Frameworks \*/ = \{\n', text, re.M)
if match:
    phase_id = match.group(1)
    start = match.start()
    end_marker = '\n\t\t};'
    end = text.find(end_marker, match.end())
    if end >= 0:
        end += len(end_marker)
        block = text[start:end]
        if '${RIFFET_EXTENSIONS_FRAMEWORK}' in block:
            text = text[:start] + text[end + 1:]
            text = text.replace(f'\t\t\t\t{phase_id} /* Embed Frameworks */,\n', '')
            path.write_text(text)
PY
  fi
  rm -rf "$ARCHIVE"

  sign_flags=()
  if [[ "$UNSIGNED" -eq 1 ]]; then
    sign_flags=(CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="")
  else
    TEAM="${RIFFET_TEAM_ID:?set RIFFET_TEAM_ID (10-character Apple Developer Team ID)}"
    sign_flags=(
      DEVELOPMENT_TEAM="$TEAM"
      CODE_SIGN_STYLE=Automatic
      -allowProvisioningUpdates
    )
  fi

  extra_flags=()
  if [[ "$BENCHMARK" -eq 1 ]]; then
    extra_flags+=(RIFFET_BENCHMARK_SWIFT_FLAGS="-DRIFFET_BENCHMARK")
  fi
  if [[ -d "$REPO/bin/prose/RiffetProse.xcframework/ios-arm64" && "${RIFFET_PROSE_DISABLE:-0}" != "1" ]]; then
    extra_flags+=(RIFFET_PROSE_LDFLAGS="-lriffet_prose")
  elif [[ "${RIFFET_PROSE_DISABLE:-0}" == "1" ]]; then
    extra_flags+=(HEADER_SEARCH_PATHS='$(inherited)' SWIFT_INCLUDE_PATHS='$(inherited)')
  fi

  xcodebuild -project Riffet.xcodeproj -scheme Riffet -configuration Release \
    -derivedDataPath "$DERIVED" \
    -destination 'generic/platform=iOS' \
    -skipPackagePluginValidation -skipMacroValidation \
    -archivePath "$ARCHIVE" \
    archive "${sign_flags[@]}" ${extra_flags[@]+"${extra_flags[@]}"} ${auth_flags[@]+"${auth_flags[@]}"}
fi

[[ -d "$ARCHIVE" ]] || { echo "release: archive not found at $ARCHIVE" >&2; exit 1; }

plist() { /usr/libexec/PlistBuddy -c "Print $1" "$2"; }

# Verify this is an iOS App Archive (not a Generic Archive caused by an extension missing SKIP_INSTALL).
APP_REL="$(plist ":ApplicationProperties:ApplicationPath" "$ARCHIVE/Info.plist" 2>/dev/null || true)"
[[ -n "$APP_REL" ]] || { echo "release: $ARCHIVE is not an iOS App Archive (missing ApplicationProperties)" >&2; exit 1; }

APP="$ARCHIVE/Products/$APP_REL"
[[ -d "$APP" ]] || { echo "release: app bundle not found at $APP" >&2; exit 1; }

SHORT_VERSION="$(plist ":CFBundleShortVersionString" "$APP/Info.plist")"
BUILD="$(plist ":CFBundleVersion" "$APP/Info.plist")"
[[ "$SHORT_VERSION" == "$EXPECTED_SHORT" ]] || {
  echo "release: app version is $SHORT_VERSION, package.json is $VERSION; run pnpm version:check" >&2
  exit 1
}
[[ "$BUILD" == "$EXPECTED_BUILD" ]] || {
  echo "release: app build is $BUILD, package.json is $EXPECTED_BUILD; run pnpm version:check" >&2
  exit 1
}

# Verify App Store / TestFlight prerequisites inside the bundle.
ENCRYPTION="$(plist ":ITSAppUsesNonExemptEncryption" "$APP/Info.plist" 2>/dev/null || true)"
[[ "$ENCRYPTION" == "false" ]] || { echo "release: ITSAppUsesNonExemptEncryption must be false (got: ${ENCRYPTION:-missing})" >&2; exit 1; }
[[ -f "$APP/PrivacyInfo.xcprivacy" ]] || { echo "release: missing PrivacyInfo.xcprivacy in $APP" >&2; exit 1; }

WIDGET="$APP/PlugIns/RiffetWidgets.appex"
[[ -d "$WIDGET" ]] || { echo "release: missing embedded RiffetWidgets.appex" >&2; exit 1; }
WIDGET_SHORT="$(plist ":CFBundleShortVersionString" "$WIDGET/Info.plist")"
WIDGET_BUILD="$(plist ":CFBundleVersion" "$WIDGET/Info.plist")"
[[ "$WIDGET_SHORT" == "$SHORT_VERSION" && "$WIDGET_BUILD" == "$BUILD" ]] || {
  echo "release: RiffetWidgets version ($WIDGET_SHORT/$WIDGET_BUILD) differs from app ($SHORT_VERSION/$BUILD)" >&2
  exit 1
}

# Static RiffetKit should be linked into the executable, not embedded as a dynamic framework.
if [[ -d "$APP/Frameworks/RiffetKit.framework" ]]; then
  echo "release: RiffetKit.framework should be statically linked, not embedded in Frameworks/" >&2
  exit 1
fi

if [[ "$UNSIGNED" -eq 0 ]]; then
  codesign --verify --deep --strict --verbose=1 "$APP"
  APS="$(codesign -d --entitlements :- "$APP" 2>/dev/null | plutil -extract aps-environment raw - 2>/dev/null || true)"
  # Automatic signing uses a development profile during `archive` and re-signs with the App Store
  # Distribution profile (`aps-environment=production`) during `-exportArchive`.
  [[ "$APS" == "production" || "$APS" == "development" ]] || {
    echo "release: expected aps-environment entitlement in archive (got: ${APS:-missing})" >&2
    exit 1
  }
fi

echo
echo "archive: $ARCHIVE"
echo "version: $VERSION (CFBundleShortVersionString=$SHORT_VERSION, CFBundleVersion=$BUILD)"
echo "bundle:  $(plist ":CFBundleIdentifier" "$APP/Info.plist") + $(plist ":CFBundleIdentifier" "$WIDGET/Info.plist")"

if [[ "$MODE" == "archive" ]]; then
  exit 0
fi

TEAM="${RIFFET_TEAM_ID:?set RIFFET_TEAM_ID (10-character Apple Developer Team ID)}"
EXPORT_PLIST="$(mktemp "$IOS/build/ExportOptions.XXXXXX.plist")"
trap 'rm -f "$EXPORT_PLIST"' EXIT

DESTINATION="export"
if [[ "$MODE" == "upload" ]]; then
  DESTINATION="upload"
fi

cat > "$EXPORT_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>destination</key>
	<string>${DESTINATION}</string>
	<key>method</key>
	<string>app-store-connect</string>
	<key>signingStyle</key>
	<string>automatic</string>
	<key>teamID</key>
	<string>${TEAM}</string>
	<key>uploadSymbols</key>
	<true/>
</dict>
</plist>
EOF

rm -rf "$OUT"
mkdir -p "$OUT"
# Put /usr/bin first so Apple's /usr/bin/rsync (-E) does not spawn a Homebrew rsync 3.x server.
PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH" xcodebuild -exportArchive \
  -archivePath "$ARCHIVE" \
  -exportOptionsPlist "$EXPORT_PLIST" \
  -exportPath "$OUT" \
  -allowProvisioningUpdates \
  ${auth_flags[@]+"${auth_flags[@]}"}

if [[ "$MODE" == "export" ]]; then
  IPA="$OUT/Riffet.ipa"
  [[ -f "$IPA" ]] || { echo "release: expected $IPA" >&2; exit 1; }
  echo
  echo "ipa:     $IPA"
  echo "sha256:  $(shasum -a 256 "$IPA" | awk '{print $1}')"
else
  echo
  echo "uploaded: Riffet $SHORT_VERSION ($BUILD) to App Store Connect / TestFlight"
fi
