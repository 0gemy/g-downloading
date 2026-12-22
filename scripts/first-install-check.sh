#!/bin/sh
# A release is not publishable until a signed-out fetch proves it works on a blank device.
# No session, no cache: download what a stranger's first install downloads and verify it.
#
#   first-install-check.sh                       -> check the live manifest as it is
#   first-install-check.sh <apkUrl> <sha> <size> -> check a candidate before advancing the manifest
#
# Checks: the APK the manifest points at (sha256 + size) and every engine asset a first run needs
# (the bundle, pinned size and sha256). Any failure exits non-zero.
set -e
BUNDLE_URL="https://raw.githubusercontent.com/0gemy/g-downloading/apk/gdownloading-engines-1.zip"
BUNDLE_SIZE=49931061
BUNDLE_SHA=a49a1592914779474cc3cae76f82f6eb26360294bc187e196ebe5a2f8ad47c37
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

if [ $# -eq 3 ]; then
  APK_URL=$1; APK_SHA=$2; APK_SIZE=$3
else
  MANIFEST=$(curl -s -m 30 -H 'Cache-Control: no-cache' "https://gdownloading.vercel.app/version.json?cb=$(date +%s)")
  APK_URL=$(printf '%s' "$MANIFEST" | python3 -c "import json,sys; print(json.load(sys.stdin)['apkUrl'])")
  APK_SHA=$(printf '%s' "$MANIFEST" | python3 -c "import json,sys; print(json.load(sys.stdin)['sha256'])")
  APK_SIZE=$(printf '%s' "$MANIFEST" | python3 -c "import json,sys; print(json.load(sys.stdin)['apkSize'])")
fi
echo "apk: $APK_URL"

curl -s -m 180 -L -o "$TMP/app.apk" -H 'Cache-Control: no-cache' "$APK_URL"
GOT_SIZE=$(wc -c < "$TMP/app.apk" | tr -d ' ')
GOT_SHA=$(sha256sum "$TMP/app.apk" | cut -d' ' -f1)
[ "$GOT_SIZE" = "$APK_SIZE" ] || { echo "FAIL: apk is $GOT_SIZE bytes, the manifest says $APK_SIZE" >&2; exit 1; }
[ "$GOT_SHA" = "$APK_SHA" ] || { echo "FAIL: apk sha256 $GOT_SHA != $APK_SHA" >&2; exit 1; }
echo "ok: apk $GOT_SIZE bytes, sha256 matches"

# The binary must declare the same version the manifest advertises, or an update never triggers.
AAPT=$(ls -d "$HOME"/android-sdk/build-tools/*/aapt2 2>/dev/null | tail -1)
if [ -n "$AAPT" ] && [ -n "$MANIFEST" ]; then
  WANT_CODE=$(printf '%s' "$MANIFEST" | python3 -c "import json,sys; print(json.load(sys.stdin)['versionCode'])")
  WANT_NAME=$(printf '%s' "$MANIFEST" | python3 -c "import json,sys; print(json.load(sys.stdin)['versionName'])")
  GOT_CODE=$("$AAPT" dump badging "$TMP/app.apk" 2>/dev/null | head -1 | sed -n "s/.*versionCode='\([0-9]*\)'.*/\1/p")
  GOT_NAME=$("$AAPT" dump badging "$TMP/app.apk" 2>/dev/null | head -1 | sed -n "s/.*versionName='\([^']*\)'.*/\1/p")
  [ "$GOT_CODE" = "$WANT_CODE" ] || { echo "FAIL: apk versionCode $GOT_CODE, manifest says $WANT_CODE" >&2; exit 1; }
  [ "$GOT_NAME" = "$WANT_NAME" ] || { echo "FAIL: apk versionName $GOT_NAME, manifest says $WANT_NAME" >&2; exit 1; }
  echo "ok: apk declares $WANT_NAME ($WANT_CODE), same as the manifest"
fi

curl -s -m 300 -L -o "$TMP/engines.zip" -H 'Cache-Control: no-cache' "$BUNDLE_URL"
B_SIZE=$(wc -c < "$TMP/engines.zip" | tr -d ' ')
B_SHA=$(sha256sum "$TMP/engines.zip" | cut -d' ' -f1)
[ "$B_SIZE" = "$BUNDLE_SIZE" ] || { echo "FAIL: engine bundle is $B_SIZE bytes, the app pins $BUNDLE_SIZE" >&2; exit 1; }
[ "$B_SHA" = "$BUNDLE_SHA" ] || { echo "FAIL: engine bundle sha256 $B_SHA != $BUNDLE_SHA" >&2; exit 1; }
echo "ok: engine bundle $B_SIZE bytes, sha256 matches"
echo "PASS: a blank device can install this release and set up its engine"
