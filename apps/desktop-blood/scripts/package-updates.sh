#!/bin/bash
# Embed only in a staged bundle, before signing. No signing keys here.
set -euo pipefail
app=${1:?staged app required}
sdk=${2:?staging directory required}
plist="$app/Contents/Info.plist"
: "${LOOMTV_SPARKLE_PUBLIC_KEY:?Set the public EdDSA update key}"
: "${LOOMTV_BLOOD_BUILD:?Set the increasing integer bundle version}"
: "${LOOMTV_BLOOD_VERSION:?Set the release version}"
node --input-type=module <<'NODE'
const key = process.env.LOOMTV_SPARKLE_PUBLIC_KEY;
const raw = Buffer.from(key, 'base64');
if (raw.length !== 32 || raw.toString('base64') !== key || !raw.some(Boolean)) throw Error('Expected a 32-byte base64 public key');
if (!/^[1-9]\d{0,8}$/.test(process.env.LOOMTV_BLOOD_BUILD) || Number(process.env.LOOMTV_BLOOD_BUILD) <= 1) throw Error('Expected a new build number greater than 1');
if (!/^\d+\.\d+\.\d+$/.test(process.env.LOOMTV_BLOOD_VERSION)) throw Error('Expected a numeric three-part version');
NODE
test -f "$plist"
mkdir -p "$sdk"
# The checksum comes from Sparkle 2.11.1's Package.swift binary target.
sha=a2117a9371eae8058cee212525e16c0613b553ab068e66e70642e3b0a3ef9628
if [[ -n "${LOOMTV_SPARKLE_ARCHIVE:-}" ]]; then
  cp "$LOOMTV_SPARKLE_ARCHIVE" "$sdk/sdk.zip"
else
  curl -qfsSL --retry 3 --proto '=https' -o "$sdk/sdk.zip" \
    'https://github.com/sparkle-project/Sparkle/releases/download/2.11.1/Sparkle-for-Swift-Package-Manager.zip'
fi
(cd "$sdk" && echo "$sha  sdk.zip" | shasum -a 256 -c -)
ditto -x -k "$sdk/sdk.zip" "$sdk/sdk"
framework="$sdk/sdk/Sparkle.xcframework/macos-arm64_x86_64/Sparkle.framework"
codesign --verify --strict --deep "$framework"
mkdir -p "$app/Contents/Frameworks"
ditto "$framework" "$app/Contents/Frameworks/Sparkle.framework"
cp "$sdk/sdk/LICENSE" "$app/Contents/Resources/Sparkle-LICENSE"
plutil -replace CFBundleVersion -string "$LOOMTV_BLOOD_BUILD" "$plist"
plutil -replace CFBundleShortVersionString -string "$LOOMTV_BLOOD_VERSION" "$plist"
plutil -insert SUFeedURL -string 'https://github.com/mallenkb/LoomTV/releases/download/blood-updates/appcast.xml' "$plist"
plutil -insert SUPublicEDKey -string "$LOOMTV_SPARKLE_PUBLIC_KEY" "$plist"
# Contacts the feed only when the user asks to check.
plutil -insert SUEnableAutomaticChecks -bool NO "$plist"
plutil -insert SUSendProfileInfo -bool NO "$plist"
