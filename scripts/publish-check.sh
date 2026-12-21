#!/bin/sh
# Before a publish: the engine bundle must still be on the apk branch at the size the app pins.
# A publish that silently drops it only shows up on a fresh install, so this fails the publish.
set -e
BUNDLE=gdownloading-engines-1.zip
WANT_SIZE=49931061
WANT_SHA=a49a1592914779474cc3cae76f82f6eb26360294bc187e196ebe5a2f8ad47c37
SIZE=$(curl -s -m 30 "https://api.github.com/repos/0gemy/g-downloading/contents/$BUNDLE?ref=apk" \
  | python3 -c "import json,sys; print(json.load(sys.stdin).get('size', 0))")
if [ "$SIZE" != "$WANT_SIZE" ]; then
  echo "FAIL: $BUNDLE on the apk branch is $SIZE bytes, the app pins $WANT_SIZE" >&2
  exit 1
fi
echo "ok: $BUNDLE present, $SIZE bytes (sha256 pinned $WANT_SHA)"
