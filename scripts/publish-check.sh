#!/bin/sh
# Before a publish: the engine bundle must still be on the apk branch at the size the app pins.
# A publish that silently drops it only shows up on a fresh install, so this fails the publish.
set -e
BUNDLE=gdownloading-engines-2.zip
WANT_SIZE=43609918
WANT_SHA=f6b20f58e042afa42ad6beeed778b6051a4f6c36dde86f0be542c17e6085e32e
SIZE=$(curl -s -m 30 "https://api.github.com/repos/0gemy/g-downloading/contents/$BUNDLE?ref=apk" \
  | python3 -c "import json,sys; print(json.load(sys.stdin).get('size', 0))")
if [ "$SIZE" != "$WANT_SIZE" ]; then
  echo "FAIL: $BUNDLE on the apk branch is $SIZE bytes, the app pins $WANT_SIZE" >&2
  exit 1
fi
echo "ok: $BUNDLE present, $SIZE bytes (sha256 pinned $WANT_SHA)"
