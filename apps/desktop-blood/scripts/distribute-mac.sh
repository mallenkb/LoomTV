#!/bin/bash
# Called by build.sh in a new, private staging directory.
set -euo pipefail
app=${1:?staged app required}
stage=${2:?staging directory required}
: "${LOOMTV_BLOOD_PREVIOUS_BUILD:?Set the last published build number, or 1 for the first release}"
node scripts/verify-update.mjs --check-build
: "${LOOMTV_SIGN_IDENTITY:?Set a Developer ID Application identity}"
: "${LOOMTV_NOTARY_PROFILE:?Set the notarytool keychain profile name}"
: "${LOOMTV_SPARKLE_ACCOUNT:?Set the Sparkle signing key account name}"
[[ "$app" == "$stage/LoomTV Blood.app" && -d "$app" && ! -e "$stage/release" ]] || exit 2
bash scripts/package-updates.sh "$app" "$stage/updates"
spark="$app/Contents/Frameworks/Sparkle.framework"
version="$spark/Versions/B"
sign() {
  codesign --force --timestamp --options runtime --sign "$LOOMTV_SIGN_IDENTITY" "$@"
}
# Sign every Mach-O dependency from the inside out. Only Node needs JIT.
while IFS= read -r -d '' file; do
  sign "$file"
done < <(find "$app/Contents/Resources/mpv" "$app/Contents/Resources/ffmpeg" -type f \( -name '*.dylib' -o -name ffmpeg -o -name ffprobe \) -print0)
sign --entitlements scripts/node.entitlements.plist "$app/Contents/Helpers/loom-node"
for helper in "$version"/XPCServices/*.xpc "$version/Autoupdate" "$version/Updater.app"; do
  sign --preserve-metadata=entitlements "$helper"
done
sign "$spark"
sign "$app"
codesign --verify --strict --deep -R='anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' "$app"
ditto -c -k --keepParent --sequesterRsrc "$app" "$stage/notary.zip"
xcrun notarytool submit "$stage/notary.zip" --keychain-profile "$LOOMTV_NOTARY_PROFILE" --wait
xcrun stapler staple "$app"
xcrun stapler validate "$app"
spctl --assess --type execute "$app"
codesign --verify --deep --strict "$app"
mkdir "$stage/release"
archive="LoomTV-Blood-macos-arm64-$LOOMTV_BLOOD_BUILD.zip"
ditto -c -k --keepParent --sequesterRsrc "$app" "$stage/release/$archive"
"$stage/updates/sdk/bin/generate_appcast" --account "$LOOMTV_SPARKLE_ACCOUNT" --maximum-deltas 0 \
  --download-url-prefix 'https://github.com/mallenkb/LoomTV/releases/download/blood-updates/' "$stage/release"
node scripts/verify-update.mjs "$stage/release" "$app/Contents/Info.plist"
(cd "$stage/release" && shasum -a 256 "$archive" > "$archive.sha256")
