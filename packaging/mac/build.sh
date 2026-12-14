#!/bin/bash
# Builds Frobenius.app and a .dmg for macOS (Apple silicon and Intel in one app).
# Run on a Mac from a clean checkout:   packaging/mac/build.sh
#
# The app holds: a small launcher (main.swift), the official Node.js program, and the committed
# source of this repository with its runtime dependencies. Nothing is fetched when it runs.
#
# Optional settings, all read from the environment:
#   MAC_SIGN_IDENTITY   "Developer ID Application: NAME (TEAMID)". Without it the app is signed
#                       ad hoc: fine for testing, but other Macs will refuse to open it.
#   NOTARY_PROFILE      a `notarytool store-credentials` profile. With it the .dmg is notarized
#                       and stapled. Needs MAC_SIGN_IDENTITY.
#   NOTARY_KEYCHAIN     the keychain that holds that profile, if it is not the login keychain.
#   FROBENIUS_JOIN, FROBENIUS_CHAIN_ID
#                       a public node address and its network ID. With both, the app joins that
#                       network on its first start. They are public values, not secrets.
#   BUILD_NUMBER        CFBundleVersion; defaults to 1.
set -euo pipefail

NODE_VERSION=22.24.0
# From https://nodejs.org/dist/v22.24.0/SHASUMS256.txt
NODE_SHA256_arm64=3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b
NODE_SHA256_x64=c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741
MIN_MACOS=11.0

[ "$(uname -s)" = Darwin ] || { echo "This script builds a Mac app and only runs on macOS." >&2; exit 1; }
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
HERE="$ROOT/packaging/mac"
OUT="$ROOT/dist/mac"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

IDENTITY=${MAC_SIGN_IDENTITY:-}
if [ -n "${NOTARY_PROFILE:-}" ] && [ -z "$IDENTITY" ]; then
  echo "NOTARY_PROFILE needs MAC_SIGN_IDENTITY: Apple only notarizes Developer ID signed apps." >&2; exit 1
fi
if [ -n "$(git -C "$ROOT" status --porcelain -- bin src package.json package-lock.json)" ]; then
  echo "Commit or discard the changes under bin/, src/ and package*.json first: the app is built from the committed source." >&2; exit 1
fi

FULL_VERSION=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$ROOT/package.json")
SHORT_VERSION=${FULL_VERSION%%-*}
[ -n "$SHORT_VERSION" ] || { echo "Could not read the version from package.json." >&2; exit 1; }
COMMIT=$(git -C "$ROOT" rev-parse --short=12 HEAD)
echo "Building Frobenius $FULL_VERSION ($COMMIT) with Node.js $NODE_VERSION"

rm -rf "$OUT"
APP="$OUT/Frobenius.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/app"

# 1. Node.js, both architectures, checked against the pinned checksums.
for arch in arm64 x64; do
  name="node-v$NODE_VERSION-darwin-$arch"
  curl --fail --silent --show-error --location --retry 3 -o "$WORK/$name.tar.gz" "https://nodejs.org/dist/v$NODE_VERSION/$name.tar.gz"
  sha_var="NODE_SHA256_$arch"
  echo "${!sha_var}  $WORK/$name.tar.gz" | shasum -a 256 -c - >/dev/null || { echo "Checksum mismatch for $name.tar.gz" >&2; exit 1; }
  tar -xzf "$WORK/$name.tar.gz" -C "$WORK" "$name/bin/node" "$name/LICENSE"
done
lipo -create "$WORK/node-v$NODE_VERSION-darwin-arm64/bin/node" "$WORK/node-v$NODE_VERSION-darwin-x64/bin/node" -output "$APP/Contents/MacOS/node"
cp "$WORK/node-v$NODE_VERSION-darwin-arm64/LICENSE" "$APP/Contents/Resources/NODE-LICENSE.txt"

# 2. The launcher.
for arch in arm64 x86_64; do
  xcrun swiftc -O -swift-version 5 -target "$arch-apple-macos$MIN_MACOS" -o "$WORK/launcher-$arch" "$HERE/main.swift"
done
lipo -create "$WORK/launcher-arm64" "$WORK/launcher-x86_64" -output "$APP/Contents/MacOS/Frobenius"

# 3. The committed source and its runtime dependencies, exactly as locked.
git -C "$ROOT" archive HEAD bin src package.json package-lock.json LICENSE THIRD_PARTY_NOTICES.md | tar -x -C "$APP/Contents/Resources/app"
(cd "$APP/Contents/Resources/app" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent)
if find "$APP/Contents/Resources/app" -type f \( -name '*.node' -o -name '*.dylib' \) | grep -q .; then
  echo "A dependency ships compiled code. It would need signing; review it before packaging." >&2; exit 1
fi

# 4. Info.plist, icon, and the optional built-in network.
sed -e "s/@SHORT_VERSION@/$SHORT_VERSION/" -e "s/@BUILD_NUMBER@/${BUILD_NUMBER:-1}/" -e "s/@FULL_VERSION@/$FULL_VERSION ($COMMIT)/" \
  "$HERE/Info.plist" > "$APP/Contents/Info.plist"
plutil -lint "$APP/Contents/Info.plist" >/dev/null
ICONSET="$WORK/Frobenius.iconset"
mkdir "$ICONSET"
for size in 16 32 128 256 512; do
  sips -z $size $size "$HERE/icon.png" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  sips -z $((size * 2)) $((size * 2)) "$HERE/icon.png" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/Frobenius.icns"

JOIN=${FROBENIUS_JOIN:-}
CHAIN_ID=${FROBENIUS_CHAIN_ID:-}
if [ -n "$JOIN$CHAIN_ID" ]; then
  [[ "$JOIN" =~ ^https://[a-z0-9.-]+(:[0-9]+)?$ ]] || { echo "FROBENIUS_JOIN must look like https://node.example.com" >&2; exit 1; }
  [[ "$CHAIN_ID" =~ ^frobenius-[a-z0-9][a-z0-9-]{0,31}-[0-9a-f]{96}$ ]] || { echo "FROBENIUS_CHAIN_ID is not a Frobenius network ID." >&2; exit 1; }
  printf '{"join":"%s","chainId":"%s"}\n' "$JOIN" "$CHAIN_ID" > "$APP/Contents/Resources/network.json"
  echo "This build joins $JOIN on its first start."
fi

# 5. Sign: Node.js first, with the two exceptions it needs, then the app around it.
if [ -n "$IDENTITY" ]; then
  codesign --force --options runtime --timestamp --sign "$IDENTITY" --entitlements "$HERE/node.entitlements.plist" "$APP/Contents/MacOS/node"
  codesign --force --options runtime --timestamp --sign "$IDENTITY" "$APP"
else
  codesign --force --sign - --entitlements "$HERE/node.entitlements.plist" "$APP/Contents/MacOS/node"
  codesign --force --sign - "$APP"
fi
codesign --verify --deep --strict "$APP"

# 6. The disk image: the app beside a shortcut to Applications.
DMG="$OUT/Frobenius-$FULL_VERSION.dmg"
STAGE="$WORK/dmg"
mkdir "$STAGE"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
hdiutil create -quiet -volname Frobenius -srcfolder "$STAGE" -format UDZO -ov "$DMG"
if [ -n "$IDENTITY" ]; then codesign --force --timestamp --sign "$IDENTITY" "$DMG"; fi

# 7. Notarize and staple, so that it opens on other Macs without a warning.
if [ -n "${NOTARY_PROFILE:-}" ]; then
  keychain=()
  if [ -n "${NOTARY_KEYCHAIN:-}" ]; then keychain=(--keychain "$NOTARY_KEYCHAIN"); fi
  xcrun notarytool submit "$DMG" --keychain-profile "$NOTARY_PROFILE" ${keychain[@]+"${keychain[@]}"} --wait
  xcrun stapler staple "$DMG"
  spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG"
  echo "Signed, notarized and stapled."
elif [ -n "$IDENTITY" ]; then
  echo "Signed but NOT notarized: other Macs will warn before opening it."
else
  echo "Signed ad hoc for testing only: other Macs will refuse to open it."
fi

(cd "$OUT" && shasum -a 256 "$(basename "$DMG")" | tee SHA256SUMS)
echo "Built $DMG"
